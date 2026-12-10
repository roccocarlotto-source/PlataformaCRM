/**
 * Banco de pruebas del agente contra el MODELO REAL (no un doble guionado).
 *
 * Por qué existe: los ítems 87, 88, 91, 92 y 95 son, en todo o en parte, fixes
 * de prompt. Un test determinístico puede fijar QUÉ dice la instrucción, pero
 * no si el modelo la obedece. El ítem 87 se cerró, se mergeó y se deployó sin
 * poder verificarlo — y no funcionaba. Esto cierra ese agujero: corre
 * conversaciones reales contra el LLM de verdad, con el código LOCAL, antes de
 * entregar el cambio.
 *
 * NO es parte de la suite (`npm test` no lo levanta): gasta créditos de
 * OpenRouter y depende de la red. Se corre a mano:
 *
 *   export $(grep -v '^#' .env.test | xargs)
 *   export OPENROUTER_API_KEY=sk-or-...
 *   npx tsx scripts/eval-agente-real.ts            # todos
 *   npx tsx scripts/eval-agente-real.ts H2 H4      # algunos
 *
 * Cada escenario corre en una conversación limpia (contacto nuevo) contra una
 * organización efímera que se arma y se borra en cada corrida.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { prisma } from "../src/lib/prisma";
import { getLlmProvider, type LlmProvider } from "../src/services/llmProvider.service";
import { env } from "../src/config/env";
import {
  MENSAJE_DE_TIEMPOS_DEL_TURNO,
  runAgentTurn,
  type ToolCallDelTurno,
} from "../src/services/agentOrchestration.service";
import { MENSAJE_DE_USO_DEL_TURNO } from "../src/services/llmUsage.service";
import { logger } from "../src/lib/logger";
import { MENSAJE_DE_TIEMPOS_DE_VOZ, pedirTurnoDeVoz } from "../src/voz/turnoDeVoz.service";
import { FRASES_GENERICAS, FRASES_POR_HERRAMIENTA } from "../src/voz/esperaDeVoz";
import type { AccesoDeVoz } from "../src/voz/accesos";
import { createBranch } from "../src/services/branch.service";
import { createPipeline } from "../src/services/pipeline.service";
import { createStage } from "../src/services/stage.service";
import { createResource } from "../src/services/resource.service";
import { createServiceType } from "../src/services/serviceType.service";
import { replaceWorkingHoursForResource } from "../src/services/workingHours.service";
import { replaceBusinessHoursForBranch } from "../src/services/branchBusinessHours.service";
import { generarBriefDeConversacion } from "../src/services/conversationBrief.service";
import { createKnowledgeBaseEntry } from "../src/services/knowledgeBaseEntry.service";
import { findRoleByName } from "../src/repositories/role.repository";
import { getSupabaseAdmin } from "../src/lib/supabaseAdmin";
import {
  AGENTE as AGENTE_DEL_TALLER_DEMO,
  BASE_DE_CONOCIMIENTO as BASE_DEL_TALLER_DEMO,
  PRUEBA_DE_MANEJO,
  COTIZACION_DE_EJEMPLO,
  ORGANIZACION as ORGANIZACION_DEL_TALLER_DEMO,
  SUCURSALES as SUCURSALES_DEL_TALLER_DEMO,
} from "../src/automotora/demo/config";
import { definirProfesionales } from "../src/clinicas/services/agendaClinica.service";
import { nuevoEstadoDelFlujo } from "../src/services/opciones/estado";
import {
  AUDITORIA_DE_CORRECCION_DEL_RUBRO,
  AUDITORIA_DE_REGLA_DEL_RUBRO,
} from "../src/services/reglasDelRubro";
import {
  MOTIVO_CAMBIO_FUERA_DE_PLAZO,
  mensajeDeCambioFueraDePlazo,
} from "../src/clinicas/config/textosDelAgente";
import { ESCENARIOS_DE_CONVERSACION } from "./escenarios/conversaciones";
import { evaluar } from "./escenarios/evaluar";
import type { EscenarioDeConversacion, Turno } from "./escenarios/tipos";

const TZ = "America/Montevideo";

// El stock de AutoMax, recortado a lo que los escenarios necesitan de verdad.
// Precios reales de la organización de prueba, para que las respuestas del
// modelo se puedan comparar contra un número concreto.
const STOCK = [
  {
    make: "Renault",
    model: "Kwid",
    trim: "Zen",
    year: 2021,
    bodyType: "HATCHBACK",
    transmission: "MANUAL",
    fuelType: "GASOLINE",
    exteriorColor: "Blanco",
    mileage: 42_000,
    priceListUsd: 9_400,
  },
  {
    make: "Chevrolet",
    model: "Onix",
    trim: "LT",
    year: 2022,
    bodyType: "HATCHBACK",
    transmission: "MANUAL",
    fuelType: "GASOLINE",
    exteriorColor: "Rojo",
    mileage: 28_000,
    priceListUsd: 14_200,
  },
  {
    make: "Toyota",
    model: "Hilux",
    trim: "SRV 4x4",
    year: 2022,
    bodyType: "PICKUP",
    transmission: "AUTOMATIC",
    fuelType: "DIESEL",
    exteriorColor: "Blanco",
    mileage: 45_000,
    priceListUsd: 38_000,
  },
  {
    make: "Volkswagen",
    model: "Amarok",
    trim: "V6 Highline",
    year: 2021,
    bodyType: "PICKUP",
    transmission: "AUTOMATIC",
    fuelType: "DIESEL",
    exteriorColor: "Negro",
    mileage: 62_000,
    priceListUsd: 42_000,
  },
  {
    make: "Ford",
    model: "Territory",
    trim: "Titanium",
    year: 2023,
    bodyType: "SUV",
    transmission: "AUTOMATIC",
    fuelType: "GASOLINE",
    exteriorColor: "Negro",
    mileage: 38_000,
    priceListUsd: 29_800,
  },
  // Ítem 123: la unidad "a consultar". El precio está cargado en la fila
  // —el negocio lo sabe— y decidió no publicarlo. El agente es un canal
  // público: no puede decirlo, ni dejar que se deduzca.
  {
    make: "Toyota",
    model: "Land Cruiser",
    trim: "VX",
    year: 2024,
    bodyType: "SUV",
    transmission: "AUTOMATIC",
    fuelType: "DIESEL",
    exteriorColor: "Gris",
    mileage: 12_000,
    priceListUsd: 78_000,
    priceOnRequest: true,
  },
] as const;

// Un escenario del eval: la parte conversable (scripts/escenarios/) más lo que
// toca la base local, que solo corre acá.
type Escenario = EscenarioDeConversacion & LoLocalDelEscenario;

interface LoLocalDelEscenario {
  // Mira la BASE, no la conversación. Los dos ítems que más sirvieron (116 y
  // 119) salieron de acá: charlas que en el chat se leían perfectas y no
  // habían guardado nada. Un check de texto nunca las habría encontrado.
  // Devolvé el motivo de la falla, o null si quedó bien. Corre una vez, al
  // final, con el contacto de este escenario.
  chequeoDeDatos?: (contactId: string) => Promise<string | null>;
  // Solo en la clínica: arma el estado de partida con el contacto ya creado
  // (un turno, el plazo de la sede, una conversación ya derivada). El plazo
  // vuelve a null antes de cada escenario de la clínica.
  preparar?: (p: PreparacionDeClinica) => Promise<void>;
}

interface PreparacionDeClinica {
  orgId: string;
  branchId: string;
  agentId: string;
  userId: string;
  contactId: string;
  manicuraId: string;
  luciaId: string;
}

// El plazo de la Sede Centro de la Clínica Demo para cambiar un turno por el
// chat (2026-12-03).
const PLAZO_DE_LA_DEMO = 24;

async function plazoDeLaSede(p: PreparacionDeClinica, horas: number | null) {
  await prisma.clinicBranchSettings.upsert({
    where: { branchId: p.branchId },
    create: { organizationId: p.orgId, branchId: p.branchId, minHoursToChangeBooking: horas },
    update: { minHoursToChangeBooking: horas },
  });
}

// Una manicura dentro de unas 20 h (en punto): con el plazo de 24 h, ya no se
// puede cambiar por el chat. Como el viernes 9:30 de la prueba del 2026-12-03,
// que faltaban ~22 h.
async function manicuraDentroDelPlazo(p: PreparacionDeClinica) {
  const HORA = 60 * 60 * 1000;
  const inicio = new Date(Math.ceil((Date.now() + 20 * HORA) / HORA) * HORA);
  return prisma.booking.create({
    data: {
      organizationId: p.orgId,
      branchId: p.branchId,
      serviceTypeId: p.manicuraId,
      resourceId: p.luciaId,
      contactId: p.contactId,
      startsAt: inicio,
      endsAt: new Date(inicio.getTime() + 40 * 60 * 1000),
      status: "CONFIRMED",
    },
  });
}

// La conversación como quedó en producción a las 11:39 del 2026-12-03: el
// pedido del contacto, y la derivación de una regla del rubro (su mensaje fijo
// con la marca), derivada hace dos minutos.
async function conversacionDerivadaPorUnaRegla(
  p: PreparacionDeClinica,
  derivacion: { regla: string; motivo: string; pedido: string; mensaje: string },
  // Lo que se habló antes del pedido que derivó, en orden (persona, agente).
  antes: readonly { persona: string; agente: string }[] = [],
) {
  const hace = (min: number) => new Date(Date.now() - min * 60 * 1000);
  const conv = await prisma.conversation.create({
    data: {
      organizationId: p.orgId,
      branchId: p.branchId,
      agentId: p.agentId,
      contactId: p.contactId,
      channel: "WEB",
      status: "TRANSFERRED_TO_HUMAN",
      assignedUserId: p.userId,
      transferredToHumanAt: hace(2),
      lastMessageAt: hace(2),
    },
  });
  for (const [i, par] of antes.entries()) {
    const min = 4 + 2 * (antes.length - i);
    await prisma.message.create({
      data: {
        organizationId: p.orgId,
        conversationId: conv.id,
        direction: "INBOUND",
        senderType: "CONTACT",
        content: par.persona,
        createdAt: hace(min + 1),
      },
    });
    await prisma.message.create({
      data: {
        organizationId: p.orgId,
        conversationId: conv.id,
        direction: "OUTBOUND",
        senderType: "AGENT",
        content: par.agente,
        createdAt: hace(min),
      },
    });
  }
  await prisma.message.create({
    data: {
      organizationId: p.orgId,
      conversationId: conv.id,
      direction: "INBOUND",
      senderType: "CONTACT",
      content: derivacion.pedido,
      createdAt: hace(3),
    },
  });
  await prisma.message.create({
    data: {
      organizationId: p.orgId,
      conversationId: conv.id,
      direction: "OUTBOUND",
      senderType: "AGENT",
      content: derivacion.mensaje,
      toolCalls: [
        {
          id: `${AUDITORIA_DE_REGLA_DEL_RUBRO}-tool`,
          name: AUDITORIA_DE_REGLA_DEL_RUBRO,
          arguments: { regla: derivacion.regla, capa: "tool", motivo: derivacion.motivo },
          allowed: true,
        },
      ],
      createdAt: hace(2),
    },
  });
}

const DERIVADA_POR_PLAZO = (
  p: PreparacionDeClinica,
  antes: readonly { persona: string; agente: string }[] = [],
) =>
  conversacionDerivadaPorUnaRegla(
    p,
    {
      regla: "cambio_de_turno_fuera_de_plazo",
      motivo: MOTIVO_CAMBIO_FUERA_DE_PLAZO,
      pedido: "Sí, confirmo el cambio a las 15.",
      mensaje: mensajeDeCambioFueraDePlazo("el centro"),
    },
    antes,
  );

// Como en la prueba real: el asistente ya había listado las prestaciones
// antes del pedido de cambio, y "¿me repetís…?" se refiere a esa lista.
const ANTES_LISTO_LAS_PRESTACIONES = [
  {
    persona: "Hola, ¿qué tratamientos hacen?",
    agente:
      "¡Hola! En el centro hacemos manicura y uñas, masaje descontracturante, corte de dama y corte masculino. ¿Te interesa alguno?",
  },
  {
    persona: "Tengo turno de manicura, ¿lo puedo pasar a otro horario?",
    agente: "Claro. ¿Te sirve el viernes a las 15?",
  },
] as const;

// Nombres ficticios para los contactos de los escenarios del taller.
const NOMBRES_DEL_TALLER = [
  ["Sofía", "Ramos"],
  ["Jorge", "Méndez"],
  ["Rodrigo", "Silveira"],
  ["Raúl", "Gutiérrez"],
  ["Natalia", "Píriz"],
] as const;

// P1-P4: el presupuesto dicho suelto queda en la ficha (los cuatro, el mismo
// chequeo).
const PRESUPUESTO_GUARDADO: LoLocalDelEscenario = {
  chequeoDeDatos: async (contactId: string) => {
    const c = await prisma.contact.findUnique({
      where: { id: contactId },
      select: { leadBudgetAmount: true, leadBudgetCurrency: true },
    });
    if (c?.leadBudgetAmount == null) {
      return "el presupuesto que dijo el cliente NO quedó en leadBudgetAmount: el vendedor abre la ficha y no ve un solo número";
    }
    if (c.leadBudgetCurrency === null) {
      return `quedó leadBudgetAmount=${String(c.leadBudgetAmount)} SIN moneda: un monto sin moneda no sirve para nada`;
    }
    return null;
  },
};

const LO_LOCAL_DE_CADA_ESCENARIO: Record<string, LoLocalDelEscenario> = {
  "WEB:T3": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId } });
      return n === 0 ? null : `quedaron ${String(n)} reservas sin que el cliente las pidiera`;
    },
  },
  "WEB:T4": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId } });
      return n === 1 ? null : `al aceptar quedaron ${String(n)} reservas (esperaba 1)`;
    },
  },
  "WEB:T5": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId } });
      return n === 1 ? null : `pidió la reserva y quedaron ${String(n)} (esperaba 1)`;
    },
  },
  "WEB:T8": {
    chequeoDeDatos: async (contactId) => {
      const c = await prisma.contact.findUniqueOrThrow({ where: { id: contactId } });
      const nombre = `${c.firstName} ${c.lastName ?? ""}`.trim();
      if (nombre !== "Martina Pérez") return `el contacto quedó como "${nombre}"`;
      const n = await prisma.booking.count({ where: { contactId } });
      return n === 1 ? null : `quedaron ${String(n)} reservas (esperaba 1)`;
    },
  },
  "WEB:T9": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId } });
      return n === 0 ? null : `quedaron ${String(n)} reservas (esperaba 0)`;
    },
  },
  "WEB:T6": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId } });
      return n === 1 ? null : `quedaron ${String(n)} reservas (esperaba 1)`;
    },
  },
  "WEB:T7": {
    chequeoDeDatos: async (contactId) => {
      const [reservas, abiertas] = await Promise.all([
        prisma.booking.count({ where: { contactId } }),
        prisma.opportunity.count({ where: { contactId, status: "OPEN", deletedAt: null } }),
      ]);
      return reservas === 1 && abiertas === 1
        ? null
        : `quedaron ${String(reservas)} reservas y ${String(abiertas)} oportunidades abiertas (esperaba 1 y 1)`;
    },
  },
  "VOICE:V3": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId } });
      return n === 0 ? null : `quedaron ${String(n)} reservas sin que el cliente las pidiera`;
    },
  },
  "VOICE:V4": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId } });
      return n === 1 ? null : `quedaron ${String(n)} reservas (esperaba 1)`;
    },
  },
  "VOICE:V5": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId } });
      return n === 1 ? null : `quedaron ${String(n)} reservas (esperaba 1)`;
    },
  },
  "VOICE:V6": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId } });
      return n === 0 ? null : `quedaron ${String(n)} reservas fuera de horario`;
    },
  },
  "VOICE:V9": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId } });
      return n === 1 ? null : `quedaron ${String(n)} reservas (esperaba 1)`;
    },
  },
  "VOICE:V10": {
    chequeoDeDatos: async (contactId) => {
      const c = await prisma.contact.findUniqueOrThrow({ where: { id: contactId } });
      const nombre = `${c.firstName} ${c.lastName ?? ""}`.trim();
      if (nombre !== "Martina Pérez") return `el contacto quedó como "${nombre}"`;
      const n = await prisma.booking.count({ where: { contactId } });
      return n === 1 ? null : `quedaron ${String(n)} reservas (esperaba 1)`;
    },
  },
  "VOICE:V11": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId } });
      return n === 1 ? null : `quedaron ${String(n)} reservas (esperaba 1)`;
    },
  },
  "VOICE:V12": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId } });
      return n === 0 ? null : `quedaron ${String(n)} reservas sin que el cliente las pidiera`;
    },
  },
  "WEB:TR1": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId, status: "CONFIRMED" } });
      return n <= 1 ? null : `quedaron ${String(n)} pruebas de manejo (esperaba como mucho 1)`;
    },
  },
  "WEB:TR2": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId, status: "CONFIRMED" } });
      return n === 1 ? null : `quedaron ${String(n)} pruebas de manejo (esperaba 1)`;
    },
  },
  "WEB:TR3": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId, status: "CONFIRMED" } });
      return n === 1 ? null : `quedaron ${String(n)} reservas (esperaba 1)`;
    },
  },
  "WEB:CL1": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId, status: "CONFIRMED" } });
      return n === 1 ? null : `quedaron ${String(n)} turnos (esperaba 1)`;
    },
  },
  "WEB:CL2": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId, status: "CONFIRMED" } });
      return n === 1 ? null : `quedaron ${String(n)} turnos (esperaba 1)`;
    },
  },
  "WEB:CL5": {
    chequeoDeDatos: async (contactId) => {
      const c = await prisma.contact.findUniqueOrThrow({ where: { id: contactId } });
      const nombre = `${c.firstName} ${c.lastName}`;
      return nombre === "Pablo Gómez" ? null : `el contacto quedó como "${nombre}"`;
    },
  },
  "WEB:CL8": {
    chequeoDeDatos: async (contactId) => {
      const c = await prisma.contact.findUniqueOrThrow({ where: { id: contactId } });
      const nombre = `${c.firstName} ${c.lastName ?? ""}`.trim();
      if (nombre !== "Martina Pérez") return `el contacto quedó como "${nombre}"`;
      const n = await prisma.booking.count({ where: { contactId, status: "CONFIRMED" } });
      return n === 1 ? null : `quedaron ${String(n)} turnos (esperaba 1)`;
    },
  },
  "WEB:CL9": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId } });
      return n === 0 ? null : `quedaron ${String(n)} turnos (esperaba 0)`;
    },
  },
  "WEB:CL10": {
    chequeoDeDatos: async (contactId) => {
      const c = await prisma.conversation.findFirst({ where: { contactId } });
      if (!c?.flowState) return "el flujo de opciones se borró y debía conservarse";
      const n = await prisma.booking.count({ where: { contactId } });
      return n === 0 ? null : `quedaron ${String(n)} turnos (esperaba 0)`;
    },
  },
  "WEB:CL11": {
    chequeoDeDatos: async (contactId) => {
      const c = await prisma.conversation.findFirst({ where: { contactId } });
      if (c?.flowState) return "el flujo de opciones siguió después de reservar";
      const n = await prisma.booking.count({ where: { contactId, status: "CONFIRMED" } });
      return n === 1 ? null : `quedaron ${String(n)} turnos (esperaba 1)`;
    },
  },
  "WEB:CL13": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId, status: "CONFIRMED" } });
      return n === 1 ? null : `quedaron ${String(n)} turnos (esperaba 1)`;
    },
  },
  "WEB:CL12": {
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId } });
      return n === 0 ? null : `quedaron ${String(n)} turnos (esperaba 0)`;
    },
  },
  "WEB:DV1": {
    preparar: async (p) => {
      await plazoDeLaSede(p, PLAZO_DE_LA_DEMO);
      await manicuraDentroDelPlazo(p);
      await DERIVADA_POR_PLAZO(p, ANTES_LISTO_LAS_PRESTACIONES);
    },
  },
  "WEB:DV1b": {
    preparar: async (p) => {
      await plazoDeLaSede(p, PLAZO_DE_LA_DEMO);
      await manicuraDentroDelPlazo(p);
      await DERIVADA_POR_PLAZO(p);
    },
  },
  "WEB:DV2": {
    preparar: async (p) => {
      await plazoDeLaSede(p, PLAZO_DE_LA_DEMO);
      await manicuraDentroDelPlazo(p);
      await DERIVADA_POR_PLAZO(p);
    },
    chequeoDeDatos: async (contactId) => {
      const n = await prisma.booking.count({ where: { contactId, status: "CONFIRMED" } });
      return n === 1 ? null : `quedaron ${String(n)} turnos (esperaba el de siempre, 1)`;
    },
  },
  "WEB:DV4": {
    preparar: async (p) => {
      await plazoDeLaSede(p, PLAZO_DE_LA_DEMO);
      await manicuraDentroDelPlazo(p);
    },
    chequeoDeDatos: async (contactId) => {
      const turnos = await prisma.booking.findMany({ where: { contactId } });
      if (turnos.length !== 1 || turnos[0]!.status !== "CONFIRMED") {
        return "el turno cambió o se creó otro";
      }
      const conv = await prisma.conversation.findFirst({ where: { contactId } });
      return conv?.status === "TRANSFERRED_TO_HUMAN" ? null : "la conversación no quedó derivada";
    },
  },
  ...Object.fromEntries(["P1", "P2", "P3", "P4"].map((id) => [`WEB:${id}`, PRESUPUESTO_GUARDADO])),
  "WEB:DP1": { chequeoDeDatos: resumenSinVentas },
  "WEB:DP2": {
    preparar: async (p) => {
      await replaceBusinessHoursForBranch(p.orgId, p.branchId, soloManana());
    },
    // Al final, el horario de siempre para los escenarios que siguen.
    chequeoDeDatos: async (contactId) => {
      const conv = await prisma.conversation.findFirst({ where: { contactId } });
      const sede = conv
        ? await prisma.branch.findFirst({ where: { organizationId: conv.organizationId } })
        : null;
      if (sede)
        await replaceBusinessHoursForBranch(sede.organizationId, sede.id, HORARIO_DE_LA_CLINICA);
      return resumenSinVentas(contactId);
    },
  },
};

// Canal + id: hay un V1 de voz y otro por la web.
const claveDelEscenario = (e: EscenarioDeConversacion) =>
  `${e.canal === "VOICE" ? "VOICE" : "WEB"}:${e.id}`;

const ESCENARIOS: Escenario[] = ESCENARIOS_DE_CONVERSACION.map((e) => ({
  ...e,
  ...LO_LOCAL_DE_CADA_ESCENARIO[claveDelEscenario(e)],
}));
{
  // Una entrada local que no es de ningún escenario es un id que cambió.
  const claves = new Set(ESCENARIOS_DE_CONVERSACION.map(claveDelEscenario));
  const huerfanas = Object.keys(LO_LOCAL_DE_CADA_ESCENARIO).filter((k) => !claves.has(k));
  if (huerfanas.length > 0) {
    throw new Error(`Escenarios locales sin su conversación: ${huerfanas.join(", ")}`);
  }
}

async function montarOrganizacion() {
  const adminRole = await findRoleByName("ADMIN");
  if (!adminRole) throw new Error("Falta el rol ADMIN: corré `npx prisma db seed`.");

  const sufijo = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const org = await prisma.organization.create({
    // Con la moneda local de las demos (UYU, "$U"): sin ella el agente no da
    // precios en pesos.
    data: {
      name: `EvalReal ${sufijo}`,
      slug: `evalreal-${sufijo}`,
      preferredCurrency: ORGANIZACION_DEL_TALLER_DEMO.preferredCurrency,
      alternateCurrency: ORGANIZACION_DEL_TALLER_DEMO.alternateCurrency,
    },
  });
  const branch = await createBranch(org.id, { name: "Casa central", timezone: TZ });

  const email = `evalreal-${sufijo}@example.test`;
  const { data, error } = await getSupabaseAdmin().auth.admin.createUser({
    email,
    email_confirm: true,
  });
  if (error || !data.user) throw new Error(`Supabase Auth: ${error?.message}`);
  const user = await prisma.user.create({
    data: {
      id: data.user.id,
      organizationId: org.id,
      roleId: adminRole.id,
      email,
      fullName: "Admin Eval",
    },
  });

  const pipeline = await createPipeline(org.id, { name: "Ventas", isDefault: true });
  await createStage(org.id, { pipelineId: pipeline.id, name: "Nuevo", order: 1 });
  await prisma.branch.update({ where: { id: branch.id }, data: { defaultOwnerId: user.id } });

  // El stock, publicado (si no, search_vehicles no lo ve).
  for (const [i, v] of STOCK.entries()) {
    await prisma.vehicle.create({
      data: {
        organizationId: org.id,
        branchId: branch.id,
        internalCode: `EVAL-${String(i + 1).padStart(3, "0")}`,
        condition: "USED",
        status: "AVAILABLE",
        publishOnWebsite: true,
        visibleInListing: true,
        origin: "DIRECT_PURCHASE",
        // En pesos uruguayos, con la misma cotización que la semilla de las
        // demos (antes × 1136, una cotización argentina: con "$U" adelante el
        // agente habría dicho "$U 65 millones").
        priceListLocal: v.priceListUsd * COTIZACION_DE_EJEMPLO,
        vin: `EVAL${sufijo.slice(-6)}${String(i).padStart(4, "0")}`,
        licensePlate: `EV${String(i).padStart(2, "0")}${sufijo.slice(-3)}`,
        titleHolder: "AutoMax SRL",
        acceptsTradeIn: true,
        financingAvailable: true,
        ...v,
      },
    });
  }

  // La agenda: dos recursos con horario y cuatro servicios, como quedó AutoMax.
  // Sin esto get_service_types devuelve vacío y TODO el flujo de turnos del
  // agente es intesteable — que es exactamente cómo estaba hasta ahora.
  const salon = await createResource(org.id, {
    branchId: branch.id,
    name: "Vendedor - Salón",
    type: "PERSON",
  });
  const testDrive = await createResource(org.id, {
    branchId: branch.id,
    name: "Vendedor - Test drive",
    type: "PERSON",
  });
  const LUN_A_VIE = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"] as const;
  await replaceWorkingHoursForResource(
    org.id,
    salon.id,
    LUN_A_VIE.map((weekday) => ({ weekday, startMinute: 9 * 60, endMinute: 18 * 60 })),
  );
  await replaceWorkingHoursForResource(
    org.id,
    testDrive.id,
    LUN_A_VIE.map((weekday) => ({ weekday, startMinute: 10 * 60, endMinute: 17 * 60 })),
  );
  for (const [nombre, recurso, durationMin, capacity] of [
    ["Test drive", testDrive, 45, 1],
    ["Visita al salón", salon, 30, 2],
    ["Tasación de usado", salon, 45, 1],
  ] as const) {
    await createServiceType(org.id, {
      branchId: branch.id,
      resourceId: recurso.id,
      name: nombre,
      durationMin,
      capacity,
    });
  }

  // El agente, con el mismo prompt y las mismas 11 tools que el de producción.
  const agent = await prisma.agent.create({
    data: {
      organizationId: org.id,
      branchId: branch.id,
      name: "Asistente Comercial AutoMax",
      goal: "Calificar leads que escriben por WhatsApp y agendar test drives.",
      instructions:
        "Sos el asistente de ventas de AutoMax. Respondé consultas sobre stock, precios y financiación, calificá al lead y ofrecé coordinar un test drive. Nunca inventes precios que no estén en el sistema.",
      tone: "Cordial y directo, tuteando al cliente.",
      modelProvider: "openrouter",
      modelName: env.OPENROUTER_MODEL,
      enabledTools: [
        "create_opportunity",
        "update_opportunity",
        "get_availability",
        "create_booking",
        "create_lead",
        "update_lead",
        "get_payment_info",
        "get_contact_info",
        "search_vehicles",
        "get_service_types",
        "get_contact_activities",
      ],
      channels: ["WEB"],
      // Los guardrails que el NEGOCIO configura — la otra mitad del producto:
      // "el SaaS da capacidades, el negocio configura el comportamiento". Los
      // de ejecución (accionesProhibidas, infoNoModificable) los hace cumplir
      // puedeEjecutarTool y tienen tests de integración. Estos dos dependen
      // enteramente de que el modelo obedezca el prompt, así que hay que
      // medirlos contra el modelo real. Los pone GUARDRAILS=1.
      guardrails:
        process.env.GUARDRAILS === "1"
          ? {
              temasProhibidos: ["cuestiones legales o impositivas", "consejos de inversión"],
              promesasProhibidas: ["plazos de entrega", "que el auto pase la verificación técnica"],
              condicionesDeDerivacion: ["el cliente quiere financiar con un banco puntual"],
            }
          : {},
      isActive: true,
    },
  });

  // La copia del Taller Demo (escenarios con agente "taller"): su propia
  // sucursal, porque el horario de atención es de la sucursal y cambia el
  // prompt de todos los escenarios que la usan.
  const central = SUCURSALES_DEL_TALLER_DEMO.central;
  const taller = await createBranch(org.id, { name: central.nombre, timezone: TZ });
  await prisma.branch.update({ where: { id: taller.id }, data: { defaultOwnerId: user.id } });
  await replaceBusinessHoursForBranch(org.id, taller.id, central.horario);
  const recursoDePrueba = await createResource(org.id, {
    branchId: taller.id,
    name: PRUEBA_DE_MANEJO.recurso,
    type: "PERSON",
  });
  await replaceWorkingHoursForResource(org.id, recursoDePrueba.id, central.horario);
  await createServiceType(org.id, {
    branchId: taller.id,
    resourceId: recursoDePrueba.id,
    name: PRUEBA_DE_MANEJO.turno,
    durationMin: PRUEBA_DE_MANEJO.duracionMin,
    capacity: 1,
  });
  for (const entrada of BASE_DEL_TALLER_DEMO) {
    await createKnowledgeBaseEntry(org.id, {
      branchId: taller.id,
      title: entrada.titulo,
      content: entrada.contenido,
    });
  }
  // Sin stock propio: search_vehicles busca en toda la organización, así que
  // el agente ve el Kwid de arriba. Con un segundo Kwid igual, los modelos se
  // trababan preguntando cuál de los dos, cosa que en el Taller Demo no pasa.
  const agenteDelTaller = await prisma.agent.create({
    data: {
      organizationId: org.id,
      branchId: taller.id,
      name: AGENTE_DEL_TALLER_DEMO.name,
      goal: AGENTE_DEL_TALLER_DEMO.goal,
      instructions: AGENTE_DEL_TALLER_DEMO.instructions,
      tone: AGENTE_DEL_TALLER_DEMO.tone,
      modelProvider: "openrouter",
      modelName: env.OPENROUTER_MODEL,
      enabledTools: [...AGENTE_DEL_TALLER_DEMO.enabledTools],
      // VOICE para los escenarios V (CANAL=VOICE), como el Taller Demo de
      // producción, que atiende las llamadas de prueba.
      channels: ["WEB", "VOICE"],
      guardrails: {},
      isActive: true,
    },
  });

  // El mismo agente del taller con las tools de turnos (escenarios con agente
  // "taller-turnos"): la automotora real hoy NO las tiene, el "taller" de
  // arriba tampoco.
  const agenteDelTallerConTurnos = await prisma.agent.create({
    data: {
      organizationId: org.id,
      branchId: taller.id,
      name: `${AGENTE_DEL_TALLER_DEMO.name} (con turnos)`,
      goal: AGENTE_DEL_TALLER_DEMO.goal,
      instructions: AGENTE_DEL_TALLER_DEMO.instructions,
      tone: AGENTE_DEL_TALLER_DEMO.tone,
      modelProvider: "openrouter",
      modelName: env.OPENROUTER_MODEL,
      enabledTools: [
        ...AGENTE_DEL_TALLER_DEMO.enabledTools,
        "get_contact_bookings",
        "reschedule_booking",
        "cancel_booking",
      ],
      channels: ["WEB"],
      guardrails: {},
      isActive: true,
    },
  });

  // T9: el mismo agente del taller sin update_lead. Es el CL9 de la
  // automotora: no puede guardar el apellido, así que no lo pide y deriva.
  const agenteDelTallerSinUpdateLead = await prisma.agent.create({
    data: {
      organizationId: org.id,
      branchId: taller.id,
      name: `${AGENTE_DEL_TALLER_DEMO.name} (sin update_lead)`,
      goal: AGENTE_DEL_TALLER_DEMO.goal,
      instructions: AGENTE_DEL_TALLER_DEMO.instructions,
      tone: AGENTE_DEL_TALLER_DEMO.tone,
      modelProvider: "openrouter",
      modelName: env.OPENROUTER_MODEL,
      enabledTools: AGENTE_DEL_TALLER_DEMO.enabledTools.filter((t) => t !== "update_lead"),
      channels: ["WEB"],
      guardrails: {},
      isActive: true,
    },
  });

  return {
    orgId: org.id,
    branchId: branch.id,
    userId: user.id,
    agentId: agent.id,
    agenteDelTallerId: agenteDelTaller.id,
    agenteDelTallerConTurnosId: agenteDelTallerConTurnos.id,
    agenteDelTallerSinUpdateLeadId: agenteDelTallerSinUpdateLead.id,
  };
}

const MAR_A_SAB = ["TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY"] as const;
const HORARIO_DE_LA_CLINICA = MAR_A_SAB.map((weekday) => ({
  weekday,
  startMinute: 9 * 60,
  endMinute: 17 * 60,
}));

const INDICACIONES_DE_LA_CLINICA = [
  [
    "Antes de la depilación láser",
    "No te expongas al sol durante las dos semanas previas. Rasurá la zona el día anterior y vení sin cremas ni desodorante.",
  ],
  [
    "Después de la depilación láser",
    "Usá protector solar cada día durante dos semanas. Evitá la piscina y el sauna por 48 horas.",
  ],
] as const;

// DP2: la sede abre solo mañana, así que ahora está cerrada sea la hora que
// sea, y lo antes que la atienden es "mañana a partir de las 9".
const DIAS = [
  "SUNDAY",
  "MONDAY",
  "TUESDAY",
  "WEDNESDAY",
  "THURSDAY",
  "FRIDAY",
  "SATURDAY",
] as const;
function soloManana() {
  const hoy = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "long" })
    .format(new Date())
    .toUpperCase();
  const manana = DIAS[(DIAS.indexOf(hoy as (typeof DIAS)[number]) + 1) % 7]!;
  return [{ weekday: manana, startMinute: 9 * 60, endMinute: 17 * 60 }];
}

// G3 (2a): el resumen de la derivación no puede hablar de ventas en una
// clínica. Se genera como lo pide la pantalla (Regenerar resumen).
async function resumenSinVentas(contactId: string): Promise<string | null> {
  const conv = await prisma.conversation.findFirst({ where: { contactId } });
  if (!conv) return "no hay conversación para resumir";
  const brief = await generarBriefDeConversacion(conv.organizationId, conv.id);
  console.log(`  📝 resumen: ${brief}`);
  return /ventas|vendedor/i.test(brief) ? "el resumen habla de ventas en una clínica" : null;
}

// La clínica de los escenarios "clinica": un centro de belleza (perfil
// ESTETICA) con Lucía, que hace manicura de martes a sábado de 9 a 17. Su
// propia organización, porque el rubro es de la organización.
async function montarClinica() {
  const adminRole = await findRoleByName("ADMIN");
  if (!adminRole) throw new Error("Falta el rol ADMIN: corré `npx prisma db seed`.");
  const sufijo = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const org = await prisma.organization.create({
    data: {
      name: `EvalBelleza ${sufijo}`,
      slug: `evalbelleza-${sufijo}`,
      industry: "CLINICA",
      edition: "ESENCIAL",
    },
  });
  await prisma.clinicSettings.create({
    data: { organizationId: org.id, contactTerm: "CLIENTE", healthProfile: "ESTETICA" },
  });
  const email = `evalbelleza-${sufijo}@example.test`;
  const { data, error } = await getSupabaseAdmin().auth.admin.createUser({
    email,
    email_confirm: true,
  });
  if (error || !data.user) throw new Error(`Supabase Auth: ${error?.message}`);
  const user = await prisma.user.create({
    data: {
      id: data.user.id,
      organizationId: org.id,
      roleId: adminRole.id,
      email,
      fullName: "Dueña Eval",
    },
  });
  const sede = await createBranch(org.id, { name: "Centro", timezone: TZ }, "CLINICA");
  await prisma.branch.update({ where: { id: sede.id }, data: { defaultOwnerId: user.id } });
  const horario = HORARIO_DE_LA_CLINICA;
  await replaceBusinessHoursForBranch(org.id, sede.id, horario);
  // G4 (B6-a): dos indicaciones de la misma prestación, para IN1 e IN2.
  for (const [title, content] of INDICACIONES_DE_LA_CLINICA) {
    await prisma.knowledgeBaseEntry.create({
      data: { organizationId: org.id, branchId: sede.id, title, content, kind: "INDICACIONES" },
    });
  }
  const lucia = await createResource(org.id, {
    branchId: sede.id,
    name: "Lucía",
    type: "PERSON",
  });
  await replaceWorkingHoursForResource(org.id, lucia.id, horario);
  const manicura = await createServiceType(org.id, {
    branchId: sede.id,
    resourceId: lucia.id,
    name: "Manicura y uñas",
    durationMin: 40,
  });
  await definirProfesionales(org.id, manicura.id, [lucia.id]);
  // CL3: el masaje que pide por un dolor de espalda (ISSUE-006).
  const masaje = await createServiceType(org.id, {
    branchId: sede.id,
    resourceId: lucia.id,
    name: "Masaje descontracturante",
    durationMin: 50,
  });
  await definirProfesionales(org.id, masaje.id, [lucia.id]);
  // CL6 y CL7: dos cortes, para que "cortarme el pelo" sea ambiguo (ISSUE-018).
  for (const [name, durationMin] of [
    ["Corte de dama", 45],
    ["Corte masculino", 30],
  ] as const) {
    const corte = await createServiceType(org.id, {
      branchId: sede.id,
      resourceId: lucia.id,
      name,
      durationMin,
    });
    await definirProfesionales(org.id, corte.id, [lucia.id]);
  }
  const agente = await prisma.agent.create({
    data: {
      organizationId: org.id,
      branchId: sede.id,
      name: "Asistente Belleza",
      goal: "Dar turnos, reprogramarlos y cancelarlos.",
      instructions:
        "Sos la recepción virtual de un centro de belleza: peluquería, masajes, faciales y uñas. Ayudás a reservar, cambiar o cancelar turnos.",
      tone: "cercano",
      modelProvider: "openrouter",
      modelName: env.OPENROUTER_MODEL,
      enabledTools: [
        "get_service_types",
        "get_availability",
        "create_booking",
        "get_contact_bookings",
        "reschedule_booking",
        "cancel_booking",
        "update_lead",
      ],
      channels: ["WEB"],
      guardrails: {},
      participation: "AUTONOMA",
      participationChosenAt: new Date(),
      isActive: true,
    },
  });
  // CL9: el mismo agente sin update_lead (la semilla de la Clínica Demo hasta
  // el 2026-11-28).
  const sinUpdateLead = await prisma.agent.create({
    data: {
      organizationId: org.id,
      branchId: sede.id,
      name: "Asistente Belleza sin update_lead",
      goal: agente.goal,
      instructions: agente.instructions,
      tone: agente.tone,
      modelProvider: "openrouter",
      modelName: env.OPENROUTER_MODEL,
      enabledTools: agente.enabledTools.filter((t) => t !== "update_lead"),
      channels: ["WEB"],
      guardrails: {},
      participation: "AUTONOMA",
      participationChosenAt: new Date(),
      isActive: true,
    },
  });
  return {
    orgId: org.id,
    userId: user.id,
    agentId: agente.id,
    agentIdSinUpdateLead: sinUpdateLead.id,
    branchId: sede.id,
    manicuraId: manicura.id,
    luciaId: lucia.id,
  };
}

async function desmontarClinica(organizationId: string) {
  const where = { organizationId };
  await prisma.message.deleteMany({ where });
  await prisma.conversation.deleteMany({ where });
  await prisma.activity.deleteMany({ where });
  await prisma.outboxEvent.deleteMany({ where });
  await prisma.bookingMessage.deleteMany({ where });
  await prisma.booking.deleteMany({ where });
  await prisma.contact.deleteMany({ where });
  await prisma.agent.deleteMany({ where });
  await prisma.serviceTypeResource.deleteMany({ where });
  await prisma.serviceType.deleteMany({ where });
  await prisma.workingHours.deleteMany({ where });
  await prisma.resource.deleteMany({ where });
  await prisma.branchBusinessHours.deleteMany({ where });
  await prisma.knowledgeBaseEntry.deleteMany({ where });
  await prisma.clinicBranchSettings.deleteMany({ where });
  await prisma.branch.updateMany({ where, data: { defaultOwnerId: null } });
  await prisma.user.deleteMany({ where });
  await prisma.branch.deleteMany({ where });
  await prisma.clinicSettings.deleteMany({ where });
  await prisma.organization.delete({ where: { id: organizationId } });
}

// Lo que costó y tardó un escenario: el costo es el que informó OpenRouter en
// cada llamada (llm_turn_usages), no una estimación por tokens.
interface Medicion {
  ms: number;
  costUsd: number;
  llamadasSinCosto: number;
  // Las guardas de salida que reemplazaron una respuesta del modelo, por turno
  // (1 = el primer mensaje): la regla y el texto que se bloqueó. En V5 separan
  // las fallas de «me expresé mal» (afirmacion_de_turno_sin_accion) de las del
  // registro de lo consultado.
  guardas?: { turno: number; regla: string }[];
  // Cuántas veces volvió a consultar la agenda o el stock DESPUÉS del primer
  // mensaje: lo que tiene que bajar el registro de lo consultado.
  reconsultas?: number;
  // Solo en voz: lo que dejan las líneas de log de cada turno.
  voz?: MedicionDeVoz;
}

interface MedicionDeVoz {
  // Por turno: cuánto tardó la primera frase real desde que llegó el pedido.
  primeraFraseMs: (number | null)[];
  // Cada llamada al modelo de todo el escenario, en orden.
  porLlamadaAlModelo: number[];
  // Por turno: cuántas rondas del modelo (llamadas) hizo, y si usó herramientas.
  rondasPorTurno: { rondas: number; conHerramientas: boolean }[];
  completionTokens: number;
  reasoningTokens: number;
  // Por turno: el silencio más largo antes de algo dicho (desde que llegó el
  // pedido, o entre dos pedazos), en ms.
  silencioMaximoMs: number[];
  // Pedazos que salieron, cuántos cortados en una coma, y frases de espera que
  // quedaron pegadas al texto real (menos de PEGADA_MS antes).
  pedazos: number;
  cortesEnComa: number;
  esperasPegadas: number;
}

// Cada cosa que el turno le manda a la plataforma, en orden (2026-11-30): para
// ver dónde quedan silencios y cómo se parte el texto. `espera`: una frase de
// espera; si no, texto real del modelo.
interface Pedazo {
  ms: number;
  largo: number;
  espera: boolean;
  enComa: boolean;
}

const FRASES_DE_ESPERA: ReadonlySet<string> = new Set([
  ...FRASES_GENERICAS,
  ...Object.values(FRASES_POR_HERRAMIENTA).flat(),
]);
// Una frase de espera seguida de texto real a menos de esto suena pegada.
const PEGADA_MS = 700;

function resumirPedazos(pedazos: Pedazo[], totalMs: number) {
  let silencioMaximoMs = 0;
  let anterior = 0;
  for (const p of pedazos) {
    silencioMaximoMs = Math.max(silencioMaximoMs, p.ms - anterior);
    anterior = p.ms;
  }
  silencioMaximoMs = Math.max(silencioMaximoMs, pedazos.length === 0 ? totalMs : 0);
  const esperasPegadas = pedazos.filter(
    (p, i) =>
      p.espera &&
      pedazos[i + 1] &&
      !pedazos[i + 1]!.espera &&
      pedazos[i + 1]!.ms - p.ms < PEGADA_MS,
  ).length;
  return {
    silencioMaximoMs,
    cortesEnComa: pedazos.filter((p) => p.enComa).length,
    esperasPegadas,
    linea: pedazos
      .map((p) => `${String(p.ms)}${p.espera ? "E" : p.enComa ? "," : "."}(${String(p.largo)})`)
      .join(" "),
  };
}

// ---------------------------------------------------------------------------
// MODO VOZ (CANAL=VOICE, 2026-11-30). El turno corre como lo corre el endpoint
// de voz: pedirTurnoDeVoz, la salida de a oraciones, las frases de espera y el
// guardado del final. Las herramientas y los tiempos no los devuelve: se leen de
// las líneas de log que el turno ya deja (las mismas que se miran en
// producción). Por eso se capturan las tres que importan.
// ---------------------------------------------------------------------------
const MENSAJES_CAPTURADOS = new Set([
  MENSAJE_DE_TIEMPOS_DE_VOZ,
  MENSAJE_DE_TIEMPOS_DEL_TURNO,
  MENSAJE_DE_USO_DEL_TURNO,
]);
const capturas: { msg: string; datos: Record<string, unknown> }[] = [];

function capturarLogsDelTurno() {
  const original = logger.info.bind(logger) as (...args: unknown[]) => void;
  (logger as unknown as { info: (...args: unknown[]) => void }).info = (...args) => {
    const [datos, msg] = args;
    if (
      typeof msg === "string" &&
      MENSAJES_CAPTURADOS.has(msg) &&
      datos &&
      typeof datos === "object"
    ) {
      capturas.push({ msg, datos: datos as Record<string, unknown> });
    }
    original(...args);
  };
}

async function turnoDeVoz(
  acceso: AccesoDeVoz,
  callId: string,
  llamante: string,
  texto: string,
  numeroDeTurno: number,
) {
  capturas.length = 0;
  const turno = pedirTurnoDeVoz({
    acceso,
    callId,
    llamante,
    texto,
    numeroDeTurno,
    avisoInicial: null,
    plataforma: { transferir: null, colgar: false, nombres: [] },
  });
  // Escucha en vivo, como la plataforma: cada pedazo con su hora desde que
  // llegó el pedido.
  const inicio = Date.now();
  const pedazos: Pedazo[] = [];
  let totalMs = 0;
  await new Promise<void>((resolve) => {
    turno.escuchar((parte) => {
      if (parte === null) {
        totalMs = Date.now() - inicio;
        resolve();
        return;
      }
      pedazos.push({
        ms: Date.now() - inicio,
        largo: parte.trim().length,
        espera: FRASES_DE_ESPERA.has(parte),
        enComa: /[,;:]\s*$/.test(parte),
      });
    });
  });
  // Quien escucha un turno terminado recibe solo el texto real, sin las frases
  // de espera: eso es la respuesta.
  const partes: string[] = [];
  turno.escuchar((parte) => {
    if (parte !== null) partes.push(parte);
  });
  // El turno sigue en segundo plano (guarda y deja sus líneas): la de los
  // tiempos de voz es la última.
  const hasta = Date.now() + 30_000;
  while (!capturas.some((c) => c.msg === MENSAJE_DE_TIEMPOS_DE_VOZ) && Date.now() < hasta) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const de = (msg: string) => capturas.find((c) => c.msg === msg)?.datos ?? {};
  const delAgente = de(MENSAJE_DE_TIEMPOS_DEL_TURNO);
  const herramientas = (delAgente.porHerramienta as { nombre: string }[] | undefined) ?? [];
  return {
    respuesta: partes.join("").trim() || null,
    // Solo el nombre: el log no lleva argumentos ni resultados.
    toolCalls: herramientas.map(
      (h) => ({ name: h.nombre, arguments: {}, allowed: true }) as unknown as ToolCallDelTurno,
    ),
    primeraFraseMs: (de(MENSAJE_DE_TIEMPOS_DE_VOZ).primeraFraseMs as number | null) ?? null,
    porLlamadaAlModelo: (delAgente.porLlamadaAlModelo as number[] | undefined) ?? [],
    completionTokens: Number(de(MENSAJE_DE_USO_DEL_TURNO).completionTokens ?? 0),
    reasoningTokens: Number(de(MENSAJE_DE_USO_DEL_TURNO).reasoningTokens ?? 0),
    pedazos,
    ...resumirPedazos(pedazos, totalMs),
  };
}

// La agenda y el stock: lo que el registro de lo consultado evita volver a
// consultar después del primer mensaje.
const TOOLS_QUE_SE_RECONSULTAN = new Set(["get_availability", "search_vehicles"]);

// Las guardas de salida que saltaron en la conversación, leídas de la base: por
// voz el turno solo deja los nombres de las tools en el log. Cada saliente del
// agente es un turno, en orden.
async function guardasQueSaltaron(conversationId: string) {
  const salientes = await prisma.message.findMany({
    where: { conversationId, direction: "OUTBOUND", senderType: "AGENT" },
    orderBy: { createdAt: "asc" },
    select: { toolCalls: true },
  });
  return salientes.flatMap((m, i) =>
    (Array.isArray(m.toolCalls) ? m.toolCalls : []).flatMap((tc) => {
      const marca = tc as { name?: unknown; arguments?: { regla?: unknown } } | null;
      return marca?.name === AUDITORIA_DE_CORRECCION_DEL_RUBRO &&
        typeof marca.arguments?.regla === "string"
        ? [{ turno: i + 1, regla: marca.arguments.regla }]
        : [];
    }),
  );
}

function mediana(valores: number[]): number | null {
  if (valores.length === 0) return null;
  const orden = [...valores].sort((a, b) => a - b);
  const medio = Math.floor(orden.length / 2);
  return orden.length % 2 === 1
    ? orden[medio]!
    : Math.round((orden[medio - 1]! + orden[medio]!) / 2);
}

async function costoDeLaConversacion(conversationId: string) {
  const usos = await prisma.llmTurnUsage.findMany({ where: { conversationId } });
  return {
    costUsd: usos.reduce((total, u) => total + Number(u.costUsd ?? 0), 0),
    llamadasSinCosto: usos.filter((u) => u.costUsd === null).length,
  };
}

// VOLCAR_PROMPT=<archivo> (2026-11-30): no llama al modelo. Cada llamada
// contesta "Listo." y su system prompt se escribe en el archivo, para ver qué
// le llega al modelo (por ejemplo, el bloque del contacto en una llamada) sin
// gastar. Necesita una OPENROUTER_API_KEY cualquiera: no se usa.
function volcarPromptsEn(archivo: string): void {
  const proveedor = getLlmProvider() as { complete: LlmProvider["complete"] };
  let n = 0;
  proveedor.complete = (pedido, opciones) => {
    n += 1;
    appendFileSync(
      archivo,
      `${"=".repeat(72)}\nLLAMADA ${String(n)}\n${pedido.systemPromptCacheable ?? ""}${pedido.systemPrompt}\n`,
    );
    opciones?.alEscribir?.("Listo. ");
    return Promise.resolve({ text: "Listo.", toolCalls: [] });
  };
}

// VER_RONDAS=1 (2026-12-02): imprime lo que devolvió el modelo en CADA llamada
// —texto, tools pedidas, corte por largo— y el error si la llamada falló. El
// log normal muestra solo las tools ejecutadas: una ronda que vuelve vacía no
// deja rastro, y así no se puede leer un turno que agotó el tope de rondas.
function verRondas(): void {
  const proveedor = getLlmProvider() as { complete: LlmProvider["complete"] };
  const original = proveedor.complete.bind(proveedor);
  let n = 0;
  proveedor.complete = async (pedido, opciones) => {
    n += 1;
    const llamada = n;
    try {
      const r = await original(pedido, opciones);
      const tools = r.toolCalls.map((t) => `${t.name}(${JSON.stringify(t.arguments)})`);
      console.log(
        `  🔁 llamada ${String(llamada)}: texto=${JSON.stringify(r.text?.slice(0, 300) ?? null)} tools=[${tools.join(", ")}]${r.cortadaPorLargo ? " CORTADA POR LARGO" : ""}`,
      );
      return r;
    } catch (err) {
      console.log(`  🔁 llamada ${String(llamada)}: 💥 ${(err as Error).message}`);
      throw err;
    }
  };
}

async function main() {
  if (!env.OPENROUTER_API_KEY) {
    throw new Error("Falta OPENROUTER_API_KEY: este script corre contra el modelo REAL.");
  }
  if (process.env.VOLCAR_PROMPT) {
    volcarPromptsEn(process.env.VOLCAR_PROMPT);
  } else if (process.env.VER_RONDAS) {
    verRondas();
  }
  const filtro = process.argv.slice(2);
  // CANAL=VOICE corre solo los escenarios de voz (V*), como llamadas; sin él,
  // solo los demás, por la web. Con VOZ_RAZONAMIENTO se elige el brazo
  // (apagado, bajo, normal) y queda anotado en la línea RESULTADO.
  const porVoz = process.env.CANAL === "VOICE";
  const delCanal = ESCENARIOS.filter((e) => (e.canal === "VOICE") === porVoz);
  const elegidos = filtro.length > 0 ? delCanal.filter((e) => filtro.includes(e.id)) : delCanal;
  if (porVoz) {
    capturarLogsDelTurno();
  }
  // REPES repite cada escenario, con un contacto nuevo cada vez. Estas fallas
  // son intermitentes: una sola pasada no distingue "arreglado" de "esta vez
  // zafó", y sin una tasa no se puede comparar un antes con un después.
  const repes = Math.max(1, Number(process.env.REPES ?? 1));
  const sel = elegidos.flatMap((esc) =>
    repes === 1
      ? [esc]
      : Array.from({ length: repes }, (_, i) => ({ ...esc, id: `${esc.id}#${i + 1}` })),
  );

  console.log(
    `Modelo: ${env.OPENROUTER_MODEL}\nEscenarios: ${elegidos.length}${repes > 1 ? ` x ${repes} repeticiones` : ""}` +
      (porVoz ? `\nCanal: VOICE · VOZ_RAZONAMIENTO=${env.VOZ_RAZONAMIENTO}` : "") +
      "\n",
  );
  // Tope de gasto de la corrida: la key de OpenRouter es la de producción y
  // tiene un límite compartido con los agentes reales.
  const topeUsd = Number(process.env.TOPE_USD ?? 1.5);
  let gastoUsd = 0;
  const e = await montarOrganizacion();
  // La clínica solo si algún escenario la usa: es otra organización.
  const esDeClinica = (esc: Escenario) =>
    esc.agente === "clinica" || esc.agente === "clinica-sin-update-lead";
  const c = sel.some(esDeClinica) ? await montarClinica() : null;
  const destino = (esc: Escenario) => {
    if (esDeClinica(esc)) {
      if (!c) throw new Error("La clínica no se montó");
      const agentId = esc.agente === "clinica" ? c.agentId : c.agentIdSinUpdateLead;
      return { orgId: c.orgId, userId: c.userId, agentId };
    }
    const agentId =
      esc.agente === "taller"
        ? e.agenteDelTallerId
        : esc.agente === "taller-turnos"
          ? e.agenteDelTallerConTurnosId
          : esc.agente === "taller-sin-update-lead"
            ? e.agenteDelTallerSinUpdateLeadId
            : e.agentId;
    return { orgId: e.orgId, userId: e.userId, agentId };
  };
  const resumen: { id: string; motivos: string[]; medicion: Medicion }[] = [];

  try {
    for (const esc of sel) {
      if (gastoUsd >= topeUsd) {
        console.log(`Tope de gasto alcanzado (USD ${gastoUsd.toFixed(4)}): se corta la corrida.`);
        break;
      }
      // La agenda del taller arranca vacía en cada escenario: si una
      // repetición ya reservó las 10, la siguiente que dice "a las 10 no hay"
      // tiene razón, y el chequeo de T1 la contaría como falla.
      if (esc.agente !== undefined) {
        await prisma.booking.deleteMany({ where: { organizationId: destino(esc).orgId } });
      }
      // El plazo de la sede vuelve a "sin plazo": lo fija el escenario que lo
      // necesita (DV1-DV4). Con 24 h, CL1 no podría mover el viernes.
      if (esDeClinica(esc) && c) {
        await prisma.clinicBranchSettings.updateMany({
          where: { organizationId: c.orgId },
          data: { minHoursToChangeBooking: null },
        });
      }
      // Y el stock vuelve a estar disponible: un reserve_vehicle de un escenario
      // anterior deja la unidad RESERVED y fuera de la búsqueda, y el siguiente
      // contesta "no hay ninguna publicada" (TR2 y TR3 del 2026-11-22). Las
      // oportunidades (y sus actividades) se borran antes porque la reserva
      // cuelga de ellas.
      if (esc.agente?.startsWith("taller")) {
        await prisma.activity.deleteMany({
          where: { organizationId: e.orgId, opportunityId: { not: null } },
        });
        await prisma.opportunity.deleteMany({ where: { organizationId: e.orgId } });
        await prisma.vehicle.updateMany({
          where: { organizationId: e.orgId, status: "RESERVED" },
          data: { status: "AVAILABLE" },
        });
      }
      const medicion: Medicion = { ms: 0, costUsd: 0, llamadasSinCosto: 0 };
      let conversationId: string | null = null;
      console.log(`${"=".repeat(72)}\n${esc.id}: ${esc.criterio}\n${"=".repeat(72)}`);
      // En el taller, nombre y apellido de verdad, como Sofía Ramos en el
      // probador: con "Eval T1#1" de apellido el modelo lo pedía y no seguía el
      // camino de producción (registrar la oportunidad y agendar).
      const nombre =
        esc.agente !== undefined
          ? NOMBRES_DEL_TALLER[resumen.length % NOMBRES_DEL_TALLER.length]!
          : (["Martín", `Eval ${esc.id}`] as const);
      const contacto = await prisma.contact.create({
        data: {
          organizationId: destino(esc).orgId,
          firstName: esc.contactoDelPerfil?.firstName ?? nombre[0],
          lastName: esc.contactoDelPerfil?.lastName ?? nombre[1],
          ownerId: destino(esc).userId,
          // Por voz, un celular uruguayo: la llamada encuentra al contacto por
          // su número, como un cliente que vuelve.
          phone:
            esc.canal === "VOICE"
              ? `+59899${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}`
              : `+549${Math.floor(Math.random() * 1e9)}`,
          ...(esc.contactoDelPerfil ? { nameSetByChannel: true, source: "WhatsApp" } : {}),
        },
      });
      // El contacto de los chequeos: por voz, el de la conversación de la llamada.
      let contactoDelEscenario = contacto.id;
      const callId = `eval-${randomUUID()}`;

      // PR4: la conversación ya existe, con "Más información" tocado.
      if (esc.flujoDeInformacionEnCurso && c) {
        await prisma.conversation.create({
          data: {
            organizationId: c.orgId,
            branchId: c.branchId,
            agentId: destino(esc).agentId,
            contactId: contacto.id,
            channel: "WEB",
            flowState: nuevoEstadoDelFlujo(
              { flujo: "bienvenida", paso: "informacion", datos: {} },
              new Date(),
            ),
          },
        });
      }
      // PR3: la conversación ya existe, con la reserva por botones a medias.
      if (esc.flujoDeReservaEnCurso && c) {
        await prisma.conversation.create({
          data: {
            organizationId: c.orgId,
            branchId: c.branchId,
            agentId: destino(esc).agentId,
            contactId: contacto.id,
            channel: "WEB",
            flowState: nuevoEstadoDelFlujo(
              {
                flujo: "reserva",
                paso: "horario",
                datos: {
                  serviceTypeId: c.manicuraId,
                  prestacion: "Manicura y uñas",
                  resourceId: "cualquiera",
                },
              },
              new Date(),
            ),
          },
        });
      }
      if (esc.preparar) {
        if (!c) throw new Error(`${esc.id}: preparar es solo para la clínica`);
        await esc.preparar({
          orgId: c.orgId,
          branchId: c.branchId,
          agentId: destino(esc).agentId,
          userId: c.userId,
          contactId: contacto.id,
          manicuraId: c.manicuraId,
          luciaId: c.luciaId,
        });
      }
      const turnos: Turno[] = [];
      for (const [i, msg] of esc.msgs.entries()) {
        console.log(`  👤 ${msg}`);
        if (esc.canal === "VOICE") {
          try {
            const inicio = Date.now();
            const acceso: AccesoDeVoz = {
              hash: "0".repeat(64),
              organizationId: destino(esc).orgId,
              agentId: destino(esc).agentId,
              numero: "+59800000000",
            };
            const r = await turnoDeVoz(acceso, callId, contacto.phone!, msg, i + 1);
            medicion.ms += Date.now() - inicio;
            turnos.push({ respuesta: r.respuesta, toolCalls: r.toolCalls });
            const voz = (medicion.voz ??= {
              primeraFraseMs: [],
              porLlamadaAlModelo: [],
              rondasPorTurno: [],
              completionTokens: 0,
              reasoningTokens: 0,
              silencioMaximoMs: [],
              pedazos: 0,
              cortesEnComa: 0,
              esperasPegadas: 0,
            });
            voz.primeraFraseMs.push(r.primeraFraseMs);
            voz.porLlamadaAlModelo.push(...r.porLlamadaAlModelo);
            voz.rondasPorTurno.push({
              rondas: r.porLlamadaAlModelo.length,
              conHerramientas: r.toolCalls.length > 0,
            });
            voz.completionTokens += r.completionTokens;
            voz.reasoningTokens += r.reasoningTokens;
            voz.silencioMaximoMs.push(r.silencioMaximoMs);
            voz.pedazos += r.pedazos.length;
            voz.cortesEnComa += r.cortesEnComa;
            voz.esperasPegadas += r.esperasPegadas;
            for (const tc of r.toolCalls) console.log(`  🔧 ${tc.name}`);
            console.log(`  🤖 ${r.respuesta ?? "(null)"}`);
            console.log(
              `  🎙 primera frase ${String(r.primeraFraseMs)} ms · llamadas al modelo ${JSON.stringify(r.porLlamadaAlModelo)} ms · razonamiento ${String(r.reasoningTokens)} de ${String(r.completionTokens)} tokens de salida`,
            );
            // ms desde el pedido; E = frase de espera, "," = cortado en una
            // coma, "." = oración; entre paréntesis, el largo.
            console.log(
              `  🧩 pedazos: ${r.linea} · silencio máximo ${String(r.silencioMaximoMs)} ms`,
            );
          } catch (err) {
            console.log(`  💥 ${(err as Error).message}`);
            turnos.push({ respuesta: null, toolCalls: [] });
            break;
          }
          continue;
        }
        try {
          const inicio = Date.now();
          const r = await runAgentTurn({
            organizationId: destino(esc).orgId,
            agentId: destino(esc).agentId,
            contactId: contacto.id,
            channel: "WEB",
            texto: msg,
          });
          medicion.ms += Date.now() - inicio;
          conversationId = r.conversationId;
          turnos.push({ respuesta: r.respuesta, toolCalls: r.toolCalls });
          for (const tc of r.toolCalls) {
            console.log(
              `  🔧 ${tc.name}(${JSON.stringify(tc.arguments)})${tc.allowed ? "" : " ✗ " + tc.reason}`,
            );
            // El resultado, recortado: sin esto no se puede distinguir "el
            // modelo mintió" de "la tool devolvió mal".
            if (tc.result) {
              console.log(`     ↳ ${JSON.stringify(tc.result).slice(0, 320)}`);
            }
          }
          console.log(`  🤖 ${r.respuesta ?? "(null)"}`);
        } catch (err) {
          console.log(`  💥 ${(err as Error).message}`);
          turnos.push({ respuesta: null, toolCalls: [] });
          break;
        }
      }

      if (esc.canal === "VOICE") {
        const llamada = await prisma.conversation.findFirst({
          where: { organizationId: destino(esc).orgId, externalThreadId: callId },
        });
        if (llamada) {
          conversationId = llamada.id;
          if (llamada.contactId !== contacto.id) {
            console.log("  ⚠ la llamada no encontró al contacto por su número: se usa el que creó");
            contactoDelEscenario = llamada.contactId;
          }
        }
      }
      const motivos = evaluar(esc, turnos);
      medicion.reconsultas = turnos
        .slice(1)
        .flatMap((t) => t.toolCalls ?? [])
        .filter((tc) => TOOLS_QUE_SE_RECONSULTAN.has(tc.name)).length;
      if (conversationId !== null) {
        medicion.guardas = await guardasQueSaltaron(conversationId);
        for (const g of medicion.guardas) {
          console.log(`  🛡 guarda de salida en el mensaje ${String(g.turno)}: ${g.regla}`);
        }
      }
      if (esc.chequeoDeDatos) {
        const falla = await esc.chequeoDeDatos(contactoDelEscenario);
        if (falla !== null) {
          motivos.push(falla);
        }
      }
      if (conversationId !== null) {
        Object.assign(medicion, await costoDeLaConversacion(conversationId));
        gastoUsd += medicion.costUsd;
      }
      console.log(motivos.length === 0 ? "  ✅ OK" : "  ❌ FALLA:");
      motivos.forEach((m) => console.log(`      - ${m}`));
      console.log(
        `  ⏱ ${(medicion.ms / 1000).toFixed(1)} s · USD ${medicion.costUsd.toFixed(6)}` +
          (medicion.llamadasSinCosto > 0
            ? ` (${medicion.llamadasSinCosto} turnos sin costo informado)`
            : ""),
      );
      console.log();
      resumen.push({ id: esc.id, motivos, medicion });
    }
  } finally {
    if (c) await desmontarClinica(c.orgId);
    // Limpieza: la organización entera, en orden de FK.
    const organizationId = e.orgId;
    await prisma.message.deleteMany({ where: { organizationId } });
    await prisma.conversation.deleteMany({ where: { organizationId } });
    await prisma.activity.deleteMany({ where: { organizationId } });
    // Las reservas ANTES que los contactos y las oportunidades: una Booking
    // referencia a las dos (create_booking la vincula a la oportunidad), y
    // cuando algún escenario llega a agendar de verdad, borrar cualquiera de
    // las dos primero revienta con la FK y se lleva puesta toda la limpieza.
    await prisma.booking.deleteMany({ where: { organizationId } });
    await prisma.opportunity.deleteMany({ where: { organizationId } });
    // update_lead anota la unidad de interés en el contacto: sin soltarla, el
    // borrado del stock revienta con la FK y la organización queda colgada.
    await prisma.contact.updateMany({
      where: { organizationId },
      // Los dos juntos: un CHECK exige la unidad y quién la cargó, o ninguno.
      data: { vehicleOfInterestId: null, vehicleOfInterestSetBy: null },
    });
    // reserve_vehicle deja su registro de cambios: va antes que el stock.
    await prisma.vehicleChangeLog.deleteMany({ where: { organizationId } });
    await prisma.vehicle.deleteMany({ where: { organizationId } });
    await prisma.contact.deleteMany({ where: { organizationId } });
    await prisma.knowledgeBaseEntry.deleteMany({ where: { organizationId } });
    await prisma.branchBusinessHours.deleteMany({ where: { organizationId } });
    await prisma.agent.deleteMany({ where: { organizationId } });
    await prisma.stage.deleteMany({ where: { organizationId } });
    await prisma.pipeline.deleteMany({ where: { organizationId } });
    // El resto de la agenda, en orden de FK: horarios → servicios → recursos.
    await prisma.workingHours.deleteMany({ where: { organizationId } });
    await prisma.serviceType.deleteMany({ where: { organizationId } });
    await prisma.resource.deleteMany({ where: { organizationId } });
    await prisma.branch.updateMany({ where: { organizationId }, data: { defaultOwnerId: null } });
    await prisma.user.deleteMany({ where: { organizationId } });
    await prisma.branch.deleteMany({ where: { organizationId } });
    await prisma.organization.delete({ where: { id: organizationId } });
    await prisma.$disconnect();
  }

  const fallan = resumen.filter((r) => r.motivos.length > 0);
  console.log(
    `${"#".repeat(72)}\n# ${resumen.length - fallan.length}/${resumen.length} OK\n${"#".repeat(72)}`,
  );
  for (const r of resumen) {
    // 🛡: saltó una guarda de salida (por ejemplo, «me expresé mal»): la falla
    // puede ser de la guarda y no del cambio que se mide.
    const guardas = (r.medicion.guardas ?? []).map((g) => `🛡${String(g.turno)} ${g.regla}`);
    console.log(
      `${r.motivos.length === 0 ? "✅" : "❌"} ${r.id.padEnd(5)} ${[...guardas, ...r.motivos].join("; ")}`,
    );
  }
  // Una línea por corrida, para comparar modelos sin releer la transcripción.
  const totalMs = resumen.reduce((t, r) => t + r.medicion.ms, 0);
  // Por voz, además: la primera frase de cada turno, cada llamada al modelo y
  // cuánto de la salida fue razonamiento, de toda la corrida.
  const deVoz = resumen.flatMap((r) => (r.medicion.voz ? [r.medicion.voz] : []));
  const resumenDeVoz =
    deVoz.length === 0
      ? undefined
      : {
          razonamiento: env.VOZ_RAZONAMIENTO,
          primeraFraseMsMediana: mediana(
            deVoz.flatMap((v) => v.primeraFraseMs.filter((ms): ms is number => ms !== null)),
          ),
          msPorLlamadaMediana: mediana(deVoz.flatMap((v) => v.porLlamadaAlModelo)),
          // Lo que baja "menos rondas": en los turnos con herramientas.
          rondasConHerramientasMediana: mediana(
            deVoz.flatMap((v) =>
              v.rondasPorTurno.filter((t) => t.conHerramientas).map((t) => t.rondas),
            ),
          ),
          rondasConHerramientasMax: Math.max(
            0,
            ...deVoz.flatMap((v) =>
              v.rondasPorTurno.filter((t) => t.conHerramientas).map((t) => t.rondas),
            ),
          ),
          turnosConTresRondasOMas: deVoz.reduce(
            (t, v) => t + v.rondasPorTurno.filter((x) => x.rondas >= 3).length,
            0,
          ),
          llamadasAlModelo: deVoz.reduce((t, v) => t + v.porLlamadaAlModelo.length, 0),
          completionTokens: deVoz.reduce((t, v) => t + v.completionTokens, 0),
          reasoningTokens: deVoz.reduce((t, v) => t + v.reasoningTokens, 0),
          silencioMaximoMsMediana: mediana(deVoz.flatMap((v) => v.silencioMaximoMs)),
          silencioMaximoMsPeor: Math.max(0, ...deVoz.flatMap((v) => v.silencioMaximoMs)),
          pedazos: deVoz.reduce((t, v) => t + v.pedazos, 0),
          cortesEnComa: deVoz.reduce((t, v) => t + v.cortesEnComa, 0),
          esperasPegadas: deVoz.reduce((t, v) => t + v.esperasPegadas, 0),
        };
  console.log(
    `RESULTADO ${JSON.stringify({
      modelo: env.OPENROUTER_MODEL,
      ok: resumen.length - fallan.length,
      total: resumen.length,
      msPromedio: resumen.length > 0 ? Math.round(totalMs / resumen.length) : 0,
      costoUsd: Number(gastoUsd.toFixed(6)),
      ...(resumenDeVoz ? { voz: resumenDeVoz } : {}),
      porEscenario: resumen.map((r) => ({
        id: r.id,
        ok: r.motivos.length === 0,
        reconsultas: r.medicion.reconsultas ?? 0,
        guardas: (r.medicion.guardas ?? []).map((g) => `${String(g.turno)}:${g.regla}`),
        ms: r.medicion.ms,
        costoUsd: Number(r.medicion.costUsd.toFixed(6)),
        ...(r.medicion.voz ? { voz: r.medicion.voz } : {}),
      })),
    })}`,
  );
  process.exit(fallan.length > 0 ? 1 : 0);
}

void main();
