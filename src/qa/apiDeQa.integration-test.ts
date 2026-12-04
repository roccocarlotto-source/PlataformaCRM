import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Prisma } from "@prisma/client";
import express from "express";
import { registrarAtendidoEnLaApiDeQa } from "../clinicas/apiDeQa";
import { prisma } from "../lib/prisma";
import { getSupabaseAdmin } from "../lib/supabaseAdmin";
import { errorHandler } from "../middlewares/errorHandler";
import { notFound } from "../middlewares/notFound";
import { createAgentInboundJob } from "../repositories/agentInboundJob.repository";
import { findRoleByName } from "../repositories/role.repository";
import { registrarEntrante } from "../services/agentOrchestration.service";
import { createBranch } from "../services/branch.service";
import {
  resetLlmProviderParaTests,
  setLlmProviderForTests,
  type LlmProvider,
} from "../services/llmProvider.service";
import { PREFIJO_DEL_ID_SIMULADO } from "../services/modoDemo.service";
import { createResource } from "../services/resource.service";
import { createServiceType } from "../services/serviceType.service";
import { ejecutarPurga } from "../services/testOrganizationsPurge.service";
import { drenarTurnosPendientes, type DepsDeEnvio } from "../workers/agentInboundWorker";
import { crearRouterDeQa } from "./apiDeQa.routes";
import { cuentaDeQa, DESCRIPCION_DEL_MONITOREO } from "./apiDeQa.service";
import { hashDelSecretoDeQa } from "./autenticacion";

// ---------------------------------------------------------------------------
// La API de QA contra Postgres y GoTrue locales (docs/monitoreo-sintetico.md
// §4.5). EL TEST QUE BLOQUEA EL MERGE es el de "imposible apuntarla a una
// organización de cliente": con el secreto correcto y la API prendida, cada
// ruta recibe ids de agente, conversación, turno y contacto/teléfono de una
// organización de CLIENTE y de una demo de VENTA (demo sin is_qa), y contesta
// exactamente lo mismo que con un id que no existe; y esas organizaciones
// quedan sin cambios (mismos conteos antes y después). Además, el camino feliz
// contra una organización de QA: el entrante inyectado pasa por el camino del
// webhook (entrante + job, dedup por wamid), la respuesta del worker sale
// simulada (id `demo:`) y completar un turno lo marca atendido.
//
// La API se monta prendida en una app propia (la de app.ts lee el entorno, que
// en los tests la deja apagada; eso lo cubre apiDeQa.test.ts).
//
// LIMPIEZA: el slug `api-qa-…` está en PATRONES_DE_SLUG_DE_PRUEBA; el after()
// corre la purga acotada a las organizaciones de este archivo.
// ---------------------------------------------------------------------------

const SECRETO = `secreto-qa-${randomUUID()}`;
let base: string;
let cerrar: (() => Promise<void>) | undefined;

const RESPUESTA_DEL_MODELO = "¡Hola! Sí, tenemos turnos esta semana.";
const proveedor: LlmProvider = {
  name: "guionado",
  complete: () => Promise.resolve({ text: RESPUESTA_DEL_MODELO, toolCalls: [] }),
};

interface Org {
  clave: string;
  organizationId: string;
  agentId: string;
  contactId: string;
  telefono: string;
  conversationId: string;
  bookingId: string;
}

const orgs: string[] = [];
let qa: Org;
let cliente: Org;
let venta: Org;

async function montarOrg(clave: string, banderas: { isDemo: boolean; isQa: boolean }) {
  const org = await prisma.organization.create({
    data: {
      name: `Clínica Ejemplo ${clave} ${randomUUID().slice(0, 8)}`,
      slug: `api-qa-${clave}-${Date.now()}-${randomUUID().slice(0, 8)}`,
      industry: "CLINICA",
      ...banderas,
    },
  });
  orgs.push(org.id);
  const rol = await findRoleByName("ADMIN");
  if (!rol) throw new Error("No está sembrado el rol ADMIN");
  const email = `api-qa-${clave}-${Date.now()}-${randomUUID().slice(0, 8)}@example.test`;
  const { data, error } = await getSupabaseAdmin().auth.admin.createUser({
    email,
    email_confirm: true,
  });
  if (error || !data.user) throw new Error(`createUser: ${error?.message}`);
  await prisma.user.create({
    data: {
      id: data.user.id,
      organizationId: org.id,
      roleId: rol.id,
      email,
      fullName: "Administración",
    },
  });
  const sede = await createBranch(
    org.id,
    { name: "Sede Centro", timezone: "America/Montevideo" },
    "CLINICA",
  );
  const profesional = await createResource(org.id, {
    branchId: sede.id,
    name: "Dra. Ana Ejemplo",
    type: "PERSON",
  });
  const prestacion = await createServiceType(org.id, {
    branchId: sede.id,
    resourceId: profesional.id,
    name: "Consulta",
    durationMin: 30,
  });
  const telefono = `5989${randomInt(1_000_000, 9_999_999)}`;
  const contacto = await prisma.contact.create({
    data: {
      organizationId: org.id,
      firstName: "Martina",
      lastName: "Ejemplo",
      phone: `+${telefono}`,
      source: "WhatsApp",
    },
  });
  // El de cliente tiene número (como uno real); las demos no pueden tenerlo.
  const agente = await prisma.agent.create({
    data: {
      organizationId: org.id,
      branchId: sede.id,
      name: "Recepción virtual",
      instructions: "Sos la recepción virtual de la clínica.",
      modelProvider: "openrouter",
      modelName: "doble/modelo",
      enabledTools: [],
      channels: ["WHATSAPP"],
      ...(banderas.isDemo
        ? {}
        : { whatsappPhoneNumberId: `9${randomInt(100_000_000, 999_999_999)}` }),
      guardrails: {} as Prisma.InputJsonValue,
    },
  });
  // Una conversación con un entrante, su job y una respuesta.
  const { entrante, conversation } = await registrarEntrante({
    organizationId: org.id,
    agentId: agente.id,
    branchId: sede.id,
    contactId: contacto.id,
    channel: "WHATSAPP",
    texto: "Hola, ¿tienen turno?",
    externalThreadId: telefono,
    externalMessageId: `wamid.previo.${randomUUID()}`,
  });
  await createAgentInboundJob({
    organizationId: org.id,
    messageId: entrante.id,
    channelAccountId: agente.whatsappPhoneNumberId ?? cuentaDeQa(agente.id),
    externalUserId: telefono,
  });
  await prisma.message.create({
    data: {
      organizationId: org.id,
      conversationId: conversation.id,
      direction: "OUTBOUND",
      senderType: "AGENT",
      content: "Sí, ¿qué día te queda bien?",
      deliveryStatus: "SENT",
      externalMessageId: `wamid.respuesta.${randomUUID()}`,
    },
  });
  // Un turno que ya empezó: si la guarda fallara, completarlo funcionaría.
  const ahora = Date.now();
  const turno = await prisma.booking.create({
    data: {
      organizationId: org.id,
      branchId: sede.id,
      serviceTypeId: prestacion.id,
      resourceId: profesional.id,
      contactId: contacto.id,
      startsAt: new Date(ahora - 2 * 60 * 60 * 1000),
      endsAt: new Date(ahora - 90 * 60 * 1000),
      status: "CONFIRMED",
    },
  });
  return {
    clave,
    organizationId: org.id,
    agentId: agente.id,
    contactId: contacto.id,
    telefono,
    conversationId: conversation.id,
    bookingId: turno.id,
  };
}

before(async () => {
  setLlmProviderForTests(proveedor);
  // server.ts lo registra al arrancar; la app de test no.
  registrarAtendidoEnLaApiDeQa();
  const app = express();
  app.use(
    "/api/qa",
    crearRouterDeQa({
      habilitada: true,
      secretoHash: hashDelSecretoDeQa(SECRETO),
      // El barrido hace muchos pedidos; el cupo real lo prueba el unitario.
      maxPorMinuto: 10_000,
    }),
  );
  app.use(notFound);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    const server = app.listen(0, () => {
      base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
      cerrar = () => new Promise((r) => server.close(() => r()));
      resolve();
    });
  });
  qa = await montarOrg("qa", { isDemo: true, isQa: true });
  cliente = await montarOrg("cliente", { isDemo: false, isQa: false });
  venta = await montarOrg("venta", { isDemo: true, isQa: false });
});

after(async () => {
  resetLlmProviderParaTests();
  if (cerrar) await cerrar();
  const { resultados } = await ejecutarPurga(prisma, {
    protegidas: [],
    alcance: { organizaciones: orgs, identidades: [] },
  });
  const fallidas = resultados.filter((r) => !r.ok);
  assert.deepEqual(fallidas, [], "la limpieza de las organizaciones de test falló");
});

interface Respuesta {
  status: number;
  cuerpo: unknown;
}

async function pedir(metodo: "GET" | "POST", path: string, body?: unknown): Promise<Respuesta> {
  const res = await fetch(`${base}/api/qa${path}`, {
    method: metodo,
    headers: {
      authorization: `Bearer ${SECRETO}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const texto = await res.text();
  return { status: res.status, cuerpo: texto ? (JSON.parse(texto) as unknown) : null };
}

function texto(de: string, cuerpo: string, wamid = `wamid.qa.${randomUUID()}`) {
  return {
    mensaje: { from: de, id: wamid, timestamp: "1790000000", type: "text", text: { body: cuerpo } },
    contacto: { wa_id: de, profile: { name: "Martina" } },
  };
}

// Todo lo que una ruta podría haber leído o escrito de una organización.
async function foto(organizationId: string) {
  const where = { organizationId };
  const [
    mensajes,
    conversaciones,
    turnos,
    turnosCompletados,
    contactos,
    jobs,
    enviosDeTurnos,
    actividades,
    eventos,
  ] = await Promise.all([
    prisma.message.count({ where }),
    prisma.conversation.count({ where }),
    prisma.booking.count({ where }),
    prisma.booking.count({ where: { organizationId, status: "COMPLETED" } }),
    prisma.contact.count({ where }),
    prisma.agentInboundJob.count({ where }),
    prisma.bookingMessage.count({ where }),
    prisma.activity.count({ where }),
    prisma.outboxEvent.count({ where }),
  ]);
  return {
    mensajes,
    conversaciones,
    turnos,
    turnosCompletados,
    contactos,
    jobs,
    enviosDeTurnos,
    actividades,
    eventos,
  };
}

// ---------------------------------------------------------------------------
// Imposible apuntarla a una organización de cliente (o a una demo de venta)
// ---------------------------------------------------------------------------

test("con ids de una organización de cliente o de una demo de venta, cada ruta contesta igual que con un id inexistente, y la organización queda sin cambios", async () => {
  const inexistente = randomUUID();
  const telefonoNuevo = `5989${randomInt(1_000_000, 9_999_999)}`;
  const comoInexistente = {
    inyectar: await pedir("POST", `/agentes/${inexistente}/whatsapp`, texto(telefonoNuevo, "hola")),
    conversaciones: await pedir(
      "GET",
      `/agentes/${inexistente}/conversaciones?telefono=${telefonoNuevo}`,
    ),
    conversacion: await pedir("GET", `/conversaciones/${inexistente}`),
    completar: await pedir("POST", `/turnos/${inexistente}/completar`),
  };
  // El control: lo que contesta un id que no existe es un 404, siempre igual.
  for (const r of Object.values(comoInexistente)) {
    assert.deepEqual(r, { status: 404, cuerpo: { error: { message: "No encontrado" } } });
  }
  const noEncontrado = comoInexistente.inyectar;

  for (const ajena of [cliente, venta]) {
    const antes = await foto(ajena.organizationId);
    const turnoAntes = await prisma.booking.findUniqueOrThrow({ where: { id: ajena.bookingId } });

    const pedidos: [string, Respuesta][] = [
      // Un entrante nuevo, de su contacto, para su agente.
      [
        "inyectar con su agente y su contacto",
        await pedir("POST", `/agentes/${ajena.agentId}/whatsapp`, texto(ajena.telefono, "hola")),
      ],
      // El mismo wamid que ya tiene guardado (el camino del dedup).
      [
        "inyectar con un wamid suyo",
        await pedir("POST", `/agentes/${ajena.agentId}/whatsapp`, {
          mensaje: {
            from: ajena.telefono,
            id: `wamid.repetido.${randomUUID()}`,
            type: "text",
            text: { body: "otra vez" },
          },
        }),
      ],
      [
        "conversaciones de su agente y su teléfono",
        await pedir("GET", `/agentes/${ajena.agentId}/conversaciones?telefono=${ajena.telefono}`),
      ],
      ["su conversación", await pedir("GET", `/conversaciones/${ajena.conversationId}`)],
      ["su contacto como conversación", await pedir("GET", `/conversaciones/${ajena.contactId}`)],
      ["su agente como conversación", await pedir("GET", `/conversaciones/${ajena.agentId}`)],
      ["completar su turno", await pedir("POST", `/turnos/${ajena.bookingId}/completar`)],
      ["su contacto como turno", await pedir("POST", `/turnos/${ajena.contactId}/completar`)],
      [
        "su conversación como turno",
        await pedir("POST", `/turnos/${ajena.conversationId}/completar`),
      ],
      [
        "su contacto como agente",
        await pedir("POST", `/agentes/${ajena.contactId}/whatsapp`, texto(ajena.telefono, "hola")),
      ],
    ];
    for (const [que, r] of pedidos) {
      assert.deepEqual(r, noEncontrado, `${ajena.clave}: ${que}`);
    }

    // Su teléfono contra el agente de QA: no ve nada de la otra organización.
    const cruzado = await pedir(
      "GET",
      `/agentes/${qa.agentId}/conversaciones?telefono=${ajena.telefono}`,
    );
    assert.deepEqual(cruzado, { status: 200, cuerpo: { conversaciones: [] } });

    assert.deepEqual(await foto(ajena.organizationId), antes, `${ajena.clave}: cambió algo`);
    const turnoDespues = await prisma.booking.findUniqueOrThrow({ where: { id: ajena.bookingId } });
    assert.deepEqual(turnoDespues, turnoAntes, `${ajena.clave}: cambió el turno`);
  }
});

test("un id mal formado contesta igual para todos, sin tocar la base", async () => {
  const r = await pedir("GET", "/conversaciones/no-es-un-id");
  assert.deepEqual(r, { status: 404, cuerpo: { error: { message: "No encontrado" } } });
});

// ---------------------------------------------------------------------------
// El camino feliz contra la organización de QA
// ---------------------------------------------------------------------------

const deps = (): DepsDeEnvio => ({
  accessToken: () => "token-de-prueba",
  // Las salidas reales: si una se llamara, algo habría salido de la plataforma.
  sendText: () => Promise.reject(new Error("una organización de QA no manda nada a Meta")),
  sendInteractive: () => Promise.reject(new Error("una organización de QA no manda nada a Meta")),
  downloadMedia: () => Promise.reject(new Error("sin adjuntos")),
  pageAccessToken: () => Promise.reject(new Error("no es Meta")),
  sendMetaText: () => Promise.reject(new Error("no es Meta")),
});

test("inyectar un texto crea el entrante y su job por el camino del webhook; el mismo wamid otra vez no duplica", async () => {
  const telefono = `5989${randomInt(1_000_000, 9_999_999)}`;
  const wamid = `wamid.qa.${randomUUID()}`;
  const antes = await foto(qa.organizationId);

  const primero = await pedir(
    "POST",
    `/agentes/${qa.agentId}/whatsapp`,
    texto(telefono, "Hola, quiero un turno", wamid),
  );
  assert.deepEqual(primero, { status: 200, cuerpo: { resultado: "encolado" } });

  const entrante = await prisma.message.findFirstOrThrow({
    where: { organizationId: qa.organizationId, externalMessageId: wamid },
    include: { inboundJob: true, conversation: true },
  });
  assert.equal(entrante.direction, "INBOUND");
  assert.equal(entrante.content, "Hola, quiero un turno");
  assert.equal(entrante.conversation.externalThreadId, telefono);
  assert.equal(entrante.conversation.agentId, qa.agentId);
  assert.ok(entrante.inboundJob, "el entrante tiene su job");
  assert.equal(entrante.inboundJob.channelAccountId, cuentaDeQa(qa.agentId));
  assert.equal(entrante.inboundJob.externalUserId, telefono);
  // El contacto nuevo, por el teléfono, con el nombre del perfil.
  const contacto = await prisma.contact.findFirstOrThrow({
    where: { organizationId: qa.organizationId, id: entrante.conversation.contactId },
  });
  assert.equal(contacto.phone, `+${telefono}`);

  const segundo = await pedir(
    "POST",
    `/agentes/${qa.agentId}/whatsapp`,
    texto(telefono, "Hola, quiero un turno", wamid),
  );
  assert.deepEqual(segundo, { status: 200, cuerpo: { resultado: "duplicado" } });

  const despues = await foto(qa.organizationId);
  assert.equal(despues.mensajes, antes.mensajes + 1);
  assert.equal(despues.jobs, antes.jobs + 1);
  assert.equal(despues.conversaciones, antes.conversaciones + 1);
  assert.equal(despues.contactos, antes.contactos + 1);

  // Las conversaciones de ese teléfono con ese agente, y sus resultados.
  const lista = await pedir("GET", `/agentes/${qa.agentId}/conversaciones?telefono=${telefono}`);
  assert.equal(lista.status, 200);
  const { conversaciones } = lista.cuerpo as { conversaciones: { id: string }[] };
  assert.deepEqual(
    conversaciones.map((c) => c.id),
    [entrante.conversationId],
  );

  // El worker contesta: la respuesta sale SIMULADA (id demo:), sin pedido a Meta.
  await drenarTurnosPendientes({ organizationId: qa.organizationId, deps: deps() });
  const resultados = await pedir("GET", `/conversaciones/${entrante.conversationId}`);
  assert.equal(resultados.status, 200);
  const cuerpo = resultados.cuerpo as {
    conversacion: { id: string; agentId: string };
    mensajes: {
      direction: string;
      content: string;
      externalMessageId: string | null;
      deliveryStatus: string | null;
      toolCalls: unknown;
    }[];
    turnos: unknown[];
    enviosDeTurnos: unknown[];
  };
  assert.equal(cuerpo.conversacion.id, entrante.conversationId);
  assert.equal(cuerpo.conversacion.agentId, qa.agentId);
  assert.equal(cuerpo.mensajes[0].direction, "INBOUND");
  assert.equal(cuerpo.mensajes[0].externalMessageId, wamid);
  const salientes = cuerpo.mensajes.filter((m) => m.direction === "OUTBOUND");
  assert.ok(
    salientes.some((m) => m.content.includes(RESPUESTA_DEL_MODELO)),
    "el agente contestó",
  );
  for (const m of salientes) {
    assert.ok(
      m.externalMessageId?.startsWith(PREFIJO_DEL_ID_SIMULADO),
      `un saliente sin id simulado: ${String(m.externalMessageId)}`,
    );
    assert.equal(m.deliveryStatus, "SENT");
  }
  assert.ok(Array.isArray(cuerpo.turnos));
  assert.ok(Array.isArray(cuerpo.enviosDeTurnos));
});

test("los resultados de una conversación de QA traen sus turnos", async () => {
  const r = await pedir("GET", `/conversaciones/${qa.conversationId}`);
  assert.equal(r.status, 200);
  const { turnos, mensajes } = r.cuerpo as {
    turnos: { id: string; status: string }[];
    mensajes: unknown[];
  };
  assert.deepEqual(
    turnos.map((t) => t.id),
    [qa.bookingId],
  );
  // El entrante y la respuesta del montaje, más la que dejó el worker al
  // drenar el job del montaje en el test anterior.
  assert.ok(mensajes.length >= 2);
});

test("completar un turno de QA lo marca atendido con el servicio de la pantalla", async () => {
  const r = await pedir("POST", `/turnos/${qa.bookingId}/completar`);
  assert.equal(r.status, 200);
  assert.equal((r.cuerpo as { turno: { status: string } }).turno.status, "COMPLETED");

  const turno = await prisma.booking.findUniqueOrThrow({ where: { id: qa.bookingId } });
  assert.equal(turno.status, "COMPLETED");
  assert.equal(turno.completedBy, "PERSONA");
  // Lo mismo que deja la pantalla: la nota en el paciente y booking.completed.
  const nota = await prisma.activity.findFirst({
    where: { organizationId: qa.organizationId, contactId: qa.contactId, type: "NOTE" },
  });
  assert.ok(nota?.body?.includes(DESCRIPCION_DEL_MONITOREO));
  const evento = await prisma.outboxEvent.findFirst({
    where: { organizationId: qa.organizationId, eventType: "booking.completed" },
  });
  assert.ok(evento, "se emitió booking.completed");

  // Otra vez: idempotente, como en la app.
  const otra = await pedir("POST", `/turnos/${qa.bookingId}/completar`);
  assert.equal(otra.status, 200);
});

// ---------------------------------------------------------------------------
// El gasto del modelo (§6: los topes del simulador)
// ---------------------------------------------------------------------------

function anotarUso(org: Org, costUsd: string | null) {
  return prisma.llmTurnUsage.create({
    data: {
      organizationId: org.organizationId,
      agentId: org.agentId,
      conversationId: org.conversationId,
      channel: "WHATSAPP",
      model: "modelo/de-prueba",
      calls: 1,
      promptTokens: 100,
      completionTokens: 20,
      costUsd: costUsd === null ? null : new Prisma.Decimal(costUsd),
    },
  });
}

interface Uso {
  turnos: number;
  costoUsd: number;
  turnosSinCosto: number;
}

async function usoDeLaConversacion(org: Org): Promise<Uso> {
  const r = await pedir("GET", `/conversaciones/${org.conversationId}`);
  assert.equal(r.status, 200);
  return (r.cuerpo as { uso: Uso }).uso;
}

async function usoDelDia(): Promise<Uso> {
  const r = await pedir("GET", "/uso/hoy");
  assert.equal(r.status, 200);
  return (r.cuerpo as { uso: Uso }).uso;
}

const microdolares = (n: number) => Math.round(n * 1e6);

test("los resultados de una conversación de QA traen lo que gastó el modelo, y los turnos sin costo aparte", async () => {
  const antes = await usoDeLaConversacion(qa);
  await anotarUso(qa, "0.001250");
  await anotarUso(qa, null);
  const despues = await usoDeLaConversacion(qa);
  assert.equal(despues.turnos - antes.turnos, 2);
  assert.equal(despues.turnosSinCosto - antes.turnosSinCosto, 1);
  assert.equal(microdolares(despues.costoUsd - antes.costoUsd), 1250);
});

test("el uso del día suma solo las organizaciones de QA: el gasto de un cliente o de una demo de venta no aparece", async () => {
  const antes = await usoDelDia();
  await anotarUso(cliente, "5.000000");
  await anotarUso(venta, "7.000000");
  await anotarUso(qa, "0.002000");
  const despues = await usoDelDia();
  assert.equal(despues.turnos - antes.turnos, 1);
  assert.equal(microdolares(despues.costoUsd - antes.costoUsd), 2000);
});

test("el uso del día no dice de qué organización ni de qué conversación es", async () => {
  const r = await pedir("GET", "/uso/hoy");
  assert.deepEqual(Object.keys(r.cuerpo as object).sort(), ["desde", "uso"]);
  assert.deepEqual(Object.keys((r.cuerpo as { uso: object }).uso).sort(), [
    "costoUsd",
    "turnos",
    "turnosSinCosto",
  ]);
});
