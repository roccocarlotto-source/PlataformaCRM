import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createClient } from "@supabase/supabase-js";
import express from "express";
import { env } from "../config/env";
import { prisma } from "../lib/prisma";
import { getSupabaseAdmin } from "../lib/supabaseAdmin";
import { errorHandler } from "../middlewares/errorHandler";
import { notFound } from "../middlewares/notFound";
import { findRoleByName } from "../repositories/role.repository";
import { agentRouter } from "../routes/agent.routes";
import { agentAdminRouter } from "../routes/agentAdmin.routes";
import { MENSAJE_MODELO_LO_ELIGE_LA_PLATAFORMA } from "../services/modeloDeIa.service";
import {
  MENSAJE_NUMERO_LO_ASIGNA_LA_PLATAFORMA,
  MENSAJE_PAGINA_NO_CONECTADA_EN_LA_ORGANIZACION,
} from "../services/agent.service";
import {
  MENSAJE_DE_HANDOFF,
  envolverMensajeDelCliente,
} from "../services/agentOrchestration.service";
import {
  resetLlmProviderParaTests,
  setLlmProviderForTests,
  type LlmCompletionRequest,
  type LlmCompletionResult,
  type LlmProvider,
} from "../services/llmProvider.service";

// ---------------------------------------------------------------------------
// CRUD de /api/agents (paso 2a de docs/ai-agent-architecture.md §9) por HTTP
// real contra una app Express real, montando el router real —con su
// authenticate, su authorize y su rate limiter— contra Postgres y GoTrue
// reales. Mismo patrón que organization.controller.integration-test.ts.
//
// Lo que se prueba acá y no se puede probar sin base ni sin la cadena real:
//
//   1. Solo ADMIN escribe: USER recibe 403 en POST/PATCH/DELETE y nada cambia;
//      el GET lo lee cualquiera de la organización.
//   2. Aislamiento multi-tenant: la organización B no ve, no edita y no borra
//      un agente de la A — 404 en los tres, y la fila queda intacta.
//   3. Scoping por sucursal: un branchId de otra organización (o inexistente)
//      es 400 y no se crea nada; el listado filtra por branchId.
//   4. Soft delete: DELETE marca deletedAt, el GET pasa a 404, el listado lo
//      excluye, y la fila sigue en la base.
//
// CADA ORGANIZACIÓN DE ESTE ARCHIVO ES PROPIA. El runner corre los archivos
// de integración en paralelo contra una base compartida; sin aislar por
// organización, dos archivos se pisarían los conteos del listado.
// ---------------------------------------------------------------------------

const PASSWORD = "Agent-test-password-123!";
const TZ = "America/Montevideo";

interface FixtureUser {
  accessToken: string;
  authUserId: string;
}

interface Organizacion {
  id: string;
  branchId: string;
}

let orgA: Organizacion;
let orgB: Organizacion;
let adminA: FixtureUser;
let userA: FixtureUser;
let adminB: FixtureUser;
// Un usuario de la organización B que además está en la allowlist global de
// platform_admins (ítem 127): no es ADMIN de la A, y aun así asigna números.
let plataforma: FixtureUser;
// B-05: un ADMIN propio para esos tests, así no le comen el cupo de escrituras
// (businessWriteRateLimiter, por usuario) al resto del archivo.
let adminModelo: FixtureUser;
// Paso C (nivel de IA): un ADMIN propio, por el mismo motivo que adminModelo.
let adminNivel: FixtureUser;
let baseUrl: string;
let closeApp: () => Promise<void>;

function startTestApp(): Promise<{ url: string; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json());
  app.use("/api", agentRouter);
  app.use("/api", agentAdminRouter);
  app.use(notFound);
  app.use(errorHandler);

  return new Promise((resolve) => {
    const server = app.listen(0, () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function crearOrganizacion(etiqueta: string): Promise<Organizacion> {
  const org = await prisma.organization.create({
    data: {
      name: `Agents ${etiqueta} ${randomUUID()}`,
      slug: `agents-${etiqueta}-${Date.now()}-${randomUUID().slice(0, 8)}`,
    },
  });
  const branch = await prisma.branch.create({
    data: { organizationId: org.id, name: `Sucursal ${etiqueta}`, timezone: TZ },
  });
  return { id: org.id, branchId: branch.id };
}

async function createFixtureUser(
  label: string,
  organizationId: string,
  role: "ADMIN" | "USER",
): Promise<FixtureUser> {
  const email = `agents-${label}-${Date.now()}-${randomUUID().slice(0, 8)}@example.test`;

  const { data, error } = await getSupabaseAdmin().auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
  });
  if (error || !data.user) {
    throw new Error(`No se pudo crear usuario real de Supabase Auth (${label}): ${error?.message}`);
  }

  const roleRow = await findRoleByName(role);
  if (!roleRow) {
    throw new Error(`No está sembrado el rol ${role}. Abortando.`);
  }

  await prisma.user.create({
    data: {
      id: data.user.id,
      organizationId,
      roleId: roleRow.id,
      email,
      fullName: `Agents Test ${label}`,
    },
  });

  const anonClient = createClient(env.SUPABASE_URL!, env.SUPABASE_ANON_KEY!);
  const { data: signInData, error: signInError } = await anonClient.auth.signInWithPassword({
    email,
    password: PASSWORD,
  });
  if (signInError || !signInData.session) {
    throw new Error(`No se pudo iniciar sesión real (${label}): ${signInError?.message}`);
  }

  return { accessToken: signInData.session.access_token, authUserId: data.user.id };
}

function call(method: string, path: string, token: string, body?: unknown): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

// El mínimo que alcanza para un agente funcional: modelProvider/modelName
// salen por default (OpenRouter + OPENROUTER_MODEL), enabledTools/channels en
// []. guardrails es obligatorio aunque sea {} — NOT NULL sin default en el
// schema, a propósito — y guardrailsText lo acompaña con la misma regla: los
// límites del agente se declaran en las dos formas o en ninguna (ítem 56).
function cuerpoMinimo(branchId: string, extra: Record<string, unknown> = {}) {
  return {
    branchId,
    name: "Agente comercial",
    instructions: "Atendé consultas de venta y agendá turnos.",
    guardrails: {},
    guardrailsText: "",
    ...extra,
  };
}

async function crearAgentePorHttp(
  token: string,
  branchId: string,
  extra: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const res = await call("POST", "/api/agents", token, cuerpoMinimo(branchId, extra));
  // El body se lee UNA vez: un `${await res.text()}` dentro del mensaje del
  // assert se evalúa aunque el assert pase, y deja el body inutilizable.
  const crudo = await res.text();
  assert.equal(res.status, 201, `no se pudo crear el agente: ${crudo}`);
  return JSON.parse(crudo) as Record<string, unknown>;
}

async function mensajeDeError(res: Response): Promise<string> {
  const body = (await res.json()) as { error: { message: string } };
  return body.error.message;
}

before(async () => {
  const started = await startTestApp();
  baseUrl = started.url;
  closeApp = started.close;

  orgA = await crearOrganizacion("a");
  orgB = await crearOrganizacion("b");
  adminA = await createFixtureUser("admin-a", orgA.id, "ADMIN");
  userA = await createFixtureUser("user-a", orgA.id, "USER");
  adminB = await createFixtureUser("admin-b", orgB.id, "ADMIN");
  plataforma = await createFixtureUser("plataforma", orgB.id, "USER");
  adminModelo = await createFixtureUser("admin-modelo", orgA.id, "ADMIN");
  adminNivel = await createFixtureUser("admin-nivel", orgA.id, "ADMIN");
  await prisma.platformAdmin.create({ data: { userId: plataforma.authUserId } });
});

after(async () => {
  if (closeApp) await closeApp();
  if (plataforma) {
    await prisma.platformAdmin.deleteMany({ where: { userId: plataforma.authUserId } });
  }
  for (const org of [orgA, orgB]) {
    if (!org) continue;
    await prisma.message.deleteMany({ where: { organizationId: org.id } });
    await prisma.conversation.deleteMany({ where: { organizationId: org.id } });
    await prisma.activity.deleteMany({ where: { organizationId: org.id } });
    await prisma.agentEmbedToken.deleteMany({ where: { organizationId: org.id } });
    await prisma.metaPageConnection.deleteMany({ where: { organizationId: org.id } });
    await prisma.agent.deleteMany({ where: { organizationId: org.id } });
    await prisma.internalAgent.deleteMany({ where: { organizationId: org.id } });
    await prisma.contact.deleteMany({ where: { organizationId: org.id } });
    await prisma.branch.deleteMany({ where: { organizationId: org.id } });
    await prisma.user.deleteMany({ where: { organizationId: org.id } });
    await prisma.organization.delete({ where: { id: org.id } });
  }
  for (const u of [adminA, userA, adminB, plataforma, adminModelo, adminNivel]) {
    if (u) await getSupabaseAdmin().auth.admin.deleteUser(u.authUserId);
  }
});

// ---------------------------------------------------------------------------
// Camino feliz y forma de los datos
// ---------------------------------------------------------------------------

test("POST /api/agents — ADMIN crea con el cuerpo mínimo; proveedor y modelo salen por default", async () => {
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);

  assert.equal(agente.organizationId, orgA.id);
  assert.equal(agente.branchId, orgA.branchId);
  assert.equal(agente.name, "Agente comercial");
  assert.equal(agente.goal, null);
  assert.equal(agente.tone, null);
  assert.equal(agente.unansweredHandoffNoticeMinutes, 15, "el aviso sin respuesta, por defecto");
  assert.equal(agente.modelProvider, "openrouter");
  assert.equal(agente.modelName, env.OPENROUTER_MODEL);
  assert.deepEqual(agente.enabledTools, []);
  assert.deepEqual(agente.channels, []);
  assert.deepEqual(agente.guardrails, {});
  assert.equal(agente.guardrailsText, "");
  assert.deepEqual(agente.allowedOrigins, [], "paso 5a: sin orígenes = widget deshabilitado");
  assert.equal(agente.isActive, true);
  assert.equal(agente.deletedAt, null);

  // Ediciones (20261030120000): la API todavía no conoce el nivel de IA, y en
  // una organización COMPLETA el trigger lo completa con AUTONOMA, así que
  // crear un agente activo sigue andando igual que antes.
  const enLaBase = await prisma.agent.findUniqueOrThrow({
    where: { id: agente.id as string },
    select: { participation: true, participationChosenAt: true, onlyOutsideBusinessHours: true },
  });
  assert.equal(enLaBase.participation, "AUTONOMA");
  assert.equal(enLaBase.participationChosenAt, null, "nadie eligió el nivel");
  assert.equal(enLaBase.onlyOutsideBusinessHours, false);
});

test("POST /api/agents — el cuerpo completo se persiste tal cual, con tools y canales deduplicados", async () => {
  const guardrails = {
    temasProhibidos: ["diagnósticos médicos"],
    accionesProhibidas: ["update_opportunity"],
    datosRequeridosAntesDeAccion: { create_booking: ["contactId", "serviceTypeId"] },
  };

  const guardrailsText =
    "No hables de diagnósticos médicos. No modifiques oportunidades. Antes de reservar tenés que saber el servicio.";

  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId, {
    goal: "Vender cortes de pelo",
    tone: "cercano",
    // B-05: el modelo de la plataforma se acepta (el formulario puede
    // reenviarlo); "OpenRouter" es el mismo adaptador (toLowerCase).
    modelProvider: "OpenRouter",
    modelName: env.OPENROUTER_MODEL,
    enabledTools: ["create_opportunity", "get_availability", "create_opportunity"],
    channels: ["WEB", "WHATSAPP", "WEB"],
    guardrails,
    guardrailsText,
    isActive: false,
  });

  assert.equal(agente.goal, "Vender cortes de pelo");
  assert.equal(agente.tone, "cercano");
  // toLowerCase en el schema: "OpenRouter" es el mismo adaptador.
  assert.equal(agente.modelProvider, "openrouter");
  assert.equal(agente.modelName, env.OPENROUTER_MODEL);
  assert.deepEqual(agente.enabledTools, ["create_opportunity", "get_availability"]);
  assert.deepEqual(agente.channels, ["WEB", "WHATSAPP"]);
  assert.deepEqual(agente.guardrails, guardrails);
  // El texto se persiste TAL CUAL, sin volver a traducirse: lo que se guarda
  // es lo que el ADMIN confirmó en la pantalla (ítem 56).
  assert.equal(agente.guardrailsText, guardrailsText);
  assert.equal(agente.isActive, false);
});

test("POST /api/agents — validación: sin guardrails, proveedor desconocido, tool que no es snake_case, canal inválido", async () => {
  const casos: [Record<string, unknown>, RegExp][] = [
    [{ guardrails: undefined }, /guardrails es requerido/],
    [{ guardrails: null }, /guardrails debe ser un objeto/],
    [{ guardrails: [] }, /guardrails debe ser un objeto/],
    [{ guardrailsText: undefined }, /guardrailsText/],
    [{ guardrailsText: "x".repeat(4001) }, /guardrailsText no puede superar/],
    [{ modelProvider: "anthropic" }, /modelProvider debe ser uno de: openrouter/],
    [{ enabledTools: ["Create Opportunity"] }, /snake_case/],
    [{ channels: ["SMS"] }, /channels solo admite WHATSAPP, WEB, INSTAGRAM, MESSENGER/],
    [{ instructions: "   " }, /instructions es requerido/],
  ];

  for (const [extra, esperado] of casos) {
    const res = await call(
      "POST",
      "/api/agents",
      adminA.accessToken,
      cuerpoMinimo(orgA.branchId, extra),
    );
    assert.equal(res.status, 400, `debía ser 400 para ${JSON.stringify(extra)}`);
    assert.match(await mensajeDeError(res), esperado);
  }
});

test("GET /api/agents — lista paginada de la organización; USER también puede leer", async () => {
  const res = await call("GET", "/api/agents?pageSize=100", userA.accessToken);
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    data: Record<string, unknown>[];
    pagination: { total: number; page: number; pageSize: number; totalPages: number };
  };

  const enBase = await prisma.agent.count({ where: { organizationId: orgA.id, deletedAt: null } });
  assert.equal(body.pagination.total, enBase);
  assert.equal(body.data.length, enBase);
  assert.ok(body.data.every((a) => a.organizationId === orgA.id));
});

test("GET /api/agents/:id y PATCH — ADMIN edita; USER lee el resultado", async () => {
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);

  const patch = await call("PATCH", `/api/agents/${agente.id}`, adminA.accessToken, {
    name: "Agente de turnos",
    goal: null,
    enabledTools: ["get_availability", "create_booking"],
    guardrails: { condicionesDeDerivacion: ["reclamo"] },
    guardrailsText: "Si el cliente hace un reclamo, derivá a una persona.",
    isActive: false,
  });
  const crudoPatch = await patch.text();
  assert.equal(patch.status, 200, crudoPatch);
  const editado = JSON.parse(crudoPatch) as Record<string, unknown>;
  assert.equal(editado.name, "Agente de turnos");
  assert.equal(editado.goal, null);
  assert.deepEqual(editado.enabledTools, ["get_availability", "create_booking"]);
  // Se reemplaza entero: este agente nació con `{}`, así que no hay nada
  // heredado que preservar (ver el caso del ítem 72 más abajo, que es el que
  // cubre la otra mitad).
  assert.deepEqual(editado.guardrails, { condicionesDeDerivacion: ["reclamo"] });
  assert.equal(editado.guardrailsText, "Si el cliente hace un reclamo, derivá a una persona.");
  assert.equal(editado.isActive, false);
  // Lo que no se mandó no cambia.
  assert.equal(editado.instructions, agente.instructions);

  const get = await call("GET", `/api/agents/${agente.id}`, userA.accessToken);
  assert.equal(get.status, 200);
  assert.deepEqual(await get.json(), editado);
});

test("PATCH /api/agents/:id — guardrails y guardrailsText van juntos o no van", async () => {
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);

  // Cada uno solo: 400, y la fila no cambia. Es lo que evita que la pantalla
  // muestre un texto y el agente obedezca otra cosa (ítem 56).
  for (const cuerpo of [
    { guardrails: { temasProhibidos: ["política"] } },
    { guardrailsText: "No hables de política." },
  ]) {
    const res = await call("PATCH", `/api/agents/${agente.id}`, adminA.accessToken, cuerpo);
    assert.equal(res.status, 400, `debía ser 400 para ${JSON.stringify(cuerpo)}`);
    assert.match(await mensajeDeError(res), /guardrails y guardrailsText se actualizan juntos/);
  }

  const sinTocar = await prisma.agent.findUniqueOrThrow({ where: { id: String(agente.id) } });
  assert.deepEqual(sinTocar.guardrails, {});
  assert.equal(sinTocar.guardrailsText, "");

  // Un PATCH que no menciona ninguno de los dos sigue siendo válido: el campo
  // que no se manda no se toca.
  const otro = await call("PATCH", `/api/agents/${agente.id}`, adminA.accessToken, {
    name: "Sin tocar los guardrails",
  });
  assert.equal(otro.status, 200);
});

test("PATCH /api/agents/:id — un guardado posterior NO le borra a un agente viejo lo que la pantalla ya no escribe (ítem 72)", async () => {
  // Un agente de los de antes: tiene las tres claves que hoy se escriben en
  // Instrucciones, más una de las tres que siguen siendo candado de código.
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId, {
    guardrails: {
      temasProhibidos: ["diagnósticos médicos"],
      promesasProhibidas: ["descuentos no publicados"],
      condicionesDeDerivacion: ["reclamo o queja"],
      accionesProhibidas: ["create_booking"],
    },
    guardrailsText: "El texto viejo, con todo mezclado.",
  });

  // Y el ADMIN lo edita desde la pantalla de hoy, que solo puede mandar las
  // tres de código.
  const patch = await call("PATCH", `/api/agents/${agente.id}`, adminA.accessToken, {
    name: "Agente con nombre nuevo",
    guardrails: { accionesProhibidas: ["update_opportunity"] },
    guardrailsText: "No modifiques oportunidades.",
  });
  const crudo = await patch.text();
  assert.equal(patch.status, 200, crudo);
  const editado = JSON.parse(crudo) as Record<string, unknown>;

  assert.equal(editado.name, "Agente con nombre nuevo");
  assert.deepEqual(editado.guardrails, {
    // Lo nuevo manda donde la pantalla sí escribe…
    accionesProhibidas: ["update_opportunity"],
    // …y las tres heredadas siguen enteras, que es lo que armarSystemPrompt
    // va a seguir leyendo.
    temasProhibidos: ["diagnósticos médicos"],
    promesasProhibidas: ["descuentos no publicados"],
    condicionesDeDerivacion: ["reclamo o queja"],
  });

  // En la fila, no solo en la respuesta.
  const enBase = await prisma.agent.findUniqueOrThrow({ where: { id: String(agente.id) } });
  assert.deepEqual(enBase.guardrails, editado.guardrails);

  // Y un PATCH que ni menciona los guardrails los deja exactamente igual.
  const soloNombre = await call("PATCH", `/api/agents/${agente.id}`, adminA.accessToken, {
    name: "Otro nombre más",
  });
  assert.equal(soloNombre.status, 200);
  const despues = await prisma.agent.findUniqueOrThrow({ where: { id: String(agente.id) } });
  assert.deepEqual(despues.guardrails, editado.guardrails);
  assert.equal(despues.guardrailsText, "No modifiques oportunidades.");
});

test("PATCH /api/agents/:id — sin campos es 400, y branchId NO es editable", async () => {
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);

  const vacio = await call("PATCH", `/api/agents/${agente.id}`, adminA.accessToken, {});
  assert.equal(vacio.status, 400);
  assert.match(await mensajeDeError(vacio), /al menos un campo/);

  // branchId no está en el schema de update: z.object lo descarta y el body
  // queda vacío → el mismo 400. Es lo que convierte "no cambia de sucursal"
  // en un rechazo visible y no en un campo ignorado en silencio.
  const otraSucursal = await prisma.branch.create({
    data: { organizationId: orgA.id, name: "Otra", timezone: TZ },
  });
  const mueve = await call("PATCH", `/api/agents/${agente.id}`, adminA.accessToken, {
    branchId: otraSucursal.id,
  });
  assert.equal(mueve.status, 400);

  const fila = await prisma.agent.findUniqueOrThrow({ where: { id: String(agente.id) } });
  assert.equal(fila.branchId, orgA.branchId, "no debe haber cambiado de sucursal");
});

test("PATCH /api/agents/:id — los minutos del aviso sin respuesta: un número, null para desactivar, y nada fuera de 0 a 1440", async () => {
  // adminB: el cupo de escrituras es por usuario, y adminA ya lo usa mucho en
  // este archivo.
  const agente = await crearAgentePorHttp(adminB.accessToken, orgB.branchId);
  const minutos = async () =>
    (await prisma.agent.findUniqueOrThrow({ where: { id: String(agente.id) } }))
      .unansweredHandoffNoticeMinutes;

  const treinta = await call("PATCH", `/api/agents/${agente.id}`, adminB.accessToken, {
    unansweredHandoffNoticeMinutes: 30,
  });
  assert.equal(treinta.status, 200);
  assert.equal(await minutos(), 30);

  const desactivado = await call("PATCH", `/api/agents/${agente.id}`, adminB.accessToken, {
    unansweredHandoffNoticeMinutes: null,
  });
  assert.equal(desactivado.status, 200);
  assert.equal(await minutos(), null);

  for (const invalido of [-1, 1441, 2.5, "15"]) {
    const res = await call("PATCH", `/api/agents/${agente.id}`, adminB.accessToken, {
      unansweredHandoffNoticeMinutes: invalido,
    });
    assert.equal(res.status, 400, `con ${JSON.stringify(invalido)}`);
  }
  assert.equal(await minutos(), null, "ningún inválido se guardó");
});

test("PATCH /api/agents/:id — el mensaje cuando no hay nadie disponible: se guarda recortado, vacío vuelve al de siempre, y hasta 500 caracteres", async () => {
  const agente = await crearAgentePorHttp(adminB.accessToken, orgB.branchId);
  const texto = async () =>
    (await prisma.agent.findUniqueOrThrow({ where: { id: String(agente.id) } }))
      .unansweredHandoffNoticeText;
  assert.equal(await texto(), null, "por defecto, el de siempre");

  const propio = await call("PATCH", `/api/agents/${agente.id}`, adminB.accessToken, {
    unansweredHandoffNoticeText: "  Ahora no hay nadie, te escribimos enseguida.  ",
  });
  assert.equal(propio.status, 200);
  assert.equal(await texto(), "Ahora no hay nadie, te escribimos enseguida.");

  const largo = await call("PATCH", `/api/agents/${agente.id}`, adminB.accessToken, {
    unansweredHandoffNoticeText: "x".repeat(501),
  });
  assert.equal(largo.status, 400);

  const vacio = await call("PATCH", `/api/agents/${agente.id}`, adminB.accessToken, {
    unansweredHandoffNoticeText: "   ",
  });
  assert.equal(vacio.status, 200);
  assert.equal(await texto(), null, "vacío = el texto de siempre");
});

// ---------------------------------------------------------------------------
// 1. Solo ADMIN escribe
// ---------------------------------------------------------------------------

test("USER recibe 403 en POST, PATCH y DELETE, y nada cambia", async () => {
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);
  const antes = await prisma.agent.count({ where: { organizationId: orgA.id } });

  const post = await call("POST", "/api/agents", userA.accessToken, cuerpoMinimo(orgA.branchId));
  assert.equal(post.status, 403);

  const patch = await call("PATCH", `/api/agents/${agente.id}`, userA.accessToken, {
    name: "hijacked",
  });
  assert.equal(patch.status, 403);

  const del = await call("DELETE", `/api/agents/${agente.id}`, userA.accessToken);
  assert.equal(del.status, 403);

  const despues = await prisma.agent.count({ where: { organizationId: orgA.id } });
  assert.equal(despues, antes, "USER no debe haber creado nada");
  const fila = await prisma.agent.findUniqueOrThrow({ where: { id: String(agente.id) } });
  assert.equal(fila.name, "Agente comercial");
  assert.equal(fila.deletedAt, null);
});

// ---------------------------------------------------------------------------
// 2. Aislamiento multi-tenant
// ---------------------------------------------------------------------------

test("la organización B no ve, no edita y no borra un agente de la A", async () => {
  const deA = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);

  // No aparece en el listado de B.
  const lista = await call("GET", "/api/agents?pageSize=100", adminB.accessToken);
  assert.equal(lista.status, 200);
  const { data } = (await lista.json()) as { data: Record<string, unknown>[] };
  assert.ok(
    data.every((a) => a.id !== deA.id),
    "el agente de A no debe aparecer en el listado de B",
  );

  // 404 y no 403: B no tiene por qué enterarse de que ese id existe.
  const get = await call("GET", `/api/agents/${deA.id}`, adminB.accessToken);
  assert.equal(get.status, 404);

  const patch = await call("PATCH", `/api/agents/${deA.id}`, adminB.accessToken, {
    name: "hijacked",
  });
  assert.equal(patch.status, 404);

  const del = await call("DELETE", `/api/agents/${deA.id}`, adminB.accessToken);
  assert.equal(del.status, 404);

  const fila = await prisma.agent.findUniqueOrThrow({ where: { id: String(deA.id) } });
  assert.equal(fila.name, "Agente comercial", "B no debe haber editado nada");
  assert.equal(fila.deletedAt, null, "B no debe haber borrado nada");
});

// ---------------------------------------------------------------------------
// 3. Scoping por sucursal
// ---------------------------------------------------------------------------

test("POST con la sucursal de OTRA organización (o inexistente) es 400 y no crea nada", async () => {
  const antes = await prisma.agent.count({ where: { organizationId: orgA.id } });

  const ajena = await call("POST", "/api/agents", adminA.accessToken, cuerpoMinimo(orgB.branchId));
  assert.equal(ajena.status, 400);
  assert.equal(
    await mensajeDeError(ajena),
    "La sucursal indicada no existe o no pertenece a tu organización",
  );

  const inexistente = await call(
    "POST",
    "/api/agents",
    adminA.accessToken,
    cuerpoMinimo(randomUUID()),
  );
  assert.equal(inexistente.status, 400);

  const despues = await prisma.agent.count({ where: { organizationId: orgA.id } });
  assert.equal(despues, antes);
});

test("POST con una sucursal BORRADA de la propia organización es 400", async () => {
  const borrada = await prisma.branch.create({
    data: { organizationId: orgA.id, name: "Cerrada", timezone: TZ, deletedAt: new Date() },
  });

  const res = await call("POST", "/api/agents", adminA.accessToken, cuerpoMinimo(borrada.id));
  assert.equal(res.status, 400);
});

test("GET /api/agents?branchId= filtra por sucursal dentro de la organización", async () => {
  const norte = await prisma.branch.create({
    data: { organizationId: orgA.id, name: "Norte", timezone: TZ },
  });
  const enNorte = await crearAgentePorHttp(adminA.accessToken, norte.id, { name: "Norte 1" });
  await crearAgentePorHttp(adminA.accessToken, orgA.branchId, { name: "Centro extra" });

  const res = await call("GET", `/api/agents?branchId=${norte.id}`, userA.accessToken);
  assert.equal(res.status, 200);
  const { data, pagination } = (await res.json()) as {
    data: Record<string, unknown>[];
    pagination: { total: number };
  };
  assert.equal(pagination.total, 1);
  assert.equal(data[0].id, enNorte.id);

  // El branchId de otra organización no filtra nada de la nuestra: cero, no
  // un error — es un filtro, no una escritura.
  const ajeno = await call("GET", `/api/agents?branchId=${orgB.branchId}`, userA.accessToken);
  assert.equal(ajeno.status, 200);
  const cuerpoAjeno = (await ajeno.json()) as { pagination: { total: number } };
  assert.equal(cuerpoAjeno.pagination.total, 0);
});

// ---------------------------------------------------------------------------
// 4. Soft delete
// ---------------------------------------------------------------------------

test("DELETE marca deletedAt: el GET pasa a 404, el listado lo excluye, la fila sigue en la base", async () => {
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId, { name: "Efímero" });

  const del = await call("DELETE", `/api/agents/${agente.id}`, adminA.accessToken);
  assert.equal(del.status, 204);

  const get = await call("GET", `/api/agents/${agente.id}`, adminA.accessToken);
  assert.equal(get.status, 404);

  const lista = await call("GET", "/api/agents?pageSize=100", adminA.accessToken);
  const { data } = (await lista.json()) as { data: Record<string, unknown>[] };
  assert.ok(
    data.every((a) => a.id !== agente.id),
    "el borrado no debe listarse",
  );

  const fila = await prisma.agent.findUniqueOrThrow({ where: { id: String(agente.id) } });
  assert.notEqual(fila.deletedAt, null, "soft delete, no borrado físico");

  // Borrar dos veces es 404: el segundo DELETE no encuentra nada vivo. Y un
  // PATCH sobre un borrado también — updateMany exige deletedAt: null.
  const otraVez = await call("DELETE", `/api/agents/${agente.id}`, adminA.accessToken);
  assert.equal(otraVez.status, 404);
  const patch = await call("PATCH", `/api/agents/${agente.id}`, adminA.accessToken, {
    name: "revivido",
  });
  assert.equal(patch.status, 404);
});

test("GET /api/agents?isActive=false lista solo los desactivados (que no es lo mismo que borrados)", async () => {
  const inactivo = await crearAgentePorHttp(adminA.accessToken, orgA.branchId, {
    name: "Apagado",
    isActive: false,
  });

  const res = await call("GET", "/api/agents?isActive=false&pageSize=100", userA.accessToken);
  assert.equal(res.status, 200);
  const { data } = (await res.json()) as { data: Record<string, unknown>[] };
  assert.ok(data.some((a) => a.id === inactivo.id));
  assert.ok(data.every((a) => a.isActive === false && a.deletedAt === null));

  const invalido = await call("GET", "/api/agents?isActive=maybe", userA.accessToken);
  assert.equal(invalido.status, 400);
});

// ---------------------------------------------------------------------------
// POST /api/agents/:id/test-message — el endpoint interno de prueba del loop
// (paso 2b). El proveedor de LLM se instala con setLlmProviderForTests antes
// de cada caso y se saca después: por HTTP no hay forma de inyectarlo en el
// request. El loop en sí (tools reales, guardrails, handoff, ventana) está
// probado en agentOrchestration.integration-test.ts; acá se prueba la cadena
// HTTP: autenticación, autorización, multi-tenant, validación del body y la
// forma de la respuesta.
// ---------------------------------------------------------------------------

function proveedorGuionado(guion: LlmCompletionResult[]): {
  proveedor: LlmProvider;
  requests: LlmCompletionRequest[];
} {
  const requests: LlmCompletionRequest[] = [];
  return {
    requests,
    proveedor: {
      name: "doble",
      complete(request) {
        requests.push(request);
        return Promise.resolve(guion[Math.min(requests.length - 1, guion.length - 1)]);
      },
    },
  };
}

async function crearContacto(organizationId: string) {
  return prisma.contact.create({
    data: { organizationId, firstName: "Ana", lastName: "Pérez" },
  });
}

function testMessage(agentId: unknown, token: string, body: Record<string, unknown>) {
  return call("POST", `/api/agents/${agentId}/test-message`, token, body);
}

test("POST /api/agents/:id/test-message — ADMIN conversa con el agente y recibe respuesta, tool calls y estado", async () => {
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId, {
    name: "Probador",
    channels: ["WEB"],
  });
  const contacto = await crearContacto(orgA.id);
  const doble = proveedorGuionado([{ text: "Hola, ¿en qué te ayudo?", toolCalls: [] }]);
  setLlmProviderForTests(doble.proveedor);
  try {
    const res = await testMessage(agente.id, adminA.accessToken, {
      contactId: contacto.id,
      message: "Hola",
    });
    const crudo = await res.text();
    assert.equal(res.status, 200, crudo);
    const body = JSON.parse(crudo) as Record<string, unknown>;
    assert.equal(body.respuesta, "Hola, ¿en qué te ayudo?");
    assert.equal(body.status, "ACTIVE");
    assert.equal(body.handoff, false);
    assert.deepEqual(body.toolCalls, []);
    assert.equal(typeof body.conversationId, "string");

    assert.equal(doble.requests.length, 1);
    // Ítem 97: al modelo le llega envuelto en la etiqueta; lo que se
    // persiste sigue siendo el texto pelado (se verifica abajo).
    assert.deepEqual(doble.requests[0].messages, [
      { role: "user", content: envolverMensajeDelCliente("Hola") },
    ]);

    const conversation = await prisma.conversation.findUniqueOrThrow({
      where: { id: String(body.conversationId) },
    });
    assert.equal(conversation.organizationId, orgA.id);
    assert.equal(conversation.contactId, contacto.id);
  } finally {
    resetLlmProviderParaTests();
  }
});

test("POST /api/agents/:id/test-message — la derivación llega por HTTP con status y mensaje de cierre", async () => {
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId, {
    channels: ["WEB"],
    enabledTools: ["create_opportunity"],
    guardrails: { accionesProhibidas: ["create_opportunity"] },
  });
  const contacto = await crearContacto(orgA.id);
  const doble = proveedorGuionado([
    {
      text: null,
      toolCalls: [
        { id: "c", name: "create_opportunity", arguments: { motivo: "TEST_DRIVE", title: "x" } },
      ],
    },
  ]);
  setLlmProviderForTests(doble.proveedor);
  try {
    const res = await testMessage(agente.id, adminA.accessToken, {
      contactId: contacto.id,
      message: "Creala igual",
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      status: string;
      respuesta: string;
      handoff: boolean;
      handoffActivityId: string | null;
      toolCalls: { allowed: boolean }[];
    };
    assert.equal(body.handoff, true);
    assert.equal(body.status, "TRANSFERRED_TO_HUMAN");
    assert.equal(body.respuesta, MENSAJE_DE_HANDOFF);
    assert.ok(body.toolCalls.length > 0 && body.toolCalls.every((tc) => tc.allowed === false));
    // Paso 4: el contacto de este archivo no tiene vendedor, así que la
    // derivación es silenciosa y el endpoint lo dice.
    assert.equal(body.handoffActivityId, null);
  } finally {
    resetLlmProviderParaTests();
  }
});

test("POST /api/agents/:id/test-message — USER recibe 403; sin token 401; nada se persiste", async () => {
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId, { channels: ["WEB"] });
  const contacto = await crearContacto(orgA.id);
  const doble = proveedorGuionado([{ text: "no", toolCalls: [] }]);
  setLlmProviderForTests(doble.proveedor);
  try {
    const user = await testMessage(agente.id, userA.accessToken, {
      contactId: contacto.id,
      message: "Hola",
    });
    assert.equal(user.status, 403);

    const anonimo = await fetch(`${baseUrl}/api/agents/${agente.id}/test-message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contactId: contacto.id, message: "Hola" }),
    });
    assert.equal(anonimo.status, 401);

    assert.equal(doble.requests.length, 0);
    assert.equal(await prisma.conversation.count({ where: { contactId: contacto.id } }), 0);
  } finally {
    resetLlmProviderParaTests();
  }
});

test("POST /api/agents/:id/test-message — multi-tenant: agente ajeno 404, contacto ajeno 400, agente borrado 404", async () => {
  const agenteDeA = await crearAgentePorHttp(adminA.accessToken, orgA.branchId, {
    channels: ["WEB"],
  });
  const contactoDeA = await crearContacto(orgA.id);
  const contactoDeB = await crearContacto(orgB.id);
  const doble = proveedorGuionado([{ text: "no", toolCalls: [] }]);
  setLlmProviderForTests(doble.proveedor);
  try {
    // B intenta usar el agente de A con su propio contacto.
    const ajeno = await testMessage(agenteDeA.id, adminB.accessToken, {
      contactId: contactoDeB.id,
      message: "Hola",
    });
    assert.equal(ajeno.status, 404);

    // A usa su agente con un contacto de B.
    const contactoAjeno = await testMessage(agenteDeA.id, adminA.accessToken, {
      contactId: contactoDeB.id,
      message: "Hola",
    });
    assert.equal(contactoAjeno.status, 400);

    // Un agente borrado no conversa.
    await call("DELETE", `/api/agents/${agenteDeA.id}`, adminA.accessToken);
    const borrado = await testMessage(agenteDeA.id, adminA.accessToken, {
      contactId: contactoDeA.id,
      message: "Hola",
    });
    assert.equal(borrado.status, 404);

    assert.equal(doble.requests.length, 0);
  } finally {
    resetLlmProviderParaTests();
  }
});

test("POST /api/agents/:id/test-message — validación del body y del canal", async () => {
  const sinWeb = await crearAgentePorHttp(adminA.accessToken, orgA.branchId, {
    channels: ["WHATSAPP"],
  });
  const contacto = await crearContacto(orgA.id);
  setLlmProviderForTests(proveedorGuionado([{ text: "ok", toolCalls: [] }]).proveedor);
  try {
    const sinMensaje = await testMessage(sinWeb.id, adminA.accessToken, {
      contactId: contacto.id,
      message: "   ",
    });
    assert.equal(sinMensaje.status, 400);
    assert.match(await mensajeDeError(sinMensaje), /message es requerido/);

    const sinContacto = await testMessage(sinWeb.id, adminA.accessToken, { message: "Hola" });
    assert.equal(sinContacto.status, 400);

    // El canal por defecto es WEB y este agente no opera ahí.
    const canal = await testMessage(sinWeb.id, adminA.accessToken, {
      contactId: contacto.id,
      message: "Hola",
    });
    assert.equal(canal.status, 400);
    assert.match(await mensajeDeError(canal), /no opera en el canal WEB/);

    // Por WHATSAPP sí.
    const porWhatsapp = await testMessage(sinWeb.id, adminA.accessToken, {
      contactId: contacto.id,
      message: "Hola",
      channel: "WHATSAPP",
    });
    const crudo = await porWhatsapp.text();
    assert.equal(porWhatsapp.status, 200, crudo);
  } finally {
    resetLlmProviderParaTests();
  }
});

// ---------------------------------------------------------------------------
// Paso 5a — allowedOrigins en el CRUD de Agent. La validación en sí
// (utils/origin.ts) está cubierta en origin.test.ts; acá se prueba que el
// borde HTTP la aplica, normaliza, deduplica y acepta la lista vacía.
// ---------------------------------------------------------------------------

test("allowedOrigins — se normalizan y deduplican al crear; PATCH los reemplaza; vacío es válido", async () => {
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId, {
    allowedOrigins: ["https://Ejemplo.com/", "https://ejemplo.com", "http://localhost:5173"],
  });
  assert.deepEqual(agente.allowedOrigins, ["https://ejemplo.com", "http://localhost:5173"]);

  const patch = await call("PATCH", `/api/agents/${agente.id}`, adminA.accessToken, {
    allowedOrigins: ["https://otro.example"],
  });
  assert.equal(patch.status, 200);
  assert.deepEqual(((await patch.json()) as Record<string, unknown>).allowedOrigins, [
    "https://otro.example",
  ]);

  // Vacía deshabilita el widget: es un estado, no un error.
  const vacia = await call("PATCH", `/api/agents/${agente.id}`, adminA.accessToken, {
    allowedOrigins: [],
  });
  assert.equal(vacia.status, 200);
  assert.deepEqual(((await vacia.json()) as Record<string, unknown>).allowedOrigins, []);

  const fila = await prisma.agent.findUniqueOrThrow({ where: { id: String(agente.id) } });
  assert.deepEqual(fila.allowedOrigins, []);
});

test("allowedOrigins — rechaza con path, sin esquema, con query, con credenciales o con esquema no web", async () => {
  const casos: [string, RegExp][] = [
    ["https://ejemplo.com/widget", /no es un origen válido/],
    ["ejemplo.com", /no es un origen válido/],
    ["https://ejemplo.com/?x=1", /no es un origen válido/],
    ["https://user:pass@ejemplo.com", /no es un origen válido/],
    ["ftp://ejemplo.com", /no es un origen válido/],
  ];
  for (const [origen, esperado] of casos) {
    const res = await call(
      "POST",
      "/api/agents",
      adminA.accessToken,
      cuerpoMinimo(orgA.branchId, { allowedOrigins: [origen] }),
    );
    assert.equal(res.status, 400, `debía ser 400 para ${origen}`);
    assert.match(await mensajeDeError(res), esperado);
  }
});

// ---------------------------------------------------------------------------
// B-05 (docs-privados/auditoria-2026-09-24-punta-a-punta.md, local): el modelo
// de IA lo elige la plataforma. El ADMIN lo ve, no lo cambia (403); lo cambia
// un platform admin por PUT /api/admin/agents/:agentId/model.
// ---------------------------------------------------------------------------

function asignarModelo(token: string, agentId: unknown, body: Record<string, unknown>) {
  return call("PUT", `/api/admin/agents/${String(agentId)}/model`, token, body);
}

async function modeloEnLaBase(agentId: unknown): Promise<string> {
  const fila = await prisma.agent.findUniqueOrThrow({ where: { id: String(agentId) } });
  return fila.modelName;
}

test("B-05 — un agente nuevo nace con OPENROUTER_MODEL; pedir otro modelo al crear es 403 y no crea nada", async () => {
  const antes = await prisma.agent.count({ where: { organizationId: orgA.id } });
  const post = await call(
    "POST",
    "/api/agents",
    adminModelo.accessToken,
    cuerpoMinimo(orgA.branchId, { modelName: "openai/o1-pro" }),
  );
  assert.equal(post.status, 403);
  assert.equal(await mensajeDeError(post), MENSAJE_MODELO_LO_ELIGE_LA_PLATAFORMA);
  assert.equal(await prisma.agent.count({ where: { organizationId: orgA.id } }), antes);

  const agente = await crearAgentePorHttp(adminModelo.accessToken, orgA.branchId);
  assert.equal(agente.modelName, env.OPENROUTER_MODEL);
});

test("B-05 — el ADMIN ve el modelo pero no lo cambia: PATCH con otro es 403; reenviar el mismo es 200", async () => {
  const agente = await crearAgentePorHttp(adminModelo.accessToken, orgA.branchId);

  const get = await call("GET", `/api/agents/${agente.id}`, adminModelo.accessToken);
  assert.equal(((await get.json()) as Record<string, unknown>).modelName, env.OPENROUTER_MODEL);

  const patch = await call("PATCH", `/api/agents/${agente.id}`, adminModelo.accessToken, {
    modelName: "openai/o1-pro",
    name: "No debería guardarse",
  });
  assert.equal(patch.status, 403);
  assert.equal(await modeloEnLaBase(agente.id), env.OPENROUTER_MODEL);

  const mismo = await call("PATCH", `/api/agents/${agente.id}`, adminModelo.accessToken, {
    modelProvider: "openrouter",
    modelName: env.OPENROUTER_MODEL,
    name: "Con el mismo modelo",
  });
  assert.equal(mismo.status, 200);
  assert.equal(((await mismo.json()) as Record<string, unknown>).name, "Con el mismo modelo");
});

test("B-05 — el platform admin cambia el modelo; el agente lo conserva y el tenant sigue sin poder tocarlo", async () => {
  const agente = await crearAgentePorHttp(adminModelo.accessToken, orgA.branchId);

  const res = await asignarModelo(plataforma.accessToken, agente.id, {
    modelName: "anthropic/claude-sonnet-4",
  });
  assert.equal(res.status, 200);
  const cuerpo = (await res.json()) as Record<string, unknown>;
  assert.equal(cuerpo.modelName, "anthropic/claude-sonnet-4");
  assert.equal(cuerpo.modelProvider, "openrouter");

  // El formulario reenvía el que tiene ahora: pasa.
  const reenvio = await call("PATCH", `/api/agents/${agente.id}`, adminModelo.accessToken, {
    modelName: "anthropic/claude-sonnet-4",
    name: "Sigue igual",
  });
  assert.equal(reenvio.status, 200);
  // Volver al de la plataforma también es un cambio: 403.
  const volver = await call("PATCH", `/api/agents/${agente.id}`, adminModelo.accessToken, {
    modelName: env.OPENROUTER_MODEL,
  });
  assert.equal(volver.status, 403);
  assert.equal(await modeloEnLaBase(agente.id), "anthropic/claude-sonnet-4");
});

test("B-05 — PUT /admin/agents/:id/model: un ADMIN común es 403, sin modelName es 400, un agente que no existe es 404", async () => {
  const agente = await crearAgentePorHttp(adminModelo.accessToken, orgA.branchId);
  const admin = await asignarModelo(adminModelo.accessToken, agente.id, { modelName: "x/y" });
  assert.equal(admin.status, 403);
  assert.equal(await modeloEnLaBase(agente.id), env.OPENROUTER_MODEL);

  assert.equal((await asignarModelo(plataforma.accessToken, agente.id, {})).status, 400);
  assert.equal(
    (
      await asignarModelo(plataforma.accessToken, agente.id, {
        modelProvider: "anthropic",
        modelName: "x",
      })
    ).status,
    400,
  );
  assert.equal(
    (await asignarModelo(plataforma.accessToken, randomUUID(), { modelName: "x/y" })).status,
    404,
  );
});

test("B-05 — PUT /admin/organizations/:id/internal-agent/model: el platform admin cambia el del agente interno", async () => {
  const ruta = `/api/admin/organizations/${orgB.id}/internal-agent/model`;
  // Sin agente interno configurado no hay nada que cambiar.
  assert.equal((await call("PUT", ruta, plataforma.accessToken, { modelName: "x/y" })).status, 404);

  await prisma.internalAgent.create({
    data: {
      organizationId: orgB.id,
      name: "Asistente",
      instructions: "Ayudá al equipo.",
      modelProvider: "openrouter",
      modelName: env.OPENROUTER_MODEL,
      enabledTools: [],
    },
  });
  assert.equal((await call("PUT", ruta, adminB.accessToken, { modelName: "x/y" })).status, 403);

  const res = await call("PUT", ruta, plataforma.accessToken, {
    modelName: "anthropic/claude-sonnet-4",
  });
  assert.equal(res.status, 200);
  const fila = await prisma.internalAgent.findUniqueOrThrow({ where: { organizationId: orgB.id } });
  assert.equal(fila.modelName, "anthropic/claude-sonnet-4");
});

// La pantalla "Modelo de IA" ya no pide pegar el id del agente: lista los de
// la organización elegida. Mismo gate que el PUT (platform admin, no ADMIN).
// Con adminModelo y no adminA, por el cupo de escrituras (ver arriba).
interface AgenteDelSelector {
  id: string;
  name: string;
  branchName: string;
  modelProvider: string;
  modelName: string;
  isActive: boolean;
}

test("GET /admin/organizations/:id/agents: un ADMIN común es 403, una organización que no existe es 404", async () => {
  assert.equal(
    (await call("GET", `/api/admin/organizations/${orgA.id}/agents`, adminModelo.accessToken))
      .status,
    403,
  );
  assert.equal(
    (await call("GET", `/api/admin/organizations/${randomUUID()}/agents`, plataforma.accessToken))
      .status,
    404,
  );
  assert.equal(
    (await call("GET", "/api/admin/organizations/no-es-un-uuid/agents", plataforma.accessToken))
      .status,
    400,
  );
});

test("GET /admin/organizations/:id/agents: el platform admin ve los vigentes de ESA organización y nunca los de otra", async () => {
  const deA = await crearAgentePorHttp(adminModelo.accessToken, orgA.branchId, {
    name: "Aaa selector",
  });
  const borrado = await crearAgentePorHttp(adminModelo.accessToken, orgA.branchId, {
    name: "Aab borrado",
  });
  assert.equal(
    (await call("DELETE", `/api/agents/${String(borrado.id)}`, adminModelo.accessToken)).status,
    204,
  );
  const deB = await crearAgentePorHttp(adminB.accessToken, orgB.branchId, { name: "Aaa de B" });

  const res = await call(
    "GET",
    `/api/admin/organizations/${orgA.id}/agents`,
    plataforma.accessToken,
  );
  assert.equal(res.status, 200);
  const lista = (await res.json()) as AgenteDelSelector[];

  const ids = lista.map((a) => a.id);
  assert.ok(ids.includes(String(deA.id)));
  assert.ok(!ids.includes(String(borrado.id)), "un agente borrado no se lista");
  assert.ok(!ids.includes(String(deB.id)), "nunca uno de otra organización");
  const enLaBase = await prisma.agent.findMany({
    where: { id: { in: ids } },
    select: { organizationId: true, deletedAt: true },
  });
  assert.equal(enLaBase.length, ids.length);
  assert.ok(enLaBase.every((a) => a.organizationId === orgA.id && a.deletedAt === null));

  // Ordenados por nombre, y solo lo que el selector muestra.
  const nombres = lista.map((a) => a.name);
  assert.deepEqual(
    nombres,
    [...nombres].sort((x, y) => x.localeCompare(y)),
  );
  assert.deepEqual(
    lista.find((a) => a.id === String(deA.id)),
    {
      id: String(deA.id),
      name: "Aaa selector",
      branchName: "Sucursal a",
      modelProvider: "openrouter",
      modelName: env.OPENROUTER_MODEL,
      isActive: true,
    },
  );
});

// ---------------------------------------------------------------------------
// Ítem 81 — whatsappPhoneNumberId en el CRUD de Agent: lo que el webhook de
// WhatsApp usa para saber de qué agente es un mensaje. UNIQUE GLOBAL.
// ---------------------------------------------------------------------------

// Al azar: la columna es UNIQUE entre TODAS las organizaciones, y un número
// fijo chocaría con restos de otra corrida o de otro test.
function numeroDeWhatsappAlAzar(): string {
  return `1${randomUUID().replace(/\D/g, "").padEnd(14, "7").slice(0, 14)}`;
}

// Ítem 127 (A-01): el número lo asigna SOLO un platform admin, por
// PUT /api/admin/agents/:agentId/whatsapp-phone-number. El CRUD del tenant
// acepta que el body reenvíe el valor que ya tiene, y nada más.
function asignarNumero(token: string, agentId: unknown, whatsappPhoneNumberId: unknown) {
  return call("PUT", `/api/admin/agents/${String(agentId)}/whatsapp-phone-number`, token, {
    whatsappPhoneNumberId,
  });
}

async function numeroEnLaBase(agentId: unknown): Promise<string | null> {
  const fila = await prisma.agent.findUniqueOrThrow({ where: { id: String(agentId) } });
  return fila.whatsappPhoneNumberId;
}

test("whatsappPhoneNumberId — el tenant NO lo asigna: POST y PATCH con otro valor son 403 y la base no cambia", async () => {
  const numero = numeroDeWhatsappAlAzar();

  const antes = await prisma.agent.count({ where: { organizationId: orgA.id } });
  const post = await call(
    "POST",
    "/api/agents",
    adminA.accessToken,
    cuerpoMinimo(orgA.branchId, { whatsappPhoneNumberId: numero }),
  );
  assert.equal(post.status, 403);
  assert.equal(await mensajeDeError(post), MENSAJE_NUMERO_LO_ASIGNA_LA_PLATAFORMA);
  assert.equal(await prisma.agent.count({ where: { organizationId: orgA.id } }), antes);

  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);
  const patch = await call("PATCH", `/api/agents/${agente.id}`, adminA.accessToken, {
    whatsappPhoneNumberId: numero,
    name: "No debería guardarse",
  });
  assert.equal(patch.status, 403);
  assert.equal(await numeroEnLaBase(agente.id), null);
  const fila = await prisma.agent.findUniqueOrThrow({ where: { id: String(agente.id) } });
  assert.equal(fila.name, "Agente comercial", "el resto del PATCH tampoco se aplicó");

  // Con número ya asignado, ni cambiarlo ni vaciarlo.
  assert.equal((await asignarNumero(plataforma.accessToken, agente.id, numero)).status, 200);
  for (const distinto of [numeroDeWhatsappAlAzar(), null, ""]) {
    const res = await call("PATCH", `/api/agents/${agente.id}`, adminA.accessToken, {
      whatsappPhoneNumberId: distinto,
    });
    assert.equal(res.status, 403, `debía ser 403 para ${JSON.stringify(distinto)}`);
    assert.equal(await numeroEnLaBase(agente.id), numero);
  }
});

test("whatsappPhoneNumberId — reenviar el mismo valor (o null sin número) es 200 y no cambia nada", async () => {
  const sinNumero = await crearAgentePorHttp(adminA.accessToken, orgA.branchId, {
    whatsappPhoneNumberId: null,
  });
  assert.equal(sinNumero.whatsappPhoneNumberId, null);
  for (const vacio of [null, ""]) {
    const res = await call("PATCH", `/api/agents/${sinNumero.id}`, adminA.accessToken, {
      whatsappPhoneNumberId: vacio,
      name: "Sin número",
    });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as Record<string, unknown>).whatsappPhoneNumberId, null);
  }

  const numero = numeroDeWhatsappAlAzar();
  const conNumero = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);
  assert.equal((await asignarNumero(plataforma.accessToken, conNumero.id, numero)).status, 200);
  const res = await call("PATCH", `/api/agents/${conNumero.id}`, adminA.accessToken, {
    whatsappPhoneNumberId: ` ${numero} `,
    name: "Con número",
  });
  assert.equal(res.status, 200);
  const cuerpo = (await res.json()) as Record<string, unknown>;
  assert.equal(cuerpo.whatsappPhoneNumberId, numero);
  assert.equal(cuerpo.name, "Con número", "el resto del PATCH se aplica");
});

test("whatsappPhoneNumberId — el ADMIN de otra organización que prueba el número de un agente ajeno recibe 403, no 409", async () => {
  // El 409 de "ya está asignado a otro agente" permitía enumerar qué ids
  // estaban en uso. Desde el ítem 127 un tenant no llega nunca a esa pregunta.
  const numero = numeroDeWhatsappAlAzar();
  const deA = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);
  assert.equal((await asignarNumero(plataforma.accessToken, deA.id, numero)).status, 200);

  const deB = await crearAgentePorHttp(adminB.accessToken, orgB.branchId);
  const patchB = await call("PATCH", `/api/agents/${deB.id}`, adminB.accessToken, {
    whatsappPhoneNumberId: numero,
  });
  assert.equal(patchB.status, 403);
  const postB = await call(
    "POST",
    "/api/agents",
    adminB.accessToken,
    cuerpoMinimo(orgB.branchId, { whatsappPhoneNumberId: numero }),
  );
  assert.equal(postB.status, 403);

  assert.equal(await numeroEnLaBase(deA.id), numero);
  assert.equal(await numeroEnLaBase(deB.id), null);
});

test("PUT /api/admin/agents/:agentId/whatsapp-phone-number — el platform admin asigna, cambia y libera; 409 si está en uso", async () => {
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);
  const numero = numeroDeWhatsappAlAzar();

  // Mismo schema que el CRUD: se recorta, y solo admite dígitos.
  const asignado = await asignarNumero(plataforma.accessToken, agente.id, ` ${numero} `);
  assert.equal(asignado.status, 200);
  const cuerpo = (await asignado.json()) as Record<string, unknown>;
  assert.equal(cuerpo.whatsappPhoneNumberId, numero);
  assert.equal(cuerpo.organizationId, orgA.id, "el agente sigue siendo de su organización");
  assert.equal(await numeroEnLaBase(agente.id), numero);

  for (const invalido of ["+59899123456", "123 456", "abc"]) {
    const res = await asignarNumero(plataforma.accessToken, agente.id, invalido);
    assert.equal(res.status, 400, `debía ser 400 para ${invalido}`);
    assert.match(await mensajeDeError(res), /solo admite dígitos/);
  }
  const sinCampo = await call(
    "PUT",
    `/api/admin/agents/${agente.id}/whatsapp-phone-number`,
    plataforma.accessToken,
    {},
  );
  assert.equal(sinCampo.status, 400);

  // En uso por otro agente, de CUALQUIER organización: acá sí es 409.
  const otro = await crearAgentePorHttp(adminB.accessToken, orgB.branchId);
  const enUso = await asignarNumero(plataforma.accessToken, otro.id, numero);
  assert.equal(enUso.status, 409);
  assert.match(await mensajeDeError(enUso), /ya está asignado a otro agente/);
  assert.equal(await numeroEnLaBase(otro.id), null);

  // "" (o null) lo libera, y entonces el otro lo puede tomar.
  const liberado = await asignarNumero(plataforma.accessToken, agente.id, "");
  assert.equal(liberado.status, 200);
  assert.equal(await numeroEnLaBase(agente.id), null);
  assert.equal((await asignarNumero(plataforma.accessToken, otro.id, numero)).status, 200);
  assert.equal(await numeroEnLaBase(otro.id), numero);
  assert.equal((await asignarNumero(plataforma.accessToken, otro.id, null)).status, 200);
  assert.equal(await numeroEnLaBase(otro.id), null);
});

test("PUT /api/admin/agents/:agentId/whatsapp-phone-number — 404 si el agente no existe o está borrado", async () => {
  const inexistente = await asignarNumero(
    plataforma.accessToken,
    randomUUID(),
    numeroDeWhatsappAlAzar(),
  );
  assert.equal(inexistente.status, 404);

  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);
  assert.equal((await call("DELETE", `/api/agents/${agente.id}`, adminA.accessToken)).status, 204);
  const borrado = await asignarNumero(plataforma.accessToken, agente.id, numeroDeWhatsappAlAzar());
  assert.equal(borrado.status, 404);
  assert.equal(await numeroEnLaBase(agente.id), null);
});

test("PUT /api/admin/agents/:agentId/whatsapp-phone-number — quien no es platform admin recibe 403 (aunque sea ADMIN del agente)", async () => {
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);
  for (const u of [adminA, userA, adminB]) {
    const res = await asignarNumero(u.accessToken, agente.id, numeroDeWhatsappAlAzar());
    assert.equal(res.status, 403);
  }
  const sinToken = await fetch(
    `${baseUrl}/api/admin/agents/${String(agente.id)}/whatsapp-phone-number`,
    { method: "PUT" },
  );
  assert.equal(sinToken.status, 401);
  assert.equal(await numeroEnLaBase(agente.id), null);
});

test("whatsappPhoneNumberId — borrar el agente libera el número para otro", async () => {
  const numero = numeroDeWhatsappAlAzar();
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);
  assert.equal((await asignarNumero(plataforma.accessToken, agente.id, numero)).status, 200);
  const borrado = await call("DELETE", `/api/agents/${agente.id}`, adminA.accessToken);
  assert.equal(borrado.status, 204);
  assert.equal(await numeroEnLaBase(agente.id), null);

  const nuevo = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);
  assert.equal((await asignarNumero(plataforma.accessToken, nuevo.id, numero)).status, 200);
  assert.equal(await numeroEnLaBase(nuevo.id), numero);
});

// ---------------------------------------------------------------------------
// Ítem 169: la página de Facebook del agente, calco EXACTO del número de
// WhatsApp — PUT /api/admin/agents/:agentId/facebook-page, solo platform
// admin. Mismo set de casos que los de arriba.
// ---------------------------------------------------------------------------

// Un page id al azar (solo dígitos). Distinto por corrida para no chocar con
// otros archivos contra el UNIQUE global.
function paginaDeFacebookAlAzar(): string {
  return `2${randomUUID().replace(/\D/g, "").padEnd(15, "3").slice(0, 15)}`;
}

function asignarPagina(token: string, agentId: unknown, facebookPageId: unknown) {
  return call("PUT", `/api/admin/agents/${String(agentId)}/facebook-page`, token, {
    facebookPageId,
  });
}

// A-08: la página se asigna solo si está conectada (no REVOKED) en la
// organización del agente. La conexión es UNA por organización, así que
// "conectar" una página nueva reemplaza la anterior, como reconectar desde el
// CRM. El token es un valor cualquiera que satisface el CHECK de ACTIVE.
async function conectarPagina(
  organizationId: string,
  pageId: string,
  status: "ACTIVE" | "REVOKED" = "ACTIVE",
): Promise<void> {
  const datos = {
    pageId,
    status,
    pageAccessToken: status === "ACTIVE" ? "v1.cifrado-de-prueba" : null,
  };
  await prisma.metaPageConnection.upsert({
    where: { organizationId },
    create: { organizationId, ...datos },
    update: datos,
  });
}

async function paginaEnLaBase(agentId: unknown): Promise<string | null> {
  const fila = await prisma.agent.findUniqueOrThrow({ where: { id: String(agentId) } });
  return fila.facebookPageId;
}

test("facebookPageId — el tenant NO lo asigna: POST y PATCH lo descartan y la base no cambia", async () => {
  // A diferencia del número de WhatsApp, el CRUD del tenant ni acepta el campo
  // (nunca lo aceptó): el borde lo descarta y el resto del cuerpo se aplica.
  const pagina = paginaDeFacebookAlAzar();
  const creado = await crearAgentePorHttp(adminA.accessToken, orgA.branchId, {
    facebookPageId: pagina,
  });
  assert.equal(creado.facebookPageId, null);
  assert.equal(await paginaEnLaBase(creado.id), null);

  const patch = await call("PATCH", `/api/agents/${creado.id}`, adminA.accessToken, {
    facebookPageId: pagina,
    name: "Se guarda el nombre, no la página",
  });
  assert.equal(patch.status, 200);
  assert.equal(await paginaEnLaBase(creado.id), null);

  // Con página ya asignada, el tenant tampoco la cambia ni la vacía.
  await conectarPagina(orgA.id, pagina);
  assert.equal((await asignarPagina(plataforma.accessToken, creado.id, pagina)).status, 200);
  for (const distinto of [paginaDeFacebookAlAzar(), null, ""]) {
    const res = await call("PATCH", `/api/agents/${creado.id}`, adminA.accessToken, {
      facebookPageId: distinto,
      name: "Otro nombre",
    });
    assert.equal(res.status, 200);
    assert.equal(await paginaEnLaBase(creado.id), pagina);
  }
});

test("PUT /api/admin/agents/:agentId/facebook-page — el platform admin asigna, cambia y libera; 409 si está en uso", async () => {
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);
  const pagina = paginaDeFacebookAlAzar();
  await conectarPagina(orgA.id, pagina);

  // Mismo criterio que el número: se recorta, y solo admite dígitos.
  const asignado = await asignarPagina(plataforma.accessToken, agente.id, ` ${pagina} `);
  assert.equal(asignado.status, 200);
  const cuerpo = (await asignado.json()) as Record<string, unknown>;
  assert.equal(cuerpo.facebookPageId, pagina);
  assert.equal(cuerpo.organizationId, orgA.id, "el agente sigue siendo de su organización");
  assert.equal(await paginaEnLaBase(agente.id), pagina);

  for (const invalido of ["facebook.com/minegocio", "123 456", "abc", "1".repeat(65)]) {
    const res = await asignarPagina(plataforma.accessToken, agente.id, invalido);
    assert.equal(res.status, 400, `debía ser 400 para ${invalido}`);
  }
  const sinCampo = await call(
    "PUT",
    `/api/admin/agents/${agente.id}/facebook-page`,
    plataforma.accessToken,
    {},
  );
  assert.equal(sinCampo.status, 400);

  // En uso por otro agente: 409. Desde A-08 el otro tiene que ser de la misma
  // organización (la de la conexión); el de otra organización ya recibe el 409
  // de "no está conectada" (ver el test de A-08).
  const otro = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);
  const enUso = await asignarPagina(plataforma.accessToken, otro.id, pagina);
  assert.equal(enUso.status, 409);
  assert.match(await mensajeDeError(enUso), /ya está asignada a otro agente/);
  assert.equal(await paginaEnLaBase(otro.id), null);

  // "" (o null) la libera, y entonces el otro la puede tomar.
  const liberado = await asignarPagina(plataforma.accessToken, agente.id, "");
  assert.equal(liberado.status, 200);
  assert.equal(await paginaEnLaBase(agente.id), null);
  assert.equal((await asignarPagina(plataforma.accessToken, otro.id, pagina)).status, 200);
  assert.equal(await paginaEnLaBase(otro.id), pagina);
  assert.equal((await asignarPagina(plataforma.accessToken, otro.id, null)).status, 200);
  assert.equal(await paginaEnLaBase(otro.id), null);
});

test("PUT /api/admin/agents/:agentId/facebook-page — la página y el número de WhatsApp son independientes", async () => {
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);
  const numero = numeroDeWhatsappAlAzar();
  const pagina = paginaDeFacebookAlAzar();
  await conectarPagina(orgA.id, pagina);
  assert.equal((await asignarNumero(plataforma.accessToken, agente.id, numero)).status, 200);
  assert.equal((await asignarPagina(plataforma.accessToken, agente.id, pagina)).status, 200);
  assert.equal(await numeroEnLaBase(agente.id), numero, "asignar la página no toca el número");
  assert.equal((await asignarPagina(plataforma.accessToken, agente.id, null)).status, 200);
  assert.equal(await numeroEnLaBase(agente.id), numero, "liberar la página no toca el número");
});

test("PUT /api/admin/agents/:agentId/facebook-page — 404 si el agente no existe o está borrado", async () => {
  const inexistente = await asignarPagina(
    plataforma.accessToken,
    randomUUID(),
    paginaDeFacebookAlAzar(),
  );
  assert.equal(inexistente.status, 404);

  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);
  assert.equal((await call("DELETE", `/api/agents/${agente.id}`, adminA.accessToken)).status, 204);
  const borrado = await asignarPagina(plataforma.accessToken, agente.id, paginaDeFacebookAlAzar());
  assert.equal(borrado.status, 404);
  assert.equal(await paginaEnLaBase(agente.id), null);
});

test("PUT /api/admin/agents/:agentId/facebook-page — quien no es platform admin recibe 403 (aunque sea ADMIN del agente)", async () => {
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);
  for (const u of [adminA, userA, adminB]) {
    const res = await asignarPagina(u.accessToken, agente.id, paginaDeFacebookAlAzar());
    assert.equal(res.status, 403);
  }
  const sinToken = await fetch(`${baseUrl}/api/admin/agents/${String(agente.id)}/facebook-page`, {
    method: "PUT",
  });
  assert.equal(sinToken.status, 401);
  assert.equal(await paginaEnLaBase(agente.id), null);
});

test("facebookPageId — borrar el agente libera la página para otro", async () => {
  const pagina = paginaDeFacebookAlAzar();
  await conectarPagina(orgA.id, pagina);
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);
  assert.equal((await asignarPagina(plataforma.accessToken, agente.id, pagina)).status, 200);
  const borrado = await call("DELETE", `/api/agents/${agente.id}`, adminA.accessToken);
  assert.equal(borrado.status, 204);
  assert.equal(await paginaEnLaBase(agente.id), null);

  const nuevo = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);
  assert.equal((await asignarPagina(plataforma.accessToken, nuevo.id, pagina)).status, 200);
  assert.equal(await paginaEnLaBase(nuevo.id), pagina);
});

// A-08 de docs-privados/auditoria-2026-09-30-corta.md (local): un error de
// tipeo del platform admin mandaba los mensajes de Messenger de una
// organización a la bandeja de otra.
test("A-08: PUT /api/admin/agents/:agentId/facebook-page — 409 si la página no está conectada en la organización del agente", async () => {
  const agente = await crearAgentePorHttp(adminA.accessToken, orgA.branchId);

  // Sin conexión en ningún lado.
  const sinConexion = await asignarPagina(
    plataforma.accessToken,
    agente.id,
    paginaDeFacebookAlAzar(),
  );
  assert.equal(sinConexion.status, 409);
  assert.equal(await mensajeDeError(sinConexion), MENSAJE_PAGINA_NO_CONECTADA_EN_LA_ORGANIZACION);

  // Conectada, pero en OTRA organización: el mismo 409.
  const deB = paginaDeFacebookAlAzar();
  await conectarPagina(orgB.id, deB);
  const ajena = await asignarPagina(plataforma.accessToken, agente.id, deB);
  assert.equal(ajena.status, 409);
  assert.equal(await mensajeDeError(ajena), MENSAJE_PAGINA_NO_CONECTADA_EN_LA_ORGANIZACION);

  // Conectada en la organización del agente pero desconectada (REVOKED): 409.
  const revocada = paginaDeFacebookAlAzar();
  await conectarPagina(orgA.id, revocada, "REVOKED");
  assert.equal((await asignarPagina(plataforma.accessToken, agente.id, revocada)).status, 409);

  assert.equal(await paginaEnLaBase(agente.id), null);

  // Liberar (null) no exige conexión.
  assert.equal((await asignarPagina(plataforma.accessToken, agente.id, null)).status, 200);
});

// ---------------------------------------------------------------------------
// POST /api/agents/guardrails/translate — el traductor del ítem 56. NO guarda
// nada: lo que se prueba acá es la cadena HTTP (autenticación, autorización,
// validación del body y la forma de la respuesta), con el proveedor de LLM
// instalado por setLlmProviderForTests como en el endpoint de prueba. La
// traducción en sí —el prompt armado desde el catálogo real y toda la
// sanitización— está probada como test UNITARIO en
// agentGuardrailsTranslation.service.test.ts.
// ---------------------------------------------------------------------------

function translate(token: string, body: Record<string, unknown>) {
  return call("POST", "/api/agents/guardrails/translate", token, body);
}

test("POST /api/agents/guardrails/translate — ADMIN traduce y recibe guardrails + descartado", async () => {
  const doble = proveedorGuionado([
    {
      text: JSON.stringify({
        infoNoModificable: ["email"],
        accionesProhibidas: ["update_opportunity", "enviar_email"],
      }),
      toolCalls: [],
    },
  ]);
  setLlmProviderForTests(doble.proveedor);
  try {
    const res = await translate(adminA.accessToken, {
      text: "No toques el mail del contacto y no modifiques oportunidades ni mandes mails.",
    });
    const crudo = await res.text();
    assert.equal(res.status, 200, crudo);
    const body = JSON.parse(crudo) as {
      guardrails: Record<string, unknown>;
      descartado: { clave: string; valor: string; motivo: string }[];
    };

    assert.deepEqual(body.guardrails, {
      accionesProhibidas: ["update_opportunity"],
      infoNoModificable: ["email"],
    });
    // Lo que no se pudo aplicar vuelve como advertencia, nunca en silencio.
    assert.equal(body.descartado.length, 1);
    assert.equal(body.descartado[0].valor, "enviar_email");

    // Sin tools y sin `model`: es una traducción de criterio fijo.
    assert.equal(doble.requests.length, 1);
    assert.deepEqual(doble.requests[0].tools, []);
    assert.equal(doble.requests[0].model, undefined);
  } finally {
    resetLlmProviderParaTests();
  }
});

test("POST /api/agents/guardrails/translate — texto vacío devuelve {} sin llamar al proveedor", async () => {
  const doble = proveedorGuionado([
    { text: '{"accionesProhibidas":["no debería llegar"]}', toolCalls: [] },
  ]);
  setLlmProviderForTests(doble.proveedor);
  try {
    const res = await translate(adminA.accessToken, { text: "   " });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { guardrails: {}, descartado: [] });
    assert.equal(doble.requests.length, 0);
  } finally {
    resetLlmProviderParaTests();
  }
});

test("POST /api/agents/guardrails/translate — USER 403, sin token 401, texto demasiado largo 400", async () => {
  const user = await translate(userA.accessToken, { text: "No hables de política." });
  assert.equal(user.status, 403);

  const anonimo = await fetch(`${baseUrl}/api/agents/guardrails/translate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "No hables de política." }),
  });
  assert.equal(anonimo.status, 401);

  const largo = await translate(adminA.accessToken, { text: "x".repeat(4001) });
  assert.equal(largo.status, 400);
  assert.match(await mensajeDeError(largo), /no puede superar los 4000 caracteres/);
});

test("POST /api/agents/guardrails/translate — una respuesta ininteligible es 502, no un {} silencioso", async () => {
  const doble = proveedorGuionado([{ text: "No entendí tu pedido", toolCalls: [] }]);
  setLlmProviderForTests(doble.proveedor);
  try {
    const res = await translate(adminA.accessToken, { text: "No hables de política." });
    assert.equal(res.status, 502);
    assert.match(await mensajeDeError(res), /No se pudo interpretar la traducción del modelo/);
  } finally {
    resetLlmProviderParaTests();
  }
});

// ---------------------------------------------------------------------------
// Nivel de IA por la API (docs/ediciones.md §1.2, D3; paso C de §10). Que el
// agente lo RESPETE al atender es D: acá solo las reglas de crear y editar.
// ---------------------------------------------------------------------------

async function nivelEnLaBase(id: string) {
  return prisma.agent.findUniqueOrThrow({
    where: { id },
    select: {
      isActive: true,
      participation: true,
      participationChosenAt: true,
      onlyOutsideBusinessHours: true,
    },
  });
}

test("COMPLETA queda igual: sin nivel nace AUTONOMA sin fecha; editar otra cosa no toca el nivel", async () => {
  const agente = await crearAgentePorHttp(adminNivel.accessToken, orgA.branchId);
  const antes = await nivelEnLaBase(agente.id as string);
  assert.equal(antes.participation, "AUTONOMA");
  assert.equal(antes.participationChosenAt, null);
  assert.equal(antes.isActive, true);

  const patch = await call("PATCH", `/api/agents/${agente.id as string}`, adminNivel.accessToken, {
    name: "Otro nombre",
  });
  assert.equal(patch.status, 200);
  assert.deepEqual(await nivelEnLaBase(agente.id as string), antes);
});

test("COMPLETA: elegir un nivel lo guarda con participation_chosen_at; la fecha del cliente se ignora", async () => {
  const fechaDelCliente = "2020-01-01T00:00:00.000Z";
  const agente = await crearAgentePorHttp(adminNivel.accessToken, orgA.branchId, {
    participation: "PRIMER_CONTACTO",
    participationChosenAt: fechaDelCliente,
  });
  const fila = await nivelEnLaBase(agente.id as string);
  assert.equal(fila.participation, "PRIMER_CONTACTO");
  assert.ok(fila.participationChosenAt);
  assert.notEqual(fila.participationChosenAt.toISOString(), fechaDelCliente);
});

test("un nivel elegido no vuelve a null, y BORRADOR no existe todavía: 400", async () => {
  const agente = await crearAgentePorHttp(adminNivel.accessToken, orgA.branchId);
  for (const participation of [null, "BORRADOR"]) {
    const res = await call("PATCH", `/api/agents/${agente.id as string}`, adminNivel.accessToken, {
      participation,
    });
    assert.equal(res.status, 400, String(participation));
  }
  assert.equal((await nivelEnLaBase(agente.id as string)).participation, "AUTONOMA");
});

test("ESENCIAL: sin nivel nace inactivo; activo sin nivel es 400 NIVEL_DE_IA_SIN_ELEGIR; con el nivel elegido se activa", async () => {
  const org = await crearOrganizacion("esencial-nivel");
  await prisma.organization.update({ where: { id: org.id }, data: { edition: "ESENCIAL" } });
  const admin = await createFixtureUser("admin-esencial", org.id, "ADMIN");
  try {
    // Sin nivel: 201, inactivo y sin nivel (no el 500 del CHECK).
    const agente = await crearAgentePorHttp(admin.accessToken, org.branchId);
    assert.equal(agente.isActive, false);
    const id = agente.id as string;
    assert.deepEqual(await nivelEnLaBase(id), {
      isActive: false,
      participation: null,
      participationChosenAt: null,
      onlyOutsideBusinessHours: false,
    });

    // Pedirlo activo sin nivel, al crear o al editar: 400 con el código.
    const crearActivo = await call(
      "POST",
      "/api/agents",
      admin.accessToken,
      cuerpoMinimo(org.branchId, { isActive: true }),
    );
    assert.equal(crearActivo.status, 400);
    const cuerpo = (await crearActivo.json()) as { error: { code?: string } };
    assert.equal(cuerpo.error.code, "NIVEL_DE_IA_SIN_ELEGIR");
    const activar = await call("PATCH", `/api/agents/${id}`, admin.accessToken, { isActive: true });
    assert.equal(activar.status, 400);
    assert.equal((await nivelEnLaBase(id)).isActive, false);

    // Elegir el nivel y activar en el mismo PATCH.
    const elegir = await call("PATCH", `/api/agents/${id}`, admin.accessToken, {
      participation: "SOLO_SEGUIMIENTO",
      isActive: true,
    });
    assert.equal(elegir.status, 200);
    const fila = await nivelEnLaBase(id);
    assert.equal(fila.participation, "SOLO_SEGUIMIENTO");
    assert.equal(fila.isActive, true);
    assert.ok(fila.participationChosenAt);

    // Con nivel al crear, activo de una.
    const conNivel = await crearAgentePorHttp(admin.accessToken, org.branchId, {
      participation: "AUTONOMA",
      isActive: true,
    });
    assert.equal(conNivel.isActive, true);
  } finally {
    // Antes que los agentes: activities.agent_id es NO ACTION.
    await prisma.activity.deleteMany({ where: { organizationId: org.id } });
    await prisma.agent.deleteMany({ where: { organizationId: org.id } });
    await prisma.user.deleteMany({ where: { organizationId: org.id } });
    await prisma.branch.deleteMany({ where: { organizationId: org.id } });
    await prisma.organization.delete({ where: { id: org.id } });
    await getSupabaseAdmin().auth.admin.deleteUser(admin.authUserId);
  }
});

test("«solo fuera de horario»: solo con PRIMER_CONTACTO y con el horario de la sucursal cargado", async () => {
  const sinHorario = await call(
    "POST",
    "/api/agents",
    adminNivel.accessToken,
    cuerpoMinimo(orgA.branchId, {
      participation: "PRIMER_CONTACTO",
      onlyOutsideBusinessHours: true,
    }),
  );
  assert.equal(sinHorario.status, 400, "la sucursal no tiene horario");

  const conAutonoma = await call(
    "POST",
    "/api/agents",
    adminNivel.accessToken,
    cuerpoMinimo(orgA.branchId, { participation: "AUTONOMA", onlyOutsideBusinessHours: true }),
  );
  assert.equal(conAutonoma.status, 400, "solo con primer contacto");

  await prisma.branchBusinessHours.create({
    data: {
      organizationId: orgA.id,
      branchId: orgA.branchId,
      weekday: "MONDAY",
      startMinute: 9 * 60,
      endMinute: 18 * 60,
    },
  });
  try {
    const agente = await crearAgentePorHttp(adminNivel.accessToken, orgA.branchId, {
      participation: "PRIMER_CONTACTO",
      onlyOutsideBusinessHours: true,
    });
    assert.equal((await nivelEnLaBase(agente.id as string)).onlyOutsideBusinessHours, true);
  } finally {
    await prisma.branchBusinessHours.deleteMany({ where: { branchId: orgA.branchId } });
  }
});
