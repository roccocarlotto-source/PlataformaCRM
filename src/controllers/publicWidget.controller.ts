import { ConversationChannel } from "@prisma/client";
import type { Response } from "express";
import { z } from "zod";
import { errorAgenteSinCanal, runAgentTurn } from "../services/agentOrchestration.service";
import { leerHiloDelWidget } from "../services/publicWidgetThread.service";
import { resolveWidgetContact } from "../services/widgetContact.service";
import type { WidgetRequest } from "../types/widgetAuth";
import { asyncHandler } from "../utils/asyncHandler";
import { parseOrThrow } from "../utils/validation";

// ---------------------------------------------------------------------------
// POST /api/public/agents/:agentId/web/messages — el canal Web (paso 5b).
//
// Tipado sobre WidgetRequest, no AuthenticatedRequest: acá no hay usuario.
// Todo lo que identifica al llamador sale de req.widgetAuth, que
// authenticateEmbedToken ya resolvió contra la base; el :agentId de la URL
// se valida por forma pero la organización y el agente reales son los del
// token (el middleware ya exigió que coincidan).
// ---------------------------------------------------------------------------

const widgetAgentIdParamSchema = z.string().guid("agentId inválido");

// El id de sesión que el navegador genera y guarda. Se acepta tal cual
// (hasta 200 caracteres): es un identificador opaco, no se interpreta.
const sessionIdSchema = z.string().trim().min(1, "sessionId es requerido").max(200);

const widgetMessageSchema = z.object({
  sessionId: sessionIdSchema,
  message: z
    .string()
    .trim()
    .min(1, "message es requerido")
    .max(4000, "message no puede superar los 4000 caracteres"),
});

export const sendWidgetMessageHandler = asyncHandler<WidgetRequest>(async (req, res: Response) => {
  parseOrThrow(widgetAgentIdParamSchema, req.params.agentId);
  const input = parseOrThrow(widgetMessageSchema, req.body);

  // Un agente sin el canal Web no atiende el widget: se rechaza ANTES de
  // crear el contacto y la conversación del visitante, que si no quedaban
  // colgados sin servir para nada. Con código propio (AGENTE_SIN_CANAL), el
  // mismo que el turno del agente por si el canal se saca justo en el medio.
  if (!req.widgetAuth.agentHasWebChannel) {
    throw errorAgenteSinCanal(ConversationChannel.WEB);
  }

  const contactId = await resolveWidgetContact(
    req.widgetAuth.organizationId,
    req.widgetAuth.agentId,
    req.widgetAuth.branchId,
    ConversationChannel.WEB,
    input.sessionId,
    req.widgetAuth.embedTokenId,
  );

  // Un AppError de runAgentTurn (agente que no opera en WEB, etc.) se
  // propaga tal cual: errorHandler ya lo traduce.
  const resultado = await runAgentTurn({
    organizationId: req.widgetAuth.organizationId,
    agentId: req.widgetAuth.agentId,
    contactId,
    channel: ConversationChannel.WEB,
    texto: input.message,
    externalThreadId: input.sessionId,
  });

  // PROYECCIÓN MÍNIMA, no el ResultadoDelTurno completo del endpoint ADMIN de
  // prueba (punto 6 de la nota de 5b): un visitante anónimo no ve toolCalls
  // ni el estado interno de la conversación. `respuesta` puede ser null si
  // una persona de la organización ya escribió en el hilo y el agente se
  // calla (ítem 83; antes el corte era el status derivado).
  res.status(200).json({
    conversationId: resultado.conversationId,
    respuesta: resultado.respuesta,
    // R16 (docs/rubros.md §8.1): el aviso de privacidad de una clínica, la
    // primera vez. El widget lo pinta como primer mensaje de esta respuesta.
    // Sin aviso la clave no está: la respuesta de siempre.
    ...(resultado.avisoDePrivacidad ? { avisoDePrivacidad: resultado.avisoDePrivacidad } : {}),
  });
});

// ---------------------------------------------------------------------------
// POST /api/public/agents/:agentId/web/thread — el hilo de la sesión del
// visitante: el historial al abrir el widget, y después el polling que trae lo
// que escribió una persona del equipo (publicWidgetThread.service.ts). POST y
// no GET a propósito: el sessionId es lo que identifica la conversación del
// visitante, y en una query string terminaría en los logs de acceso.
// ---------------------------------------------------------------------------

const widgetThreadSchema = z.object({
  sessionId: sessionIdSchema,
  // El cursor que devolvió la consulta anterior; ausente = el historial.
  since: z.string().datetime({ offset: true, message: "since inválido" }).optional(),
});

export const widgetThreadHandler = asyncHandler<WidgetRequest>(async (req, res: Response) => {
  parseOrThrow(widgetAgentIdParamSchema, req.params.agentId);
  const input = parseOrThrow(widgetThreadSchema, req.body);
  const hilo = await leerHiloDelWidget(
    req.widgetAuth,
    input.sessionId,
    input.since ? new Date(input.since) : null,
  );
  res.status(200).json(hilo);
});
