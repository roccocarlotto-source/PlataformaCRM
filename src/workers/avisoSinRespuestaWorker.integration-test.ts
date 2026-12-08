import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { prisma } from "../lib/prisma";
import { getSupabaseAdmin } from "../lib/supabaseAdmin";
import { transferConversationToHuman } from "../repositories/conversation.repository";
import { findRoleByName } from "../repositories/role.repository";
import {
  AVISO_SIN_RESPUESTA,
  MOTIVO_VENTANA_CERRADA,
  conversacionesConPedidoSinResponder,
} from "../services/avisoSinRespuesta.service";
import {
  avisarSiNadieRespondio,
  type DepsDeRespuestaHumana,
} from "../services/conversationReply.service";
import type { SendWhatsappTextInput } from "../services/whatsappGraph.service";
import { REGLA_URGENCIA_DE_SALUD } from "../clinicas/reglasDeClinica";
import { MOTIVO_URGENCIA_DE_SALUD } from "../clinicas/config/mensajesDeSalud";
import { AUDITORIA_DE_REGLA_DEL_RUBRO } from "../services/reglasDelRubro";
import { drenarAvisosSinRespuesta } from "./avisoSinRespuestaWorker";

// ---------------------------------------------------------------------------
// El aviso automático si nadie responde a una derivación
// (avisoSinRespuestaWorker.ts), contra Postgres real. El envío por la Graph
// API es un doble: nunca se manda un WhatsApp.
//
// Lo que se prueba:
//   1. Derivada hace más de los minutos del agente y sin respuesta: sale el
//      aviso por WhatsApp, la conversación vuelve al agente, queda la tarea y
//      la marca "sin responder".
//   2. Si una persona respondió a tiempo, no pasa nada.
//   3. Todavía no se cumplieron los minutos: no pasa nada.
//   4. Dos pasadas: un solo aviso.
//   5. El agente con el aviso desactivado (NULL o 0): no pasa nada.
//   6. La ventana de 24 h de WhatsApp cerrada: el aviso no sale (FAILED con el
//      motivo), igual que en "Devolver al agente".
//   7. Las derivadas antes de la columna (transferredToHumanAt NULL): no.
//   8. La derivación del agente escribe transferredToHumanAt.
//   9. Vencida hace demasiado (el proceso durmió): vuelve al agente y queda la
//      tarea, pero al cliente no se le escribe.
//  10. Con el agente apagado o sin el canal: sigue esperando a una persona.
// ---------------------------------------------------------------------------

const MINUTO = 60 * 1000;
const HORA = 60 * MINUTO;

const envios: SendWhatsappTextInput[] = [];
const deps: DepsDeRespuestaHumana = {
  accessToken: () => "token-de-prueba",
  sendText: (input) => {
    envios.push(input);
    return Promise.resolve({ wamid: `wamid.${randomUUID()}` });
  },
  pageAccessToken: () => Promise.reject(new Error("este archivo no manda por Meta")),
  sendMetaText: () => Promise.reject(new Error("este archivo no manda por Meta")),
};

let orgId: string;
let branchId: string;
let adminAuthId: string;
let adminId: string;

// Un agente por test: los minutos son del agente.
async function crearAgente(minutos: number | null = 15) {
  return prisma.agent.create({
    data: {
      organizationId: orgId,
      branchId,
      name: `Vera ${randomUUID().slice(0, 6)}`,
      instructions: "Atendé consultas.",
      modelProvider: "openrouter",
      modelName: "test/model",
      enabledTools: [],
      guardrails: {},
      channels: ["WHATSAPP"],
      whatsappPhoneNumberId: `9${Date.now()}${Math.floor(Math.random() * 1e6)}`.slice(0, 18),
      unansweredHandoffNoticeMinutes: minutos,
    },
  });
}

interface OpcionesDeDerivada {
  agentId: string;
  // Hace cuánto la derivó el agente; null = derivada antes de la columna.
  derivadaHace?: number | null;
  // Hace cuánto escribió el cliente por última vez.
  ultimoEntranteHace?: number;
}

async function crearDerivada(opciones: OpcionesDeDerivada) {
  const contacto = await prisma.contact.create({
    data: { organizationId: orgId, firstName: "Cliente", lastName: randomUUID().slice(0, 6) },
  });
  const derivadaHace = opciones.derivadaHace === undefined ? 20 * MINUTO : opciones.derivadaHace;
  const conversation = await prisma.conversation.create({
    data: {
      organizationId: orgId,
      branchId,
      agentId: opciones.agentId,
      contactId: contacto.id,
      channel: "WHATSAPP",
      status: "TRANSFERRED_TO_HUMAN",
      externalThreadId: `598${Math.floor(Math.random() * 1e8)}`,
      transferredToHumanAt: derivadaHace === null ? null : new Date(Date.now() - derivadaHace),
    },
  });
  await prisma.message.create({
    data: {
      organizationId: orgId,
      conversationId: conversation.id,
      direction: "INBOUND",
      senderType: "CONTACT",
      content: "Quiero hablar con una persona",
      createdAt: new Date(Date.now() - (opciones.ultimoEntranteHace ?? 21 * MINUTO)),
    },
  });
  return { id: conversation.id, contactId: contacto.id };
}

function drenar() {
  return drenarAvisosSinRespuesta({
    organizationId: orgId,
    avisar: (organizationId, conversationId, ahora) =>
      avisarSiNadieRespondio(organizationId, conversationId, ahora, deps),
  });
}

function avisosDe(conversationId: string) {
  return prisma.message.findMany({
    where: { organizationId: orgId, conversationId, senderType: "AUTOMATION" },
  });
}

async function estadoDe(conversationId: string) {
  return (await prisma.conversation.findUniqueOrThrow({ where: { id: conversationId } })).status;
}

before(async () => {
  process.env.LOG_LEVEL = "fatal";
  const org = await prisma.organization.create({
    data: {
      name: `Aviso ${randomUUID()}`,
      slug: `aviso-${Date.now()}-${randomUUID().slice(0, 8)}`,
    },
  });
  orgId = org.id;
  branchId = (
    await prisma.branch.create({
      data: { organizationId: orgId, name: "Centro", timezone: "America/Montevideo" },
    })
  ).id;

  // Un ADMIN: la tarea de "contactar al cliente" va a él cuando la derivación
  // no dejó ninguna.
  const email = `aviso-admin-${Date.now()}-${randomUUID().slice(0, 8)}@example.test`;
  const { data, error } = await getSupabaseAdmin().auth.admin.createUser({
    email,
    password: "Aviso-test-password-123!",
    email_confirm: true,
  });
  if (error || !data.user) {
    throw new Error(`No se pudo crear el usuario de Supabase Auth: ${error?.message}`);
  }
  adminAuthId = data.user.id;
  const rol = await findRoleByName("ADMIN");
  if (!rol) throw new Error("No está sembrado el rol ADMIN. Abortando.");
  adminId = (
    await prisma.user.create({
      data: { id: data.user.id, organizationId: orgId, roleId: rol.id, email, fullName: "Admin" },
    })
  ).id;
});

beforeEach(() => {
  envios.length = 0;
});

after(async () => {
  if (orgId) {
    await prisma.activity.deleteMany({ where: { organizationId: orgId } });
    await prisma.message.deleteMany({ where: { organizationId: orgId } });
    await prisma.conversation.deleteMany({ where: { organizationId: orgId } });
    await prisma.agent.deleteMany({ where: { organizationId: orgId } });
    await prisma.contact.deleteMany({ where: { organizationId: orgId } });
    await prisma.branch.deleteMany({ where: { organizationId: orgId } });
    await prisma.user.deleteMany({ where: { organizationId: orgId } });
    await prisma.organization.delete({ where: { id: orgId } });
  }
  if (adminAuthId) await getSupabaseAdmin().auth.admin.deleteUser(adminAuthId);
});

test("1. nadie respondió en los minutos del agente: sale el aviso, vuelve al agente, queda la tarea y la marca", async () => {
  const agente = await crearAgente(15);
  const conv = await crearDerivada({ agentId: agente.id });

  const resumen = await drenar();

  assert.equal(resumen.avisados, 1);
  assert.equal(envios.length, 1);
  assert.equal(envios[0].body, AVISO_SIN_RESPUESTA, "el mismo aviso que #381");
  assert.equal(envios[0].phoneNumberId, agente.whatsappPhoneNumberId);
  assert.equal(await estadoDe(conv.id), "ACTIVE", "la conversación vuelve al agente");
  const [aviso] = await avisosDe(conv.id);
  assert.equal(aviso.deliveryStatus, "SENT");
  assert.match(aviso.externalMessageId ?? "", /^wamid\./);

  const tareas = await prisma.activity.findMany({
    where: { organizationId: orgId, contactId: conv.contactId },
  });
  assert.equal(tareas.length, 1);
  assert.equal(tareas[0].assigneeId, adminId);
  assert.equal(tareas[0].authorId, adminId, "sin actor: el autor es el mismo ADMIN");

  const marcadas = await conversacionesConPedidoSinResponder(orgId, [conv]);
  assert.equal(marcadas.has(conv.id), true);
});

test("2. una persona respondió antes de los minutos: no pasa nada", async () => {
  const agente = await crearAgente(15);
  const conv = await crearDerivada({ agentId: agente.id });
  await prisma.message.create({
    data: {
      organizationId: orgId,
      conversationId: conv.id,
      direction: "OUTBOUND",
      senderType: "HUMAN",
      senderUserId: adminId,
      content: "Hola, te escribo yo",
      createdAt: new Date(Date.now() - 10 * MINUTO),
    },
  });

  const resumen = await drenar();

  assert.equal(resumen.avisados, 0);
  assert.equal(envios.length, 0);
  assert.equal(await estadoDe(conv.id), "TRANSFERRED_TO_HUMAN");
  assert.equal((await avisosDe(conv.id)).length, 0);
});

test("3. todavía no se cumplieron los minutos: no pasa nada", async () => {
  const agente = await crearAgente(15);
  const conv = await crearDerivada({ agentId: agente.id, derivadaHace: 5 * MINUTO });

  await drenar();

  assert.equal(envios.length, 0);
  assert.equal(await estadoDe(conv.id), "TRANSFERRED_TO_HUMAN");
});

test("4. dos pasadas del worker: un solo aviso", async () => {
  const agente = await crearAgente(15);
  const conv = await crearDerivada({ agentId: agente.id });

  await drenar();
  const segunda = await drenar();

  assert.equal(segunda.avisados, 0);
  assert.equal(envios.length, 1);
  assert.equal((await avisosDe(conv.id)).length, 1);
  // Y la llamada directa, como la de otra instancia que la eligió en la misma
  // pasada, tampoco avisa de nuevo: ya está ACTIVE.
  assert.equal(await avisarSiNadieRespondio(orgId, conv.id, new Date(), deps), "no-corresponde");
  assert.equal(envios.length, 1);
});

test("5. agente con el aviso desactivado (vacío o 0): no pasa nada", async () => {
  for (const minutos of [null, 0]) {
    const agente = await crearAgente(minutos);
    const conv = await crearDerivada({ agentId: agente.id, derivadaHace: 2 * HORA });

    await drenar();

    assert.equal(envios.length, 0, `con ${String(minutos)}`);
    assert.equal(await estadoDe(conv.id), "TRANSFERRED_TO_HUMAN");
    assert.equal(
      await avisarSiNadieRespondio(orgId, conv.id, new Date(), deps),
      "no-corresponde",
      "la decisión bajo el lock también lo respeta",
    );
  }
});

test("6. ventana de 24 h cerrada: el aviso no sale (FAILED con el motivo), igual que #381", async () => {
  // 10 horas de plazo: una derivación de hace 25 h sigue dentro del tope de
  // antigüedad (30 h) y la ventana de WhatsApp ya está cerrada.
  const agente = await crearAgente(600);
  const conv = await crearDerivada({
    agentId: agente.id,
    derivadaHace: 25 * HORA,
    ultimoEntranteHace: 25 * HORA,
  });

  const resumen = await drenar();

  assert.equal(resumen.avisados, 1);
  assert.equal(envios.length, 0, "no se manda nada por WhatsApp");
  const [aviso] = await avisosDe(conv.id);
  assert.equal(aviso.deliveryStatus, "FAILED");
  assert.equal(aviso.deliveryError, MOTIVO_VENTANA_CERRADA);
  assert.equal(await estadoDe(conv.id), "ACTIVE");
});

test("7. derivada antes de la columna (sin transferredToHumanAt): no recibe el aviso automático", async () => {
  const agente = await crearAgente(15);
  const conv = await crearDerivada({ agentId: agente.id, derivadaHace: null });

  await drenar();

  assert.equal(envios.length, 0);
  assert.equal(await estadoDe(conv.id), "TRANSFERRED_TO_HUMAN");
});

test("8. la derivación del agente anota desde cuándo cuentan los minutos", async () => {
  const agente = await crearAgente(15);
  const conv = await crearDerivada({ agentId: agente.id, derivadaHace: null });
  await prisma.conversation.update({ where: { id: conv.id }, data: { status: "ACTIVE" } });
  const antes = Date.now();

  const transicion = await transferConversationToHuman(conv.id, orgId, null);

  assert.equal(transicion.count, 1);
  const fila = await prisma.conversation.findUniqueOrThrow({ where: { id: conv.id } });
  assert.equal(fila.status, "TRANSFERRED_TO_HUMAN");
  assert.ok(fila.transferredToHumanAt);
  assert.ok(fila.transferredToHumanAt.getTime() >= antes - 1000);
});

// FABLE-G-02 / OPUS-D-02 (docs-privados, local): el proceso despierta horas
// después. Antes, cada derivación vieja recibía el aviso de golpe.
test("9. vencida hace demasiado: vuelve al agente y queda la tarea, sin escribirle al cliente", async () => {
  const agente = await crearAgente(15);
  // 15 minutos de plazo: el aviso vale hasta los 45. Esta venció hace 5 horas.
  const tarde = await crearDerivada({ agentId: agente.id, derivadaHace: 5 * HORA });
  // Y una que todavía está a tiempo, en la misma pasada: esa sí recibe el aviso.
  const aTiempo = await crearDerivada({ agentId: agente.id, derivadaHace: 40 * MINUTO });

  const resumen = await drenar();

  assert.equal(resumen.tardios, 1);
  assert.equal(resumen.avisados, 1);
  assert.equal(envios.length, 1, "un solo WhatsApp: el de la que estaba a tiempo");
  assert.equal((await avisosDe(tarde.id)).length, 0, "ningún aviso en el hilo de la vieja");
  assert.equal((await avisosDe(aTiempo.id)).length, 1);
  assert.equal(await estadoDe(tarde.id), "ACTIVE", "igual vuelve al agente");

  const tareas = await prisma.activity.findMany({
    where: { organizationId: orgId, contactId: tarde.contactId, type: "TASK" },
  });
  assert.equal(tareas.length, 1, "la tarea para el vendedor queda");
  assert.equal(tareas[0].assigneeId, adminId);
  assert.equal(tareas[0].completedAt, null);

  // Otra pasada no la vuelve a elegir ni crea otra tarea.
  const segunda = await drenar();
  assert.equal(segunda.tardios, 0);
  assert.equal(
    await prisma.activity.count({ where: { organizationId: orgId, contactId: tarde.contactId } }),
    1,
  );
});

// OPUS-I-01 (docs-privados, local): la conversación de un agente apagado
// espera a una persona. El aviso la devolvería a un agente que no contesta.
test("10. agente apagado o sin el canal: no hay aviso y la conversación sigue esperando a una persona", async () => {
  const apagado = await crearAgente(15);
  await prisma.agent.update({ where: { id: apagado.id }, data: { isActive: false } });
  const sinCanal = await crearAgente(15);
  await prisma.agent.update({ where: { id: sinCanal.id }, data: { channels: ["WEB"] } });

  for (const agente of [apagado, sinCanal]) {
    const conv = await crearDerivada({ agentId: agente.id });

    const resumen = await drenar();

    assert.equal(resumen.avisados + resumen.tardios, 0);
    assert.equal(envios.length, 0);
    assert.equal((await avisosDe(conv.id)).length, 0);
    assert.equal(await estadoDe(conv.id), "TRANSFERRED_TO_HUMAN");
    assert.equal(
      await avisarSiNadieRespondio(orgId, conv.id, new Date(), deps),
      "no-corresponde",
      "la decisión bajo el lock también lo respeta",
    );
  }
});

// El saliente del agente que deja la guarda de urgencia de una clínica: el
// mensaje del 911 con la marca de la regla en toolCalls, la misma forma que
// marcaDeReglaDelRubro (agentOrchestration.service.ts).
async function mensajeDeUrgencia(
  conversationId: string,
  hace: number,
  regla = REGLA_URGENCIA_DE_SALUD,
) {
  await prisma.message.create({
    data: {
      organizationId: orgId,
      conversationId,
      direction: "OUTBOUND",
      senderType: "AGENT",
      content: "Si es una urgencia, llamá ya al 911.",
      toolCalls: [
        {
          id: `${AUDITORIA_DE_REGLA_DEL_RUBRO}-entrada`,
          name: AUDITORIA_DE_REGLA_DEL_RUBRO,
          arguments: { regla, capa: "entrada", motivo: MOTIVO_URGENCIA_DE_SALUD },
          allowed: true,
        },
      ],
      createdAt: new Date(Date.now() - hace),
    },
  });
}

test("11. derivada por una urgencia de salud: sin aviso, sigue derivada y no vuelve al agente; las otras sí lo reciben", async () => {
  const agente = await crearAgente(15);
  const urgencia = await crearDerivada({ agentId: agente.id });
  // La marca va justo después de la derivación, como en el turno real
  // (ejecutarHandoff y después el mensaje).
  await mensajeDeUrgencia(urgencia.id, 20 * MINUTO - 1000);
  const comun = await crearDerivada({ agentId: agente.id });

  const resumen = await drenar();

  assert.equal(resumen.avisados, 1, "solo la derivación común");
  assert.equal(resumen.descartados, 0, "la de urgencia ni siquiera es candidata");
  assert.equal((await avisosDe(urgencia.id)).length, 0);
  assert.equal(await estadoDe(urgencia.id), "TRANSFERRED_TO_HUMAN");
  assert.equal(
    await prisma.activity.count({
      where: { organizationId: orgId, contactId: urgencia.contactId },
    }),
    0,
    "no se agrega la tarea de 'sin respuesta': la urgente ya está",
  );
  assert.equal(
    await avisarSiNadieRespondio(orgId, urgencia.id, new Date(), deps),
    "no-corresponde",
    "la decisión bajo el lock también lo respeta",
  );
  assert.equal(envios.length, 1);
  assert.equal((await avisosDe(comun.id)).length, 1);
  assert.equal(await estadoDe(comun.id), "ACTIVE");
});

test("12. la urgencia fue en una derivación anterior: la derivación nueva sí recibe el aviso", async () => {
  const agente = await crearAgente(15);
  // Urgencia hace 2 h; después volvió al agente y hace 20 min se derivó de
  // nuevo por otro motivo.
  const conv = await crearDerivada({ agentId: agente.id });
  await mensajeDeUrgencia(conv.id, 2 * HORA);

  const resumen = await drenar();

  assert.equal(resumen.avisados, 1);
  assert.equal((await avisosDe(conv.id)).length, 1);
  assert.equal(await estadoDe(conv.id), "ACTIVE");
});

test("13. otra regla del rubro (consulta clínica) no apaga el aviso", async () => {
  const agente = await crearAgente(15);
  const conv = await crearDerivada({ agentId: agente.id });
  await mensajeDeUrgencia(conv.id, 20 * MINUTO - 1000, "consulta_clinica");

  const resumen = await drenar();

  assert.equal(resumen.avisados, 1);
  assert.equal((await avisosDe(conv.id)).length, 1);
});
