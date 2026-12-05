import { ConversationChannel, type Conversation, type Message, type Prisma } from "@prisma/client";
import { salidasPara } from "../services/modoDemo.service";
import { env } from "../config/env";
import { logger } from "../lib/logger";
import { aplicarEstadosRetenidos } from "../services/estadosDeEntregaRetenidos.service";
import { prisma } from "../lib/prisma";
import {
  claimNextAgentInboundJob,
  findAgentInboundJobById,
  findPendingInboundMessages,
  MOTIVO_CONVERSACION_CERRADA,
  markAgentInboundJobDone,
  markAgentInboundJobFailed,
  markAgentInboundJobsCovered,
  renewAgentInboundJobLease,
  rescheduleAgentInboundJob,
  setAgentInboundJobResponse,
  type EntrantePendiente,
  type JobReclamado,
} from "../repositories/agentInboundJob.repository";
import { findAgentById } from "../repositories/agent.repository";
import { findConversationById, updateConversation } from "../repositories/conversation.repository";
import {
  createMessage,
  findMessageById,
  markMessageDelivery,
} from "../repositories/message.repository";
import {
  agenteAtiendeElCanal,
  cargarAgenteYContacto,
  derivarEntranteSinAgente,
  conLockDeConversacion,
  humanoAtiendeLaConversacion,
  MOTIVO_FALLO_TECNICO,
  responderEnLaConversacion,
} from "../services/agentOrchestration.service";
import { enviarEnPartes } from "../services/envioEnPartes";
import { leerOpcionesGuardadas } from "../utils/opcionesDeWhatsapp";
import type { LlmContentPart } from "../services/llmProvider.service";
import {
  marcarTokenRechazado,
  obtenerTokenParaEnviar,
} from "../services/metaPageConnection.service";
import { MetaSendError, sendMetaTextReal, type SendMetaText } from "../services/metaSend.service";
import {
  downloadWhatsappMediaReal,
  sendWhatsappInteractiveReal,
  sendWhatsappTextReal,
  WhatsappGraphError,
  type DownloadWhatsappMedia,
  type SendWhatsappInteractive,
  type SendWhatsappText,
} from "../services/whatsappGraph.service";
import {
  RESPUESTA_TIPO_NO_SOPORTADO,
  esEntranteNoSoportado,
} from "../services/whatsappWebhook.service";
import { esAdjuntoDeMeta } from "../services/metaWebhook.service";
import { AppError } from "../utils/AppError";
import { describirError, resolverFalloDelJob, type ClaseDeFallo } from "../utils/backoff";
import { cupoDeTurnosPorDefecto, maximoPorGrupoPorDefecto } from "../utils/limitadorDeTurnos";
import { resolverRespuestaDelRecordatorio } from "../clinicas/recordatorios/respuesta.service";
import { avisosDePrivacidadSinEnviar } from "../clinicas/avisoDePrivacidad";
import { conLeaseVigente } from "../services/leaseDelTurno";
import { anotarSiLaBaseNoResponde, laBaseEstaCaida } from "./esperaDeLaBase";
import { crearTemporizadorDeSondeo } from "./temporizadorDeSondeo";
import {
  credencialesPropiasDeWhatsappReal,
  tokenDeWhatsappDe,
  type CredencialesPropiasDeWhatsapp,
} from "../services/whatsappConexion.service";

// ---------------------------------------------------------------------------
// El worker de la cola del webhook de WhatsApp (ítem 125 de
// docs/auditoria-2026-09-24-punta-a-punta.md: D-01, B-02, B-08). El webhook
// persiste el entrante y encola un AgentInboundJob; esto corre el turno del
// agente, manda la respuesta por la Graph API y deja el resultado en la fila.
// Desde el ítem 172 también atiende Messenger e Instagram (el webhook del
// ítem 171 encola en la misma cola): mismo turno, y el envío va por el Send
// API con el Page token de la organización (ver enviarPorElCanal).
//
// MISMO PATRÓN QUE src/workers/ingestionWorker.ts (polling in-process,
// setTimeout encadenado, arranque en server.ts, stop que espera la pasada en
// curso), con una diferencia de fondo que viene del trabajo: acá cada job es
// un turno del LLM de segundos a minutos, así que el trabajo NO corre dentro
// de la transacción del reclamo. El job se reclama en PROCESSING con un lease
// que un latido renueva mientras el turno corre; si el proceso muere, el lease
// vence y otro worker lo retoma (ver agentInboundJob.repository.ts).
//
// QUÉ SE REINTENTA, con el criterio de siempre: lo que puede salir bien la
// próxima vez. El proveedor de LLM caído NO llega acá —el turno ya lo
// convierte en una derivación con respuesta fija (ítem 120)—, así que lo que
// llega es la base que no respondió, un bug, o el envío por la Graph API. Un
// AppError de 4xx (el agente se desactivó entre el webhook y el turno) y un
// 4xx de Meta (token vencido, fuera de la ventana de 24 h) son permanentes:
// reintentarlos solo agrega demora al FAILED. Para Meta el corte es el mismo
// esTransitorio que usa el proveedor de LLM.
//
// UN REINTENTO NUNCA REPITE UNA RESPUESTA YA ESCRITA: el turno registra su
// Message saliente en el job (responseMessageId) antes de mandarlo, así que si
// lo que falló fue el envío, el siguiente intento reenvía ese mismo Message en
// vez de correr otro turno. Lo que SÍ puede repetirse es un turno que se cortó
// a mitad (el proceso murió después de ejecutar tools y antes de escribir la
// respuesta): es el costo aceptado de no perder el mensaje, el mismo que el
// ítem 120 ya describe para el reintento de un turno entero.
// ---------------------------------------------------------------------------

// Todo lo que el worker le pide a Meta: mandar la respuesta y, desde el ítem
// 162, bajar el audio de un entrante antes del turno.
export interface DepsDeEnvio {
  // El token global de WhatsApp. Con una app propia (credencialesPropias), la
  // organización usa el suyo (whatsappConexion.service.ts).
  accessToken: () => string | undefined;
  credencialesPropias?: CredencialesPropiasDeWhatsapp;
  sendText: SendWhatsappText;
  downloadMedia: DownloadWhatsappMedia;
  // Ítem 172, Messenger e Instagram. El token de página es el equivalente de
  // accessToken() para WhatsApp, pero por organización y cifrado en la base:
  // inyectable por el mismo motivo, que los unitarios no necesiten Postgres.
  pageAccessToken: (organizationId: string, pageId: string) => Promise<string>;
  sendMetaText: SendMetaText;
  // PR2: los mensajes con opciones (botones y listas). Producción siempre lo
  // trae; un saliente con opciones sin esto es un bug (lanza).
  sendInteractive?: SendWhatsappInteractive;
}

export const depsDeEnvioReales: DepsDeEnvio = {
  accessToken: () => env.WHATSAPP_ACCESS_TOKEN,
  credencialesPropias: credencialesPropiasDeWhatsappReal,
  sendText: sendWhatsappTextReal,
  downloadMedia: downloadWhatsappMediaReal,
  pageAccessToken: obtenerTokenParaEnviar,
  sendMetaText: sendMetaTextReal,
  sendInteractive: sendWhatsappInteractiveReal,
};

const NOMBRE_DEL_CANAL: Record<ConversationChannel, string> = {
  WHATSAPP: "WhatsApp",
  MESSENGER: "Messenger",
  INSTAGRAM: "Instagram",
  WEB: "la web",
  VOICE: "teléfono",
};

// Un fallo que no se arregla reintentando, sin ser un AppError: un job que
// apunta a datos que ya no están.
export class ErrorPermanenteDelJob extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ErrorPermanenteDelJob";
    Object.setPrototypeOf(this, ErrorPermanenteDelJob.prototype);
  }
}

// El envío por la Graph API falló. Lleva la causa para poder clasificarla, y
// existe como tipo propio para que la respuesta ya escrita no se confunda con
// un turno que falló: el Message saliente ya quedó marcado FAILED.
export class ErrorDeEnvio extends Error {
  readonly causa: unknown;

  constructor(causa: unknown, canal: ConversationChannel = ConversationChannel.WHATSAPP) {
    super(
      `No se pudo mandar la respuesta por ${NOMBRE_DEL_CANAL[canal]}: ${describirError(causa)}`,
    );
    this.name = "ErrorDeEnvio";
    this.causa = causa;
    Object.setPrototypeOf(this, ErrorDeEnvio.prototype);
  }
}

// No se pudo bajar de Meta el audio de un entrante (ítem 162). Tipo propio por
// el mismo motivo que ErrorDeEnvio: la causa se clasifica con el corte de la
// Graph API. Sin token, o sin respuesta de Meta (red, timeout), la causa no es
// un WhatsappGraphError y el job se reintenta — nunca se descarta un audio
// por un problema de configuración que se arregla cargando la variable.
export class ErrorDeDescarga extends Error {
  readonly causa: unknown;

  constructor(causa: unknown) {
    super(`No se pudo bajar el audio del cliente de WhatsApp: ${describirError(causa)}`);
    this.name = "ErrorDeDescarga";
    this.causa = causa;
    Object.setPrototypeOf(this, ErrorDeDescarga.prototype);
  }
}

// Pura, para poder probarla sin base: qué errores vale la pena reintentar.
export function clasificarFallo(err: unknown): ClaseDeFallo {
  if (err instanceof ErrorPermanenteDelJob) {
    return "PERMANENTE";
  }
  // Un AppError operacional de 4xx es una regla de negocio que dijo que no
  // (agente desactivado, sin el canal, contacto borrado): no va a cambiar de
  // opinión en 15 segundos. Un 5xx sí puede ser pasajero.
  if (err instanceof AppError && err.statusCode < 500) {
    return "PERMANENTE";
  }
  if (
    (err instanceof ErrorDeEnvio || err instanceof ErrorDeDescarga) &&
    err.causa instanceof WhatsappGraphError
  ) {
    // OPUS-D-01: `transitorio` mira también el código, porque Meta manda los
    // límites de envío de WhatsApp con HTTP 400.
    return err.causa.transitorio ? "TRANSITORIO" : "PERMANENTE";
  }
  // Ítem 172: el Send API de Messenger/Instagram. No alcanza el status: Meta
  // manda los rate limits (4, 613) con un 400, así que MetaSendError mira
  // también el código (ver metaSend.service.ts). Fuera de la ventana de 24 h
  // (10/2018278), token inválido (190), usuario que no recibe (551): 4xx sin
  // código transitorio, PERMANENTES.
  if (err instanceof ErrorDeEnvio && err.causa instanceof MetaSendError) {
    return err.causa.transitorio ? "TRANSITORIO" : "PERMANENTE";
  }
  // Red, timeout, la base que no responde, un bug: se reintenta, y el tope de
  // intentos es lo que evita que un bug determinístico gire para siempre.
  return "TRANSITORIO";
}

// resolverFalloDelJob y sus tipos viven en utils/backoff.ts desde el ítem 159
// (la cola de seguimientos con QR usa la misma decisión); se reexportan acá
// para que los consumidores y los tests de siempre no cambien.
export { resolverFalloDelJob, type ClaseDeFallo, type ResolucionDelFallo } from "../utils/backoff";

// "respondido": el turno corrió (o se reenvió su respuesta) y el job quedó
// DONE — incluye el caso en que el agente no contesta porque una persona ya
// escribió en el hilo. "omitido": cuando este worker consiguió el lock de la
// conversación, el job ya no era suyo (lo cerró el turno de otro entrante que
// lo respondió junto, o lo retomó otro worker).
export type ResultadoDelJob = "respondido" | "omitido";

function esCanalDeMeta(channel: ConversationChannel): boolean {
  return channel === ConversationChannel.MESSENGER || channel === ConversationChannel.INSTAGRAM;
}

// Ítem 172: el Page token de un job de Messenger o Instagram, o null para
// WhatsApp (que lee el suyo del entorno al mandar). Se resuelve ANTES del
// turno: sin conexión, con la conexión caída, o si la organización reconectó
// a otra página (el PSID/IGSID del job es de la anterior), el AppError de 4xx
// sale PERMANENTE sin gastar un turno del LLM ni escribir una respuesta que
// nadie va a recibir. El entrante queda en la bandeja y el job en FAILED con
// el motivo.
export async function resolverTokenDePagina(
  job: JobReclamado,
  deps: Pick<DepsDeEnvio, "pageAccessToken">,
): Promise<string | null> {
  if (!esCanalDeMeta(job.channel)) {
    return null;
  }
  return deps.pageAccessToken(job.organizationId, job.channelAccountId);
}

// Pura respecto de la base: despacha el texto por la API del canal del job.
// WhatsApp: exactamente lo de siempre. Messenger e Instagram: el mismo POST
// del Send API, que no distingue canal (ver metaSend.service.ts), con el Page
// ID en channelAccountId y el PSID/IGSID en externalUserId (ítem 171).
//
// Devuelve el wamid de WhatsApp (WA-1), o null: Messenger e Instagram no
// tienen statuses que seguir por este camino.
//
// OPUS-B-02 / FABLE-B-05 (docs-privados, local): un texto más largo que el
// tope del canal sale en varios mensajes seguidos (enviarEnPartes). Antes
// salía entero, Messenger e Instagram lo rechazaban y el cliente no recibía
// nada.
export async function enviarPorElCanal(
  job: JobReclamado,
  mensaje: { id: string; content: string; options?: Prisma.JsonValue | null },
  pageAccessToken: string | null,
  deps: Pick<
    DepsDeEnvio,
    "accessToken" | "credencialesPropias" | "sendText" | "sendMetaText" | "sendInteractive"
  >,
): Promise<string | null> {
  // Modo demo: las salidas simuladas si la organización es una demo.
  const salidas = await salidasPara(job.organizationId, deps);
  if (esCanalDeMeta(job.channel)) {
    if (!pageAccessToken) {
      // resolverTokenDePagina corre antes y no devuelve null para estos
      // canales: llegar acá es un bug, no un estado de la conexión.
      throw new Error(`Falta el token de página para mandar por ${job.channel}`);
    }
    await enviarEnPartes(mensaje, job.channel, (texto) =>
      salidas.sendMetaText({ pageAccessToken, recipientId: job.externalUserId, text: texto }),
    );
    return null;
  }
  const accessToken = await tokenDeWhatsappDe(
    job.organizationId,
    deps.accessToken(),
    deps.credencialesPropias,
  );
  if (!accessToken) {
    throw new Error("Falta WHATSAPP_ACCESS_TOKEN en el entorno");
  }
  // PR2: un saliente con opciones (lo guarda el enrutador) sale con botones o
  // lista. Lo que no valida sale como texto, como siempre.
  const conOpciones = leerOpcionesGuardadas(mensaje.options ?? null);
  if (conOpciones) {
    if (!salidas.sendInteractive) {
      throw new Error("Falta sendInteractive para un mensaje con opciones");
    }
    const enviado = await salidas.sendInteractive({
      phoneNumberId: job.channelAccountId,
      to: job.externalUserId,
      accessToken,
      mensaje: { ...conOpciones, cuerpo: mensaje.content },
    });
    return enviado.wamid;
  }
  const { wamid } = await enviarEnPartes(mensaje, job.channel, (texto) =>
    salidas.sendText({
      phoneNumberId: job.channelAccountId,
      to: job.externalUserId,
      body: texto,
      accessToken,
    }),
  );
  return wamid;
}

async function enviarRespuesta(
  saliente: Message,
  job: JobReclamado,
  pageAccessToken: string | null,
  deps: DepsDeEnvio,
) {
  let wamid: string | null;
  try {
    wamid = await enviarPorElCanal(job, saliente, pageAccessToken, deps);
  } catch (err) {
    // B-02: el fallo queda en la fila del Message, a la vista de la bandeja,
    // y no solo en el log. Si el reintento sale bien, SENT lo limpia.
    await markMessageDelivery(saliente.id, job.organizationId, {
      status: "FAILED",
      error: describirError(err),
    });
    if (err instanceof MetaSendError && err.tokenInvalido) {
      // Meta rechazó el Page token: la conexión pasa a ERROR para que el CRM
      // pida reconectar y los próximos jobs fallen antes del turno. Si esta
      // escritura falla, igual se relanza el error del envío, que es el que
      // decide el destino del job.
      await marcarTokenRechazado(
        job.organizationId,
        job.channelAccountId,
        `Meta rechazó el token de la página al mandar un mensaje: ${err.detalle}`,
      ).catch((errMarca: unknown) => {
        logger.error(
          { err: errMarca, organizationId: job.organizationId },
          "No se pudo marcar en ERROR la conexión con Facebook",
        );
      });
    }
    throw new ErrorDeEnvio(err, job.channel);
  }
  // WA-1: con el wamid, así los statuses de Meta (entregado, leído) la
  // encuentran igual que a las plantillas de F1.
  await markMessageDelivery(saliente.id, job.organizationId, {
    status: "SENT",
    externalMessageId: wamid,
  });
  // D-15 (docs-privados/auditoria-2026-09-30-corta.md, local): un estado que
  // Meta mandó antes de que el wamid quedara guardado estaba retenido.
  if (wamid) {
    await aplicarEstadosRetenidos(job.organizationId, wamid);
  }
}

// El job guarda el mime y no el tipo de mensaje de WhatsApp: las columnas
// mediaId/mediaType son genéricas (ítem 162). Hoy el webhook solo encola con
// mediaId a los audios y a las imágenes, así que todo lo que no es image/*
// es audio.
function tipoDeAdjunto(mimeType: string): "image" | "audio" {
  return mimeType.trim().toLowerCase().startsWith("image/") ? "image" : "audio";
}

// Ítem 162: baja de Meta el media (audio, o imagen desde el ítem 163) de cada
// entrante pendiente que lo tiene, para pasárselo al turno. TODOS los
// pendientes y no solo el de este job: en una ráfaga, el turno de este job
// responde también los otros (y cierra sus jobs), así que tiene que
// escucharlos (o verlos) a todos.
//
// En memoria y solo por este turno: el media no se guarda en ningún lado. Un
// reintento lo vuelve a bajar por su mediaId, que no vence.
export async function descargarAdjuntos(
  organizationId: string,
  pendientes: EntrantePendiente[],
  deps: Pick<DepsDeEnvio, "accessToken" | "credencialesPropias" | "downloadMedia">,
): Promise<Map<string, LlmContentPart>> {
  const adjuntos = new Map<string, LlmContentPart>();
  for (const pendiente of pendientes) {
    if (pendiente.mediaId === null) {
      continue;
    }
    try {
      // El media es del número de la organización: se baja con su token.
      const accessToken = await tokenDeWhatsappDe(
        organizationId,
        deps.accessToken(),
        deps.credencialesPropias,
      );
      if (!accessToken) {
        throw new Error("Falta WHATSAPP_ACCESS_TOKEN en el entorno");
      }
      const media = await deps.downloadMedia({ mediaId: pendiente.mediaId, accessToken });
      const mimeType = pendiente.mediaType ?? media.mimeType;
      adjuntos.set(pendiente.messageId, {
        type: tipoDeAdjunto(mimeType),
        data: media.data.toString("base64"),
        mimeType,
      });
    } catch (err) {
      throw new ErrorDeDescarga(err);
    }
  }
  return adjuntos;
}

// El turno del modelo sobre un entrante (lo que procesarJob hacía en línea
// hasta B-09). Devuelve el id del saliente ya atado al job en PENDING, o null
// si el agente no contesta porque una persona atiende el hilo.
async function correrElTurno(
  job: JobReclamado,
  texto: string,
  conversacionActual: Conversation,
  agent: Awaited<ReturnType<typeof cargarAgenteYContacto>>["agent"],
  contact: Awaited<ReturnType<typeof cargarAgenteYContacto>>["contact"],
  deps: DepsDeEnvio,
  opcionDelEntrante: { id: string; replyToExternalId: string | null } | null = null,
): Promise<string | null> {
  const { organizationId } = job;
  const entrantesPendientes = await findPendingInboundMessages(
    organizationId,
    conversacionActual.id,
  );
  const pendientes = entrantesPendientes.map((p) => p.messageId);
  const adjuntos = await descargarAdjuntos(organizationId, entrantesPendientes, deps);

  const respuesta = await responderEnLaConversacion(
    { agent, contact, conversation: conversacionActual, texto },
    { entrantesPendientes: pendientes, adjuntos, opcionDelEntrante },
  );

  // La ráfaga: los otros entrantes pendientes que el modelo tuvo en su
  // ventana quedaron respondidos por ESTE turno. Sus jobs se cierran para que
  // no corran un turno cada uno sobre un historial que ya termina en la
  // respuesta.
  const vistos = new Set(respuesta.mensajesVistos);
  const cubiertos = pendientes.filter((id) => id !== job.messageId && vistos.has(id));
  if (cubiertos.length > 0) {
    await markAgentInboundJobsCovered(organizationId, cubiertos);
  }

  if (respuesta.salienteId === null) {
    return null;
  }
  await atarRespuestaAlJob(job, respuesta.salienteId);
  return respuesta.salienteId;
}

// B-09 residual: la respuesta fija a un tipo que el agente no interpreta, como
// un saliente AGENT más (el cliente la recibe del número del negocio, igual
// que las del agente), atada al job en PENDING.
async function registrarRespuestaFija(
  conversacionActual: Conversation,
  job: JobReclamado,
): Promise<string> {
  const saliente = await conLeaseVigente((db) =>
    createMessage(
      {
        organizationId: job.organizationId,
        conversationId: conversacionActual.id,
        direction: "OUTBOUND",
        senderType: "AGENT",
        content: RESPUESTA_TIPO_NO_SOPORTADO,
      },
      db,
    ),
  );
  await updateConversation(conversacionActual.id, job.organizationId, {
    lastMessageAt: saliente.createdAt,
  });
  await atarRespuestaAlJob(job, saliente.id);
  return saliente.id;
}

// El saliente queda atado al job ANTES de mandarlo (ítem 125): si el envío
// falla, el reintento reenvía este mismo mensaje en vez de producir otro.
async function atarRespuestaAlJob(job: JobReclamado, salienteId: string) {
  await prisma.$transaction(async (tx) => {
    await setAgentInboundJobResponse(job, salienteId, tx);
    await markMessageDelivery(salienteId, job.organizationId, { status: "PENDING" }, tx);
  });
}

export async function procesarJob(job: JobReclamado, deps: DepsDeEnvio): Promise<ResultadoDelJob> {
  const { organizationId } = job;

  // DÓNDE SE VA EL TIEMPO de una respuesta (05/10/2026: "el agente tarda más
  // de un minuto por Messenger"). Se mide cada tramo y se loguea al terminar,
  // para que el desglose se lea en los logs de producción sin instrumentar
  // nada más: la espera en la cola (desde que el webhook encoló hasta este
  // reclamo: el sondeo del worker y los carriles ocupados), la espera por el
  // lock de la conversación, el turno (casi todo es el modelo) y el envío.
  const reclamadoEn = Date.now();
  const tiempos = {
    esperaEnColaMs: reclamadoEn - job.createdAt.getTime(),
    esperaDelLockMs: 0,
    turnoMs: 0,
    envioMs: 0,
  };

  // Ítem 172 (reemplaza la guarda transitoria del 171): ver resolverTokenDePagina.
  const pageAccessToken = await resolverTokenDePagina(job, deps);

  const entrante = await findMessageById(job.messageId, organizationId);
  if (!entrante) {
    throw new ErrorPermanenteDelJob("El Message entrante del job ya no existe");
  }
  const conversacion = await findConversationById(entrante.conversationId, organizationId);
  if (!conversacion) {
    throw new ErrorPermanenteDelJob("La conversación del Message entrante ya no existe");
  }

  // Ítem 126: el turno corre con el lock de la conversación tomado, igual que
  // el del canal Web. Dos jobs del mismo contacto —en este proceso o en otra
  // instancia— nunca corren a la vez.
  const clave = {
    agentId: conversacion.agentId,
    contactId: conversacion.contactId,
    channel: conversacion.channel,
    organizationId,
  };
  return conLockDeConversacion(clave, async () => {
    tiempos.esperaDelLockMs = Date.now() - reclamadoEn;
    // Releído BAJO el lock: mientras este worker esperaba, el turno de otro
    // entrante de la ráfaga pudo haber respondido este también y cerrado el
    // job (markAgentInboundJobsCovered), u otro worker pudo haberlo retomado
    // con el lease vencido.
    const vigente = await findAgentInboundJobById(job.id, organizationId);
    if (!vigente || vigente.status !== "PROCESSING" || vigente.attempts !== job.attempts) {
      return "omitido";
    }

    let salienteId = vigente.responseMessageId;
    // R13 (docs/rubros.md §6.4): la respuesta por botón a un recordatorio de
    // turno de una clínica. Se resuelve sin el modelo, con cualquier nivel y
    // con el agente apagado, y su texto fijo sale por el camino de siempre.
    // Una automotora no tiene recordatorios: devuelve null y nada cambia.
    if (
      salienteId === null &&
      job.channel === ConversationChannel.WHATSAPP &&
      entrante.externalMessageId
    ) {
      const respuesta = await resolverRespuestaDelRecordatorio(
        organizationId,
        entrante.externalMessageId,
      );
      if (respuesta) {
        const saliente = await conLeaseVigente((db) =>
          createMessage(
            {
              organizationId,
              conversationId: conversacion.id,
              direction: "OUTBOUND",
              senderType: "AUTOMATION",
              content: respuesta.texto,
            },
            db,
          ),
        );
        await updateConversation(conversacion.id, organizationId, {
          lastMessageAt: saliente.createdAt,
        });
        await atarRespuestaAlJob(job, saliente.id);
        salienteId = saliente.id;
        logger.info(
          { jobId: job.id, organizationId, accion: respuesta.accion },
          "Respuesta al recordatorio de turno resuelta sin el modelo",
        );
      }
    }
    if (salienteId === null) {
      // OPUS-I-01 (docs-privados/auditoria-2026-10-04-OPUS.md, local): el
      // agente se apagó (o perdió el canal) entre el webhook y este turno.
      // Antes el job terminaba FAILED y el mensaje quedaba sin marcar; ahora
      // la conversación pasa a una persona, igual que si hubiera llegado con
      // el agente ya apagado.
      //
      // Con `responder`: si el rubro tiene una regla que contesta igual (la
      // urgencia de una clínica, docs/rubros.md §5.3; el webhook encola por
      // eso aunque el agente no atienda), la respuesta fija vuelve como
      // saliente y se manda por el camino de siempre, abajo. En AUTOMOTORA
      // vuelve null y todo queda como antes.
      const agenteDelJob = await findAgentById(clave.agentId, organizationId);
      if (agenteDelJob && !agenteAtiendeElCanal(agenteDelJob, clave.channel)) {
        const { salienteId: fija } = await derivarEntranteSinAgente({
          organizationId,
          conversationId: conversacion.id,
          responder: true,
        });
        if (fija === null) {
          await markAgentInboundJobDone(job);
          return "respondido";
        }
        await atarRespuestaAlJob(job, fija);
        salienteId = fija;
      }
    }
    if (salienteId === null) {
      const { agent, contact } = await cargarAgenteYContacto(
        organizationId,
        clave.agentId,
        clave.contactId,
        clave.channel,
      );
      // También releída bajo el lock: un turno anterior pudo haberla derivado.
      const conversacionActual =
        (await findConversationById(conversacion.id, organizationId)) ?? conversacion;
      // B-16 (docs-privados/auditoria-2026-09-30-corta.md, local): un vendedor
      // la cerró mientras el job esperaba. No se corre un turno sobre una
      // conversación cerrada; el entrante queda en la bandeja.
      if (conversacionActual.status === "CLOSED") {
        throw new ErrorPermanenteDelJob(MOTIVO_CONVERSACION_CERRADA);
      }
      // B-09 residual (docs-privados/auditoria-2026-09-24-punta-a-punta.md,
      // local): un video, documento, sticker o contacto compartido no pasa
      // por el modelo. El cliente recibe la respuesta fija y las dos cosas
      // quedan en la conversación. Si una persona atiende el hilo, tampoco
      // esto: el agente no habla.
      // PR-6: por Messenger e Instagram, lo mismo con una foto, un audio o un
      // sticker sin texto (todavía no se le pasan al agente).
      const conRespuestaFija =
        (job.channel === ConversationChannel.WHATSAPP && esEntranteNoSoportado(entrante.content)) ||
        (esCanalDeMeta(job.channel) && esAdjuntoDeMeta(entrante.content));
      if (conRespuestaFija) {
        if (await humanoAtiendeLaConversacion(conversacionActual)) {
          await markAgentInboundJobDone(job);
          return "respondido";
        }
        salienteId = await registrarRespuestaFija(conversacionActual, job);
      } else {
        const inicioDelTurno = Date.now();
        salienteId = await correrElTurno(
          job,
          entrante.content,
          conversacionActual,
          agent,
          contact,
          deps,
          entrante.optionId
            ? { id: entrante.optionId, replyToExternalId: entrante.replyToExternalId }
            : null,
        );
        tiempos.turnoMs = Date.now() - inicioDelTurno;
        if (salienteId === null) {
          // El agente no contesta: una persona ya escribió en el hilo (ítem
          // 83), antes del turno o mientras el modelo pensaba (la carrera, ver
          // responderEnLaConversacion), o el nivel de IA no contesta sin
          // derivar. El entrante quedó registrado. No hay nada que mandar.
          // Desde el 2026-12-03 una derivación por una regla del rubro ya no
          // calla al agente (docs/rubros.md §5.3).
          await markAgentInboundJobDone(job);
          logger.info(
            { jobId: job.id, channel: job.channel, ...tiempos },
            "Turno del agente sin respuesta: una persona atiende el hilo o el nivel de IA no contesta",
          );
          return "respondido";
        }
      }
    }

    const saliente = await findMessageById(salienteId, organizationId);
    if (!saliente) {
      throw new ErrorPermanenteDelJob("El Message de la respuesta ya no existe");
    }
    if (saliente.deliveryStatus !== "SENT") {
      // I-03 (docs-privados/auditoria-2026-09-24-punta-a-punta.md, local): un
      // reintento de envío que llega DESPUÉS de que un vendedor tomó el hilo
      // desde el CRM no manda la respuesta vieja del agente encima de la suya.
      // Queda en la bandeja con su FAILED/PENDING, como registro de lo que el
      // agente iba a decir.
      const conversacionAlEnviar = await findConversationById(conversacion.id, organizationId);
      if (
        saliente.senderType === "AGENT" &&
        conversacionAlEnviar &&
        (await humanoAtiendeLaConversacion(conversacionAlEnviar))
      ) {
        await markAgentInboundJobDone(job);
        return "respondido";
      }
      const inicioDelEnvio = Date.now();
      // R16 (docs/rubros.md §8.1): el aviso de privacidad de una clínica sale
      // antes de la respuesta, también en un reintento (queda sin enviar hasta
      // que sale). Una automotora no tiene avisos: la lista viene vacía.
      for (const aviso of await avisosDePrivacidadSinEnviar(organizationId, conversacion.id)) {
        await enviarRespuesta(aviso, job, pageAccessToken, deps);
      }
      await enviarRespuesta(saliente, job, pageAccessToken, deps);
      tiempos.envioMs = Date.now() - inicioDelEnvio;
    }

    await markAgentInboundJobDone(job);
    logger.info(
      {
        jobId: job.id,
        channel: job.channel,
        organizationId,
        conversationId: conversacion.id,
        ...tiempos,
        totalMs: Date.now() - job.createdAt.getTime(),
      },
      "Turno del agente respondido: desglose de tiempos",
    );
    return "respondido";
  });
}

export interface ResumenDrenado {
  respondidos: number;
  omitidos: number;
  // Fallaron con un error transitorio y quedaron en PENDING con su próximo
  // intento programado por backoff.
  pospuestos: number;
  // Pasaron a FAILED: error permanente o reintentos agotados. Es lo único de
  // esta cola que nadie va a reintentar solo.
  fallidos: number;
}

export interface OpcionesDrenado {
  limite?: number;
  // Acota el drenado a una organización (o a varias). Producción no lo usa;
  // los tests de integración sí, para no depender de que el resto de la tabla
  // esté vacía.
  organizationId?: string | string[];
  deps?: DepsDeEnvio;
  leaseMs?: number;
  // Cuántos jobs corren a la vez. Producción: AGENT_INBOUND_WORKER_CONCURRENCY
  // o el cupo de turnos del proceso.
  concurrencia?: number;
  // Consultado antes de cada reclamo: el stop del worker lo pone en false para
  // que la pasada en curso no tome jobs nuevos. A diferencia de la ingesta, acá
  // un job puede tardar minutos, y esperar el lote entero haría que el apagado
  // siempre agote SHUTDOWN_TIMEOUT_MS.
  debeSeguir?: () => boolean;
}

// AGE-13 (docs-privados/auditoria-2026-10-21/informe.md, local): un turno en
// FAILED dejaba al cliente sin respuesta y la conversación "atendida por el
// agente": nadie lee los jobs FAILED, así que ningún vendedor se enteraba.
// Ahora la conversación pasa a una persona, con su tarea, por el mismo camino
// que cuando el agente está apagado (derivarEntranteSinAgente, idempotente):
//   - sin `responder`: no se manda nada al cliente, el envío puede ser
//     justamente lo que falló;
//   - sin brief (MOTIVO_FALLO_TECNICO está en MOTIVOS_SIN_BRIEF): el modelo
//     puede ser lo que falló;
//   - solo una conversación ACTIVE: una cerrada (el FAILED de
//     MOTIVO_CONVERSACION_CERRADA) o que ya atiende una persona no se toca.
// Best-effort: si también esto falla (la base caída), queda el log y el job
// en FAILED, como antes.
async function derivarTurnoFallido(job: JobReclamado): Promise<void> {
  try {
    const entrante = await findMessageById(job.messageId, job.organizationId);
    if (!entrante) return;
    await derivarEntranteSinAgente({
      organizationId: job.organizationId,
      conversationId: entrante.conversationId,
      motivo: MOTIVO_FALLO_TECNICO,
    });
  } catch (err) {
    logger.error(
      { err, jobId: job.id, organizationId: job.organizationId },
      "No se pudo derivar la conversación de un turno en FAILED: requiere revisión manual",
    );
  }
}

async function registrarFallo(job: JobReclamado, err: unknown, resumen: ResumenDrenado) {
  const lastError = describirError(err);
  const resolucion = resolverFalloDelJob(job.attempts, clasificarFallo(err), new Date(), {
    maxIntentos: env.AGENT_INBOUND_MAX_ATTEMPTS,
    backoff: {
      baseMs: env.AGENT_INBOUND_BACKOFF_BASE_MS,
      topeMs: env.AGENT_INBOUND_BACKOFF_MAX_MS,
    },
  });

  try {
    if (resolucion.estado === "FAILED") {
      const marcado = await markAgentInboundJobFailed(job, lastError);
      resumen.fallidos++;
      logger.error(
        {
          err,
          jobId: job.id,
          channel: job.channel,
          messageId: job.messageId,
          attempts: job.attempts,
        },
        "Turno del agente en FAILED: el cliente no recibió respuesta; se deriva a una persona",
      );
      // count 0: el lease se perdió y otro proceso tiene el job; ese decide.
      if (marcado.count > 0) {
        await derivarTurnoFallido(job);
      }
      return;
    }
    await rescheduleAgentInboundJob(job, { nextAttemptAt: resolucion.nextAttemptAt, lastError });
    resumen.pospuestos++;
    logger.warn(
      {
        err,
        jobId: job.id,
        channel: job.channel,
        attempts: job.attempts,
        nextAttemptAt: resolucion.nextAttemptAt,
      },
      "Turno del agente fallido: queda en PENDING para reintentar con backoff",
    );
  } catch (errContable) {
    // La base es justamente lo que falló: el job queda en PROCESSING y el
    // lease vencido lo devuelve a la cola, con el intento ya contado.
    logger.error(
      { err: errContable, jobId: job.id },
      "No se pudo registrar el fallo del turno del agente; se retoma cuando venza el lease",
    );
  }
}

// Cada cuánto vuelve a mirar la cola un carril libre mientras otro trabaja.
const ESPERA_DEL_CARRIL_LIBRE_MS = 250;

export async function drenarTurnosPendientes(
  opciones: OpcionesDrenado = {},
): Promise<ResumenDrenado> {
  const limite = opciones.limite ?? env.AGENT_INBOUND_WORKER_BATCH_SIZE;
  const deps = opciones.deps ?? depsDeEnvioReales;
  const leaseMs = opciones.leaseMs ?? env.AGENT_INBOUND_LEASE_MS;
  const resumen: ResumenDrenado = { respondidos: 0, omitidos: 0, pospuestos: 0, fallidos: 0 };
  // Mismo rol que en la ingesta: que la pasada no vuelva a elegir el job que
  // acaba de fallar si el backoff configurado fuera muy corto.
  const pospuestos: string[] = [];

  // -------------------------------------------------------------------------
  // CARRILES (FABLE-G-03 de docs-privados/auditoria-2026-10-05-FABLE.md,
  // local). Antes la pasada tomaba un job, corría su turno entero —hasta
  // minuto y medio— y recién después miraba el siguiente: un turno lento de
  // una organización frenaba los mensajes de todas. Ahora corren hasta
  // `concurrencia` jobs a la vez, y una organización nunca ocupa todos los
  // carriles: mientras tiene su tope en curso, el reclamo saltea sus jobs y
  // toma los de otra. Con un solo carril todo queda como antes.
  //
  // El orden dentro de una conversación no cambia: lo da el lock por
  // conversación, no esta pasada.
  // -------------------------------------------------------------------------
  const concurrencia = Math.max(
    1,
    opciones.concurrencia ??
      env.AGENT_INBOUND_WORKER_CONCURRENCY ??
      env.AGENT_TURN_MAX_CONCURRENT ??
      cupoDeTurnosPorDefecto(env.DATABASE_URL),
  );
  const topePorOrganizacion = maximoPorGrupoPorDefecto(concurrencia);
  const enCursoPorOrganizacion = new Map<string, number>();
  let reclamados = 0;
  let cortar = false;
  // Los reclamos van de a uno: elegir qué organizaciones saltear y anotar la
  // del job reclamado tiene que ser un solo paso, o dos carriles tomarían a la
  // vez dos jobs de una organización que ya estaba en su tope.
  let turnoDeReclamo: Promise<unknown> = Promise.resolve();
  // El último reclamo volvió vacío sin ningún turno tomado: la cola está vacía
  // de verdad, y los demás carriles no vuelven a preguntar. En reposo, la
  // pasada es UNA consulta y no una por carril (ancho de banda, 2026-10-30).
  // Con un turno tomado, un reclamo vacío no prueba nada: pudo saltear la
  // organización que está en su tope, o el mensaje siguiente puede llegar
  // mientras ese turno corre. Se mira el mapa y no `enCurso` porque el mapa se
  // anota acá mismo, en el reclamo, y `enCurso` recién cuando el carril
  // retoma.
  let colaVacia = false;

  const reclamar = (): Promise<JobReclamado | null> => {
    const intento = turnoDeReclamo.then(async () => {
      if (cortar || reclamados >= limite || (opciones.debeSeguir && !opciones.debeSeguir())) {
        return null;
      }
      if (colaVacia && enCursoPorOrganizacion.size === 0) {
        return null;
      }
      const alTope = [...enCursoPorOrganizacion]
        .filter(([, n]) => n >= topePorOrganizacion)
        .map(([organizationId]) => organizationId);
      let job: JobReclamado | null;
      try {
        job = await claimNextAgentInboundJob(leaseMs, {
          organizationId: opciones.organizationId,
          excluir: pospuestos,
          excluirOrganizaciones: alTope,
        });
      } catch (err) {
        // No se llegó a reclamar nada (la base no responde): se corta la
        // pasada y se reintenta en el próximo tick.
        if (!anotarSiLaBaseNoResponde(err)) {
          logger.error({ err }, "No se pudo reclamar un turno del agente de la cola");
        }
        cortar = true;
        return null;
      }
      colaVacia = job === null && enCursoPorOrganizacion.size === 0;
      if (job) {
        reclamados++;
        enCursoPorOrganizacion.set(
          job.organizationId,
          (enCursoPorOrganizacion.get(job.organizationId) ?? 0) + 1,
        );
      }
      return job;
    });
    turnoDeReclamo = intento.catch(() => undefined);
    return intento;
  };

  const liberar = (organizationId: string) => {
    const quedan = (enCursoPorOrganizacion.get(organizationId) ?? 1) - 1;
    if (quedan <= 0) {
      enCursoPorOrganizacion.delete(organizationId);
    } else {
      enCursoPorOrganizacion.set(organizationId, quedan);
    }
  };

  // Jobs corriendo ahora mismo, entre todos los carriles.
  let enCurso = 0;

  const carril = async () => {
    for (;;) {
      const job = await reclamar();
      if (!job) {
        // Nada para tomar AHORA. Si otro carril sigue con un turno, este no se
        // va: mientras ese turno corre puede llegar el mensaje de otra
        // organización, y es justo lo que este carril tiene que atender. Se
        // vuelve a mirar en un rato. Cuando nadie tiene nada, la pasada termina.
        const puedeHaberMas =
          enCurso > 0 &&
          !cortar &&
          reclamados < limite &&
          (!opciones.debeSeguir || opciones.debeSeguir());
        if (!puedeHaberMas) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, ESPERA_DEL_CARRIL_LIBRE_MS));
        continue;
      }
      enCurso++;
      try {
        // Un job que volvió por lease vencido una y otra vez: el proceso muere
        // cada vez que lo toma (o se cuelga más que el lease). attempts subió
        // en cada reclamo, así que esto corta el ciclo sin haber pasado por
        // ningún catch.
        if (job.attempts > env.AGENT_INBOUND_MAX_ATTEMPTS) {
          const marcado = await markAgentInboundJobFailed(
            job,
            `Agotó sus ${String(env.AGENT_INBOUND_MAX_ATTEMPTS)} intentos sin terminar (el proceso que lo tomaba no llegó a cerrarlo)`,
          ).catch((err: unknown) => {
            logger.error({ err, jobId: job.id }, "No se pudo marcar FAILED un turno del agente");
            return null;
          });
          resumen.fallidos++;
          // AGE-13: el mismo cliente sin respuesta que en registrarFallo.
          if (marcado && marcado.count > 0) {
            await derivarTurnoFallido(job);
          }
          continue;
        }

        const latido = setInterval(
          () => {
            renewAgentInboundJobLease(job, leaseMs).catch((err: unknown) => {
              logger.warn({ err, jobId: job.id }, "No se pudo renovar el lease del turno");
            });
          },
          Math.max(1000, Math.floor(leaseMs / 4)),
        );
        // El latido no puede ser lo que mantiene vivo al proceso.
        latido.unref();

        try {
          const resultado = await procesarJob(job, deps);
          if (resultado === "omitido") {
            resumen.omitidos++;
          } else {
            resumen.respondidos++;
          }
        } catch (err) {
          await registrarFallo(job, err, resumen);
          pospuestos.push(job.id);
        } finally {
          clearInterval(latido);
        }
      } finally {
        enCurso--;
        liberar(job.organizationId);
      }
    }
  };

  await Promise.all(Array.from({ length: concurrencia }, () => carril()));

  return resumen;
}

// SOLO PARA TESTS, mismo contrato que OpcionesDelWorker de la ingesta (M-12):
// una cadencia corta y una pasada controlada por el test.
export interface OpcionesDelWorker {
  pollMs?: number;
  drenar?: (debeSeguir: () => boolean) => Promise<ResumenDrenado>;
}

export function iniciarWorkerDeTurnosDeAgente(
  opciones: OpcionesDelWorker = {},
): () => Promise<void> {
  if (!env.AGENT_INBOUND_WORKER_ENABLED) {
    logger.info(
      "Worker de turnos del agente deshabilitado por AGENT_INBOUND_WORKER_ENABLED: los mensajes quedan en la cola",
    );
    return () => Promise.resolve();
  }

  const pollMs = opciones.pollMs ?? env.AGENT_INBOUND_WORKER_POLL_MS;
  const drenar =
    opciones.drenar ?? ((debeSeguir: () => boolean) => drenarTurnosPendientes({ debeSeguir }));

  let detenido = false;
  let tickEnCurso: Promise<void> | undefined;

  const tick = async () => {
    if (detenido) {
      return;
    }

    let huboTrabajo = false;
    tickEnCurso = (async () => {
      try {
        if (laBaseEstaCaida()) return;
        const resumen = await drenar(() => !detenido);
        huboTrabajo =
          resumen.respondidos + resumen.omitidos + resumen.pospuestos + resumen.fallidos > 0;
        if (huboTrabajo) {
          logger.info(resumen, "Drenado de turnos del agente");
        }
        if (resumen.fallidos > 0) {
          // Con nombre propio y en warn, igual que los DEAD_LETTER de las
          // otras colas: un FAILED acá es un cliente sin respuesta.
          logger.warn(
            { fallidos: resumen.fallidos },
            "Turnos del agente en FAILED: clientes sin respuesta que requieren revisión manual",
          );
        }
      } catch (err) {
        // Red de seguridad del bucle, mismo motivo que en la ingesta: si el
        // bucle muere, la cola deja de drenarse en silencio.
        if (!anotarSiLaBaseNoResponde(err)) {
          logger.error({ err }, "Fallo inesperado en el drenado de turnos del agente");
        }
      }
    })();

    await tickEnCurso;

    if (!detenido) reloj.programar(huboTrabajo);
  };

  logger.info(
    { pollMs, batchSize: env.AGENT_INBOUND_WORKER_BATCH_SIZE },
    "Worker de turnos del agente iniciado",
  );

  // Sin trabajo, espera cada vez más, hasta 30 s; quien encola lo despierta
  // (workers/temporizadorDeSondeo.ts).
  const reloj = crearTemporizadorDeSondeo({
    cola: "agente",
    minimoMs: pollMs,
    maximoMs: 30_000,
    pasada: () => void tick(),
  });
  reloj.arrancar(pollMs);

  return async () => {
    detenido = true;
    reloj.detener();
    // Espera al job en curso (el lote ya no toma nuevos: debeSeguir). Si el
    // turno tarda más que SHUTDOWN_TIMEOUT_MS, el shutdown sale igual y el job
    // queda en PROCESSING; sin latido, su lease vence y lo retoma el próximo
    // proceso. Ese es justamente el caso que esta cola vino a cubrir.
    await tickEnCurso;
  };
}
