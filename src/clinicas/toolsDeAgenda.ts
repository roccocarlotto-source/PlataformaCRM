import { DateTime } from "luxon";
import { logger } from "../lib/logger";
import { findManyServiceTypes, findServiceTypeById } from "../repositories/serviceType.repository";
import {
  MAX_TIPOS_DE_SERVICIO,
  mensajeFaltanDatos,
  puedeGuardarElContacto,
  conErroresDeNegocio,
  createBookingArgs,
  exito,
  exitoVacio,
  fallo,
  getAvailabilityArgs,
  rechazoPorTurnoRepetido,
  resolverServicio,
  sinParametros,
  validarArgs,
  zonaDeLaSucursal,
  type ContextoDeEjecucionDeTool,
  type ResultadoDeTool,
  type ToolDelAgente,
} from "../services/agentTools.service";
import { borrarEstadoDelFlujo } from "../repositories/conversation.repository";
import { antesDeReservar, type RechazoAntesDeReservar } from "./services/validacionDeReserva";
import { isoEnZona } from "../utils/timezone";
import {
  MENSAJE_TOPE_DE_TURNOS,
  SUFIJO_ERROR_DE_ARGUMENTOS_DE_CLINICA,
  TERMINO_DE_LAS_TOOLS,
  TEXTOS_DE_RESOLVER_PRESTACION,
} from "./config/textosDelAgente";
import { profesionalesDeLasPrestaciones } from "./repositories/serviceTypeResource.repository";
import {
  MENSAJE_PROFESIONAL_NO_ATIENDE,
  crearTurnoDeClinica,
  disponibilidadDeLaPrestacion,
} from "./services/agendaClinica.service";

// ---------------------------------------------------------------------------
// Las tools de agenda del agente de una CLÍNICA (docs/rubros.md §4.3 y §5.1,
// R5): las mismas tres que la de una automotora, con el MISMO nombre y los
// mismos argumentos, pero con profesionales. Reemplazan a las del catálogo
// solo en CLINICA (reglasDeClinica.ts → toolsPropias); el agente de una
// automotora sigue con las de agentTools.service.ts, sin cambios.
//
//   - get_service_types: cada prestación con sus profesionales (id, name).
//   - get_availability: sin resourceId, los turnos de TODOS los profesionales
//     de la prestación, cada uno con su profesional; con resourceId, los de
//     ese profesional (el que eligió el paciente).
//   - create_booking: con resourceId, con ese profesional; sin él, el primero
//     libre (el de menos turnos ese día).
//
// Mismas reglas que las de siempre: identidad (bloqueoPorIdentidad), tope de
// reservas futuras, el contacto de la conversación y la sucursal del agente.
// Sin oportunidad: una clínica no tiene oportunidades (§2.1).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// EL DÍA, YA ESCRITO (hallazgo de la prueba de la Clínica Demo, 2026-10-11)
// ---------------------------------------------------------------------------
// Con solo el ISO, el modelo calculaba el día de la semana y se equivocaba:
// dijo dos veces "miércoles 12 de octubre" por el lunes 12. Toda fecha que
// devuelven las tools de una clínica lleva además `cuando`, escrito en la
// zona de la sede ("lunes 12 de octubre, 09:30"); los campos ISO siguen igual.
export function cuandoEnLaSede(fecha: Date, zona: string): string {
  return DateTime.fromJSDate(fecha, { zone: zona })
    .setLocale("es")
    .toFormat("cccc d 'de' LLLL, HH:mm");
}

// ---------------------------------------------------------------------------
// QUÉ PRESTACIÓN Y CUÁNTOS HORARIOS (ISSUE-018 de la QA de la primera clínica)
// ---------------------------------------------------------------------------
// A "quiero cortarme el pelo" el modelo eligió solo "Corte masculino" (había
// también otro corte) y le listó 32 horarios a la clienta. Las dos tools le
// dicen qué hacer en ese momento, que es cuando el modelo mira la lista.
export const PREGUNTAR_SI_HAY_MAS_DE_UNA =
  "Si lo que pidió la persona puede ser más de una de estas prestaciones (por ejemplo, pide un corte y hay más de un corte), preguntale cuál quiere, nombrando las opciones, ANTES de consultar la disponibilidad: no elijas vos.";

/** Cuántos horarios ofrecerle de una vez. */
export const MAX_HORARIOS_PARA_OFRECER = 4;

// B11-b (prueba general, 2026-12-09): con un corte de 30 min ofrecía 12, 13, 14
// y 15 h. "Repartidos en el día" lo llevaba a las horas en punto, y las medias
// horas no se ofrecían nunca. "A la tarde" es desde las 13 y "a la mañana"
// hasta las 12 (decisión de Rocco).
export const OFRECER_POCOS = `Hay muchos horarios libres: NO se los listes todos. Ofrecé como mucho ${String(MAX_HORARIOS_PARA_OFRECER)}, copiados tal cual de esta lista, sin redondearlos a la hora en punto (si la lista tiene las 14:30, ofrecé las 14:30). Si la persona pidió una hora, los más cercanos a esa hora, antes y después. Si pidió una franja, solo de esa franja: «a la mañana» es hasta las 12 y «a la tarde» es desde las 13. Si no pidió ninguna, los primeros libres de la mañana y de la tarde. Decile que hay más, y si ninguno le sirve, ofrecé otros de esta misma lista.`;

export const MENSAJE_PRESTACION_DE_OTRA_SEDE =
  "Esa prestación es de otra sede: solo podés agendar en la sede de esta conversación.";

async function prestacionDeLaSede(
  args: { serviceTypeId?: string; servicio?: string },
  contexto: ContextoDeEjecucionDeTool,
): Promise<{ ok: true; serviceTypeId: string } | { ok: false; resultado: ResultadoDeTool }> {
  const servicio = await resolverServicio(args, contexto, TEXTOS_DE_RESOLVER_PRESTACION);
  if (!servicio.ok) return servicio;
  const prestacion = await findServiceTypeById(servicio.serviceTypeId, contexto.organizationId);
  if (!prestacion) {
    return {
      ok: false,
      resultado: fallo(
        "La prestación indicada no existe. Usá el nombre tal cual figura en la lista de prestaciones.",
      ),
    };
  }
  if (prestacion.branchId !== contexto.conversation.branchId) {
    return { ok: false, resultado: fallo(MENSAJE_PRESTACION_DE_OTRA_SEDE) };
  }
  return servicio;
}

const getServiceTypesDeClinica: ToolDelAgente = {
  definition: {
    name: "get_service_types",
    description:
      "Lista las prestaciones de esta sede, con su duración y los profesionales que atienden cada una (id y nombre). Usala antes de consultar la disponibilidad para saber qué prestaciones existen y quién las hace. Si la persona pide un profesional en particular, su id sale de acá.",
    parameters: sinParametros,
  },

  async ejecutar(_args, contexto) {
    const prestaciones = await findManyServiceTypes(
      contexto.organizationId,
      { branchId: contexto.conversation.branchId },
      { skip: 0, take: MAX_TIPOS_DE_SERVICIO },
      { sortBy: "name", sortOrder: "asc" },
    );
    if (prestaciones.length === 0) {
      return exitoVacio(
        { serviceTypes: [] },
        "Esta sede NO tiene ninguna prestación configurada. NO le ofrezcas a la persona ningún turno ni prestación: no existe ninguna cargada. Decile que por este medio todavía no podés agendar y ofrecé que lo coordine alguien del equipo.",
      );
    }
    const profesionales = await profesionalesDeLasPrestaciones(
      contexto.organizationId,
      prestaciones,
    );
    return exito({
      proximosPasos:
        "Estas son las ÚNICAS prestaciones que existen: no ofrezcas ninguna que no esté acá. " +
        PREGUNTAR_SI_HAY_MAS_DE_UNA +
        " Para consultar disponibilidad y para reservar, referite a la prestación por su NOMBRE tal cual figura acá (campo `servicio`). Si la persona quiere un profesional en particular, mandá su id como resourceId; si le da lo mismo, no lo mandes y se le ofrecen todos. NO le digas que el turno quedó agendado hasta que la reserva te devuelva un resultado exitoso.",
      serviceTypes: prestaciones.map((p) => ({
        id: p.id,
        name: p.name,
        durationMin: p.durationMin,
        profesionales: (profesionales.get(p.id) ?? []).map((r) => ({ id: r.id, name: r.name })),
      })),
    });
  },
};

const getAvailabilityDeClinica: ToolDelAgente = {
  definition: {
    name: "get_availability",
    description:
      "Consulta los turnos disponibles de una prestación. Devuelve los horarios libres, cada uno con el profesional que lo atiende. Sin resourceId, se miran TODOS los profesionales de la prestación; con resourceId, solo ese (el que pidió la persona). Alcanza con el nombre de la prestación y el desde; sin hasta, se miran las 24 horas siguientes. Usala antes de reservar, y también cuando la persona pregunta cuándo puede ir: no le pidas que proponga él un día antes de mirar la agenda.",
    parameters: {
      type: "object",
      properties: {
        resourceId: {
          type: "string",
          description:
            "Id del profesional, solo si la persona pidió uno en particular. Sale de la lista de prestaciones. Si le da lo mismo, no lo mandes.",
        },
        servicio: {
          type: "string",
          description:
            "Nombre de la prestación, tal cual aparece en la lista de prestaciones. Es la forma preferida.",
        },
        serviceTypeId: {
          type: "string",
          description:
            "Id de la prestación. Alternativa a `servicio`, solo si lo tenés copiado EXACTO de la lista.",
        },
        desde: { type: "string", description: "Inicio del rango, ISO 8601 con zona." },
        hasta: {
          type: "string",
          description:
            "Fin del rango, ISO 8601 con zona. OPCIONAL: sin él se consultan las 24 horas siguientes a desde.",
        },
      },
      required: ["desde"],
      additionalProperties: false,
    },
  },

  ejecutar(args, contexto) {
    const validacion = validarArgs(
      getAvailabilityArgs,
      args,
      SUFIJO_ERROR_DE_ARGUMENTOS_DE_CLINICA,
    );
    if (!validacion.ok) {
      return Promise.resolve(validacion.resultado);
    }
    const params = validacion.value;

    return conErroresDeNegocio(async () => {
      const prestacion = await prestacionDeLaSede(params, contexto);
      if (!prestacion.ok) return prestacion.resultado;

      const turnos = await disponibilidadDeLaPrestacion(contexto.organizationId, {
        serviceTypeId: prestacion.serviceTypeId,
        ...(params.resourceId !== undefined ? { resourceId: params.resourceId } : {}),
        desde: params.desde,
        hasta: params.hasta,
        // Evals del 2026-11-28: "de 9 a 10" incluye el turno de 9:40.
        hastaCuentaInicios: true,
      });
      const zona = await zonaDeLaSucursal(contexto);
      return exito({
        ...(turnos.length > MAX_HORARIOS_PARA_OFRECER ? { proximosPasos: OFRECER_POCOS } : {}),
        zonaHoraria: zona,
        turnos: turnos.map((t) => ({
          cuando: cuandoEnLaSede(t.inicio, zona),
          inicio: isoEnZona(t.inicio, zona),
          fin: isoEnZona(t.fin, zona),
          profesional: t.profesional,
        })),
      });
    });
  },
};

const createBookingDeClinica: ToolDelAgente = {
  definition: {
    name: "create_booking",
    description:
      "Reserva de verdad un turno para la persona de esta conversación: hasta que esta tool no devuelva un resultado exitoso, el turno NO existe y no se lo podés confirmar. Si la persona solo preguntó por un día o un horario, todavía no aceptó: ofrecéselo y preguntale si se lo reservás, sin reservarlo en ese turno. Reservá en el mismo turno en que la persona acepta un horario que le ofreciste o te pide que se lo reserves, sin volver a pedirle que confirme. Si la persona eligió un profesional, mandá su id como resourceId; si le da lo mismo, no lo mandes y se asigna el primero libre en ese horario. El horario tiene que ser uno de los que devolvió la consulta de disponibilidad.",
    parameters: {
      type: "object",
      properties: {
        resourceId: {
          type: "string",
          description:
            "Id del profesional que eligió la persona. Sin él, el primero libre en ese horario.",
        },
        servicio: {
          type: "string",
          description: "Nombre de la prestación, tal cual aparece en la lista de prestaciones.",
        },
        serviceTypeId: {
          type: "string",
          description: "Id de la prestación. Alternativa a `servicio`.",
        },
        startsAt: { type: "string", description: "Inicio del turno, ISO 8601 con zona." },
      },
      required: ["startsAt"],
      additionalProperties: false,
    },
  },

  ejecutar(args, contexto) {
    const validacion = validarArgs(createBookingArgs, args, SUFIJO_ERROR_DE_ARGUMENTOS_DE_CLINICA);
    if (!validacion.ok) {
      return Promise.resolve(validacion.resultado);
    }
    const input = validacion.value;

    return conErroresDeNegocio(async () => {
      // Lo mismo que valida la reserva por opciones (validacionDeReserva.ts,
      // docs/mensajes-con-opciones.md §7.2), con los textos de siempre.
      const previa = await antesDeReservar({
        organizationId: contexto.organizationId,
        contactId: contexto.conversation.contactId,
        channel: contexto.conversation.channel,
      });
      if (!previa.ok) return falloAntesDeReservar(previa.rechazo, contexto);
      const { futuras } = previa;
      const prestacion = await prestacionDeLaSede(input, contexto);
      if (!prestacion.ok) return prestacion.resultado;
      // Ya tiene un turno futuro de esa prestación: no se crea otro
      // (src/services/turnoRepetido.ts).
      const repetido = await rechazoPorTurnoRepetido(futuras, prestacion.serviceTypeId, contexto);
      if (repetido) return repetido;

      const booking = await crearTurnoDeClinica(contexto.organizationId, {
        serviceTypeId: prestacion.serviceTypeId,
        contactId: contexto.conversation.contactId,
        startsAt: input.startsAt,
        ...(input.resourceId !== undefined ? { resourceId: input.resourceId } : {}),
      });
      // §7.1: si la IA reservó por su cuenta, el flujo de opciones termina. Sin
      // romper: el turno ya existe (review #8 del #671).
      await borrarEstadoDelFlujoSinRomper(contexto.conversation.id, contexto.organizationId);
      const zona = await zonaDeLaSucursal(contexto);
      return exito({
        bookingId: booking.id,
        zonaHoraria: zona,
        cuando: cuandoEnLaSede(booking.startsAt, zona),
        startsAt: isoEnZona(booking.startsAt, zona),
        endsAt: isoEnZona(booking.endsAt, zona),
        status: booking.status,
        profesionalId: booking.resourceId,
      });
    });
  },
};

// Borrar el estado del flujo después de reservar: si falla, se loguea y la
// tool sigue (el modelo no tiene que recibir un error por un turno que sí se
// creó). `borrar` es inyectable para el test.
export async function borrarEstadoDelFlujoSinRomper(
  conversationId: string,
  organizationId: string,
  borrar: (id: string, organizationId: string) => Promise<unknown> = borrarEstadoDelFlujo,
): Promise<void> {
  try {
    await borrar(conversationId, organizationId);
  } catch (err) {
    logger.warn(
      { err, organizationId, conversationId },
      "No se pudo borrar el estado del flujo de opciones después de reservar; el turno quedó igual",
    );
  }
}

// Los textos de siempre de create_booking para cada rechazo de
// antesDeReservar: idénticos a los de bloqueoPorIdentidad y al tope.
export function falloAntesDeReservar(
  rechazo: RechazoAntesDeReservar,
  contexto: Pick<ContextoDeEjecucionDeTool, "toolsOfrecidas">,
): ResultadoDeTool {
  if (rechazo.codigo === "SIN_CONTACTO")
    return fallo("El contacto de esta conversación ya no existe");
  if (rechazo.codigo === "TOPE") return fallo(MENSAJE_TOPE_DE_TURNOS);
  return fallo(
    mensajeFaltanDatos(
      rechazo.faltan,
      TERMINO_DE_LAS_TOOLS,
      puedeGuardarElContacto(contexto.toolsOfrecidas),
    ),
  );
}

/** Las tools de agenda de una clínica, por nombre: reemplazan a las del
 *  catálogo con el mismo nombre. */
export const TOOLS_DE_AGENDA_DE_CLINICA: Readonly<Record<string, ToolDelAgente>> = {
  get_service_types: getServiceTypesDeClinica,
  get_availability: getAvailabilityDeClinica,
  create_booking: createBookingDeClinica,
};

// Exportado para el test: el mensaje cuando el paciente pide un profesional
// que no atiende esa prestación lo arma el service.
export { MENSAJE_PROFESIONAL_NO_ATIENDE };
