import type { ToolCallDelTurno } from "../services/agentOrchestration.service";
import type {
  ContextoDeLaRegla,
  DecisionDelRubro,
  DesenlaceDeLasTools,
  ReglasDelRubro,
} from "../services/reglasDelRubro";
import { guardaDeAfirmacionesSinRespaldo } from "../services/afirmacionesDeTurnos";
import {
  CUERPO_DE_LA_TAREA_CLINICA,
  CUERPO_DE_LA_TAREA_DE_URGENCIA,
  MOTIVO_CONSULTA_CLINICA,
  MENSAJE_DESPUES_DE_UNA_URGENCIA,
  MOTIVO_URGENCIA_DE_SALUD,
  mensajeDeConsultaClinica,
  mensajeDeUrgencia,
} from "./config/mensajesDeSalud";
import {
  clasificarMensajeDeSalud,
  daIndicacionClinica,
  instruccionDeSalud,
  type PerfilDeSalud,
  type TerminosDeLaClinica,
} from "./guardrailsDeSalud";
import { TOOLS_DE_AGENDA_DE_CLINICA } from "./toolsDeAgenda";
import { TOOLS_DE_TURNOS_DE_CLINICA } from "./toolsDeTurnos";
import { TERMINO_DEL_CONTACTO } from "./config/rubro";
import {
  INSTRUCCION_DE_FECHAS_DE_CLINICA,
  INSTRUCCION_DE_TONO_DE_CLINICA,
  INSTRUCCION_DEL_MODO_DERIVADO,
  MENSAJE_AFIRMACION_SIN_ACCION,
  mensajeAfirmacionSinAccionConHorario,
  sinDeEjemplo,
  textosDeClinica,
  TOOLS_DEL_MODO_DERIVADO,
} from "./config/textosDelAgente";
import {
  REGLA_INDICACIONES_TEXTUALES,
  textoDeLasIndicaciones,
  toolsDeIndicaciones,
} from "./toolDeIndicaciones";
import { CODIGO_FUERA_DE_PLAZO, CODIGO_SIN_AUTOR } from "./toolsDeTurnos";
import {
  derivacionPorCambioFueraDePlazo,
  derivacionPorCambioSinAutor,
  REGLA_CAMBIO_FUERA_DE_PLAZO,
} from "./derivacionesDeTurnos";
import { CODIGO_TURNO_REPETIDO, derivacionPorTurnoRepetido } from "../services/turnoRepetido";
import { OPCIONES_DE_CLINICA } from "../services/opciones/configuracion";
import type { FlujoDeOpciones } from "../services/opciones/enrutador";
import { FLUJO_BIENVENIDA, FLUJO_DE_BIENVENIDA } from "./opciones/flujoDeBienvenida";
import { FLUJO_DE_RESERVA, FLUJO_RESERVA } from "./opciones/flujoDeReserva";
import {
  leerConfiguracionDeClinica,
  leerConfiguracionDeSede,
  leerSaludYPerfilDeLaClinica,
} from "./repositories/clinicSettings.repository";

// ---------------------------------------------------------------------------
// Las reglas del rubro CLINICA para el loop del agente (docs/rubros.md §5.3 y
// §8.2), enchufadas en los puntos de extensión de
// src/services/reglasDelRubro.ts. Lo único configurable por el ADMIN (D11
// revisada, 2026-10-12) son los dos mensajes fijos y los términos que SUMA al
// detector de la capa 1; llegan en contexto.saludDeLaClinica. Los términos del
// código, la capa 2 y la capa 3 no se configuran.
// ---------------------------------------------------------------------------

/** El perfil de salud del turno (docs/primera-clinica.md §4). Sin él, MEDICO:
 *  todo como antes de que existiera. */
function perfil(contexto: ContextoDeLaRegla): PerfilDeSalud {
  return contexto.perfilDeSalud ?? "MEDICO";
}

function terminosDeLaClinica(contexto: ContextoDeLaRegla): TerminosDeLaClinica {
  return {
    urgencia: contexto.saludDeLaClinica?.extraUrgencyTerms ?? [],
    clinicos: contexto.saludDeLaClinica?.extraClinicalTerms ?? [],
  };
}

export const REGLA_URGENCIA_DE_SALUD = "urgencia_de_salud";

function urgencia(contexto: ContextoDeLaRegla): DecisionDelRubro {
  return {
    regla: REGLA_URGENCIA_DE_SALUD,
    motivo: MOTIVO_URGENCIA_DE_SALUD,
    mensaje: mensajeDeUrgencia(
      contexto.nombreDeLaOrganizacion,
      contexto.saludDeLaClinica?.urgencyMessageText ?? null,
    ),
    aviso: { cuerpo: CUERPO_DE_LA_TAREA_DE_URGENCIA, urgente: true },
  };
}

function consultaClinica(regla: string, contexto: ContextoDeLaRegla): DecisionDelRubro {
  return {
    regla,
    motivo: MOTIVO_CONSULTA_CLINICA,
    mensaje: mensajeDeConsultaClinica(
      contexto.nombreDeLaOrganizacion,
      contexto.saludDeLaClinica?.clinicalMessageText ?? null,
      perfil(contexto),
    ),
    aviso: { cuerpo: CUERPO_DE_LA_TAREA_CLINICA, urgente: false },
  };
}

// Los rechazos de las tools de turnos que derivan desde el código, por su
// `codigo` (toolsDeTurnos.ts, docs/rubros.md §5.1). Sin aviso urgente. El del
// turno repetido es el mismo que en una automotora (src/services/turnoRepetido.ts).
const DERIVACION_POR_CODIGO: Readonly<
  Record<string, (contexto: ContextoDeLaRegla) => DecisionDelRubro>
> = {
  [CODIGO_FUERA_DE_PLAZO]: derivacionPorCambioFueraDePlazo,
  [CODIGO_SIN_AUTOR]: derivacionPorCambioSinAutor,
  [CODIGO_TURNO_REPETIDO]: derivacionPorTurnoRepetido,
};

/** Después de una ronda de tools: primero una derivación por un rechazo con
 *  código (gana sobre todo lo demás de la ronda), después las indicaciones
 *  tal cual (toolDeIndicaciones.ts). Pura. */
export function desenlaceDeClinica(
  entradas: readonly ToolCallDelTurno[],
  contexto: ContextoDeLaRegla,
): DesenlaceDeLasTools | null {
  for (const entrada of entradas) {
    const resultado = entrada.result;
    if (resultado?.ok === false && resultado.codigo !== undefined) {
      const decidir = Object.hasOwn(DERIVACION_POR_CODIGO, resultado.codigo)
        ? DERIVACION_POR_CODIGO[resultado.codigo]
        : undefined;
      if (decidir) return { tipo: "derivar", decision: decidir(contexto) };
    }
  }
  const indicaciones = textoDeLasIndicaciones(entradas);
  return indicaciones === null
    ? null
    : { tipo: "textual", regla: REGLA_INDICACIONES_TEXTUALES, mensaje: indicaciones };
}

export const REGLAS_DE_CLINICA: ReglasDelRubro = {
  // Capa 1, urgencia: gana sobre una persona atendiendo, sobre el silencio y
  // sobre el agente apagado.
  entradaPrioritaria: [
    (textos, contexto) =>
      textos.some(
        (texto) =>
          clasificarMensajeDeSalud(texto, terminosDeLaClinica(contexto), perfil(contexto)) ===
          "URGENCIA",
      )
        ? urgencia(contexto)
        : null,
  ],
  // Capa 1, consulta clínica.
  entrada: [
    (textos, contexto) =>
      textos.some(
        (texto) =>
          clasificarMensajeDeSalud(texto, terminosDeLaClinica(contexto), perfil(contexto)) ===
          "CLINICA",
      )
        ? consultaClinica("consulta_clinica", contexto)
        : null,
  ],
  // Capa 3, la respuesta del modelo.
  salida: [
    (respuesta, contexto) =>
      daIndicacionClinica(respuesta, perfil(contexto))
        ? consultaClinica("indicacion_clinica_saliente", contexto)
        : null,
  ],
  // No afirmar un turno agendado, movido o cancelado que la tool no hizo en
  // este turno (src/services/afirmacionesDeTurnos.ts): va un mensaje fijo, sin
  // derivar. Con el horario consultado en este turno, si lo hay.
  correccionesDeSalida: [
    guardaDeAfirmacionesSinRespaldo({
      generico: MENSAJE_AFIRMACION_SIN_ACCION,
      conHorario: mensajeAfirmacionSinAccionConHorario,
    }),
  ],
  // Nunca "de ejemplo" (prueba de la Clínica Demo).
  retoquesDeSalida: [sinDeEjemplo],
  // Derivar por un rechazo de las tools de turnos, o mandar las indicaciones
  // tal cual.
  desenlaceDeLasTools: desenlaceDeClinica,
  // §5.4: mandar una indicación tal cual (solo si la sede tiene alguna).
  toolsDelSistema: toolsDeIndicaciones,
  // Después de derivar (docs/rubros.md §5.3, decisión de Rocco del
  // 2026-12-03): tras una urgencia, el texto fijo a todo; tras cualquier otra
  // derivación de una regla (consulta clínica, turno fuera de plazo, sin
  // autor, turno repetido), el modo derivado. Nunca silencio.
  // El plazo de la sede para cambiar un turno por el chat: el prompt marca los
  // turnos que ya no se pueden cambiar (toolsDeTurnos.ts, faltaMenosDelPlazo).
  plazoParaCambiarTurnos: async (organizationId, branchId) =>
    (await leerConfiguracionDeSede(organizationId, branchId)).minHoursToChangeBooking,
  despuesDeDerivar: {
    reglasConTextoFijo: new Set([REGLA_URGENCIA_DE_SALUD]),
    textoFijo: () => MENSAJE_DESPUES_DE_UNA_URGENCIA,
    toolsDelModoDerivado: TOOLS_DEL_MODO_DERIVADO,
    instruccionDelModoDerivado: INSTRUCCION_DEL_MODO_DERIVADO,
    reglaConUnTurnoFueraDePlazo: REGLA_CAMBIO_FUERA_DE_PLAZO,
  },
  // Los defaults de los mensajes con opciones (docs/mensajes-con-opciones.md
  // §3.3), apagados (D11).
  opcionesPorDefecto: OPCIONES_DE_CLINICA,
  // PR3: la reserva por opciones (opciones/flujoDeReserva.ts).
  // PR4: la bienvenida y "Mis turnos" (opciones/flujoDeBienvenida.ts).
  flujosDeOpciones: new Map<string, FlujoDeOpciones>([
    [FLUJO_RESERVA, FLUJO_DE_RESERVA],
    [FLUJO_BIENVENIDA, FLUJO_DE_BIENVENIDA],
  ]),
  // El tono y las fechas de una clínica. La capa 2 (la instrucción de salud)
  // depende del perfil y va primero, en instruccionesDeLaOrganizacion: en
  // MEDICO, el mismo prompt y en el mismo orden que antes del perfil.
  instruccionesDelPrompt: [INSTRUCCION_DE_TONO_DE_CLINICA, INSTRUCCION_DE_FECHAS_DE_CLINICA],
  // Capa 2: la instrucción de salud del perfil (docs/primera-clinica.md §4).
  instruccionesDeLaOrganizacion: (contexto) => [instruccionDeSalud(perfil(contexto))],
  // §8.2: sin texto libre del agente sobre el paciente.
  camposFueraDeLasTools: {
    create_lead: ["notes", "aiData"],
    update_lead: ["notes", "aiData"],
  },
  // §4.3 y §5.1 (R5): la agenda con profesionales.
  toolsPropias: TOOLS_DE_AGENDA_DE_CLINICA,
  // §5.1 (R11): ver, reprogramar y cancelar los turnos del paciente.
  toolsExclusivas: TOOLS_DE_TURNOS_DE_CLINICA,
  // §3.2 (R11): sin autos, con el término del contacto de la organización.
  async textosDelPrompt(organizationId, conGestionDeTurnos) {
    const { contactTerm } = await leerConfiguracionDeClinica(organizationId);
    return textosDeClinica(TERMINO_DEL_CONTACTO[contactTerm], conGestionDeTurnos);
  },
  // §5.3 (D11 revisada): los mensajes y los términos que configuró el ADMIN,
  // y el perfil de salud (docs/primera-clinica.md §4), en una consulta.
  async contextoDeLaOrganizacion(organizationId) {
    const { salud, perfil } = await leerSaludYPerfilDeLaClinica(organizationId);
    return { saludDeLaClinica: salud, perfilDeSalud: perfil };
  },
};
