import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { getSupabaseAdmin } from "../../lib/supabaseAdmin";
import { createAgentInboundJob } from "../../repositories/agentInboundJob.repository";
import { findRoleByName } from "../../repositories/role.repository";
import { registrarEntrante } from "../../services/agentOrchestration.service";
import type { ContextoDeEjecucionDeTool } from "../../services/agentTools.service";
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
import { TOOLS_DE_AGENDA_DE_CLINICA } from "../toolsDeAgenda";
import { TEXTOS_DE_LA_RESERVA } from "./flujoDeReserva";

// ---------------------------------------------------------------------------
// PR3 de docs/mensajes-con-opciones.md: la reserva por opciones de una clínica,
// de punta a punta (entrante → worker → envío), contra la base.
// ---------------------------------------------------------------------------

const RESPUESTA_DE_LA_IA = "La consulta sale $ 2.000.";
const pedidosAlModelo: LlmCompletionRequest[] = [];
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

interface Escenario {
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

async function montar(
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
    await prisma.branch.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.organization.delete({ where: { id: e.organizationId } });
    for (const id of e.authIds) await getSupabaseAdmin().auth.admin.deleteUser(id);
  }
});

interface Envio {
  tipo: "texto" | "opciones";
  cuerpo: string;
  ids: string[];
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
      envios.push({ tipo: "opciones", cuerpo: input.mensaje.cuerpo, ids });
      return Promise.resolve({ wamid: `wamid.menu.${randomUUID()}` });
    },
    downloadMedia: () => Promise.reject(new Error("sin adjuntos")),
    pageAccessToken: () => Promise.reject(new Error("no es Meta")),
    sendMetaText: () => Promise.reject(new Error("no es Meta")),
  };
}

async function menuActual(conversationId: string): Promise<string | undefined> {
  const m = await prisma.message.findFirst({
    where: { conversationId, direction: "OUTBOUND", options: { not: Prisma.AnyNull } },
    orderBy: { createdAt: "desc" },
  });
  return m?.externalMessageId ?? undefined;
}

// Un entrante (un toque al menú actual, o texto) con su job, y el drenado.
async function entrante(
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

function turnosDe(e: Escenario) {
  return prisma.booking.findMany({
    where: { organizationId: e.organizationId, contactId: e.contactId },
  });
}

async function estadoDe(conversationId: string) {
  const c = await prisma.conversation.findUniqueOrThrow({ where: { id: conversationId } });
  return c.flowState as { paso?: string } | null;
}

test("reserva completa en 4 mensajes: prestaciones → horarios → resumen → confirmación; el turno queda con su booking.created", async () => {
  const e = await montar("completa");
  const envios: Envio[] = [];
  const conv = await entrante(e, envios, { texto: "Agendar", optionId: "op1.reserva.empezar" });
  assert.deepEqual(envios[0].ids, [
    `op1.reserva.prestacion.${e.consulta}`,
    `op1.reserva.prestacion.${e.control}`,
  ]);
  await entrante(e, envios, { texto: "Consulta", optionId: envios[0].ids[0] });
  assert.equal(envios[1].ids.at(-1), "op1.reserva.otrodia");
  await entrante(e, envios, { texto: "Horario", optionId: envios[1].ids[0] });
  assert.deepEqual(envios[2].ids, ["op1.reserva.confirmar", "op1.reserva.cambiar"]);
  assert.match(envios[2].cuerpo, /Nombre: Martina Pérez/);
  await entrante(e, envios, { texto: "Confirmar", optionId: "op1.reserva.confirmar" });
  assert.match(envios[3].cuerpo, /¡Listo, Martina Pérez! Tu turno quedó reservado/);
  assert.equal(envios.length, 4, "4 mensajes del negocio");
  assert.equal(pedidosAlModelo.length, 0, "ninguno pasó por el modelo");

  const [turno] = await turnosDe(e);
  assert.equal(turno.status, "CONFIRMED");
  assert.equal(turno.serviceTypeId, e.consulta);
  const eventos = await prisma.outboxEvent.count({
    where: { organizationId: e.organizationId, eventType: "booking.created" },
  });
  assert.equal(eventos, 1, "el recordatorio se programa como con cualquier turno");
  assert.equal(await estadoDe(conv), null);
});

test("D7: con dos profesionales se elige (5 mensajes), y se reserva con el elegido", async () => {
  const e = await montar("profesional", { dosProfesionales: true });
  const envios: Envio[] = [];
  await entrante(e, envios, { texto: "Agendar", optionId: "op1.reserva.empezar" });
  await entrante(e, envios, { texto: "Consulta", optionId: envios[0].ids[0] });
  // "Cualquiera" primero (D7); los profesionales, en el orden de la base.
  assert.equal(envios[1].ids[0], "op1.reserva.profesional.cualquiera");
  assert.deepEqual(
    envios[1].ids.slice(1).sort(),
    [`op1.reserva.profesional.${e.lucia}`, `op1.reserva.profesional.${e.juan}`].sort(),
  );
  await entrante(e, envios, { texto: "Juan", optionId: `op1.reserva.profesional.${e.juan}` });
  await entrante(e, envios, { texto: "Horario", optionId: envios[2].ids[0] });
  await entrante(e, envios, { texto: "Confirmar", optionId: "op1.reserva.confirmar" });
  assert.equal(envios.length, 5);
  const [turno] = await turnosDe(e);
  assert.equal(turno.resourceId, e.juan);
});

test("sin apellido: lo pide, acepta 'Pérez-García', lo guarda sin pisar el nombre y sigue al resumen", async () => {
  const e = await montar("apellido", { apellido: "" });
  const envios: Envio[] = [];
  await entrante(e, envios, { texto: "Agendar", optionId: "op1.reserva.empezar" });
  await entrante(e, envios, { texto: "Consulta", optionId: envios[0].ids[0] });
  await entrante(e, envios, { texto: "Horario", optionId: envios[1].ids[0] });
  assert.equal(envios[2].cuerpo, TEXTOS_DE_LA_RESERVA.pedirApellido);
  await entrante(e, envios, { texto: "Pérez-García" });
  assert.match(envios[3].cuerpo, /Nombre: Martina Pérez-García/);
  const contacto = await prisma.contact.findUniqueOrThrow({ where: { id: e.contactId } });
  assert.equal(contacto.firstName, "Martina");
  assert.equal(contacto.lastName, "Pérez-García");
});

test("§7.2: si el horario se ocupó antes de confirmar, 'se acaba de ocupar' y una lista nueva; no se crea el turno", async () => {
  const e = await montar("ocupado");
  const envios: Envio[] = [];
  const conv = await entrante(e, envios, { texto: "Agendar", optionId: "op1.reserva.empezar" });
  await entrante(e, envios, { texto: "Consulta", optionId: envios[0].ids[0] });
  await entrante(e, envios, { texto: "Horario", optionId: envios[1].ids[0] });
  // Otro paciente toma ese horario mientras tanto.
  const estado = (await prisma.conversation.findUniqueOrThrow({ where: { id: conv } }))
    .flowState as { datos: { inicio: string } };
  const otro = await prisma.contact.create({
    data: { organizationId: e.organizationId, firstName: "Otro", lastName: "Paciente" },
  });
  await TOOLS_DE_AGENDA_DE_CLINICA.create_booking.ejecutar(
    { serviceTypeId: e.consulta, startsAt: estado.datos.inicio },
    {
      organizationId: e.organizationId,
      conversation: {
        id: randomUUID(),
        contactId: otro.id,
        branchId: e.branchId,
        agentId: e.agentId,
        channel: "WHATSAPP",
      },
    } satisfies ContextoDeEjecucionDeTool,
  );
  await entrante(e, envios, { texto: "Confirmar", optionId: "op1.reserva.confirmar" });
  assert.match(envios.at(-1)?.cuerpo ?? "", /se acaba de ocupar/);
  assert.equal(envios.at(-1)?.tipo, "opciones");
  assert.equal((await turnosDe(e)).length, 0);
  assert.equal((await estadoDe(conv))?.paso, "horario");
});

test("§7.3: Confirmar dos veces crea un solo turno y la segunda contesta que ya quedó reservado", async () => {
  const e = await montar("doble");
  const envios: Envio[] = [];
  await entrante(e, envios, { texto: "Agendar", optionId: "op1.reserva.empezar" });
  await entrante(e, envios, { texto: "Consulta", optionId: envios[0].ids[0] });
  await entrante(e, envios, { texto: "Horario", optionId: envios[1].ids[0] });
  await entrante(e, envios, { texto: "Confirmar", optionId: "op1.reserva.confirmar" });
  await entrante(e, envios, { texto: "Confirmar", optionId: "op1.reserva.confirmar" });
  assert.equal((await turnosDe(e)).length, 1);
  assert.match(envios.at(-1)?.cuerpo ?? "", /Tu turno ya quedó reservado/);
});

test("texto libre a mitad del flujo: lo responde la IA con la línea de contexto, y el estado se conserva", async () => {
  const e = await montar("texto-libre");
  const envios: Envio[] = [];
  const conv = await entrante(e, envios, { texto: "Agendar", optionId: "op1.reserva.empezar" });
  await entrante(e, envios, { texto: "Consulta", optionId: envios[0].ids[0] });
  const antes = pedidosAlModelo.length;
  await entrante(e, envios, { texto: "¿cuánto sale la consulta?" });
  assert.equal(pedidosAlModelo.length, antes + 1);
  assert.match(
    pedidosAlModelo.at(-1)?.systemPrompt ?? "",
    /la persona estaba eligiendo un horario de Consulta dermatológica/,
  );
  assert.equal(envios.at(-1)?.cuerpo, RESPUESTA_DE_LA_IA);
  assert.equal((await estadoDe(conv))?.paso, "horario");
});

test("§7.1: si la IA reserva con create_booking, el estado del flujo se borra", async () => {
  const e = await montar("ia-reserva");
  const envios: Envio[] = [];
  const conv = await entrante(e, envios, { texto: "Agendar", optionId: "op1.reserva.empezar" });
  await entrante(e, envios, { texto: "Consulta", optionId: envios[0].ids[0] });
  const estado = (await prisma.conversation.findUniqueOrThrow({ where: { id: conv } }))
    .flowState as { paso: string };
  assert.equal(estado.paso, "horario");
  const manana = new Date(Date.now() + 26 * 60 * 60 * 1000);
  manana.setUTCMinutes(0, 0, 0);
  const r = await TOOLS_DE_AGENDA_DE_CLINICA.create_booking.ejecutar(
    { serviceTypeId: e.consulta, startsAt: manana.toISOString() },
    {
      organizationId: e.organizationId,
      conversation: {
        id: conv,
        contactId: e.contactId,
        branchId: e.branchId,
        agentId: e.agentId,
        channel: "WHATSAPP",
      },
    },
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(await estadoDe(conv), null);
});

// Review #1 del #671: por WhatsApp sin teléfono (solo BSUID) y sin email, lo
// que falta es un teléfono o un email. Antes el flujo pedía el apellido una y
// otra vez; ahora cierra y sigue la IA.
test("#1: un contacto con solo BSUID y sin email: al elegir el horario, el flujo pide un teléfono o un email y termina (sin bucle)", async () => {
  const e = await montar("solo-bsuid", { soloBsuid: true });
  const envios: Envio[] = [];
  const conv = await entrante(e, envios, { texto: "Agendar", optionId: "op1.reserva.empezar" });
  await entrante(e, envios, { texto: "Consulta", optionId: envios[0].ids[0] });
  await entrante(e, envios, { texto: "Horario", optionId: envios[1].ids[0] });
  assert.equal(envios.at(-1)?.cuerpo, TEXTOS_DE_LA_RESERVA.sinMedioDeContacto);
  assert.equal(await estadoDe(conv), null);
  assert.equal((await turnosDe(e)).length, 0);
});
