import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { Prisma } from "@prisma/client";
import { textoDelAvisoDePrivacidad } from "../../clinicas/avisoDePrivacidad";
import { mensajeDeConsultaClinica, mensajeDeUrgencia } from "../../clinicas/config/mensajesDeSalud";
import { prisma } from "../../lib/prisma";
import { getSupabaseAdmin } from "../../lib/supabaseAdmin";
import { createAgentInboundJob } from "../../repositories/agentInboundJob.repository";
import {
  closeConversation,
  takeOverConversation,
} from "../../repositories/conversation.repository";
import { findRoleByName } from "../../repositories/role.repository";
import { drenarTurnosPendientes, type DepsDeEnvio } from "../../workers/agentInboundWorker";
import { registrarEntrante } from "../agentOrchestration.service";
import { createBranch } from "../branch.service";
import {
  resetLlmProviderParaTests,
  setLlmProviderForTests,
  type LlmProvider,
} from "../llmProvider.service";
import type { SendWhatsappInteractiveInput, SendWhatsappTextInput } from "../whatsappGraph.service";
import { FLUJOS_DE_OPCIONES, type FlujoDeOpciones } from "./enrutador";
import { armarIdDeOpcion } from "./idDeOpcion";
import { AUDITORIA_DE_OPCIONES } from "./respuestaConOpciones";

// ---------------------------------------------------------------------------
// PR2 de docs/mensajes-con-opciones.md: el enrutador dentro del turno, de punta
// a punta (entrante → worker → envío), con un flujo de prueba. El orden
// respecto de lo que ya existe (urgencia, persona atendiendo), el estado con
// compare-and-swap, el aviso de privacidad, y que ante cualquier duda el turno
// va a la IA como siempre.
// ---------------------------------------------------------------------------

const RESPUESTA_DE_LA_IA = "¡Hola! ¿En qué te ayudo?";
const AVISO = textoDelAvisoDePrivacidad(
  "Usamos tus datos solo para gestionar tus turnos.",
  "https://example.com/privacidad",
);
let llamadasAlModelo = 0;
const proveedor: LlmProvider = {
  name: "guionado",
  complete: () => {
    llamadasAlModelo += 1;
    return Promise.resolve({ text: RESPUESTA_DE_LA_IA, toolCalls: [] });
  },
};

// El flujo de prueba: "empezar" (entrada) muestra dos botones; "elegir" pide
// el apellido por texto; el texto lo cierra. Acepta CUALQUIER texto como
// apellido, para probar que el detector del rubro va antes.
const textosResueltos: string[] = [];
const FLUJO: FlujoDeOpciones = {
  nombre: "prueba",
  esEntrada: (paso) => paso === "empezar",
  resolver: ({ id }) => {
    if (id.paso === "empezar") {
      return Promise.resolve({
        cuerpo: "Elegí una opción",
        opciones: {
          tipo: "botones",
          botones: [
            { id: armarIdDeOpcion("prueba", "elegir", "a"), titulo: "A" },
            { id: armarIdDeOpcion("prueba", "elegir", "b"), titulo: "B" },
          ],
        },
        paso: "elegir",
        estado: { flujo: "prueba", paso: "elegir", datos: {} },
      });
    }
    return Promise.resolve({
      cuerpo: `Elegiste ${id.valor ?? ""}. Decime tu apellido`,
      paso: "apellido",
      estado: { flujo: "prueba", paso: "apellido", datos: { eleccion: id.valor } },
    });
  },
  opcionVieja: () => Promise.resolve({ cuerpo: "Esa opción ya no está disponible", paso: "vieja" }),
  aceptaTexto: (paso, texto) => paso === "apellido" && texto.trim().length > 0,
  resolverTexto: ({ texto }) => {
    textosResueltos.push(texto);
    return Promise.resolve({ cuerpo: "¡Gracias!", paso: "fin", estado: null });
  },
};
const FLUJO_QUE_FALLA: FlujoDeOpciones = {
  ...FLUJO,
  nombre: "rompe",
  esEntrada: () => true,
  resolver: () => Promise.reject(new Error("se rompió")),
};
// Review #2 del #671: un flujo que arma un mensaje que no cumple los topes de
// Meta (una lista vacía) no se guarda: el turno va a la IA.
const FLUJO_INVALIDO: FlujoDeOpciones = {
  ...FLUJO,
  nombre: "invalido",
  esEntrada: () => true,
  resolver: () =>
    Promise.resolve({
      cuerpo: "Elegí",
      opciones: { tipo: "lista", textoDelBoton: "Ver", secciones: [{ filas: [] }] },
      paso: "x",
      estado: { flujo: "invalido", paso: "x", datos: {} },
    }),
};

before(() => {
  setLlmProviderForTests(proveedor);
  FLUJOS_DE_OPCIONES.set(FLUJO.nombre, FLUJO);
  FLUJOS_DE_OPCIONES.set(FLUJO_QUE_FALLA.nombre, FLUJO_QUE_FALLA);
  FLUJOS_DE_OPCIONES.set(FLUJO_INVALIDO.nombre, FLUJO_INVALIDO);
});

interface Escenario {
  organizationId: string;
  nombre: string;
  branchId: string;
  agentId: string;
  contactId: string;
  telefono: string;
  phoneNumberId: string;
  ownerId: string;
  authIds: string[];
}
const escenarios: Escenario[] = [];

async function montar(etiqueta: string, opciones: { activo: boolean }): Promise<Escenario> {
  const adminRole = await findRoleByName("ADMIN");
  if (!adminRole) throw new Error("No está sembrado el rol ADMIN");
  const nombre = `Clínica Ejemplo ${randomUUID().slice(0, 8)}`;
  const org = await prisma.organization.create({
    data: {
      name: nombre,
      slug: `opciones-enrutador-${etiqueta}-${Date.now()}-${randomUUID().slice(0, 8)}`,
      industry: "CLINICA",
    },
  });
  await prisma.clinicSettings.create({
    data: {
      organizationId: org.id,
      privacyNoticeText: "Usamos tus datos solo para gestionar tus turnos.",
      privacyPolicyUrl: "https://example.com/privacidad",
    },
  });
  const email = `opciones-${etiqueta}-${Date.now()}-${randomUUID().slice(0, 8)}@example.test`;
  const { data, error } = await getSupabaseAdmin().auth.admin.createUser({
    email,
    email_confirm: true,
  });
  if (error || !data.user) throw new Error(`createUser: ${error?.message}`);
  const owner = await prisma.user.create({
    data: {
      id: data.user.id,
      organizationId: org.id,
      roleId: adminRole.id,
      email,
      fullName: `Recepción ${etiqueta}`,
    },
  });
  const branch = await createBranch(org.id, {
    name: "Sede Centro",
    timezone: "America/Montevideo",
  });
  const telefono = `5989${randomInt(1_000_000, 9_999_999)}`;
  const contact = await prisma.contact.create({
    data: {
      organizationId: org.id,
      firstName: "Paciente",
      lastName: "Ejemplo",
      phone: `+${telefono}`,
      ownerId: owner.id,
    },
  });
  const phoneNumberId = `9${randomInt(100_000_000, 999_999_999)}`;
  const agent = await prisma.agent.create({
    data: {
      organizationId: org.id,
      branchId: branch.id,
      name: "Asistente",
      instructions: "Sos el asistente.",
      modelProvider: "openrouter",
      modelName: "doble/modelo",
      enabledTools: [],
      channels: ["WHATSAPP"],
      whatsappPhoneNumberId: phoneNumberId,
      guardrails: {} as Prisma.InputJsonValue,
      ...(opciones.activo ? { optionsConfig: { version: 1, activo: true } } : {}),
    },
  });
  const e = {
    organizationId: org.id,
    nombre,
    branchId: branch.id,
    agentId: agent.id,
    contactId: contact.id,
    telefono,
    phoneNumberId,
    ownerId: owner.id,
    authIds: [data.user.id],
  };
  escenarios.push(e);
  return e;
}

after(async () => {
  FLUJOS_DE_OPCIONES.delete(FLUJO.nombre);
  FLUJOS_DE_OPCIONES.delete(FLUJO_QUE_FALLA.nombre);
  FLUJOS_DE_OPCIONES.delete(FLUJO_INVALIDO.nombre);
  resetLlmProviderParaTests();
  for (const e of escenarios) {
    const where = { organizationId: e.organizationId };
    await prisma.agentInboundJob.deleteMany({ where });
    await prisma.message.deleteMany({ where });
    await prisma.conversation.deleteMany({ where });
    await prisma.activity.deleteMany({ where });
    await prisma.agent.deleteMany({ where });
    await prisma.contact.deleteMany({ where });
    await prisma.branch.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.clinicSettings.deleteMany({ where });
    await prisma.organization.delete({ where: { id: e.organizationId } });
    for (const id of e.authIds) await getSupabaseAdmin().auth.admin.deleteUser(id);
  }
});

// Lo que salió por WhatsApp, en orden: texto o mensaje con opciones.
interface Envio {
  tipo: "texto" | "opciones";
  cuerpo: string;
  ids?: string[];
}

function depsQueAnotan(envios: Envio[]): DepsDeEnvio {
  return {
    accessToken: () => "token-de-prueba",
    sendText: (input: SendWhatsappTextInput) => {
      envios.push({ tipo: "texto", cuerpo: input.body });
      return Promise.resolve({ wamid: `wamid.${randomUUID()}` });
    },
    sendInteractive: (input: SendWhatsappInteractiveInput) => {
      const ids =
        input.mensaje.opciones.tipo === "botones"
          ? input.mensaje.opciones.botones.map((b) => b.id)
          : input.mensaje.opciones.secciones.flatMap((s) => s.filas.map((f) => f.id));
      envios.push({ tipo: "opciones", cuerpo: input.mensaje.cuerpo, ids });
      return Promise.resolve({ wamid: `wamid.menu.${randomUUID()}` });
    },
    downloadMedia: () => Promise.reject(new Error("sin adjuntos")),
    pageAccessToken: () => Promise.reject(new Error("no es Meta")),
    sendMetaText: () => Promise.reject(new Error("no es Meta")),
  };
}

// Un entrante de WhatsApp (texto o un toque) con su job, y el drenado.
async function entrante(
  e: Escenario,
  envios: Envio[],
  m: { texto: string; optionId?: string; replyTo?: string },
) {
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
    ...(m.replyTo ? { replyToExternalId: m.replyTo } : {}),
  });
  await createAgentInboundJob({
    organizationId: e.organizationId,
    messageId: msj.id,
    channelAccountId: e.phoneNumberId,
    externalUserId: e.telefono,
  });
  await drenarTurnosPendientes({ organizationId: e.organizationId, deps: depsQueAnotan(envios) });
  return conversation.id;
}

async function ultimoSaliente(conversationId: string) {
  return prisma.message.findFirstOrThrow({
    where: { conversationId, direction: "OUTBOUND", noticeType: null },
    orderBy: { createdAt: "desc" },
  });
}

async function estadoDe(conversationId: string) {
  const c = await prisma.conversation.findUniqueOrThrow({ where: { id: conversationId } });
  return c.flowState as { paso?: string; menuMessageId?: string } | null;
}

test("apagado (lo de siempre): un toque válido va a la IA como texto", async () => {
  const e = await montar("apagado", { activo: false });
  const envios: Envio[] = [];
  const antes = llamadasAlModelo;
  const conv = await entrante(e, envios, {
    texto: "Empezar",
    optionId: armarIdDeOpcion("prueba", "empezar"),
  });
  assert.equal(llamadasAlModelo, antes + 1);
  assert.deepEqual(
    envios.map((x) => x.cuerpo),
    [AVISO, RESPUESTA_DE_LA_IA],
  );
  assert.equal(await estadoDe(conv), null);
});

test("prendido: el toque de entrada lo responde el flujo, con botones, sin modelo, con el aviso antes y el estado guardado", async () => {
  const e = await montar("entrada", { activo: true });
  const envios: Envio[] = [];
  const antes = llamadasAlModelo;
  const conv = await entrante(e, envios, {
    texto: "Empezar",
    optionId: armarIdDeOpcion("prueba", "empezar"),
  });
  assert.equal(llamadasAlModelo, antes, "no se llamó al modelo");
  assert.deepEqual(envios, [
    { tipo: "texto", cuerpo: AVISO },
    {
      tipo: "opciones",
      cuerpo: "Elegí una opción",
      ids: ["op1.prueba.elegir.a", "op1.prueba.elegir.b"],
    },
  ]);
  const saliente = await ultimoSaliente(conv);
  assert.equal(saliente.senderType, "AUTOMATION");
  assert.ok(saliente.options);
  assert.equal((saliente.toolCalls as { name: string }[] | null)?.[0]?.name, AUDITORIA_DE_OPCIONES);
  const estado = await estadoDe(conv);
  assert.equal(estado?.paso, "elegir");
  assert.equal(estado?.menuMessageId, saliente.id);
});

test("el toque al menú avanza; repetir el mismo toque es un botón viejo (no avanza dos veces)", async () => {
  const e = await montar("cas", { activo: true });
  const envios: Envio[] = [];
  const conv = await entrante(e, envios, {
    texto: "Empezar",
    optionId: armarIdDeOpcion("prueba", "empezar"),
  });
  const menu = await ultimoSaliente(conv);
  assert.ok(menu.externalMessageId, "el menú quedó con su wamid al enviarse");

  await entrante(e, envios, {
    texto: "A",
    optionId: "op1.prueba.elegir.a",
    replyTo: menu.externalMessageId,
  });
  assert.equal((await estadoDe(conv))?.paso, "apellido");
  await entrante(e, envios, {
    texto: "A",
    optionId: "op1.prueba.elegir.a",
    replyTo: menu.externalMessageId,
  });
  assert.equal((await estadoDe(conv))?.paso, "apellido", "no avanzó otra vez");
  assert.equal(envios.at(-1)?.cuerpo, "Esa opción ya no está disponible");
});

test("el texto que espera el flujo lo resuelve el flujo y lo cierra; un texto clínico con el flujo esperando va a la regla de salud", async () => {
  const e = await montar("texto", { activo: true });
  const envios: Envio[] = [];
  const conv = await entrante(e, envios, {
    texto: "Empezar",
    optionId: armarIdDeOpcion("prueba", "empezar"),
  });
  const menu = await ultimoSaliente(conv);
  await entrante(e, envios, {
    texto: "A",
    optionId: "op1.prueba.elegir.a",
    replyTo: menu.externalMessageId ?? undefined,
  });
  assert.equal((await estadoDe(conv))?.paso, "apellido");

  // Texto clínico mientras espera el apellido: el flujo lo aceptaría, pero
  // la regla de salud del rubro va antes (ajuste de Rocco, 2026-11-28).
  await entrante(e, envios, { texto: "me salieron ronchas" });
  assert.deepEqual(
    textosResueltos.filter((t) => t === "me salieron ronchas"),
    [],
  );
  assert.equal(envios.at(-1)?.cuerpo, mensajeDeConsultaClinica(e.nombre));
  assert.equal((await estadoDe(conv))?.paso, "apellido", "el estado se conserva");
});

test("el apellido por texto cierra el flujo y borra el estado", async () => {
  const e = await montar("apellido", { activo: true });
  const envios: Envio[] = [];
  const conv = await entrante(e, envios, {
    texto: "Empezar",
    optionId: armarIdDeOpcion("prueba", "empezar"),
  });
  const menu = await ultimoSaliente(conv);
  await entrante(e, envios, {
    texto: "B",
    optionId: "op1.prueba.elegir.b",
    replyTo: menu.externalMessageId ?? undefined,
  });
  await entrante(e, envios, { texto: "Pérez" });
  assert.equal(envios.at(-1)?.cuerpo, "¡Gracias!");
  assert.ok(textosResueltos.includes("Pérez"));
  assert.equal(await estadoDe(conv), null);
});

test("la urgencia de salud gana sobre un flujo en curso", async () => {
  const e = await montar("urgencia", { activo: true });
  const envios: Envio[] = [];
  const conv = await entrante(e, envios, {
    texto: "Empezar",
    optionId: armarIdDeOpcion("prueba", "empezar"),
  });
  await entrante(e, envios, { texto: "Se me hinchó la cara y no puedo respirar bien" });
  assert.equal(envios.at(-1)?.cuerpo, mensajeDeUrgencia(e.nombre));
  assert.ok(conv);
});

test("con una persona atendiendo, un toque válido no responde nada; tomarla y cerrarla borran el estado", async () => {
  const e = await montar("humano", { activo: true });
  const envios: Envio[] = [];
  const conv = await entrante(e, envios, {
    texto: "Empezar",
    optionId: armarIdDeOpcion("prueba", "empezar"),
  });
  assert.ok(await estadoDe(conv));
  await prisma.message.create({
    data: {
      organizationId: e.organizationId,
      conversationId: conv,
      direction: "OUTBOUND",
      senderType: "HUMAN",
      senderUserId: e.ownerId,
      content: "Hola, te atiende Recepción.",
    },
  });
  await takeOverConversation(conv, e.organizationId, e.ownerId, new Date());
  assert.equal(await estadoDe(conv), null, "tomarla borra el estado");

  const cuantos = envios.length;
  const antes = llamadasAlModelo;
  await entrante(e, envios, { texto: "Empezar", optionId: armarIdDeOpcion("prueba", "empezar") });
  assert.equal(envios.length, cuantos, "no se mandó nada");
  assert.equal(llamadasAlModelo, antes);

  await prisma.conversation.update({
    where: { id: conv },
    data: { flowState: { cualquier: "cosa" } },
  });
  await closeConversation(conv, e.organizationId);
  assert.equal(await estadoDe(conv), null, "cerrarla borra el estado");
});

test("ids armados desde afuera (forma rara, otra versión, muy largo) y un flujo que falla: van a la IA sin romper", async () => {
  const e = await montar("afuera", { activo: true });
  for (const optionId of [
    "op2.prueba.empezar",
    "op1.prueba",
    "PRUEBA.EMPEZAR",
    // Entra en la columna (256), pero el valor pasa los 200 que acepta el enrutador.
    `op1.prueba.empezar.${"x".repeat(230)}`,
    "op1.prueba.empezar.<script>",
    "op1.rompe.empezar",
    // Un flujo que arma una lista vacía (review #2 del #671).
    "op1.invalido.empezar",
  ]) {
    const envios: Envio[] = [];
    const antes = llamadasAlModelo;
    await entrante(e, envios, { texto: "Empezar", optionId });
    assert.equal(llamadasAlModelo, antes + 1, optionId);
    assert.equal(envios.at(-1)?.cuerpo, RESPUESTA_DE_LA_IA, optionId);
  }
});
