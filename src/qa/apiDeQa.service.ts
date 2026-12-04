import type { Booking, Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { findOldestActiveAdmin } from "../repositories/user.repository";
import type { ActorConSedes } from "../services/permisos";
import {
  leerContactoDelPayload,
  leerMensaje,
  procesarMensajeDelAgente,
  type ResultadoDelMensaje,
} from "../services/whatsappWebhook.service";
import { PREFIJO_DE_CUENTA_DE_QA } from "../services/whatsappGraph.service";
import { AppError } from "../utils/AppError";
import { estricto, mensajesDeTipo } from "../utils/erroresDeZod";
import { parseOrThrow } from "../utils/validation";

// ---------------------------------------------------------------------------
// La API de QA del monitoreo sintético (docs/monitoreo-sintetico.md §2.3, §4.5
// y §5.3): inyectar entrantes de WhatsApp, leer los resultados de una
// conversación y la única acción del personal (marcar un turno como atendido).
//
// SOLO ORGANIZACIONES DE QA. La organización nunca viene en el pedido: sale
// del agente, la conversación o el turno, y la condición de QA (is_qa Y
// is_demo, organización no borrada) va EN LA MISMA CONSULTA que lo busca. Así
// no se lee nada más de una organización que no es de QA, y un id de otra
// organización da exactamente el mismo 404 que un id que no existe. Un id mal
// formado, también: el mismo 404, sin tocar la base.
// ---------------------------------------------------------------------------

export const MENSAJE_NO_ENCONTRADO = "No encontrado";

function noEncontrado(): AppError {
  return new AppError(MENSAJE_NO_ENCONTRADO, 404);
}

const DE_QA = { isQa: true, isDemo: true, deletedAt: null } as const;

const idSchema = z.string().guid();

function idValido(id: string): string {
  if (!idSchema.safeParse(id).success) throw noEncontrado();
  return id;
}

// Lo que el worker usa como phoneNumberId al contestar (channelAccountId del
// job). El agente de QA no tiene número —una organización demo no puede
// tenerlo—, y no hace falta: es demo, así que la respuesta sale simulada
// (modoDemo.service.ts) y el phoneNumberId no llega a ningún lado. Es un
// marcador y no un número inventado a propósito: si algún día una respuesta
// saliera de verdad, Meta la rechazaría por un id que no existe en vez de
// mandarla desde el número de otro. Entra en la columna (VarChar 40).

export function cuentaDeQa(agentId: string): string {
  return `${PREFIJO_DE_CUENTA_DE_QA}${agentId}`;
}

// ---------------------------------------------------------------------------
// POST /agentes/:agentId/whatsapp
// ---------------------------------------------------------------------------

// El mensaje, como lo manda Meta dentro de value.messages[] (texto, botón de
// plantilla con su payload y context.id, respuesta a una opción, etc.), y
// opcionalmente su entrada de value.contacts[] (el nombre del perfil). Se leen
// con LOS MISMOS lectores que el webhook.
const cuerpoDeLaInyeccionSchema = z
  .object({
    mensaje: z.unknown(),
    contacto: z.unknown().optional(),
  })
  .apply(estricto("campo no permitido en la inyección"));

export async function inyectarEntrante(
  agentId: string,
  cuerpo: unknown,
): Promise<{ resultado: ResultadoDelMensaje }> {
  // El cuerpo primero: validarlo no toca la base ni depende del id, así que
  // contesta igual para cualquier agente.
  const { mensaje: crudo, contacto } = parseOrThrow(cuerpoDeLaInyeccionSchema, cuerpo ?? {});
  const mensaje = leerMensaje(crudo);
  if (!mensaje) {
    throw new AppError(
      "El mensaje no tiene la forma de un entrante de WhatsApp que se procese",
      400,
    );
  }
  // Sin audio ni imagen: el worker bajaría el media de Meta por su id, y la API
  // de QA no habla con Meta nunca (§2.3: texto, botón de plantilla u opción).
  if (mensaje.media) {
    throw new AppError("La API de QA no inyecta audios ni imágenes", 400);
  }
  const perfil = contacto === undefined ? null : leerContactoDelPayload(contacto);
  const esDelRemitente =
    perfil !== null &&
    ((perfil.waId !== undefined && perfil.waId === mensaje.waId) ||
      (perfil.bsuid !== undefined && perfil.bsuid === (mensaje.bsuid ?? mensaje.waId)));

  const agente = await prisma.agent.findFirst({
    where: { id: idValido(agentId), deletedAt: null, organization: DE_QA },
    select: { id: true, organizationId: true, branchId: true, isActive: true, channels: true },
  });
  if (!agente) throw noEncontrado();

  // Igual que procesarWebhookDeWhatsapp arma el entrante, desde acá el camino
  // es el mismo del webhook.
  const resultado = await procesarMensajeDelAgente(agente, cuentaDeQa(agente.id), {
    wamid: mensaje.wamid,
    waId: mensaje.waId,
    ...(mensaje.bsuid ? { bsuid: mensaje.bsuid } : {}),
    ...(esDelRemitente && perfil.usuario ? { usuario: perfil.usuario } : {}),
    profileName: esDelRemitente ? perfil.nombre : undefined,
    texto: mensaje.texto,
    media: mensaje.media,
    ...(mensaje.boton ? { boton: mensaje.boton } : {}),
    ...(mensaje.opcion ? { opcion: mensaje.opcion } : {}),
  });
  return { resultado };
}

// ---------------------------------------------------------------------------
// GET /agentes/:agentId/conversaciones?telefono=
// ---------------------------------------------------------------------------

// El remitente tal como viene en `from` (el wa_id), que es el id del hilo.
const telefonoSchema = z
  .string(
    mensajesDeTipo({
      requerido: "telefono es obligatorio",
      tipo: "telefono tiene que ser un solo texto",
    }),
  )
  .trim()
  .min(1, "telefono es obligatorio")
  .max(64, "telefono no puede superar los 64 caracteres");

export async function conversacionesDelTelefono(agentId: string, telefono: unknown) {
  const hilo = parseOrThrow(telefonoSchema, telefono);
  const agente = await prisma.agent.findFirst({
    where: { id: idValido(agentId), deletedAt: null, organization: DE_QA },
    select: { id: true, organizationId: true },
  });
  if (!agente) throw noEncontrado();
  const conversaciones = await prisma.conversation.findMany({
    where: {
      organizationId: agente.organizationId,
      agentId: agente.id,
      channel: "WHATSAPP",
      externalThreadId: hilo,
    },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: {
      id: true,
      contactId: true,
      channel: true,
      status: true,
      createdAt: true,
      lastMessageAt: true,
      transferredToHumanAt: true,
    },
  });
  return { conversaciones };
}

// ---------------------------------------------------------------------------
// GET /conversaciones/:conversationId — solo lectura
// ---------------------------------------------------------------------------

const MAXIMO_DE_MENSAJES = 500;

export async function resultadosDeLaConversacion(conversationId: string) {
  const conversacion = await prisma.conversation.findFirst({
    where: { id: idValido(conversationId), organization: DE_QA },
    select: {
      id: true,
      organizationId: true,
      agentId: true,
      contactId: true,
      channel: true,
      status: true,
      externalThreadId: true,
      createdAt: true,
      lastMessageAt: true,
      transferredToHumanAt: true,
    },
  });
  if (!conversacion) throw noEncontrado();
  const { organizationId, contactId } = conversacion;

  const [mensajes, turnos, enviosDeTurnos, uso] = await Promise.all([
    // Los mensajes con su auditoría: toolCalls trae las tools del turno y las
    // marcas de las guardas que lo cortaron (la regla del rubro, por ejemplo).
    // Los salientes traen su id externo: `demo:…` si salió simulado.
    prisma.message.findMany({
      where: { organizationId, conversationId: conversacion.id },
      orderBy: { createdAt: "asc" },
      take: MAXIMO_DE_MENSAJES,
      select: {
        id: true,
        direction: true,
        senderType: true,
        content: true,
        toolCalls: true,
        externalMessageId: true,
        optionId: true,
        replyToExternalId: true,
        options: true,
        deliveryStatus: true,
        deliveryError: true,
        noticeType: true,
        createdAt: true,
      },
    }),
    // Los turnos del contacto (de cualquier conversación: un flujo de varios
    // días los retoma desde acá, §5.3).
    prisma.booking.findMany({
      where: { organizationId, contactId },
      orderBy: { startsAt: "asc" },
      select: {
        id: true,
        branchId: true,
        serviceTypeId: true,
        resourceId: true,
        startsAt: true,
        endsAt: true,
        status: true,
        completedAt: true,
        completedBy: true,
        patientConfirmedAt: true,
        createdAt: true,
      },
    }),
    // Los envíos de la agenda al contacto (recordatorio, QR de reseña,
    // control), con su id externo.
    prisma.bookingMessage.findMany({
      where: { organizationId, contactId },
      orderBy: { scheduledFor: "asc" },
      select: {
        id: true,
        bookingId: true,
        kind: true,
        status: true,
        scheduledFor: true,
        sentAt: true,
        externalMessageId: true,
        lastError: true,
        response: true,
        respondedAt: true,
      },
    }),
    // Lo que gastó el modelo en esta conversación: el simulador lo suma a su
    // tope de gasto (§6).
    resumenDeUso({ organizationId, conversationId: conversacion.id }),
  ]);

  return {
    conversacion: {
      id: conversacion.id,
      agentId: conversacion.agentId,
      contactId,
      channel: conversacion.channel,
      status: conversacion.status,
      externalThreadId: conversacion.externalThreadId,
      createdAt: conversacion.createdAt,
      lastMessageAt: conversacion.lastMessageAt,
      transferredToHumanAt: conversacion.transferredToHumanAt,
    },
    mensajes,
    turnos,
    enviosDeTurnos,
    uso,
  };
}

// ---------------------------------------------------------------------------
// GET /uso/hoy — el gasto del modelo de TODAS las organizaciones de QA desde
// las 00:00 UTC (el mismo corte de día que usa OpenRouter). El tope diario del
// simulador (§6) lo suma al de su propia key. Solo la suma: ni organizaciones
// ni conversaciones. Las de cliente no entran nunca: la condición de QA va en
// la misma consulta.
// ---------------------------------------------------------------------------

export interface ResumenDeUso {
  // Turnos del agente que dejaron registro de consumo.
  turnos: number;
  costoUsd: number;
  // Turnos sin costo informado por el proveedor: el total se queda corto.
  turnosSinCosto: number;
}

async function resumenDeUso(where: Prisma.LlmTurnUsageWhereInput): Promise<ResumenDeUso> {
  const r = await prisma.llmTurnUsage.aggregate({
    where,
    _sum: { costUsd: true },
    _count: { _all: true, costUsd: true },
  });
  return {
    turnos: r._count._all,
    costoUsd: Number(r._sum.costUsd ?? 0),
    turnosSinCosto: r._count._all - r._count.costUsd,
  };
}

export function inicioDelDiaUtc(ahora: Date): Date {
  return new Date(Date.UTC(ahora.getUTCFullYear(), ahora.getUTCMonth(), ahora.getUTCDate()));
}

export async function usoDeHoy(ahora: Date = new Date()) {
  const desde = inicioDelDiaUtc(ahora);
  const uso = await resumenDeUso({ createdAt: { gte: desde }, organization: DE_QA });
  return { desde, uso };
}

// ---------------------------------------------------------------------------
// POST /turnos/:bookingId/completar — la única acción del personal
// ---------------------------------------------------------------------------

// Quién figura en la nota del paciente ("Marcó: …").
export const DESCRIPCION_DEL_MONITOREO = "Monitoreo sintético (API de QA)";

// PUNTO DE REGISTRO. Marcar un turno como atendido es de la agenda de clínica
// (src/clinicas/services/atendido.service.ts), y el núcleo no importa de un
// producto (docs/ordenamiento-productos.md §0.2). Lo registra la clínica
// (src/clinicas/apiDeQa.ts), desde server.ts al arrancar. Sin registrar, la
// ruta contesta 503: nunca hace otra cosa en su lugar.
export type MarcarAtendido = (
  organizationId: string,
  bookingId: string,
  quien: ActorConSedes & { userId: string; descripcion: string },
) => Promise<Booking>;

let marcarAtendido: MarcarAtendido | null = null;

export function registrarMarcarAtendidoDeQa(fn: MarcarAtendido): void {
  marcarAtendido = fn;
}

export async function completarTurno(bookingId: string) {
  const turno = await prisma.booking.findFirst({
    where: { id: idValido(bookingId), organization: DE_QA },
    select: { id: true, organizationId: true, organization: { select: { industry: true } } },
  });
  if (!turno) throw noEncontrado();
  if (!marcarAtendido) {
    throw new AppError("Marcar un turno como atendido no está disponible", 503);
  }
  // En la app, Atendido es del módulo de la agenda de clínica: una automotora
  // no lo tiene.
  if (turno.organization.industry !== "CLINICA") {
    throw new AppError("Solo un turno de clínica se marca como atendido", 409);
  }
  // Recepción lo marca en la app; acá lo marca el administrador más antiguo de
  // la organización de QA, con el monitoreo como descripción.
  const admin = await findOldestActiveAdmin(turno.organizationId);
  if (!admin) {
    throw new AppError("La organización de QA no tiene un administrador activo", 409);
  }
  // El mismo servicio que la pantalla (PATCH /bookings/:id/attended): la nota,
  // el evento booking.completed y lo que cuelga de él (QR de reseña, control).
  const fila = await marcarAtendido(turno.organizationId, turno.id, {
    userId: admin.id,
    role: "ADMIN",
    industry: "CLINICA",
    descripcion: DESCRIPCION_DEL_MONITOREO,
  });
  return {
    turno: {
      id: fila.id,
      status: fila.status,
      completedAt: fila.completedAt,
      completedBy: fila.completedBy,
    },
  };
}
