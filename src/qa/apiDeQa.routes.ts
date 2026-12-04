import express, { Router, type NextFunction, type Request, type Response } from "express";
import { env } from "../config/env";
import { logger } from "../lib/logger";
import { clasificarErrorDeBodyParser } from "../middlewares/bodyParserError";
import { createQaRateLimiter } from "../middlewares/rateLimit";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import { crearAutenticacionDeQa } from "./autenticacion";
import {
  completarTurno,
  conversacionesDelTelefono,
  inyectarEntrante,
  resultadosDeLaConversacion,
  usoDeHoy,
} from "./apiDeQa.service";

// ---------------------------------------------------------------------------
// /api/qa: la API de QA del monitoreo sintético (docs/monitoreo-sintetico.md
// §4.5). La llama el simulador, un servidor: CORS no interviene.
//
// La cadena de cada ruta, en este orden:
//   1. APAGADA: sin QA_API_HABILITADA=true el router queda vacío y el pedido
//      termina en el 404 de cualquier ruta inexistente, con o sin secreto.
//   2. El secreto (401). No toca la base ni lee el cuerpo.
//   3. El cupo propio (429). Después del secreto: un pedido sin el secreto
//      correcto no gasta cupo.
//   4. El cuerpo (solo el POST de la inyección) y el servicio, que controla
//      que la organización sea de QA antes de leer o escribir nada más.
// ---------------------------------------------------------------------------

// Un entrante de WhatsApp pesa poco; el tope es holgado igual.
export const QA_MAX_BODY_BYTES = 16 * 1024;

const parser = express.json({ limit: QA_MAX_BODY_BYTES, type: "application/json" });

function qaJsonParser(req: Request, res: Response, next: NextFunction): void {
  parser(req, res, (err: unknown) => {
    if (!err) {
      next();
      return;
    }
    switch (clasificarErrorDeBodyParser(err)) {
      case "demasiado_grande":
        next(new AppError(`El cuerpo supera el máximo de ${QA_MAX_BODY_BYTES} bytes`, 413));
        return;
      case "cuerpo_invalido":
        next(new AppError("El cuerpo del request no es JSON válido", 400));
        return;
      case "codificacion_no_soportada":
        next(new AppError("Codificación de cuerpo no soportada", 415));
        return;
      default:
        next(err);
    }
  });
}

// Lo que hace cada ruta. Los unitarios lo reemplazan para probar la cadena
// (apagada, secreto, cupo) sin base y viendo que no se llamó.
export interface ServicioDeQa {
  inyectarEntrante: typeof inyectarEntrante;
  conversacionesDelTelefono: typeof conversacionesDelTelefono;
  resultadosDeLaConversacion: typeof resultadosDeLaConversacion;
  completarTurno: typeof completarTurno;
  usoDeHoy: () => ReturnType<typeof usoDeHoy>;
}

const servicioReal: ServicioDeQa = {
  inyectarEntrante,
  conversacionesDelTelefono,
  resultadosDeLaConversacion,
  completarTurno,
  usoDeHoy: () => usoDeHoy(),
};

export interface ConfiguracionDeQa {
  habilitada: boolean;
  secretoHash: string | undefined;
  maxPorMinuto?: number;
}

export function crearRouterDeQa(
  config: ConfiguracionDeQa = {
    habilitada: env.QA_API_HABILITADA,
    secretoHash: env.QA_API_SECRETO_HASH,
  },
  servicio: ServicioDeQa = servicioReal,
): Router {
  const router = Router();
  if (!config.habilitada) {
    return router;
  }
  if (!config.secretoHash) {
    logger.error(
      "QA_API_HABILITADA=true sin QA_API_SECRETO_HASH: la API de QA contesta 401 a todo",
    );
  }
  router.use(
    crearAutenticacionDeQa(config.secretoHash),
    createQaRateLimiter(
      config.maxPorMinuto === undefined ? undefined : { max: config.maxPorMinuto },
    ),
  );

  router.post(
    "/agentes/:agentId/whatsapp",
    qaJsonParser,
    asyncHandler(async (req, res) => {
      res.status(200).json(await servicio.inyectarEntrante(req.params.agentId, req.body));
    }),
  );
  router.get(
    "/agentes/:agentId/conversaciones",
    asyncHandler(async (req, res) => {
      res
        .status(200)
        .json(await servicio.conversacionesDelTelefono(req.params.agentId, req.query.telefono));
    }),
  );
  router.get(
    "/conversaciones/:conversationId",
    asyncHandler(async (req, res) => {
      res.status(200).json(await servicio.resultadosDeLaConversacion(req.params.conversationId));
    }),
  );
  router.post(
    "/turnos/:bookingId/completar",
    asyncHandler(async (req, res) => {
      res.status(200).json(await servicio.completarTurno(req.params.bookingId));
    }),
  );
  router.get(
    "/uso/hoy",
    asyncHandler(async (_req, res) => {
      res.status(200).json(await servicio.usoDeHoy());
    }),
  );
  return router;
}
