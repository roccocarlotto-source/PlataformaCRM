import { randomInt, randomUUID } from "node:crypto";
import { after, before } from "node:test";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { getSupabaseAdmin } from "../../lib/supabaseAdmin";
import { createAgentInboundJob } from "../../repositories/agentInboundJob.repository";
import { findRoleByName } from "../../repositories/role.repository";
import { registrarEntrante } from "../../services/agentOrchestration.service";
import { createBranch } from "../../services/branch.service";
import {
  resetLlmProviderParaTests,
  setLlmProviderForTests,
  type LlmCompletionRequest,
  type LlmProvider,
} from "../../services/llmProvider.service";
import { createResource } from "../../services/resource.service";
import { createServiceType } from "../../services/serviceType.service";
import type {
  SendWhatsappInteractiveInput,
  SendWhatsappTextInput,
} from "../../services/whatsappGraph.service";
import { replaceWorkingHoursForResource } from "../../services/workingHours.service";
import { drenarTurnosPendientes, type DepsDeEnvio } from "../../workers/agentInboundWorker";
import { definirProfesionales } from "../services/agendaClinica.service";

// ---------------------------------------------------------------------------
// Lo común de los tests de integración de los mensajes con opciones de una
// clínica (PR3 reserva, PR4 bienvenida): una clínica con dos prestaciones y
// dos profesionales, un agente con las opciones prendidas, el modelo guionado,
// el envío doble y un entrante con su job, drenado por el worker. Registra el
// borrado de todo lo que crea al terminar el archivo que lo importa.
// ---------------------------------------------------------------------------

export const RESPUESTA_DE_LA_IA = "La consulta sale $ 2.000.";
export const pedidosAlModelo: LlmCompletionRequest[] = [];
const proveedor: LlmProvider = {
  name: "guionado",
  complete: (request) => {
    pedidosAlModelo.push(request);
    return Promise.resolve({ text: RESPUESTA_DE_LA_IA, toolCalls: [] });
  },
};
before(() => setLlmProviderForTests(proveedor));

const TODOS_LOS_DIAS = (
  ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"] as const
).map((weekday) => ({ weekday, startMinute: 0, endMinute: 24 * 60 }));

export interface Escenario {
  organizationId: string;
  branchId: string;
  agentId: string;
  contactId: string;
  telefono: string;
  phoneNumberId: string;
  consulta: string;
  control: string;
  lucia: string;
  juan: string;
  authIds: string[];
}
const escenarios: Escenario[] = [];

export async function montar(
  etiqueta: string,
  opciones: { apellido?: string; dosProfesionales?: boolean; soloBsuid?: boolean } = {},
): Promise<Escenario> {
  const adminRole = await findRoleByName("ADMIN");
  if (!adminRole) throw new Error("No está sembrado el rol ADMIN");
  const org = await prisma.organization.create({
    data: {
      name: `Clínica Ejemplo ${randomUUID().slice(0, 8)}`,
      slug: `reserva-opciones-${etiqueta}-${Date.now()}-${randomUUID().slice(0, 8)}`,
      industry: "CLINICA",
    },
  });
  const email = `reserva-${etiqueta}-${Date.now()}-${randomUUID().slice(0, 8)}@example.test`;
  const { data, error } = await getSupabaseAdmin().auth.admin.createUser({
    email,
    email_confirm: true,
  });
  if (error || !data.user) throw new Error(`createUser: ${error?.message}`);
  await prisma.user.create({
    data: {
      id: data.user.id,
      organizationId: org.id,
      roleId: adminRole.id,
      email,
      fullName: "Recepción",
    },
  });
  const sede = await createBranch(
    org.id,
    { name: "Sede Centro", timezone: "America/Montevideo" },
    "CLINICA",
  );
  const lucia = await createResource(org.id, {
    branchId: sede.id,
    name: "Dra. Lucía Ejemplo",
    type: "PERSON",
  });
  const juan = await createResource(org.id, {
    branchId: sede.id,
    name: "Dr. Juan Ejemplo",
    type: "PERSON",
  });
  for (const r of [lucia, juan]) await replaceWorkingHoursForResource(org.id, r.id, TODOS_LOS_DIAS);
  const consulta = await createServiceType(org.id, {
    branchId: sede.id,
    resourceId: lucia.id,
    name: "Consulta dermatológica",
    durationMin: 30,
  });
  await definirProfesionales(
    org.id,
    consulta.id,
    opciones.dosProfesionales ? [lucia.id, juan.id] : [lucia.id],
  );
  const control = await createServiceType(org.id, {
    branchId: sede.id,
    resourceId: lucia.id,
    name: "Control",
    durationMin: 30,
  });
  await definirProfesionales(org.id, control.id, [lucia.id]);
  // Review #1: un contacto que llegó por WhatsApp sin teléfono, solo con su
  // BSUID (PR0): el hilo y el destino son el BSUID.
  const telefono = opciones.soloBsuid
    ? `UY.${randomInt(100_000_000, 999_999_999)}${randomInt(100_000_000, 999_999_999)}`
    : `5989${randomInt(1_000_000, 9_999_999)}`;
  const contact = await prisma.contact.create({
    data: {
      organizationId: org.id,
      firstName: "Martina",
      lastName: opciones.apellido ?? "Pérez",
      phone: opciones.soloBsuid ? null : `+${telefono}`,
      nameSetByChannel: opciones.apellido === "",
      source: "WhatsApp",
    },
  });
  const phoneNumberId = `9${randomInt(100_000_000, 999_999_999)}`;
  const agent = await prisma.agent.create({
    data: {
      organizationId: org.id,
      branchId: sede.id,
      name: "Recepción virtual",
      instructions: "Sos la recepción virtual de la clínica.",
      modelProvider: "openrouter",
      modelName: "doble/modelo",
      enabledTools: ["get_service_types", "get_availability", "create_booking", "update_lead"],
      channels: ["WHATSAPP"],
      whatsappPhoneNumberId: phoneNumberId,
      guardrails: {} as Prisma.InputJsonValue,
      optionsConfig: { version: 1, activo: true },
    },
  });
  const e = {
    organizationId: org.id,
    branchId: sede.id,
    agentId: agent.id,
    contactId: contact.id,
    telefono,
    phoneNumberId,
    consulta: consulta.id,
    control: control.id,
    lucia: lucia.id,
    juan: juan.id,
    authIds: [data.user.id],
  };
  escenarios.push(e);
  return e;
}

after(async () => {
  resetLlmProviderParaTests();
  for (const e of escenarios) {
    const where = { organizationId: e.organizationId };
    await prisma.agentInboundJob.deleteMany({ where });
    await prisma.message.deleteMany({ where });
    await prisma.conversation.deleteMany({ where });
    await prisma.activity.deleteMany({ where });
    await prisma.outboxEvent.deleteMany({ where });
    await prisma.bookingMessage.deleteMany({ where });
    await prisma.booking.deleteMany({ where });
    await prisma.agent.deleteMany({ where });
    await prisma.contact.deleteMany({ where });
    await prisma.serviceTypeResource.deleteMany({ where });
    await prisma.serviceType.deleteMany({ where });
    await prisma.workingHours.deleteMany({ where });
    await prisma.resource.deleteMany({ where });
    await prisma.clinicBranchSettings.deleteMany({ where });
    await prisma.clinicSettings.deleteMany({ where });
    await prisma.branch.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.organization.delete({ where: { id: e.organizationId } });
    for (const id of e.authIds) await getSupabaseAdmin().auth.admin.deleteUser(id);
  }
});

export interface Envio {
  tipo: "texto" | "opciones";
  cuerpo: string;
  ids: string[];
  pie?: string;
}

function deps(envios: Envio[]): DepsDeEnvio {
  return {
    accessToken: () => "token-de-prueba",
    sendText: (input: SendWhatsappTextInput) => {
      envios.push({ tipo: "texto", cuerpo: input.body, ids: [] });
      return Promise.resolve({ wamid: `wamid.${randomUUID()}` });
    },
    sendInteractive: (input: SendWhatsappInteractiveInput) => {
      const o = input.mensaje.opciones;
      const ids =
        o.tipo === "botones"
          ? o.botones.map((b) => b.id)
          : o.secciones.flatMap((s) => s.filas.map((f) => f.id));
      envios.push({
        tipo: "opciones",
        cuerpo: input.mensaje.cuerpo,
        ids,
        ...(input.mensaje.pie !== undefined ? { pie: input.mensaje.pie } : {}),
      });
      return Promise.resolve({ wamid: `wamid.menu.${randomUUID()}` });
    },
    downloadMedia: () => Promise.reject(new Error("sin adjuntos")),
    pageAccessToken: () => Promise.reject(new Error("no es Meta")),
    sendMetaText: () => Promise.reject(new Error("no es Meta")),
  };
}

export async function menuActual(conversationId: string): Promise<string | undefined> {
  const m = await prisma.message.findFirst({
    where: { conversationId, direction: "OUTBOUND", options: { not: Prisma.AnyNull } },
    orderBy: { createdAt: "desc" },
  });
  return m?.externalMessageId ?? undefined;
}

// Un entrante (un toque al menú actual, o texto) con su job, y el drenado.
export async function entrante(
  e: Escenario,
  envios: Envio[],
  m: { texto: string; optionId?: string },
): Promise<string> {
  const conv = await prisma.conversation.findFirst({
    where: { organizationId: e.organizationId, contactId: e.contactId, status: { not: "CLOSED" } },
  });
  const replyTo = conv ? await menuActual(conv.id) : undefined;
  const { entrante: msj, conversation } = await registrarEntrante({
    organizationId: e.organizationId,
    agentId: e.agentId,
    branchId: e.branchId,
    contactId: e.contactId,
    channel: "WHATSAPP",
    texto: m.texto,
    externalThreadId: e.telefono,
    externalMessageId: `wamid.entrante.${randomUUID()}`,
    ...(m.optionId ? { optionId: m.optionId } : {}),
    ...(m.optionId && replyTo ? { replyToExternalId: replyTo } : {}),
  });
  await createAgentInboundJob({
    organizationId: e.organizationId,
    messageId: msj.id,
    channelAccountId: e.phoneNumberId,
    externalUserId: e.telefono,
  });
  await drenarTurnosPendientes({ organizationId: e.organizationId, deps: deps(envios) });
  return conversation.id;
}

export function turnosDe(e: Escenario) {
  return prisma.booking.findMany({
    where: { organizationId: e.organizationId, contactId: e.contactId },
  });
}

export async function estadoDe(conversationId: string) {
  const c = await prisma.conversation.findUniqueOrThrow({ where: { id: conversationId } });
  return c.flowState as { paso?: string } | null;
}
