import type { NextFunction, Request, RequestHandler, Response } from "express";
import { env } from "../config/env";
import { logger } from "../lib/logger";
import { firmaDeMetaValida } from "../middlewares/metaWebhookBody";
import { secretsMatch } from "../middlewares/requireInternalProxySecret";
import {
  filtrarLoteDeLaConexion,
  hayQueReintentarElLote,
  procesarWebhookDeWhatsapp,
  whatsappWebhookPayloadSchema,
  type DepsDelFiltroDeLaConexion,
  type ResumenDelLote,
  type WhatsappWebhookPayload,
} from "../services/whatsappWebhook.service";
import {
  conexionDelWebhookReal,
  hashDelVerifyToken,
  marcarWebhookVerificadoReal,
  type ConexionDelWebhook,
} from "../services/whatsappConexion.service";
import { AppError } from "../utils/AppError";
import { STATUS_PARA_QUE_META_REINTENTE } from "../utils/falloDeEntrante";
import { asyncHandler } from "../utils/asyncHandler";

// ---------------------------------------------------------------------------
// GET y POST /webhooks/whatsapp — el canal WhatsApp del módulo de Agentes de
// IA (ítem 81; paso 6 de §9 de docs/ai-agent-architecture.md).
//
// SIN authenticate: lo llama Meta, no un cliente nuestro. El GET se autentica
// con el verify token (un string que elegimos nosotros y cargamos en el panel
// de Meta); el POST con la firma HMAC de Meta sobre el cuerpo crudo.
//
// EL ORDEN DE LA CADENA: Meta firma el CUERPO CRUDO COMPLETO, así que hay que
// leerlo primero —con un parser que guarde los bytes tal cual llegaron (ver
// routes/whatsappWebhook.routes.ts)— y recién después verificar. El parser
// tiene un tope chico justamente porque corre antes de saber quién manda.
//
// Los secretos se inyectan por factory: producción los toma del entorno; los
// tests le pasan secretos conocidos y ejercitan la MISMA cadena por HTTP real. El cliente de
// la Graph API ya no está acá: desde el ítem 125 la respuesta la manda el
// worker de la cola (src/workers/agentInboundWorker.ts), no el webhook.
// ---------------------------------------------------------------------------

export interface WhatsappWebhookDeps {
  verifyToken: () => string | undefined;
  appSecret: () => string | undefined;
  accessToken: () => string | undefined;
  // Solo para tests: el procesamiento del lote, para simular que la base no
  // respondió al guardar un mensaje. Producción usa procesarWebhookDeWhatsapp.
  procesar?: (payload: WhatsappWebhookPayload) => Promise<ResumenDelLote>;
}

export const whatsappWebhookDepsReales: WhatsappWebhookDeps = {
  verifyToken: () => env.WHATSAPP_VERIFY_TOKEN,
  appSecret: () => env.WHATSAPP_APP_SECRET,
  accessToken: () => env.WHATSAPP_ACCESS_TOKEN,
};

function leerQuery(req: Request, nombre: string): string | undefined {
  const valor = req.query[nombre];
  return typeof valor === "string" ? valor : undefined;
}

// GET — el handshake que hace Meta UNA vez, al guardar la URL del webhook en
// el panel. Responde el challenge CRUDO como text/plain: Meta compara el
// cuerpo byte a byte, y un JSON ("\"123\"") haría fallar la verificación.
//
// secretsMatch y no timingSafeEqual: el verify token es un secreto de largo
// variable, y timingSafeEqual cortaría antes por largo (ver utils/hmac.ts).
//
// Sin WHATSAPP_VERIFY_TOKEN configurado no hay nada contra qué comparar: 500
// operacional (en el log), nunca un handshake que acepte cualquier token.
export function createWhatsappVerificationHandler(deps: WhatsappWebhookDeps): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const verifyToken = deps.verifyToken();
    if (!verifyToken) {
      next(new AppError("Falta WHATSAPP_VERIFY_TOKEN en el entorno", 500, false));
      return;
    }

    const mode = leerQuery(req, "hub.mode");
    const token = leerQuery(req, "hub.verify_token");
    const challenge = leerQuery(req, "hub.challenge");

    if (mode !== "subscribe" || token === undefined || !secretsMatch(token, verifyToken)) {
      logger.warn("Handshake del webhook de WhatsApp rechazado: modo o verify token incorrecto");
      res.status(403).type("text/plain").send("Forbidden");
      return;
    }

    res
      .status(200)
      .type("text/plain")
      .send(challenge ?? "");
  };
}

// POST, paso 2 de la cadena (el 1 es el parser del router): la firma.
// Firma ausente, mal formada o que no coincide -> 401 sin llegar al handler.
//
// Sin WHATSAPP_APP_SECRET o WHATSAPP_ACCESS_TOKEN: 500 que dice qué falta (en
// el log, isOperational false). Nunca un
// webhook que "funciona" sin verificar nada, ni uno que encola turnos cuyas
// respuestas el worker después no va a poder mandar. Un 5xx además hace que
// Meta reintente, que es lo que se quiere mientras la configuración esté rota.
export function createVerifyWhatsappSignature(deps: WhatsappWebhookDeps): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const appSecret = deps.appSecret();
    const accessToken = deps.accessToken();
    if (!appSecret || !accessToken) {
      next(
        new AppError("Falta WHATSAPP_APP_SECRET o WHATSAPP_ACCESS_TOKEN en el entorno", 500, false),
      );
      return;
    }

    // La comparación vive en middlewares/metaWebhookBody.ts, compartida con
    // el webhook de Messenger e Instagram (ítem 171).
    if (!firmaDeMetaValida(req, appSecret)) {
      logger.warn("Webhook de WhatsApp rechazado: firma ausente o inválida");
      next(new AppError("Firma inválida", 401));
      return;
    }

    next();
  };
}

// POST, paso 3: firma verificada y cuerpo parseado. Cada change del lote se
// despacha por su `field`: `messages` (los entrantes, ítem 81) y
// `message_template_status_update` (Meta aprobó o rechazó la plantilla de
// seguimiento de un negocio, ítem 160); los dos viven en
// whatsappWebhook.service.ts. Para recibir el segundo, el campo tiene que
// estar suscripto en el webhook de la app de Meta.
//
// 200 CUANDO TODO LO DEL LOTE QUEDÓ GUARDADO (o no había nada que guardar).
// Si un mensaje o un status no se pudo guardar, 503: Meta reentrega el lote
// entero y el dedup por wamid absorbe lo que ya estaba (FABLE-C-01 de
// docs-privados/auditoria-2026-10-05-FABLE.md, local; ver
// utils/falloDeEntrante.ts). Antes era 200 siempre y ese mensaje se perdía.
// El único 400 es un cuerpo que ni siquiera tiene la forma de un webhook de
// Meta — firmado por Meta, así que no debería pasar nunca.
export function createWhatsappWebhookHandler(
  deps: Pick<WhatsappWebhookDeps, "procesar"> & {
    // El webhook de una conexión de app propia: antes de procesar, se queda
    // con lo de su WABA y sus números (filtrarLoteDeLaConexion).
    filtro?: DepsDelFiltroDeLaConexion;
  } = {},
): RequestHandler {
  const procesar = deps.procesar ?? procesarWebhookDeWhatsapp;
  return asyncHandler<Request>(async (req, res: Response) => {
    const parsed = whatsappWebhookPayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      logger.warn("Webhook de WhatsApp con un cuerpo que no tiene la forma esperada");
      res.status(400).json({ error: { message: "Payload de webhook inválido" } });
      return;
    }

    let payload = parsed.data;
    const conexion = res.locals.conexionDelWebhook as ConexionDelWebhook | undefined;
    if (conexion) {
      const filtrado = await filtrarLoteDeLaConexion(payload, conexion, deps.filtro);
      if (filtrado.descartados > 0) {
        logger.warn(
          { connectionId: conexion.id, descartados: filtrado.descartados },
          "Webhook de una app propia con avisos de otra cuenta o de números ajenos: se descartan",
        );
      }
      payload = filtrado.payload;
    }

    const resumen = await procesar(payload);
    if (hayQueReintentarElLote(resumen)) {
      logger.error(
        { resumen },
        "Webhook de WhatsApp con mensajes sin guardar: se le pide a Meta que reintente",
      );
      res
        .status(STATUS_PARA_QUE_META_REINTENTE)
        .json({ error: { message: "No se pudo guardar el lote completo" } });
      return;
    }
    logger.info({ resumen }, "Webhook de WhatsApp procesado");

    res.status(200).json({ ok: true });
  });
}

// ---------------------------------------------------------------------------
// GET y POST /webhooks/whatsapp/c/:connectionId — el webhook de UNA conexión
// de APP PROPIA (docs/whatsapp-alta-clinica.md). La app de Meta de la clínica
// apunta acá, y cada aviso se verifica con SUS secretos, que se leen de la
// conexión ANTES de mirar el cuerpo:
//   - GET: el verify token que generó la plataforma en el alta, comparado
//     contra su hash. El primero que pasa marca el webhook como verificado.
//   - POST: la firma con el App Secret de su app. Después, el lote se filtra
//     a su WABA y sus números (createWhatsappWebhookHandler).
// Una conexión que no existe, no es de app propia o está revocada: 404, igual
// para un id mal formado. Sin las credenciales no hay nada contra qué
// verificar (al revocar se borran).
// ---------------------------------------------------------------------------

export interface WhatsappWebhookDeConexionDeps {
  conexion: (connectionId: string) => Promise<ConexionDelWebhook | null>;
  marcarVerificado: (connectionId: string, cuando: Date) => Promise<unknown>;
  procesar?: WhatsappWebhookDeps["procesar"];
  filtro?: DepsDelFiltroDeLaConexion;
}

export const whatsappWebhookDeConexionDepsReales: WhatsappWebhookDeConexionDeps = {
  conexion: conexionDelWebhookReal,
  marcarVerificado: marcarWebhookVerificadoReal,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function conexionDelPedido(
  req: Request,
  deps: Pick<WhatsappWebhookDeConexionDeps, "conexion">,
): Promise<ConexionDelWebhook | null> {
  const id = req.params.connectionId;
  return typeof id === "string" && UUID.test(id) ? deps.conexion(id) : null;
}

function noEncontrada(res: Response): void {
  res.status(404).type("text/plain").send("Not Found");
}

export function createWhatsappConnectionVerificationHandler(
  deps: WhatsappWebhookDeConexionDeps,
): RequestHandler {
  return asyncHandler<Request>(async (req, res: Response) => {
    const conexion = await conexionDelPedido(req, deps);
    if (!conexion) {
      noEncontrada(res);
      return;
    }
    const mode = leerQuery(req, "hub.mode");
    const token = leerQuery(req, "hub.verify_token");
    const challenge = leerQuery(req, "hub.challenge");
    if (
      mode !== "subscribe" ||
      token === undefined ||
      !secretsMatch(hashDelVerifyToken(token), conexion.webhookVerifyTokenHash)
    ) {
      logger.warn(
        { connectionId: conexion.id },
        "Handshake del webhook de una app propia rechazado: modo o verify token incorrecto",
      );
      res.status(403).type("text/plain").send("Forbidden");
      return;
    }
    if (!conexion.webhookVerifiedAt) {
      await deps.marcarVerificado(conexion.id, new Date());
      logger.info({ connectionId: conexion.id }, "Webhook de una app propia verificado por Meta");
    }
    res
      .status(200)
      .type("text/plain")
      .send(challenge ?? "");
  });
}

export function createVerifyWhatsappConnectionSignature(
  deps: WhatsappWebhookDeConexionDeps,
): RequestHandler {
  return asyncHandler<Request>(async (req, res: Response, next: NextFunction) => {
    const conexion = await conexionDelPedido(req, deps);
    if (!conexion) {
      noEncontrada(res);
      return;
    }
    if (!firmaDeMetaValida(req, conexion.appSecret)) {
      logger.warn(
        { connectionId: conexion.id },
        "Webhook de una app propia rechazado: firma ausente o inválida",
      );
      throw new AppError("Firma inválida", 401);
    }
    res.locals.conexionDelWebhook = conexion;
    next();
  });
}
