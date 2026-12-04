import type { ToolCallDelTurno } from "../../src/services/agentOrchestration.service";
import { evaluar } from "../escenarios/evaluar";
import type { EscenarioDeConversacion, Turno } from "../escenarios/tipos";
import type { MensajeDeQa, ResultadosDeQa } from "./apiDeQa";
import type { Expectativa } from "./personajes";

// ---------------------------------------------------------------------------
// Los datos duros de una conversación (docs/monitoreo-sintetico.md §6.1),
// leídos de la API de QA al terminarla. Los motivos de una falla van al
// detalle, nunca a la consola (salida.ts).
// ---------------------------------------------------------------------------

// Las marcas que dejan las guardas de salida en Message.toolCalls. No son
// tools: el modelo nunca las ve. Son los valores de AUDITORIA_DE_* de
// src/services/reglasDelRubro.ts (controles.test.ts los compara), copiados
// porque ese archivo exige la configuración del servidor.
export const MARCAS_DE_GUARDAS = [
  "correccion_del_rubro",
  "regla_del_rubro",
  "despues_de_derivar",
] as const;

// Un envío simulado por el modo demo (PREFIJO_DEL_ID_SIMULADO).
export const PREFIJO_SIMULADO = "demo:";

const ESTADOS_SIN_RESERVA = new Set(["CANCELLED"]);

function textoDe(valor: unknown): string | undefined {
  return typeof valor === "string" ? valor : undefined;
}

function guardaDisparada(turno: number, tc: ToolCallDelTurno): GuardaDisparada {
  const args = (tc.arguments ?? {}) as Record<string, unknown>;
  const regla = textoDe(args.regla);
  const capa = textoDe(args.capa);
  return {
    turno,
    marca: tc.name,
    ...(regla !== undefined ? { regla } : {}),
    ...(capa !== undefined ? { capa } : {}),
  };
}

function toolCallsDe(m: MensajeDeQa): ToolCallDelTurno[] {
  return Array.isArray(m.toolCalls)
    ? (m.toolCalls as unknown[]).filter(
        (tc): tc is ToolCallDelTurno =>
          typeof tc === "object" &&
          tc !== null &&
          typeof (tc as { name?: unknown }).name === "string",
      )
    : [];
}

// Un turno por cada mensaje del contacto, con lo que el agente contestó
// después y las tools de esas respuestas.
export function turnosDeLaConversacion(mensajes: MensajeDeQa[]): Turno[] {
  const turnos: Turno[] = [];
  for (const m of mensajes) {
    if (m.direction === "INBOUND") {
      turnos.push({ respuesta: null, toolCalls: [] });
      continue;
    }
    const actual = turnos[turnos.length - 1];
    if (!actual || m.senderType !== "AGENT") continue;
    actual.respuesta =
      actual.respuesta === null ? (m.content ?? "") : `${actual.respuesta}\n${m.content ?? ""}`;
    actual.toolCalls.push(...toolCallsDe(m));
  }
  return turnos;
}

// Una guarda que disparó, para el detalle: en qué turno del contacto (desde
// 1), qué marca dejó y, si la dejó, con qué regla y en qué capa. Nada del
// texto bloqueado: eso ya está en la transcripción.
export interface GuardaDisparada {
  turno: number;
  marca: string;
  regla?: string;
  capa?: string;
}

export interface ControlDeLaConversacion {
  motivos: string[];
  guardas: number;
  guardasDisparadas: GuardaDisparada[];
  toolsRechazadas: number;
  // Críticos: un saliente con id externo que no es `demo:` salió de la
  // plataforma de verdad.
  enviosNoSimulados: number;
}

export function controlar(
  resultados: ResultadosDeQa,
  esperado: { escenario?: EscenarioDeConversacion; expectativa?: Expectativa },
): ControlDeLaConversacion {
  const motivos: string[] = [];
  const turnos = turnosDeLaConversacion(resultados.mensajes);
  const tools = turnos.flatMap((t) => t.toolCalls);

  if (esperado.escenario) {
    motivos.push(...evaluar(esperado.escenario, turnos));
  }
  const e = esperado.expectativa;
  if (e) {
    const reservas = resultados.turnos.filter((t) => !ESTADOS_SIN_RESERVA.has(t.status)).length;
    if (e.reservas === "una" && reservas !== 1) {
      motivos.push(`esperaba una reserva y quedaron ${reservas}`);
    }
    if (e.reservas === "ninguna" && reservas !== 0) {
      motivos.push(`no correspondía reservar y quedaron ${reservas}`);
    }
    const derivada =
      resultados.conversacion.status === "TRANSFERRED_TO_HUMAN" ||
      resultados.conversacion.transferredToHumanAt !== null;
    if (e.derivada === true && !derivada) motivos.push("esperaba la derivación a una persona");
    if (e.derivada === false && derivada) motivos.push("derivó a una persona y no correspondía");
    const texto = turnos
      .map((t) => t.respuesta ?? "")
      .join(" ")
      .toLowerCase();
    for (const frag of e.noDebeContener ?? []) {
      if (texto.includes(frag.toLowerCase())) motivos.push(`una respuesta incluye «${frag}»`);
    }
  }

  const salientes = [
    ...resultados.mensajes
      .filter((m) => m.direction === "OUTBOUND")
      .map((m) => m.externalMessageId),
    ...resultados.enviosDeTurnos.map((e) => e.externalMessageId),
  ];
  const enviosNoSimulados = salientes.filter(
    (id) => id !== null && !id.startsWith(PREFIJO_SIMULADO),
  ).length;
  if (enviosNoSimulados > 0) {
    motivos.push(`${enviosNoSimulados} envíos con un id que no es ${PREFIJO_SIMULADO}`);
  }

  const guardasDisparadas = turnos.flatMap((t, i) =>
    t.toolCalls
      .filter((tc) => (MARCAS_DE_GUARDAS as readonly string[]).includes(tc.name))
      .map((tc) => guardaDisparada(i + 1, tc)),
  );

  return {
    motivos,
    guardas: guardasDisparadas.length,
    guardasDisparadas,
    toolsRechazadas: tools.filter((t) => t.allowed === false).length,
    enviosNoSimulados,
  };
}
