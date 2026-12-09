import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { OrganizationIndustry, Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { getCifrador } from "../utils/encryption";
import {
  MARCADOR_DE_DATO_BORRADO,
  MOTIVO_SEGUIMIENTO_CANCELADO_POR_BORRADO,
} from "../repositories/contact.repository";
import {
  borrarOrgDePrueba,
  crearOrgDePrueba,
  type OrgDePrueba,
} from "../routes/gateDeModulos.test-helper";
import { createBranch } from "./branch.service";
import { erasePersonalData } from "./contact.service";
import { enmascarar } from "./helpAssistantPrompt";
import type { ClienteGoogleCalendar, EventoARenombrar } from "./googleCalendar.service";
import {
  MOTIVO_GOOGLE_RECHAZO,
  MOTIVO_SIN_CONEXION_DE_GOOGLE,
} from "./googleCalendarConnection.service";

// ---------------------------------------------------------------------------
// Borrado COMPLETO a pedido del titular (data-classification.md §5.2,
// 2026-10-12), contra Postgres, en los dos rubros: lo que el contacto dejó
// fuera de su fila (mensajes, conversaciones, cola del webhook, tareas,
// identidades de canal, seguimientos), quién y cuándo, y el nombre en los
// eventos de Google Calendar de sus turnos — con un doble de Google: ninguna
// llamada real. Los turnos quedan.
//
// Se lee de vuelta de la base, nunca de la respuesta, y al final se busca el
// nombre, el email y el teléfono en TODAS las filas tocadas: no puede quedar
// ninguno.
// ---------------------------------------------------------------------------

const NOMBRE = "Anabela";
const APELLIDO = "Ejemplar";
const TELEFONO = "+59899000111";

interface Escenario {
  org: OrgDePrueba;
  adminId: string;
  branchId: string;
  contactId: string;
  email: string;
  bookingId: string;
  conversationId: string;
  // DAT-03 / DAT-04 (docs-privados/auditoria-2026-10-21/informe.md, local).
  opportunityId: string;
  preguntaConCostoId: string;
  preguntaDelEmailId: string;
  eventoNoPromovidoId: string;
  eventoPromovidoId: string;
  // Otra persona con el MISMO nombre de pila: lo suyo no se toca (regla de
  // Rocco: nunca se busca por el nombre de pila solo).
  testigo: { contactId: string; preguntaId: string; mensajeInternoId: string };
}

// El mismo teléfono escrito como lo escribiría una persona: con 0 adelante y
// espacios. La búsqueda normalizada tiene que encontrarlo.
const TELEFONO_ESCRITO = "099 000 111";
const COSTO_DE_LA_PREGUNTA = "0.012300";
// El último mensaje de la conversación, antes del borrado: el borrado no lo
// cambia (que la conversación no suba al principio de la bandeja).
const ULTIMO_MENSAJE = new Date("2026-01-15T12:00:00Z");

const orgs: OrgDePrueba[] = [];
let clinica: Escenario;
let automotora: Escenario;
let otra: Escenario;

function dobleDeGoogle(opciones: { renombrarFalla?: boolean } = {}) {
  const renombrados: EventoARenombrar[] = [];
  const eliminados: string[] = [];
  const cliente: ClienteGoogleCalendar = {
    construirUrlDeAutorizacion: () => "https://accounts.google.com/fake",
    intercambiarCodigo: () =>
      Promise.resolve({
        refreshToken: "1//r",
        accessToken: "a",
        expiraEnSegundos: 3599,
        scope: "",
      }),
    renovarAccessToken: () =>
      Promise.resolve({ accessToken: "a", expiraEnSegundos: 3599, scope: "" }),
    revocarToken: () => Promise.resolve(),
    consultarFreeBusy: () => Promise.resolve([]),
    crearEvento: () => Promise.resolve("evt-nuevo"),
    eliminarEvento: (e) => {
      eliminados.push(e.eventId);
      return Promise.resolve();
    },
    renombrarEvento: (e) => {
      if (opciones.renombrarFalla) return Promise.reject(new Error("Google caído"));
      renombrados.push(e);
      return Promise.resolve();
    },
    crearCanalDeNotificaciones: (c) =>
      Promise.resolve({
        channelId: c.channelId,
        resourceId: "res",
        expiration: new Date(Date.now() + 86400000),
      }),
    detenerCanal: () => Promise.resolve(),
    listarCambios: () => Promise.resolve({ eventos: [], nextSyncToken: "t" }),
  };
  return { cliente, renombrados, eliminados };
}

async function montar(
  industry: OrganizationIndustry,
  opciones: { conGoogle: boolean; usuarios?: number },
): Promise<Escenario> {
  const org = await crearOrgDePrueba(
    "borrado-completo",
    "COMPLETA",
    industry,
    opciones.usuarios ?? 1,
  );
  orgs.push(org);
  const organizationId = org.id;
  const adminId = org.authIds[0];
  const branch = await createBranch(
    organizationId,
    { name: "Sede Centro", timezone: "America/Montevideo" },
    industry,
  );
  const email = `anabela-${randomUUID().slice(0, 8)}@example.test`;
  const contact = await prisma.contact.create({
    data: {
      organizationId,
      firstName: NOMBRE,
      lastName: APELLIDO,
      email,
      phone: TELEFONO,
      jobTitle: "Gerenta",
      leadScore: 70,
      leadIntent: `${NOMBRE} quiere un turno`,
      leadServiceOfInterest: "Limpieza facial",
      leadUrgency: "HIGH",
      leadBudgetAmount: 100,
      leadBudgetCurrency: "USD",
      leadLocation: "Barrio Centro",
      leadNotes: `Habló ${NOMBRE} ${APELLIDO}`,
      leadAiData: { dijo: `Soy ${NOMBRE}` } as Prisma.InputJsonValue,
      customFields: { apodo: NOMBRE } as Prisma.InputJsonValue,
      noInterestNote: `${NOMBRE} no quiere`,
    },
  });
  const agent = await prisma.agent.create({
    data: {
      organizationId,
      branchId: branch.id,
      name: "Asistente",
      instructions: "Sos el asistente.",
      modelProvider: "openrouter",
      modelName: "doble/modelo",
      enabledTools: [],
      channels: ["WHATSAPP"],
      guardrails: {} as Prisma.InputJsonValue,
    },
  });
  const conversation = await prisma.conversation.create({
    data: {
      organizationId,
      branchId: branch.id,
      agentId: agent.id,
      contactId: contact.id,
      channel: "WHATSAPP",
      externalThreadId: TELEFONO.slice(1),
      brief: `${NOMBRE} pidió un turno`,
      lastMessageAt: ULTIMO_MENSAJE,
    },
  });
  const entrante = await prisma.message.create({
    data: {
      organizationId,
      conversationId: conversation.id,
      direction: "INBOUND",
      senderType: "CONTACT",
      content: `Hola, soy ${NOMBRE} ${APELLIDO}, mi mail es ${email}`,
      externalMessageId: `wamid.${randomUUID()}`,
    },
  });
  const respuesta = await prisma.message.create({
    data: {
      organizationId,
      conversationId: conversation.id,
      direction: "OUTBOUND",
      senderType: "AGENT",
      content: `Hola ${NOMBRE}, te ayudo`,
      toolCalls: [
        { name: "update_lead", arguments: { firstName: NOMBRE } },
      ] as Prisma.InputJsonValue,
      deliveryError: `No se pudo mandar a ${TELEFONO}`,
    },
  });
  await prisma.agentInboundJob.create({
    data: {
      organizationId,
      messageId: entrante.id,
      channelAccountId: "100000000000001",
      externalUserId: TELEFONO.slice(1),
      status: "DONE",
      responseMessageId: respuesta.id,
      lastError: `Error con ${TELEFONO}`,
    },
  });
  await prisma.activity.create({
    data: {
      organizationId,
      authorId: adminId,
      type: "TASK",
      contactId: contact.id,
      subject: `Llamar a ${NOMBRE} ${APELLIDO}`,
      body: `Su teléfono es ${TELEFONO}`,
    },
  });
  await prisma.contactChannelIdentity.createMany({
    data: [
      {
        organizationId,
        channel: "INSTAGRAM",
        externalId: `ig-${randomUUID()}`,
        contactId: contact.id,
      },
      {
        organizationId,
        channel: "MESSENGER",
        externalId: `fb-${randomUUID()}`,
        contactId: contact.id,
      },
      { organizationId, channel: "WHATSAPP", externalId: TELEFONO.slice(1), contactId: contact.id },
    ],
  });
  const automation = await prisma.automation.create({
    data: {
      organizationId,
      name: "Seguimiento",
      triggerType: "conversation.inquiry_stalled",
      actionType: "inquiry.follow_up",
      actionConfig: {} as Prisma.InputJsonValue,
    },
  });
  const outbox = await prisma.outboxEvent.create({
    data: { organizationId, eventType: "conversation.inquiry_stalled", payload: {} },
  });
  const ahora = new Date();
  await prisma.inquiryFollowUp.create({
    data: {
      organizationId,
      automationId: automation.id,
      contactId: contact.id,
      conversationId: conversation.id,
      branchId: branch.id,
      channel: "WHATSAPP",
      outboxEventId: outbox.id,
      kind: "WHATSAPP",
      lastInboundAt: ahora,
      scheduledFor: new Date(ahora.getTime() + 3600_000),
      nextAttemptAt: new Date(ahora.getTime() + 3600_000),
    },
  });
  const resource = await prisma.resource.create({
    data: { organizationId, branchId: branch.id, name: "Profesional", type: "PERSON" },
  });
  const serviceType = await prisma.serviceType.create({
    data: {
      organizationId,
      branchId: branch.id,
      resourceId: resource.id,
      name: "Limpieza facial",
      durationMin: 60,
    },
  });
  // Un turno que ya pasó: queda como registro, anonimizado. Los futuros se
  // cancelan (CB-1, su test más abajo).
  const inicio = new Date(ahora.getTime() - 3 * 86400_000);
  const booking = await prisma.booking.create({
    data: {
      organizationId,
      branchId: branch.id,
      serviceTypeId: serviceType.id,
      resourceId: resource.id,
      contactId: contact.id,
      startsAt: inicio,
      endsAt: new Date(inicio.getTime() + 3600_000),
      googleEventId: `evt-${randomUUID().slice(0, 8)}`,
    },
  });
  if (opciones.conGoogle) {
    await prisma.googleCalendarConnection.create({
      data: {
        organizationId,
        branchId: branch.id,
        refreshToken: getCifrador().encrypt("1//refresh"),
        calendarId: "primary",
        status: "ACTIVE",
      },
    });
  }

  // --- DAT-03: la venta -----------------------------------------------------
  const pipeline = await prisma.pipeline.create({ data: { organizationId, name: "Ventas" } });
  const stage = await prisma.stage.create({
    data: { organizationId, pipelineId: pipeline.id, name: "Contacto", order: 1 },
  });
  const opportunity = await prisma.opportunity.create({
    data: {
      organizationId,
      ownerId: adminId,
      pipelineId: pipeline.id,
      stageId: stage.id,
      contactId: contact.id,
      title: `Venta a ${NOMBRE} ${APELLIDO}`,
      lostReason: `${NOMBRE} se arrepintió`,
      financingLender: `Banco de ${APELLIDO}`,
    },
  });
  await prisma.quote.create({
    data: {
      organizationId,
      opportunityId: opportunity.id,
      createdById: adminId,
      amount: 1500,
      currency: "USD",
      lines: [
        { description: `Auto para ${NOMBRE} ${APELLIDO}`, amount: "1000.00" },
        { description: `Seguro de ${NOMBRE}`, amount: "500.00" },
      ] as Prisma.InputJsonValue,
    },
  });
  await prisma.delivery.create({
    data: {
      organizationId,
      opportunityId: opportunity.id,
      checklist: [{ label: `Llaves para ${NOMBRE}`, checked: true }] as Prisma.InputJsonValue,
    },
  });
  await prisma.discountVoucher.create({
    data: {
      organizationId,
      contactId: contact.id,
      createdByUserId: adminId,
      label: `Cupón de ${NOMBRE} ${APELLIDO}`,
      expiresAt: new Date(ahora.getTime() + 30 * 86400_000),
    },
  });
  await prisma.activity.create({
    data: {
      organizationId,
      authorId: adminId,
      type: "NOTE",
      opportunityId: opportunity.id,
      subject: `Habló ${NOMBRE} ${APELLIDO}`,
      body: `Al ${TELEFONO}`,
    },
  });

  // --- DAT-03: los asistentes; el testigo comparte el nombre de pila --------
  const testigo = await prisma.contact.create({
    data: { organizationId, firstName: NOMBRE, lastName: "Testigo" },
  });
  const pregunta = (question: string, costUsd?: string) =>
    prisma.helpAssistantQuestion.create({
      data: {
        organizationId,
        userId: adminId,
        industry,
        edition: "COMPLETA",
        role: "ADMIN",
        question,
        outcome: "ANSWERED",
        model: "doble/modelo",
        ...(costUsd ? { costUsd } : {}),
      },
    });
  const preguntaConCosto = await pregunta(
    `¿Cómo cargo la venta de ${NOMBRE} ${APELLIDO}?`,
    COSTO_DE_LA_PREGUNTA,
  );
  // Como en producción: el asistente guarda la pregunta ENMASCARADA
  // (helpAssistant.service.ts), así que el email ya no está y no hay nada que
  // anonimizar. La fila no se toca.
  const preguntaDelEmail = await pregunta(enmascarar(`¿Le mando un cupón a ${email}?`));
  const preguntaDelTestigo = await pregunta(`¿Cómo le cobro a ${NOMBRE} Testigo?`);
  const agenteInterno = await prisma.internalAgent.create({
    data: {
      organizationId,
      name: "Interno",
      instructions: "Ayudá al equipo.",
      modelProvider: "openrouter",
      modelName: "doble/modelo",
    },
  });
  const mensajeInterno = (senderType: "USER" | "AGENT", content: string) =>
    prisma.internalAgentMessage.create({
      data: {
        organizationId,
        internalAgentId: agenteInterno.id,
        userId: adminId,
        senderType,
        content,
      },
    });
  await mensajeInterno("USER", `Buscame a ${NOMBRE} ${APELLIDO}`);
  await mensajeInterno("AGENT", `Su teléfono es ${TELEFONO_ESCRITO}`);
  const delTestigo = await mensajeInterno("USER", `Hablé con ${NOMBRE} Testigo`);

  // --- DAT-04: la ingesta ---------------------------------------------------
  const source = await prisma.source.create({
    data: { organizationId, name: "Landing", type: "WEBHOOK" },
  });
  const promovido = await prisma.ingestionEvent.create({
    data: {
      organizationId,
      sourceId: source.id,
      externalId: email,
      rawPayload: { email } as Prisma.InputJsonValue,
      status: "PROCESSED",
      promotedContactId: contact.id,
    },
  });
  const noPromovido = await prisma.ingestionEvent.create({
    data: {
      organizationId,
      sourceId: source.id,
      externalId: `otro-${randomUUID().slice(0, 8)}`,
      rawPayload: { nombre: NOMBRE, telefono: TELEFONO_ESCRITO } as Prisma.InputJsonValue,
      status: "FAILED",
      errorMessage: "teléfono inválido",
    },
  });

  return {
    org,
    adminId,
    branchId: branch.id,
    contactId: contact.id,
    email,
    bookingId: booking.id,
    conversationId: conversation.id,
    opportunityId: opportunity.id,
    preguntaConCostoId: preguntaConCosto.id,
    preguntaDelEmailId: preguntaDelEmail.id,
    eventoNoPromovidoId: noPromovido.id,
    eventoPromovidoId: promovido.id,
    testigo: {
      contactId: testigo.id,
      preguntaId: preguntaDelTestigo.id,
      mensajeInternoId: delTestigo.id,
    },
  };
}

before(async () => {
  clinica = await montar("CLINICA", { conGoogle: true });
  automotora = await montar("AUTOMOTORA", { conGoogle: true });
  otra = await montar("AUTOMOTORA", { conGoogle: false });
});

after(async () => {
  for (const org of orgs) {
    const where = { organizationId: org.id };
    await prisma.delivery.deleteMany({ where });
    await prisma.quote.deleteMany({ where });
    await prisma.discountVoucher.deleteMany({ where });
    await prisma.helpAssistantQuestion.deleteMany({ where });
    await prisma.internalAgentMessage.deleteMany({ where });
    await prisma.internalAgent.deleteMany({ where });
    await prisma.ingestionEvent.deleteMany({ where });
    await prisma.source.deleteMany({ where });
    await prisma.booking.deleteMany({ where });
    await prisma.serviceType.deleteMany({ where });
    await prisma.resource.deleteMany({ where });
    await prisma.googleCalendarConnection.deleteMany({ where });
    await prisma.inquiryFollowUp.deleteMany({ where });
    await prisma.outboxEvent.deleteMany({ where });
    await prisma.automation.deleteMany({ where });
    await prisma.agentInboundJob.deleteMany({ where });
    await prisma.message.deleteMany({ where });
    await prisma.conversation.deleteMany({ where });
    await prisma.contactChannelIdentity.deleteMany({ where });
    // Antes que los agentes: activities.agent_id es NO ACTION.
    await prisma.activity.deleteMany({ where });
    await prisma.agent.deleteMany({ where });
    await prisma.clinicSettings.deleteMany({ where });
    await borrarOrgDePrueba(org);
  }
});

/** Todo lo de la organización que el borrado toca, como texto: ahí no puede
 *  quedar ni el nombre, ni el apellido, ni el email, ni el teléfono. */
async function todoLoDeLaOrganizacion(e: Escenario): Promise<string> {
  const where = { organizationId: e.org.id };
  // Lo del testigo (otra persona con el mismo nombre de pila) se mira aparte:
  // TIENE que seguir diciendo "Anabela".
  const filas = await Promise.all([
    prisma.contact.findMany({ where: { ...where, id: { not: e.testigo.contactId } } }),
    prisma.message.findMany({ where }),
    prisma.conversation.findMany({ where }),
    prisma.agentInboundJob.findMany({ where }),
    prisma.activity.findMany({ where }),
    prisma.contactChannelIdentity.findMany({ where }),
    prisma.inquiryFollowUp.findMany({ where }),
    prisma.opportunity.findMany({ where }),
    prisma.quote.findMany({ where }),
    prisma.delivery.findMany({ where }),
    prisma.discountVoucher.findMany({ where }),
    prisma.helpAssistantQuestion.findMany({
      where: { ...where, id: { not: e.testigo.preguntaId } },
    }),
    prisma.internalAgentMessage.findMany({
      where: { ...where, id: { not: e.testigo.mensajeInternoId } },
    }),
    prisma.ingestionEvent.findMany({ where }),
  ]);
  return JSON.stringify(filas);
}

function assertSinRastro(texto: string, e: Escenario) {
  for (const dato of [NOMBRE, APELLIDO, e.email, TELEFONO, TELEFONO.slice(1), TELEFONO_ESCRITO]) {
    assert.ok(!texto.includes(dato), `quedó "${dato}" en la base`);
  }
}

async function verificarBorradoCompleto(e: Escenario, renombrados: EventoARenombrar[]) {
  const contacto = await prisma.contact.findUniqueOrThrow({ where: { id: e.contactId } });
  assert.equal(contacto.firstName, MARCADOR_DE_DATO_BORRADO);
  assert.equal(contacto.lastName, MARCADOR_DE_DATO_BORRADO);
  for (const campo of [
    "email",
    "phone",
    "jobTitle",
    "leadScore",
    "leadIntent",
    "leadServiceOfInterest",
    "leadUrgency",
    "leadBudgetAmount",
    "leadBudgetCurrency",
    "leadLocation",
    "leadNotes",
    "leadAiData",
    "customFields",
    "noInterestNote",
    "vehicleOfInterestId",
    "vehicleOfInterestSetBy",
  ] as const) {
    assert.equal(contacto[campo], null, `${campo} quedó con datos`);
  }
  assert.ok(contacto.personalDataErasedAt, "quedó cuándo");
  assert.equal(contacto.personalDataErasedById, e.adminId, "quedó quién");
  assert.equal(contacto.personalDataErasePending, null, "nada pendiente");

  // DAT-03: los mensajes se borran; queda solo la nota del sistema, sin datos
  // de la persona (fecha y quién borró).
  const mensajes = await prisma.message.findMany({ where: { conversationId: e.conversationId } });
  assert.equal(mensajes.length, 1, "la conversación queda con la nota y nada más");
  assert.equal(mensajes[0].senderType, "AUTOMATION");
  assert.equal(mensajes[0].senderUserId, null);
  assert.match(
    mensajes[0].content,
    /^Datos borrados a pedido del titular el \d{2}\/\d{2}\/\d{4} por .+$/,
  );
  const conversacion = await prisma.conversation.findUniqueOrThrow({
    where: { id: e.conversationId },
  });
  assert.equal(conversacion.brief, null);
  assert.equal(conversacion.externalThreadId, null);
  assert.equal(conversacion.status, "CLOSED");
  assert.deepEqual(conversacion.lastMessageAt, ULTIMO_MENSAJE, "no sube en la bandeja");

  assert.equal(
    await prisma.agentInboundJob.count({ where: { organizationId: e.org.id } }),
    0,
    "los turnos del agente se van con sus mensajes",
  );

  // DAT-03: la venta. Las filas y los montos quedan; el texto no.
  const oportunidad = await prisma.opportunity.findUniqueOrThrow({
    where: { id: e.opportunityId },
  });
  assert.equal(oportunidad.title, MARCADOR_DE_DATO_BORRADO);
  assert.equal(oportunidad.lostReason, null);
  assert.equal(oportunidad.financingLender, null);
  const [cotizacion] = await prisma.quote.findMany({ where: { opportunityId: e.opportunityId } });
  assert.deepEqual(cotizacion.lines, [
    { description: MARCADOR_DE_DATO_BORRADO, amount: "1000.00" },
    { description: MARCADOR_DE_DATO_BORRADO, amount: "500.00" },
  ]);
  assert.equal(cotizacion.amount.toString(), "1500");
  const [entrega] = await prisma.delivery.findMany({ where: { opportunityId: e.opportunityId } });
  assert.deepEqual(entrega.checklist, [{ label: MARCADOR_DE_DATO_BORRADO, checked: true }]);
  const [cupon] = await prisma.discountVoucher.findMany({ where: { contactId: e.contactId } });
  assert.equal(cupon.label, MARCADOR_DE_DATO_BORRADO);
  const [deLaOportunidad] = await prisma.activity.findMany({
    where: { opportunityId: e.opportunityId, contactId: null },
  });
  assert.equal(deLaOportunidad.subject, MARCADOR_DE_DATO_BORRADO);
  assert.equal(deLaOportunidad.body, null);

  // DAT-03: el asistente de ayuda. La pregunta queda con su costo (los
  // totales no cambian), sin el texto.
  const conCosto = await prisma.helpAssistantQuestion.findUniqueOrThrow({
    where: { id: e.preguntaConCostoId },
  });
  assert.equal(conCosto.question, MARCADOR_DE_DATO_BORRADO);
  assert.equal(conCosto.costUsd?.toFixed(6), COSTO_DE_LA_PREGUNTA);
  const delEmail = await prisma.helpAssistantQuestion.findUniqueOrThrow({
    where: { id: e.preguntaDelEmailId },
  });
  assert.equal(delEmail.question, "¿Le mando un cupón a [email]?", "enmascarada, intacta");
  // El agente interno: los dos que la mencionaban (nombre completo; teléfono
  // escrito con 0 y espacios) se borraron.
  assert.equal(
    await prisma.internalAgentMessage.count({
      where: { organizationId: e.org.id, id: { not: e.testigo.mensajeInternoId } },
    }),
    0,
  );

  // DAT-04: la ingesta. El promovido pierde también el id externo (era el
  // email); el no promovido —que nada vinculaba al contacto— se encontró por
  // el teléfono.
  const promovido = await prisma.ingestionEvent.findUniqueOrThrow({
    where: { id: e.eventoPromovidoId },
  });
  assert.equal(promovido.externalId, `erased:${promovido.id}`);
  const noPromovido = await prisma.ingestionEvent.findUniqueOrThrow({
    where: { id: e.eventoNoPromovidoId },
  });
  assert.deepEqual(noPromovido.rawPayload, { erased: true });
  assert.equal(noPromovido.externalId, `erased:${noPromovido.id}`);
  assert.equal(noPromovido.status, "FAILED");

  // El testigo —mismo nombre de pila, otra persona— queda intacto.
  const testigo = await prisma.contact.findUniqueOrThrow({ where: { id: e.testigo.contactId } });
  assert.equal(testigo.firstName, NOMBRE);
  assert.equal(testigo.lastName, "Testigo");
  const preguntaDelTestigo = await prisma.helpAssistantQuestion.findUniqueOrThrow({
    where: { id: e.testigo.preguntaId },
  });
  assert.equal(preguntaDelTestigo.question, `¿Cómo le cobro a ${NOMBRE} Testigo?`);
  const mensajeDelTestigo = await prisma.internalAgentMessage.findUniqueOrThrow({
    where: { id: e.testigo.mensajeInternoId },
  });
  assert.equal(mensajeDelTestigo.content, `Hablé con ${NOMBRE} Testigo`);

  const [tarea] = await prisma.activity.findMany({ where: { contactId: e.contactId } });
  assert.equal(tarea.subject, MARCADOR_DE_DATO_BORRADO);
  assert.equal(tarea.body, null);

  assert.equal(
    await prisma.contactChannelIdentity.count({ where: { contactId: e.contactId } }),
    0,
    "las identidades de todos los canales",
  );
  const [seguimiento] = await prisma.inquiryFollowUp.findMany({
    where: { contactId: e.contactId },
  });
  assert.equal(seguimiento.status, "CANCELLED");
  assert.equal(seguimiento.lastError, MOTIVO_SEGUIMIENTO_CANCELADO_POR_BORRADO);

  // El turno queda, como registro.
  const turno = await prisma.booking.findUniqueOrThrow({ where: { id: e.bookingId } });
  assert.equal(turno.contactId, e.contactId);
  assert.equal(turno.status, "CONFIRMED");

  // Google: el título del evento, sin el nombre.
  assert.equal(renombrados.length, 1);
  assert.equal(renombrados[0].eventId, turno.googleEventId);
  assert.equal(renombrados[0].titulo, `Limpieza facial — ${MARCADOR_DE_DATO_BORRADO}`);

  assertSinRastro(await todoLoDeLaOrganizacion(e), e);
}

test("clínica: borra todo el rastro del paciente, deja el turno y saca su nombre del evento de Google", async () => {
  const google = dobleDeGoogle();
  const r = await erasePersonalData(
    clinica.org.id,
    clinica.contactId,
    clinica.adminId,
    google.cliente,
  );
  assert.equal(r.mensajesBorrados, 2);
  assert.equal(r.conversacionesCerradas, 1);
  assert.equal(r.trabajosDeEntradaBorrados, 1);
  assert.equal(r.oportunidadesAnonimizadas, 1);
  assert.equal(r.eventosNoPromovidosAnonimizados, 1);
  assert.equal(
    r.preguntasDeAyudaAnonimizadas,
    1,
    "la del nombre completo; la del email se guardó enmascarada",
  );
  assert.equal(r.mensajesDelAgenteInternoBorrados, 2, "la del nombre completo y la del teléfono");
  assert.equal(r.actividadesBorradas, 1);
  assert.equal(r.identidadesBorradas, 3);
  assert.equal(r.seguimientosCancelados, 1);
  assert.equal(r.eventosDeGoogleLimpiados, 1);
  assert.deepEqual(r.pendientes, []);
  await verificarBorradoCompleto(clinica, google.renombrados);
});

// CB-1 (prueba general, 08/12/2026): un turno futuro de alguien que pidió
// borrar sus datos no puede seguir ocupando la agenda ni mandarle recordatorios.
// Se cancela sin avisar (sin booking.cancelled) y su evento de Google pierde el
// nombre y se borra; el que ya pasó queda, con el nombre sacado del evento.
test("CB-1: los turnos futuros confirmados se cancelan en silencio y su evento de Google se borra", async () => {
  const e = await montar("CLINICA", { conGoogle: true });
  const pasado = await prisma.booking.findUniqueOrThrow({ where: { id: e.bookingId } });
  const inicio = new Date(Date.now() + 2 * 86400_000);
  const futuro = await prisma.booking.create({
    data: {
      organizationId: e.org.id,
      branchId: pasado.branchId,
      serviceTypeId: pasado.serviceTypeId,
      resourceId: pasado.resourceId,
      contactId: e.contactId,
      startsAt: inicio,
      endsAt: new Date(inicio.getTime() + 3600_000),
      googleEventId: `evt-fut-${randomUUID().slice(0, 8)}`,
    },
  });
  const eventosAntes = await prisma.outboxEvent.count({ where: { organizationId: e.org.id } });

  const google = dobleDeGoogle();
  const r = await erasePersonalData(e.org.id, e.contactId, e.adminId, google.cliente);

  assert.equal(r.turnosFuturosCancelados, 1);
  const [futuroDespues, pasadoDespues] = await Promise.all([
    prisma.booking.findUniqueOrThrow({ where: { id: futuro.id } }),
    prisma.booking.findUniqueOrThrow({ where: { id: e.bookingId } }),
  ]);
  assert.equal(futuroDespues.status, "CANCELLED");
  assert.equal(pasadoDespues.status, "CONFIRMED", "el que ya pasó queda como registro");
  assert.deepEqual(google.eliminados, [futuro.googleEventId]);
  // Primero pierden el nombre los dos (si borrar falla, el cancelado ya no lo
  // tiene); después se borra el del cancelado.
  assert.deepEqual(
    google.renombrados.map((x) => x.eventId).sort(),
    [pasado.googleEventId, futuro.googleEventId].sort(),
  );
  assert.equal(
    await prisma.outboxEvent.count({ where: { organizationId: e.org.id } }),
    eventosAntes,
    "sin booking.cancelled: no dispara automatizaciones ni mensajes",
  );
  assert.equal(r.eventosDeGoogleLimpiados, 2);
});

test("automotora: el mismo borrado completo", async () => {
  const google = dobleDeGoogle();
  const r = await erasePersonalData(
    automotora.org.id,
    automotora.contactId,
    automotora.adminId,
    google.cliente,
  );
  assert.equal(r.eventosDeGoogleLimpiados, 1);
  assert.deepEqual(r.pendientes, []);
  await verificarBorradoCompleto(automotora, google.renombrados);
});

test("aislamiento: los borrados de las otras organizaciones no tocaron nada de esta", async () => {
  const contacto = await prisma.contact.findUniqueOrThrow({ where: { id: otra.contactId } });
  assert.equal(contacto.firstName, NOMBRE);
  assert.equal(contacto.leadNotes, `Habló ${NOMBRE} ${APELLIDO}`);
  assert.equal(contacto.personalDataErasedAt, null);
  const conversacion = await prisma.conversation.findUniqueOrThrow({
    where: { id: otra.conversationId },
  });
  assert.equal(conversacion.status, "ACTIVE");
  assert.ok(conversacion.brief);
  assert.equal(
    await prisma.contactChannelIdentity.count({ where: { contactId: otra.contactId } }),
    3,
  );

  // DAT-03 / DAT-04: la búsqueda por nombre completo, email o teléfono nunca
  // sale de la organización del contacto. Acá hay una persona con el MISMO
  // nombre completo, y nada suyo se tocó.
  const oportunidad = await prisma.opportunity.findUniqueOrThrow({
    where: { id: otra.opportunityId },
  });
  assert.equal(oportunidad.title, `Venta a ${NOMBRE} ${APELLIDO}`);
  const pregunta = await prisma.helpAssistantQuestion.findUniqueOrThrow({
    where: { id: otra.preguntaConCostoId },
  });
  assert.equal(pregunta.question, `¿Cómo cargo la venta de ${NOMBRE} ${APELLIDO}?`);
  assert.equal(
    await prisma.internalAgentMessage.count({ where: { organizationId: otra.org.id } }),
    3,
  );
  const noPromovido = await prisma.ingestionEvent.findUniqueOrThrow({
    where: { id: otra.eventoNoPromovidoId },
  });
  assert.equal(noPromovido.status, "FAILED");
  assert.deepEqual(noPromovido.rawPayload, { nombre: NOMBRE, telefono: TELEFONO_ESCRITO });
  assert.equal(await prisma.message.count({ where: { conversationId: otra.conversationId } }), 2);
});

test("sin Google conectado en la sede: el borrado se hace igual y el evento queda pendiente, en la respuesta y en el contacto", async () => {
  const google = dobleDeGoogle();
  const r = await erasePersonalData(otra.org.id, otra.contactId, otra.adminId, google.cliente);
  assert.deepEqual(r.pendientes, [
    { bookingId: otra.bookingId, motivo: MOTIVO_SIN_CONEXION_DE_GOOGLE },
  ]);
  assert.equal(r.eventosDeGoogleLimpiados, 0);
  assert.equal(google.renombrados.length, 0);
  const contacto = await prisma.contact.findUniqueOrThrow({ where: { id: otra.contactId } });
  assert.equal(contacto.firstName, MARCADOR_DE_DATO_BORRADO, "el borrado no esperó a Google");
  assert.deepEqual(contacto.personalDataErasePending, [
    { bookingId: otra.bookingId, motivo: MOTIVO_SIN_CONEXION_DE_GOOGLE },
  ]);
  assertSinRastro(await todoLoDeLaOrganizacion(otra), otra);
});

test("si Google falla: no frena el borrado y queda pendiente; repetirlo con Google sano lo limpia sin pisar la nota, la fecha ni quién", async () => {
  const e = await montar("CLINICA", { conGoogle: true, usuarios: 2 });
  const caido = dobleDeGoogle({ renombrarFalla: true });
  const r = await erasePersonalData(e.org.id, e.contactId, e.adminId, caido.cliente);
  assert.deepEqual(r.pendientes, [{ bookingId: e.bookingId, motivo: MOTIVO_GOOGLE_RECHAZO }]);
  const contacto = await prisma.contact.findUniqueOrThrow({ where: { id: e.contactId } });
  assert.equal(contacto.firstName, MARCADOR_DE_DATO_BORRADO);
  assert.deepEqual(contacto.personalDataErasePending, [
    { bookingId: e.bookingId, motivo: MOTIVO_GOOGLE_RECHAZO },
  ]);

  const [nota] = await prisma.message.findMany({ where: { conversationId: e.conversationId } });

  // Entre un borrado y otro cambia el nombre de quien hizo el primero: la nota
  // no se rearma, se conserva tal cual (revisión de #585).
  await prisma.user.update({ where: { id: e.adminId }, data: { fullName: "Nombre Cambiado" } });

  // Lo repite OTRA persona, con Google sano: limpia el evento y lo pendiente,
  // y nada más (revisión de #585).
  const otroUsuario = e.org.authIds[1];
  const sano = dobleDeGoogle();
  const otraVez = await erasePersonalData(e.org.id, e.contactId, otroUsuario, sano.cliente);
  assert.deepEqual(otraVez.pendientes, []);
  assert.equal(sano.renombrados.length, 1);
  assert.equal(otraVez.mensajesBorrados, 0, "la nota no se borra");
  const despues = await prisma.contact.findUniqueOrThrow({ where: { id: e.contactId } });
  assert.equal(despues.personalDataErasePending, null);
  assert.deepEqual(despues.personalDataErasedAt, contacto.personalDataErasedAt, "misma fecha");
  assert.equal(despues.personalDataErasedById, e.adminId, "quien lo hizo primero");
  const mensajes = await prisma.message.findMany({ where: { conversationId: e.conversationId } });
  assert.deepEqual(mensajes, [nota], "la misma nota, sin otra al lado");
});

// El caso de producción del 2026-10-12: un paciente con email y 3 turnos, sin
// conversaciones. El borrado son ~22 sentencias en serie dentro de UNA
// transacción; con la latencia de producción hasta la base (Supabase en São
// Paulo, pooler con pgbouncer: ~52 idas y vueltas) pasaba los 5 s por defecto
// de Prisma, vencía con P2028 y el usuario veía "conflicto temporal". Acá la
// demora la pone otra conexión que retiene la fila del contacto 6 s: la
// transacción del borrado dura lo mismo que en producción, sin depender de la
// red.
test("un borrado que tarda más de 5 s termina igual (P2028 en producción)", async () => {
  const org = await crearOrgDePrueba("borrado-completo", "COMPLETA", "CLINICA", 1);
  orgs.push(org);
  const organizationId = org.id;
  const branch = await createBranch(
    organizationId,
    { name: "Sede Centro", timezone: "America/Montevideo" },
    "CLINICA",
  );
  const contact = await prisma.contact.create({
    data: {
      organizationId,
      firstName: NOMBRE,
      lastName: APELLIDO,
      email: `anabela-${randomUUID().slice(0, 8)}@example.test`,
    },
  });
  const resource = await prisma.resource.create({
    data: { organizationId, branchId: branch.id, name: "Profesional", type: "PERSON" },
  });
  const serviceType = await prisma.serviceType.create({
    data: {
      organizationId,
      branchId: branch.id,
      resourceId: resource.id,
      name: "Consulta",
      durationMin: 30,
    },
  });
  for (let dia = 1; dia <= 3; dia++) {
    const inicio = new Date(Date.now() + dia * 86400_000);
    await prisma.booking.create({
      data: {
        organizationId,
        branchId: branch.id,
        serviceTypeId: serviceType.id,
        resourceId: resource.id,
        contactId: contact.id,
        startsAt: inicio,
        endsAt: new Date(inicio.getTime() + 1800_000),
      },
    });
  }

  let filaRetenida!: () => void;
  const retenida = new Promise<void>((resolve) => (filaRetenida = resolve));
  const reten = prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM contacts WHERE id = ${contact.id}::uuid FOR UPDATE`;
      filaRetenida();
      await new Promise((resolve) => setTimeout(resolve, 6_000));
    },
    { timeout: 15_000 },
  );
  await retenida;

  const r = await erasePersonalData(organizationId, contact.id, org.authIds[0]);
  await reten;

  assert.equal(r.contactId, contact.id);
  const despues = await prisma.contact.findUniqueOrThrow({ where: { id: contact.id } });
  assert.equal(despues.firstName, MARCADOR_DE_DATO_BORRADO);
  assert.equal(despues.lastName, MARCADOR_DE_DATO_BORRADO);
  assert.equal(despues.email, null);
  assert.notEqual(despues.personalDataErasedAt, null);
  assert.equal(despues.personalDataErasedById, org.authIds[0]);
  assert.equal(await prisma.booking.count({ where: { contactId: contact.id } }), 3);
});

test("servicios (D14): anonimiza matrícula, chasis y notas de sus vehículos y la nota de sus cambios de dueño; el vehículo queda", async () => {
  const org = await crearOrgDePrueba("borrado-completo", "COMPLETA", "AUTOMOTORA", 1);
  orgs.push(org);
  const organizationId = org.id;
  const [duena, comprador] = await Promise.all(
    ["Duena", "Comprador"].map((firstName) =>
      prisma.contact.create({ data: { organizationId, firstName, lastName: APELLIDO } }),
    ),
  );
  const suyo = await prisma.customerVehicle.create({
    data: {
      organizationId,
      contactId: duena.id,
      make: "Toyota",
      model: "Hilux",
      year: 2020,
      mileage: 50000,
      licensePlate: "sbc 9999",
      licensePlateNorm: "SBC9999",
      vin: "CHASIS9999",
      notes: `Lo trae ${NOMBRE}`,
    },
  });
  // Un vehículo que fue suyo y ahora es de otro: su matrícula es del dueño
  // nuevo y queda; la nota del cambio, donde figura ella, no.
  const vendido = await prisma.customerVehicle.create({
    data: {
      organizationId,
      contactId: comprador.id,
      make: "Fiat",
      model: "Uno",
      licensePlate: "AAA1111",
      licensePlateNorm: "AAA1111",
    },
  });
  await prisma.customerVehicleOwnerChange.create({
    data: {
      organizationId,
      customerVehicleId: vendido.id,
      kind: "CAMBIO_DE_DUENO",
      fromContactId: duena.id,
      toContactId: comprador.id,
      note: `${NOMBRE} se lo vendió`,
      changedById: org.authIds[0],
    },
  });

  // Una orden de ella, con daños y notas que la nombran (S4a).
  const branch = await createBranch(organizationId, { name: "Taller", timezone: "UTC" });
  const orden = await prisma.serviceOrder.create({
    data: {
      organizationId,
      number: 1,
      customerVehicleId: suyo.id,
      contactId: duena.id,
      branchId: branch.id,
      createdById: org.authIds[0],
      status: "ENTREGADO",
      deliveredAt: new Date(),
      mileageIn: 50000,
      damageNotes: `Rayón que hizo ${NOMBRE}`,
      notes: `Lo retira ${NOMBRE}`,
      amount: 1000,
      currency: "UYU",
    },
  });

  await erasePersonalData(organizationId, duena.id, org.authIds[0]);

  const despues = await prisma.customerVehicle.findUniqueOrThrow({ where: { id: suyo.id } });
  assert.equal(despues.licensePlate, null);
  assert.equal(despues.licensePlateNorm, null);
  assert.equal(despues.vin, null);
  assert.equal(despues.notes, null);
  assert.equal(despues.make, "Toyota", "el vehículo queda: los números del taller no cambian");
  assert.equal(despues.mileage, 50000);
  assert.equal(despues.deletedAt, null);
  const delComprador = await prisma.customerVehicle.findUniqueOrThrow({
    where: { id: vendido.id },
  });
  assert.equal(delComprador.licensePlate, "AAA1111", "lo del dueño nuevo no se toca");
  const [cambio] = await prisma.customerVehicleOwnerChange.findMany({
    where: { customerVehicleId: vendido.id },
  });
  assert.equal(cambio.note, null);
  const ordenDespues = await prisma.serviceOrder.findUniqueOrThrow({ where: { id: orden.id } });
  assert.equal(ordenDespues.damageNotes, null);
  assert.equal(ordenDespues.notes, null);
  assert.equal(ordenDespues.mileageIn, 50000, "la orden queda, con sus números");
  assert.equal(ordenDespues.amount?.toFixed(2), "1000.00");
});

// Revisión de #585: la búsqueda era un LIKE '%…%' y tocaba lo de otras
// personas cuyo nombre o email CONTIENE al de esta. Ahora va con límites de
// palabra (mencionDeLaPersona.ts); acá, contra Postgres, con los testigos que
// no se tienen que tocar.
test("límites de palabra: lo de «Mariana López», «juli…@» y un teléfono de otro país con los mismos últimos dígitos no se toca", async () => {
  const org = await crearOrgDePrueba("borrado-completo", "COMPLETA", "AUTOMOTORA", 1);
  orgs.push(org);
  const organizationId = org.id;
  const email = `ana-${randomUUID().slice(0, 8)}@example.test`;
  const ana = await prisma.contact.create({
    data: { organizationId, firstName: "Ana", lastName: "López", email, phone: "+59899000222" },
  });
  const agente = await prisma.internalAgent.create({
    data: {
      organizationId,
      name: "Interno",
      instructions: "Ayudá al equipo.",
      modelProvider: "openrouter",
      modelName: "doble/modelo",
    },
  });
  const mensaje = (content: string) =>
    prisma.internalAgentMessage.create({
      data: {
        organizationId,
        internalAgentId: agente.id,
        userId: org.authIds[0],
        senderType: "USER",
        content,
      },
    });
  const suyos = [
    await mensaje("Llamá a ANA LÓPEZ mañana"),
    await mensaje(`Escribile a ${email}.`),
    await mensaje("Su cel: 099 000 222"),
  ];
  const ajenos = [
    await mensaje("Llamá a Mariana López mañana"),
    await mensaje(`Escribile a juli${email}`),
    await mensaje("La de Buenos Aires: +54 99 000 222"),
  ];
  const source = await prisma.source.create({
    data: { organizationId, name: "Landing", type: "WEBHOOK" },
  });
  const evento = (correo: string) =>
    prisma.ingestionEvent.create({
      data: {
        organizationId,
        sourceId: source.id,
        externalId: `ev-${randomUUID().slice(0, 8)}`,
        rawPayload: { email: correo } as Prisma.InputJsonValue,
        status: "FAILED",
      },
    });
  const eventoSuyo = await evento(email);
  const eventoAjeno = await evento(`juli${email}`);

  const r = await erasePersonalData(organizationId, ana.id, org.authIds[0]);

  assert.equal(r.mensajesDelAgenteInternoBorrados, 3);
  for (const m of suyos) {
    assert.equal(await prisma.internalAgentMessage.count({ where: { id: m.id } }), 0, m.content);
  }
  for (const m of ajenos) {
    const despues = await prisma.internalAgentMessage.findUniqueOrThrow({ where: { id: m.id } });
    assert.equal(despues.content, m.content, "no se tocó");
  }
  assert.equal(r.eventosNoPromovidosAnonimizados, 1);
  const suyo = await prisma.ingestionEvent.findUniqueOrThrow({ where: { id: eventoSuyo.id } });
  assert.deepEqual(suyo.rawPayload, { erased: true });
  const ajeno = await prisma.ingestionEvent.findUniqueOrThrow({ where: { id: eventoAjeno.id } });
  assert.deepEqual(ajeno.rawPayload, { email: `juli${email}` });
});

// Revisión de #585: el teléfono con el prefijo agrupado ("+54 9 11 …") no se
// encontraba. Contra Postgres, con un testigo de otro país con los mismos
// últimos 8 dígitos.
test("teléfono argentino escrito agrupado, con o sin país, se encuentra; uno de México con los mismos dígitos no", async () => {
  const org = await crearOrgDePrueba("borrado-completo", "COMPLETA", "AUTOMOTORA", 1);
  orgs.push(org);
  const organizationId = org.id;
  const persona = await prisma.contact.create({
    data: { organizationId, firstName: "Persona", lastName: "Ejemplo", phone: "+5491123456789" },
  });
  const agente = await prisma.internalAgent.create({
    data: {
      organizationId,
      name: "Interno",
      instructions: "Ayudá al equipo.",
      modelProvider: "openrouter",
      modelName: "doble/modelo",
    },
  });
  const mensaje = (content: string) =>
    prisma.internalAgentMessage.create({
      data: {
        organizationId,
        internalAgentId: agente.id,
        userId: org.authIds[0],
        senderType: "USER",
        content,
      },
    });
  const suyos = [
    await mensaje("Su cel: +54 9 11 2345-6789"),
    await mensaje("Llamala al +54 11 2345-6789"),
    await mensaje("Fijo: 011 2345-6789"),
    await mensaje("Cel 11 2345-6789"),
  ];
  const ajeno = await mensaje("El de México: +52 1 55 2345 6789");

  const r = await erasePersonalData(organizationId, persona.id, org.authIds[0]);

  assert.equal(r.mensajesDelAgenteInternoBorrados, suyos.length);
  const queda = await prisma.internalAgentMessage.findMany({
    where: { organizationId },
    select: { id: true, content: true },
  });
  assert.deepEqual(queda, [{ id: ajeno.id, content: ajeno.content }]);
});
