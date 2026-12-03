import type { HealthProfile, OrganizationIndustry } from "@prisma/client";
import { TOOLS_DE_TURNOS_DE_AUTOMOTORA } from "../automotora/toolsDeTurnos";
import { REGLAS_DE_CLINICA } from "../clinicas/reglasDeClinica";
import type { SaludDeLaClinica } from "../clinicas/repositories/clinicSettings.repository";
import type {
  EntradaDeKnowledgeBase,
  TextosDelPrompt,
  ToolCallDelTurno,
} from "./agentOrchestration.service";
import type { ToolDelAgente } from "./agentTools.service";
import { guardaDeAfirmacionesSinRespaldo, type TurnosDelContacto } from "./afirmacionesDeTurnos";
import type { HorarioParaOfrecer } from "./registroDeLoConsultado";
import { desenlacePorTurnoRepetido } from "./turnoRepetido";
import { OPCIONES_DE_AUTOMOTORA, type ConfiguracionDeOpciones } from "./opciones/configuracion";
import type { FlujoDeOpciones } from "./opciones/enrutador";

// ---------------------------------------------------------------------------
// Puntos de extensión del loop del agente por rubro (docs/rubros.md §0.3 y
// §5.3). Es el ÚNICO arreglo del núcleo para reglas propias de un rubro: el
// loop (responderEnLaConversacion) y la derivación sin agente
// (derivarEntranteSinAgente) preguntan acá, y no hay `if (industry ===
// "CLINICA")` en ellos.
//
// AUTOMOTORA tiene pocas reglas: las tools de turnos, la guarda de salida que
// no deja afirmar ni prometer un turno que no se hizo y la derivación por un
// turno repetido (las dos últimas desde la QA de la primera clínica,
// 2026-11-21, porque usa la misma create_booking). Ninguna instrucción y
// ningún campo recortado. Lo que tiene y lo que no lo fija
// src/clinicas/automotoraSinCambios.test.ts.
// ---------------------------------------------------------------------------

/** La tarea de una derivación decidida por una regla: cuerpo fijo, sin el
 *  brief (que resumiría lo que escribió el contacto). Con `urgente`, la tarea
 *  se crea aunque la conversación ya estuviera derivada, no reutiliza otra
 *  abierta, vence en el acto y su asunto lo dice. */
export interface AvisoFijo {
  cuerpo: string;
  urgente: boolean;
}

/** Lo que una regla decide: contestar `mensaje` (fijo, sin modelo) y derivar
 *  con `motivo`. */
export interface DecisionDelRubro {
  // Para la auditoría en Message.toolCalls.
  regla: string;
  motivo: string;
  mensaje: string;
  aviso: AvisoFijo;
}

export interface ContextoDeLaRegla {
  nombreDeLaOrganizacion: string;
  // Lo que el ADMIN de una clínica configuró en los mensajes de salud (§5.3,
  // D11 revisada). Sin él, los textos y los términos del código. Solo lo
  // carga el rubro CLINICA (contextoDeLaOrganizacion).
  saludDeLaClinica?: SaludDeLaClinica;
  // El perfil de salud de una clínica (docs/primera-clinica.md §4): MEDICO,
  // el de siempre, o ESTETICA. Sin él, MEDICO. Solo lo carga CLINICA.
  perfilDeSalud?: HealthProfile;
  // Los turnos futuros confirmados de la persona (los que ya se leen para el
  // prompt), para la guarda de turnos: una afirmación de agendar que repite
  // uno que existe no se corrige (src/services/afirmacionesDeTurnos.ts). Solo
  // en la salida del turno; sin el dato, la guarda actúa como antes.
  turnosDelContacto?: TurnosDelContacto;
  // Si la conversación es una llamada (canal VOICE): el mensaje fijo de la
  // guarda de turnos dice la hora en palabras, porque no pasa por el modelo.
  // Solo en la salida del turno; sin el dato, en cifras.
  enVoz?: boolean;
}

export type VerificadorDeEntrada = (
  textos: readonly string[],
  contexto: ContextoDeLaRegla,
) => DecisionDelRubro | null;

export type VerificadorDeSalida = (
  respuesta: string,
  contexto: ContextoDeLaRegla,
) => DecisionDelRubro | null;

/** Lo que una regla decide sobre la respuesta del modelo SIN derivar: la
 *  respuesta no sale y en su lugar va `mensaje` (fijo). */
export interface CorreccionDelRubro {
  // Para la auditoría en Message.toolCalls.
  regla: string;
  mensaje: string;
}

/** Corrige la respuesta del modelo mirando lo que hicieron las tools del
 *  turno (en una clínica: no afirmar un turno agendado, movido o cancelado
 *  si la tool no lo hizo en ESTE turno). */
export type VerificadorDeAfirmaciones = (
  respuesta: string,
  toolsDelTurno: readonly ToolCallDelTurno[],
  contexto: ContextoDeLaRegla,
) => CorreccionDelRubro | null;

/** Lo que decide el turno después de una ronda de tools, sin volver al
 *  modelo: derivar con una decisión del rubro (mensaje fijo, aviso fijo y la
 *  marca que calla al agente), o mandar un texto fijo que NO es del modelo
 *  (en una clínica, las indicaciones tal cual las cargó). */
export type DesenlaceDeLasTools =
  | { tipo: "derivar"; decision: DecisionDelRubro }
  | { tipo: "textual"; regla: string; mensaje: string };

/** Después de una derivación por una regla del rubro (docs/rubros.md §5.3,
 *  "Después de derivar"). Ningún mensaje del contacto queda sin respuesta:
 *  - si alguna de las reglas que derivaron está en `reglasConTextoFijo` (en
 *    una clínica, la urgencia), todo lo que escriba después recibe
 *    `textoFijo`, sin modelo;
 *  - si no, el agente sigue con el modelo en "modo derivado": solo las tools
 *    de `toolsDelModoDerivado` (más las del sistema) y con
 *    `instruccionDelModoDerivado` en el prompt. */
export interface DespuesDeDerivar {
  reglasConTextoFijo: ReadonlySet<string>;
  textoFijo: (contexto: ContextoDeLaRegla) => string;
  toolsDelModoDerivado: ReadonlySet<string>;
  instruccionDelModoDerivado: string;
  /** La regla con la que queda marcada una derivación que pidió el modelo
   *  teniendo en el prompt un turno que ya no se puede cambiar por el chat
   *  (en una clínica, la del plazo): así lo que sigue va en modo derivado,
   *  igual que cuando deriva el rechazo de la tool. */
  reglaConUnTurnoFueraDePlazo: string;
}

/** Lo que corresponde a este turno después de derivar. null = el agente
 *  atiende como siempre. */
export type EstadoDespuesDeDerivar = "texto_fijo" | "modo_derivado" | null;

/** El nombre con el que queda en Message.toolCalls la respuesta fija de
 *  después de una derivación (`textoFijo`). No es una regla que derive: no
 *  crea otra tarea. */
export const AUDITORIA_DESPUES_DE_DERIVAR = "despues_de_derivar";

/** Las reglas que derivaron en esta conversación, leídas de las marcas
 *  `regla_del_rubro` de los salientes del agente desde la derivación. Pura. */
export function reglasQueDerivaron(toolCallsDeLosSalientes: readonly unknown[]): string[] {
  const reglas: string[] = [];
  for (const toolCalls of toolCallsDeLosSalientes) {
    if (!Array.isArray(toolCalls)) continue;
    for (const entrada of toolCalls) {
      if (typeof entrada !== "object" || entrada === null) continue;
      const { name, arguments: args } = entrada as { name?: unknown; arguments?: unknown };
      if (name !== AUDITORIA_DE_REGLA_DEL_RUBRO) continue;
      const regla =
        typeof args === "object" && args !== null ? (args as { regla?: unknown }).regla : undefined;
      reglas.push(typeof regla === "string" ? regla : "");
    }
  }
  return reglas;
}

/** Con las reglas que derivaron, qué corresponde: el texto fijo si alguna
 *  lo pide (gana), el modo derivado si derivó otra, o nada. Pura. */
export function estadoDespuesDeDerivar(
  despues: DespuesDeDerivar,
  reglas: readonly string[],
): EstadoDespuesDeDerivar {
  if (reglas.length === 0) return null;
  return reglas.some((r) => despues.reglasConTextoFijo.has(r)) ? "texto_fijo" : "modo_derivado";
}

export interface ReglasDelRubro {
  /** Antes de todo: aunque una persona atienda la conversación, aunque el
   *  agente esté callado por una regla, y también sin agente
   *  (derivarEntranteSinAgente). */
  entradaPrioritaria: readonly VerificadorDeEntrada[];
  /** Antes del modelo, si nadie atiende la conversación. */
  entrada: readonly VerificadorDeEntrada[];
  /** Sobre la respuesta del modelo, después de las guardas de siempre. */
  salida: readonly VerificadorDeSalida[];
  /** Sobre la respuesta del modelo, después de `salida`: si una corrige, la
   *  respuesta se reemplaza por su mensaje fijo, sin derivar. */
  correccionesDeSalida: readonly VerificadorDeAfirmaciones[];
  /** Retoques de forma sobre una respuesta del modelo que ya pasó todas las
   *  guardas (en una clínica: sin "de ejemplo"). */
  retoquesDeSalida: readonly ((respuesta: string) => string)[];
  /** Después de cada ronda de tools: si lo que devolvieron decide el turno, el
   *  turno termina ahí, sin volver al modelo. null = nunca. */
  desenlaceDeLasTools:
    | ((
        entradas: readonly ToolCallDelTurno[],
        contexto: ContextoDeLaRegla,
      ) => DesenlaceDeLasTools | null)
    | null;
  /** Tools del sistema del rubro: como request_human_handoff, se ofrecen sin
   *  estar en enabledTools y en cualquier nivel que converse, y no pasan por
   *  puedeEjecutarTool. Las arma el rubro con la base de conocimiento del
   *  turno (en una clínica, mandar las indicaciones). null = ninguna. */
  toolsDelSistema: ((entradas: readonly EntradaDeKnowledgeBase[]) => ToolDelAgente[]) | null;
  /** Qué hace el agente después de una derivación por una de estas reglas,
   *  mientras la conversación siga derivada y ninguna persona haya escrito
   *  (docs/rubros.md §5.3, "Después de derivar"). null = nada cambia: el
   *  agente sigue como siempre (AUTOMOTORA). */
  despuesDeDerivar: DespuesDeDerivar | null;
  /** El plazo mínimo, en horas, para cambiar o cancelar un turno por el chat
   *  en una sede (en una clínica, minHoursToChangeBooking). Se lee solo si la
   *  persona tiene turnos futuros, para marcarlos en el prompt (2026-12-03).
   *  null = sin plazo y sin consulta (AUTOMOTORA). */
  plazoParaCambiarTurnos:
    ((organizationId: string, branchId: string) => Promise<number | null>) | null;
  /** Instrucciones fijas que se suman al system prompt, antes de la de
   *  identidad (que siempre va última). */
  instruccionesDelPrompt: readonly string[];
  /** Instrucciones que dependen de la organización (de su contexto del turno):
   *  van ANTES de instruccionesDelPrompt. En una clínica, la instrucción de
   *  salud de su perfil (docs/primera-clinica.md §4). null = ninguna. */
  instruccionesDeLaOrganizacion: ((contexto: ContextoDeLaRegla) => readonly string[]) | null;
  /** Argumentos que una tool no ofrece ni recibe en este rubro. */
  camposFueraDeLasTools: Readonly<Record<string, readonly string[]>>;
  /** Versiones propias del rubro de tools del catálogo, por nombre: si el
   *  agente tiene la tool habilitada, se usa esta en su lugar (en una clínica,
   *  las de agenda con profesionales, docs/rubros.md §4.3 y §5.1). */
  toolsPropias: Readonly<Record<string, ToolDelAgente>>;
  /** Tools que solo tiene este rubro (no están en el catálogo): se ofrecen si
   *  el agente las tiene en enabledTools y pasan toolDelRubro y el nivel (en
   *  una clínica, las de turnos de R11, docs/rubros.md §5.1). */
  toolsExclusivas: Readonly<Record<string, ToolDelAgente>>;
  /** Los textos del prompt del rubro (§3.2). null = los de una automotora,
   *  las constantes de siempre. `conGestionDeTurnos`: si este turno se le
   *  ofrece al modelo alguna de las toolsExclusivas. */
  textosDelPrompt:
    ((organizationId: string, conGestionDeTurnos: boolean) => Promise<TextosDelPrompt>) | null;
  /** Lo que el rubro suma al contexto de las reglas, leído de la base una vez
   *  por turno (en una clínica, los mensajes de salud que configuró el ADMIN).
   *  null = nada, y no hay consulta. */
  contextoDeLaOrganizacion:
    ((organizationId: string) => Promise<Omit<ContextoDeLaRegla, "nombreDeLaOrganizacion">>) | null;
  /** Los defaults de los mensajes con opciones (docs/mensajes-con-opciones.md
   *  §3.3), apagados. Lo que guarda el agente se suma encima
   *  (src/services/opciones/configuracion.ts). */
  opcionesPorDefecto: ConfiguracionDeOpciones;
  /** Los flujos de opciones del rubro, por nombre (PR3: en una clínica, la
   *  reserva). Ninguno en una automotora. */
  flujosDeOpciones: ReadonlyMap<string, FlujoDeOpciones>;
}

export const SIN_REGLAS: ReglasDelRubro = {
  entradaPrioritaria: [],
  entrada: [],
  salida: [],
  correccionesDeSalida: [],
  retoquesDeSalida: [],
  desenlaceDeLasTools: null,
  toolsDelSistema: null,
  despuesDeDerivar: null,
  plazoParaCambiarTurnos: null,
  instruccionesDelPrompt: [],
  instruccionesDeLaOrganizacion: null,
  camposFueraDeLasTools: {},
  toolsPropias: {},
  toolsExclusivas: {},
  textosDelPrompt: null,
  contextoDeLaOrganizacion: null,
  opcionesPorDefecto: OPCIONES_DE_AUTOMOTORA,
  flujosDeOpciones: new Map(),
};

/** El reemplazo de una respuesta de una automotora que afirma o promete un
 *  turno que la tool no hizo en este turno (src/services/afirmacionesDeTurnos.ts).
 *  Honesto en los dos casos posibles: que no se haya hecho nada, o que el
 *  turno sea de un mensaje anterior y el modelo lo haya repetido de memoria. */
export const MENSAJE_AFIRMACION_SIN_ACCION_DE_AUTOMOTORA =
  "Perdón, me expresé mal y no quiero confirmarte algo que no hice. ¿Me decís qué necesitás con tu turno y lo reviso ahora en la agenda?";

/** El mismo reemplazo cuando en ese turno se consultó la agenda y hay un
 *  horario libre para nombrar (horarioConsultadoParaOfrecer): lo ofrece, sin
 *  disculpa, porque lo que el modelo había escrito no salió. */
export function mensajeAfirmacionSinAccionConHorarioDeAutomotora(
  horario: HorarioParaOfrecer,
): string {
  return `Tengo lugar el ${horario.cuando}. ¿Te lo reservo?`;
}

/** AUTOMOTORA: las tools de turnos (ver, reprogramar y cancelar;
 *  src/automotora/toolsDeTurnos.ts, decisión de Rocco del 2026-10-31), la
 *  guarda de salida de los turnos y la derivación por un turno repetido (QA de
 *  la primera clínica, 2026-11-21: usa la misma create_booking que una
 *  clínica). Sus textos del prompt son las constantes de siempre
 *  (textosDeAutomotora), con el de gestión de turnos solo si se ofrecen. */
export const REGLAS_DE_AUTOMOTORA: ReglasDelRubro = {
  ...SIN_REGLAS,
  correccionesDeSalida: [
    guardaDeAfirmacionesSinRespaldo({
      generico: MENSAJE_AFIRMACION_SIN_ACCION_DE_AUTOMOTORA,
      conHorario: mensajeAfirmacionSinAccionConHorarioDeAutomotora,
    }),
  ],
  desenlaceDeLasTools: desenlacePorTurnoRepetido,
  toolsExclusivas: TOOLS_DE_TURNOS_DE_AUTOMOTORA,
};

const REGLAS_POR_RUBRO: Readonly<Record<OrganizationIndustry, ReglasDelRubro>> = {
  AUTOMOTORA: REGLAS_DE_AUTOMOTORA,
  CLINICA: REGLAS_DE_CLINICA,
};

export function reglasDelRubro(industry: OrganizationIndustry): ReglasDelRubro {
  return REGLAS_POR_RUBRO[industry];
}

/** El contexto de las reglas de un turno: el nombre de la organización y lo
 *  que sume el rubro. En AUTOMOTORA, solo el nombre y sin consulta. */
export async function armarContextoDeLaRegla(
  reglas: ReglasDelRubro,
  organizationId: string,
  nombreDeLaOrganizacion: string,
): Promise<ContextoDeLaRegla> {
  const delRubro = reglas.contextoDeLaOrganizacion
    ? await reglas.contextoDeLaOrganizacion(organizationId)
    : {};
  return { ...delRubro, nombreDeLaOrganizacion };
}

/** Las instrucciones del rubro para el system prompt de este turno: las que
 *  dependen de la organización y después las fijas. En AUTOMOTORA, ninguna;
 *  en una clínica MEDICO, las mismas y en el mismo orden que antes de que
 *  existiera el perfil de salud. Pura. */
export function instruccionesDelRubro(
  reglas: ReglasDelRubro,
  contexto: ContextoDeLaRegla,
): string[] {
  return [
    ...(reglas.instruccionesDeLaOrganizacion ? reglas.instruccionesDeLaOrganizacion(contexto) : []),
    ...reglas.instruccionesDelPrompt,
  ];
}

/** La primera decisión de una lista de verificadores, o null. */
export function primeraDecisionDeEntrada(
  verificadores: readonly VerificadorDeEntrada[],
  textos: readonly string[],
  contexto: ContextoDeLaRegla,
): DecisionDelRubro | null {
  for (const verificador of verificadores) {
    const decision = verificador(textos, contexto);
    if (decision) return decision;
  }
  return null;
}

export function primeraDecisionDeSalida(
  verificadores: readonly VerificadorDeSalida[],
  respuesta: string,
  contexto: ContextoDeLaRegla,
): DecisionDelRubro | null {
  for (const verificador of verificadores) {
    const decision = verificador(respuesta, contexto);
    if (decision) return decision;
  }
  return null;
}

/** La primera corrección de una lista de verificadores de afirmaciones, o
 *  null. */
export function primeraCorreccionDeSalida(
  verificadores: readonly VerificadorDeAfirmaciones[],
  respuesta: string,
  toolsDelTurno: readonly ToolCallDelTurno[],
  contexto: ContextoDeLaRegla,
): CorreccionDelRubro | null {
  for (const verificador of verificadores) {
    const correccion = verificador(respuesta, toolsDelTurno, contexto);
    if (correccion) return correccion;
  }
  return null;
}

/** El nombre con el que una corrección queda en Message.toolCalls. A
 *  diferencia de la marca de una regla, NO calla al agente: no hubo
 *  derivación. */
export const AUDITORIA_DE_CORRECCION_DEL_RUBRO = "correccion_del_rubro";

/** El nombre con el que una decisión queda en Message.toolCalls. No es una
 *  tool: el modelo nunca la ve. La lee lo que pasa después de derivar
 *  (reglasQueDerivaron). */
export const AUDITORIA_DE_REGLA_DEL_RUBRO = "regla_del_rubro";
