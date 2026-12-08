import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import express from "express";
import { prisma } from "../lib/prisma";
import { healthRouter } from "../routes/health.routes";
import { UMBRALES_DE_LA_ALERTA } from "../services/alertaDeEnvios.service";
import { contarEnvios } from "./alertaDeEnvios.repository";

// ---------------------------------------------------------------------------
// Los conteos de la alerta de envíos (alertaDeEnvios.repository.ts) contra
// Postgres real, y la forma de GET /health/envios.
//
// Una organización normal y una de QA con la misma clase de filas: lo de QA
// no cuenta. Las filas se siembran con sus fechas puestas a mano (minutos
// atrás de ahora), con seguimientos de consultas y mensajes como
// representantes de las colas y de las respuestas del agente.
// ---------------------------------------------------------------------------

const MIN = 60_000;
const haceMin = (minutos: number) => new Date(Date.now() - minutos * MIN);

interface Org {
  id: string;
  branchId: string;
  agentId: string;
  contactId: string;
  conversationId: string;
  automationId: string;
}

const orgs: Org[] = [];
let normal: Org;
let qa: Org;

async function montarOrg(etiqueta: string, extra: { isDemo?: boolean; isQa?: boolean } = {}) {
  const org = await prisma.organization.create({
    data: {
      name: `Alerta ${etiqueta} ${randomUUID()}`,
      slug: `alerta-envios-${etiqueta}-${Date.now()}-${randomUUID().slice(0, 8)}`,
      ...extra,
    },
  });
  const organizationId = org.id;
  const branchId = (await prisma.branch.create({ data: { organizationId, name: "Centro" } })).id;
  const agentId = (
    await prisma.agent.create({
      data: {
        organizationId,
        branchId,
        name: "Agente",
        instructions: "x",
        modelProvider: "openrouter",
        modelName: "modelo/de-prueba",
        guardrails: {},
      },
    })
  ).id;
  const contactId = (
    await prisma.contact.create({
      data: { organizationId, firstName: "Cliente", lastName: "Prueba" },
    })
  ).id;
  const conversationId = (
    await prisma.conversation.create({
      data: { organizationId, branchId, agentId, contactId, channel: "WHATSAPP" },
    })
  ).id;
  const automationId = (
    await prisma.automation.create({
      data: {
        organizationId,
        name: "Seguimiento",
        triggerType: "test.trigger",
        actionType: "test.accion",
        actionConfig: {},
      },
    })
  ).id;
  const montada = {
    id: organizationId,
    branchId,
    agentId,
    contactId,
    conversationId,
    automationId,
  };
  orgs.push(montada);
  return montada;
}

async function seguimiento(
  o: Org,
  status: "PENDING" | "SENT" | "FAILED" | "CANCELLED",
  datos: { actualizadoHaceMin?: number; vencioHaceMin?: number; error?: string },
) {
  const evento = await prisma.outboxEvent.create({
    data: { organizationId: o.id, eventType: "test.evento", payload: {} },
  });
  return prisma.inquiryFollowUp.create({
    data: {
      organizationId: o.id,
      automationId: o.automationId,
      contactId: o.contactId,
      conversationId: o.conversationId,
      branchId: o.branchId,
      channel: "WHATSAPP",
      outboxEventId: evento.id,
      kind: "WHATSAPP",
      lastInboundAt: haceMin(120),
      scheduledFor: haceMin(60),
      nextAttemptAt: haceMin(datos.vencioHaceMin ?? 0),
      status,
      lastError: datos.error ?? null,
      updatedAt: haceMin(datos.actualizadoHaceMin ?? 0),
    },
  });
}

function mensaje(
  o: Org,
  datos: {
    direction: "INBOUND" | "OUTBOUND";
    senderType: "CONTACT" | "AGENT" | "AUTOMATION";
    deliveryStatus?: "SENT" | "FAILED";
    deliveryError?: string;
  },
) {
  return prisma.message.create({
    data: {
      organizationId: o.id,
      conversationId: o.conversationId,
      content: "hola",
      ...datos,
    },
  });
}

async function trabajoEntrante(
  o: Org,
  status: "PENDING" | "DONE" | "FAILED",
  datos: { creadoHaceMin: number; proximoIntento?: Date },
) {
  const entrante = await mensaje(o, { direction: "INBOUND", senderType: "CONTACT" });
  return prisma.agentInboundJob.create({
    data: {
      organizationId: o.id,
      messageId: entrante.id,
      channel: "WHATSAPP",
      channelAccountId: "phone-de-prueba",
      externalUserId: "usuario-de-prueba",
      status,
      nextAttemptAt: datos.proximoIntento ?? null,
      createdAt: haceMin(datos.creadoHaceMin),
      updatedAt: haceMin(0),
    },
  });
}

async function sembrar(o: Org) {
  // Colas: 2 enviados y 3 fallidos en la ventana (uno por la ventana de 24 h,
  // que es esperable), uno fallido fuera de la ventana y uno cancelado.
  await seguimiento(o, "SENT", { actualizadoHaceMin: 5 });
  await seguimiento(o, "SENT", { actualizadoHaceMin: 10 });
  await seguimiento(o, "FAILED", {
    actualizadoHaceMin: 5,
    error: "WhatsApp Graph API returned 500",
  });
  await seguimiento(o, "FAILED", {
    actualizadoHaceMin: 20,
    error: "WhatsApp Graph API returned 400",
  });
  await seguimiento(o, "FAILED", {
    actualizadoHaceMin: 5,
    error: "(131047) Re-engagement message",
  });
  await seguimiento(o, "FAILED", { actualizadoHaceMin: 45, error: "fuera de la ventana" });
  await seguimiento(o, "CANCELLED", { actualizadoHaceMin: 5, error: "No tiene teléfono" });
  // Pendientes: uno vencido hace 20 min (el worker no lo tomó) y otro hace 5
  // (todavía en término).
  await seguimiento(o, "PENDING", { vencioHaceMin: 20 });
  await seguimiento(o, "PENDING", { vencioHaceMin: 5 });

  // Respuestas: del agente, una enviada y una fallida; un aviso automático que
  // nació FAILED sin intentar salir no cuenta.
  await mensaje(o, { direction: "OUTBOUND", senderType: "AGENT", deliveryStatus: "SENT" });
  await mensaje(o, {
    direction: "OUTBOUND",
    senderType: "AGENT",
    deliveryStatus: "FAILED",
    deliveryError: "Meta no respondió",
  });
  await mensaje(o, {
    direction: "OUTBOUND",
    senderType: "AUTOMATION",
    deliveryStatus: "FAILED",
    deliveryError: "El agente de esta conversación ya no tiene un número de WhatsApp",
  });

  // Cola entrante: uno esperando hace 15 min (atascado), uno que reintenta más
  // tarde (no está atascado aunque haya nacido hace 15), uno fallido y uno
  // terminado.
  await trabajoEntrante(o, "PENDING", { creadoHaceMin: 15 });
  await trabajoEntrante(o, "PENDING", {
    creadoHaceMin: 15,
    proximoIntento: new Date(Date.now() + 5 * MIN),
  });
  await trabajoEntrante(o, "FAILED", { creadoHaceMin: 3 });
  await trabajoEntrante(o, "DONE", { creadoHaceMin: 2 });
}

before(async () => {
  process.env.LOG_LEVEL = "fatal";
  normal = await montarOrg("normal");
  qa = await montarOrg("qa", { isDemo: true, isQa: true });
  await sembrar(normal);
  await sembrar(qa);
});

after(async () => {
  for (const o of orgs) {
    const organizationId = o.id;
    await prisma.agentInboundJob.deleteMany({ where: { organizationId } });
    await prisma.inquiryFollowUp.deleteMany({ where: { organizationId } });
    await prisma.outboxEvent.deleteMany({ where: { organizationId } });
    await prisma.message.deleteMany({ where: { organizationId } });
    await prisma.conversation.deleteMany({ where: { organizationId } });
    await prisma.agent.deleteMany({ where: { organizationId } });
    await prisma.automation.deleteMany({ where: { organizationId } });
    await prisma.contact.deleteMany({ where: { organizationId } });
    await prisma.branch.deleteMany({ where: { organizationId } });
    await prisma.organization.delete({ where: { id: organizationId } });
  }
});

test("cuenta las fallas, los intentos, los entrantes atascados y los vencidos de la organización", async () => {
  const c = await contarEnvios(UMBRALES_DE_LA_ALERTA, { soloOrganizaciones: [normal.id] });

  // Colas: 2 SENT + 3 FAILED en la ventana; respuestas: 1 SENT + 1 FAILED.
  assert.equal(c.salientes.intentos, 7);
  // Sin la de 24 h ni el aviso automático: 2 de la cola + 1 del agente.
  assert.equal(c.salientes.fallas, 3);
  assert.equal(c.entrantes.fallidos, 1);
  assert.equal(c.entrantes.atascados, 1);
  assert.ok(c.entrantes.minutosDelMasViejo !== null && c.entrantes.minutosDelMasViejo >= 14);
  assert.equal(c.vencidos.cantidad, 1);
  assert.ok(c.vencidos.minutosDelMasViejo !== null && c.vencidos.minutosDelMasViejo >= 19);
});

test("lo de una organización de QA no cuenta", async () => {
  const soloQa = await contarEnvios(UMBRALES_DE_LA_ALERTA, { soloOrganizaciones: [qa.id] });
  assert.deepEqual(soloQa, {
    salientes: { fallas: 0, intentos: 0 },
    entrantes: { fallidos: 0, atascados: 0, minutosDelMasViejo: null },
    vencidos: { cantidad: 0, minutosDelMasViejo: null },
  });

  const lasDos = await contarEnvios(UMBRALES_DE_LA_ALERTA, {
    soloOrganizaciones: [normal.id, qa.id],
  });
  const soloNormal = await contarEnvios(UMBRALES_DE_LA_ALERTA, {
    soloOrganizaciones: [normal.id],
  });
  assert.deepEqual(lasDos, soloNormal);
});

test("GET /health/envios dice solo el estado, sin chequeos ni números", async () => {
  const app = express();
  app.use(healthRouter);
  const server = app.listen(0);
  try {
    await new Promise<void>((r) => server.once("listening", () => r()));
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/health/envios`);
    const cuerpo = (await res.json()) as Record<string, unknown>;

    // La base de test tiene lo que dejaron otros archivos: el estado puede ser
    // cualquiera de los dos, pero la forma es siempre la misma.
    assert.deepEqual(Object.keys(cuerpo), ["status"]);
    assert.ok(cuerpo.status === "ok" || cuerpo.status === "alerta");
    assert.equal(res.status, cuerpo.status === "ok" ? 200 : 503);
    assert.equal(res.headers.get("cache-control"), "no-store");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
