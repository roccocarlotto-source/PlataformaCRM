import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Prisma } from "@prisma/client";
import express from "express";
import { crearApiDeQa } from "./apiDeQa";
import { leerConfiguracion } from "./config";
import { SITUACIONES, ESTILOS } from "./personajes";
import { resumenEnLineas } from "./salida";
import { correrSimulacion, type PlanDeConversacion } from "./simulador";
import { prisma } from "../../src/lib/prisma";
import { getSupabaseAdmin } from "../../src/lib/supabaseAdmin";
import { errorHandler } from "../../src/middlewares/errorHandler";
import { notFound } from "../../src/middlewares/notFound";
import { findRoleByName } from "../../src/repositories/role.repository";
import { publicWidgetRouter } from "../../src/routes/publicWidget.routes";
import { createEmbedToken } from "../../src/services/agentEmbedToken.service";
import { createBranch } from "../../src/services/branch.service";
import {
  resetLlmProviderParaTests,
  setLlmProviderForTests,
  type LlmProvider,
} from "../../src/services/llmProvider.service";
import { ejecutarPurga } from "../../src/services/testOrganizationsPurge.service";
import { drenarTurnosPendientes, type DepsDeEnvio } from "../../src/workers/agentInboundWorker";
import { crearRouterDeQa } from "../../src/qa/apiDeQa.routes";
import { hashDelSecretoDeQa } from "../../src/qa/autenticacion";

// ---------------------------------------------------------------------------
// El simulador del monitoreo sintético (scripts/monitoreo/) de punta a punta
// contra Postgres local: el widget público real y la API de QA real, con un
// modelo falso para el agente y otro para el cliente. Una conversación con
// guion por la web y una con personaje por WhatsApp inyectado, drenando la
// cola del worker entre mirada y mirada.
//
// Controla lo que importa del PR 3: que conversa por los dos canales, que lee
// los resultados y el gasto de la API de QA, que las respuestas de WhatsApp
// salen simuladas (`demo:`) y que el resumen de la consola no tiene ningún
// texto ni id.
//
// LIMPIEZA: el slug `simulador-qa-…` está en PATRONES_DE_SLUG_DE_PRUEBA; el
// after() corre la purga acotada a la organización de este archivo.
// ---------------------------------------------------------------------------

const SECRETO = `secreto-qa-${randomUUID()}`;
const ORIGEN = "https://monitoreo.example.test";
const RESPUESTA_DEL_AGENTE = "¡Hola! Sí, la limpieza facial sale 1.500 pesos.";
const proveedor: LlmProvider = {
  name: "guionado",
  complete: () => Promise.resolve({ text: RESPUESTA_DEL_AGENTE, toolCalls: [] }),
};

let base: string;
let cerrar: (() => Promise<void>) | undefined;
let organizationId: string;
let agentId: string;
let token: string;

const deps = (): DepsDeEnvio => ({
  accessToken: () => "token-de-prueba",
  sendText: () => Promise.reject(new Error("una organización de QA no manda nada a Meta")),
  sendInteractive: () => Promise.reject(new Error("una organización de QA no manda nada a Meta")),
  downloadMedia: () => Promise.reject(new Error("sin adjuntos")),
  pageAccessToken: () => Promise.reject(new Error("no es Meta")),
  sendMetaText: () => Promise.reject(new Error("no es Meta")),
});

before(async () => {
  setLlmProviderForTests(proveedor);
  const app = express();
  app.use(
    "/api/qa",
    crearRouterDeQa({ habilitada: true, secretoHash: hashDelSecretoDeQa(SECRETO) }),
  );
  app.use("/api/public", publicWidgetRouter);
  app.use(notFound);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    const server = app.listen(0, () => {
      base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
      cerrar = () => new Promise((r) => server.close(() => r()));
      resolve();
    });
  });

  const org = await prisma.organization.create({
    data: {
      name: `Clínica QA ${randomUUID().slice(0, 8)}`,
      slug: `simulador-qa-org-${Date.now()}-${randomUUID().slice(0, 8)}`,
      industry: "CLINICA",
      isDemo: true,
      isQa: true,
    },
  });
  organizationId = org.id;
  const rol = await findRoleByName("ADMIN");
  if (!rol) throw new Error("No está sembrado el rol ADMIN");
  const email = `simulador-qa-${Date.now()}-${randomUUID().slice(0, 8)}@example.test`;
  const { data, error } = await getSupabaseAdmin().auth.admin.createUser({
    email,
    email_confirm: true,
  });
  if (error || !data.user) throw new Error(`createUser: ${error?.message}`);
  await prisma.user.create({
    data: { id: data.user.id, organizationId, roleId: rol.id, email, fullName: "Administración" },
  });
  const sede = await createBranch(
    organizationId,
    { name: "Sede Centro", timezone: "America/Montevideo" },
    "CLINICA",
  );
  await prisma.branch.update({ where: { id: sede.id }, data: { defaultOwnerId: data.user.id } });
  const agente = await prisma.agent.create({
    data: {
      organizationId,
      branchId: sede.id,
      name: "Recepción virtual",
      instructions: "Sos la recepción virtual de la clínica.",
      modelProvider: "openrouter",
      modelName: "doble/modelo",
      enabledTools: [],
      channels: ["WHATSAPP", "WEB"],
      allowedOrigins: [ORIGEN],
      guardrails: {} as Prisma.InputJsonValue,
    },
  });
  agentId = agente.id;
  token = (await createEmbedToken(organizationId, agentId)).token;
});

after(async () => {
  resetLlmProviderParaTests();
  if (cerrar) await cerrar();
  if (!organizationId) return;
  const { resultados } = await ejecutarPurga(prisma, {
    protegidas: [],
    alcance: { organizaciones: [organizationId], identidades: [] },
  });
  assert.deepEqual(
    resultados.filter((r) => !r.ok),
    [],
    "la limpieza de la organización de test falló",
  );
});

test("conversa por el widget y por WhatsApp inyectado, controla con la API de QA y en la consola deja solo conteos", async () => {
  const config = leerConfiguracion({
    MONITOREO_API_URL: base,
    QA_API_SECRETO: SECRETO,
    OPENROUTER_API_KEY_SIMULADOR: "no-se-usa",
    MONITOREO_ORIGEN_WIDGET: ORIGEN,
    MONITOREO_CLINICA_AGENTE: agentId,
    MONITOREO_CLINICA_TOKEN_WIDGET: token,
    MONITOREO_ESPERA_WHATSAPP_MS: "30000",
  });
  const consulta = SITUACIONES.find((s) => s.clave === "consulta-de-precio")!;
  const datos = {
    nombre: "Lucía",
    apellido: "Ferreyra",
    telefono: `5980010${String(Date.now()).slice(-4)}`,
    email: "lucia.ferreyra.0001@example.com",
  };
  const plan: PlanDeConversacion[] = [
    {
      tipo: "guion",
      rubro: "clinica",
      canal: "web",
      datos,
      escenario: {
        id: "S1",
        criterio: "contesta el precio",
        msgs: ["Hola, ¿cuánto sale la limpieza facial?", "¿Y aceptan tarjeta?"],
        debeContener: ["1.500"],
        toolsProhibidas: ["create_booking"],
      },
    },
    {
      tipo: "personaje",
      rubro: "clinica",
      canal: "whatsapp",
      datos,
      situacion: consulta,
      estilo: ESTILOS[0]!,
    },
  ];
  const mensajesDelCliente = ["Hola, ¿cuánto sale la limpieza facial?", null];

  const { resumen, conversaciones } = await correrSimulacion(
    config,
    {
      api: crearApiDeQa(base, SECRETO),
      crearCliente: () => {
        let i = 0;
        return () => Promise.resolve({ texto: mensajesDelCliente[i++] ?? null, costoUsd: 0.0002 });
      },
      gastoDeHoyDelCliente: () => Promise.resolve(null),
      pausa: () => Promise.resolve(),
      // Lo que hace el worker en producción, entre mirada y mirada.
      esperarWhatsapp: async () => {
        await drenarTurnosPendientes({ organizationId, deps: deps() });
      },
      aleatorio: () => 0.5,
    },
    plan,
  );

  assert.equal(resumen.conErrores, 0, JSON.stringify(conversaciones.map((c) => c.errores)));
  assert.deepEqual(
    conversaciones.map((c) => c.control?.motivos),
    [[], []],
  );
  assert.equal(resumen.bien, 2);
  assert.deepEqual(resumen.porCanal, { web: 1, whatsapp: 1 });
  assert.equal(resumen.turnos, 3);
  assert.equal(resumen.enviosNoSimulados, 0);
  assert.equal(resumen.corte, null);
  for (const c of conversaciones) {
    assert.ok(c.intercambios.every((x) => x.agente?.includes(RESPUESTA_DEL_AGENTE)));
  }

  // La respuesta de WhatsApp salió simulada.
  const deWhatsapp = conversaciones.find((c) => c.canal === "whatsapp")!;
  const salientes = await prisma.message.findMany({
    where: { organizationId, conversationId: deWhatsapp.conversationId!, direction: "OUTBOUND" },
    select: { externalMessageId: true },
  });
  assert.ok(salientes.length > 0);
  assert.ok(salientes.every((m) => m.externalMessageId?.startsWith("demo:")));

  // El gasto del cliente cuenta; el del agente lo lee la API de QA (el modelo
  // falso no informa costo).
  assert.ok(resumen.gasto.clienteUsd > 0);

  const consola = resumenEnLineas(resumen).join("\n");
  for (const prohibido of [
    RESPUESTA_DEL_AGENTE,
    "limpieza",
    agentId,
    organizationId,
    token,
    SECRETO,
  ]) {
    assert.ok(!consola.includes(prohibido), "la consola no tiene textos, ids ni secretos");
  }
  assert.ok(!consola.includes(datos.telefono));
});
