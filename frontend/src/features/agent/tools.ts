import {
  concordancia,
  VOCABULARIO_AUTOMOTORA_POR_DEFECTO,
  VOCABULARIO_DE_CLINICA_POR_DEFECTO,
  type VocabularioCompleto,
} from "../../auth/vocabulario";
import type { MultiSelectOption } from "../../design-system/MultiSelect";

// ---------------------------------------------------------------------------
// ESPEJO A MANO de CATALOGO_DE_TOOLS (src/services/agentTools.service.ts).
//
// No hay ningún endpoint que exponga el catálogo, y es una decisión tomada:
// las tools viven en código del backend, no en la base, y nadie las consume
// más que esta pantalla. Inventar un GET /api/agents/tools para alimentar un
// checklist de once ítems fijos sería una ruta, un controller y un test de
// integración para evitar duplicar once strings.
//
// EL PRECIO, dicho para que nadie lo descubra tarde: si alguien agrega, saca
// o renombra una tool del catálogo del backend, ESTA LISTA HAY QUE
// ACTUALIZARLA A MANO. Un nombre que sobre acá se guardaría en enabledTools y
// el loop de orquestación simplemente nunca se lo ofrecería al modelo
// (toolsHabilitadas filtra por intersección); uno que falte acá deja una tool
// real sin forma de habilitarse desde la pantalla.
//
// El `subtitle` es UNA LÍNEA para el selector, no la descripción que lee el
// modelo: esa vive solo en el catálogo del backend, y la explicación completa
// de qué hace cada acción y cuándo la usa el agente está en la guía de uso
// (docs/guia-de-uso/08-agentes-de-ia.md, «Acciones habilitadas»). Si cambia
// la descripción de una tool en el backend, hay que revisar las dos cosas.
// El `label` es el nombre corto en castellano para el botón del selector.
// ---------------------------------------------------------------------------

export const AGENT_TOOL_OPTIONS: MultiSelectOption<string>[] = [
  {
    value: "create_opportunity",
    label: "Crear oportunidad",
    subtitle: "Crea una oportunidad cuando el cliente toma la iniciativa de avanzar.",
  },
  {
    value: "update_opportunity",
    label: "Modificar oportunidad",
    subtitle: "Cambia título, monto, moneda o vehículo, o la marca como perdida.",
  },
  {
    // Ítem 175: la única tool que saca una unidad del stock. Ningún agente la
    // trae habilitada; la prende el negocio acá si quiere que su agente reserve.
    value: "reserve_vehicle",
    label: "Reservar unidad",
    subtitle: "Reserva una unidad del stock: la saca para otros clientes.",
  },
  {
    value: "get_availability",
    label: "Consultar disponibilidad",
    subtitle: "Consulta los turnos libres de un recurso.",
  },
  {
    value: "create_booking",
    label: "Reservar turno",
    subtitle: "Reserva un turno para el contacto.",
  },
  {
    value: "create_lead",
    label: "Calificar el lead",
    subtitle: "Registra la calificación inicial del contacto.",
  },
  {
    // Antes "Actualizar la calificación": el rótulo no decía que es la acción
    // que guarda el nombre y el apellido, y sin ella no se agenda (A4 de la
    // prueba de canales, 2026-12-07). Con el término del contacto del rubro:
    // conTextosDelContacto.
    value: "update_lead",
    label: "Guardar los datos del cliente",
    subtitle: "Guarda nombre y apellido del cliente y actualiza su calificación.",
  },
  {
    // B6: los campos personalizados de contactos. El agente lee todos; con
    // esta tool escribe solo los marcados "editable por el agente".
    value: "update_contact_custom_fields",
    label: "Guardar campos personalizados",
    subtitle: "Completa los campos personalizados editables por el agente.",
  },
  {
    value: "get_payment_info",
    label: "Compartir datos de cobro",
    subtitle: "Comparte el link de pago o los datos de transferencia.",
  },
  {
    value: "get_contact_info",
    label: "Ver datos del contacto",
    subtitle: "Consulta los datos que ya tiene el contacto.",
  },
  {
    value: "search_vehicles",
    label: "Buscar vehículos en stock",
    subtitle: "Busca unidades publicadas con los filtros que dio el cliente.",
  },
  {
    value: "get_service_types",
    label: "Ver tipos de servicio",
    subtitle: "Lista los servicios de la sucursal.",
  },
  {
    // Ítem 185: la marca "sin interés". Ningún agente la trae habilitada.
    value: "mark_no_interest",
    label: "Marcar sin interés",
    subtitle: "Marca «sin interés» cuando el cliente dice que no quiere seguir.",
  },
  {
    value: "get_contact_activities",
    label: "Ver tareas pendientes del contacto",
    subtitle: "Lista las tareas pendientes del contacto.",
  },
];

// R11 (docs/rubros.md §5.1): las tools de turnos de una clínica
// (MODULO_DE_LA_TOOL_DE_CLINICA en src/config/ediciones.ts, ESPEJO A MANO), con
// los textos de la clínica. No están en AGENT_TOOL_OPTIONS: una automotora ve
// las suyas (AGENT_TOOL_OPTIONS_DE_TURNOS_DE_AUTOMOTORA).
export const AGENT_TOOL_OPTIONS_DE_CLINICA: MultiSelectOption<string>[] = [
  {
    value: "get_contact_bookings",
    label: "Ver turnos del paciente",
    subtitle: "Lista los próximos turnos del paciente de la conversación.",
  },
  {
    value: "reschedule_booking",
    label: "Reprogramar turno",
    subtitle: "Cambia el día, la hora o el profesional de un turno del paciente.",
  },
  {
    value: "cancel_booking",
    label: "Cancelar turno",
    subtitle: "Cancela un turno del paciente, con la anticipación mínima de la sede.",
  },
];

// Las mismas tres tools de turnos en una automotora (decisión de Rocco,
// 2026-10-31; src/automotora/toolsDeTurnos.ts). Al reprogramar o cancelar,
// además de la nota, el vendedor del cliente recibe una tarea.
export const AGENT_TOOL_OPTIONS_DE_TURNOS_DE_AUTOMOTORA: MultiSelectOption<string>[] = [
  {
    value: "get_contact_bookings",
    label: "Ver turnos del cliente",
    subtitle: "Lista los próximos turnos del cliente de la conversación.",
  },
  {
    value: "reschedule_booking",
    label: "Reprogramar turno",
    subtitle: "Cambia el día o la hora de un turno del cliente y le avisa a su vendedor.",
  },
  {
    value: "cancel_booking",
    label: "Cancelar turno",
    subtitle: "Cancela un turno del cliente, con su confirmación, y le avisa a su vendedor.",
  },
];

// Las tools que un agente tiene habilitadas pueden incluir un nombre que no
// esté en la lista de arriba: el backend valida la forma del nombre, no su
// pertenencia al catálogo (toolNameSchema en agent.controller.ts), así que una
// tool creada por API —o una que se sacó del catálogo después— sigue guardada
// en la fila. Se ofrece como opción extra mientras sea un valor vigente, con
// el nombre crudo: mismo criterio que la zona horaria fuera de lista en
// BranchFormPage. Sin esto el selector mostraría la tool como no elegida y el
// PATCH la borraría sin que nadie lo haya pedido.
// La tool del SISTEMA (REQUEST_HUMAN_HANDOFF_TOOL_NAME en
// agentOrchestration.service.ts). NO está en el catálogo de arriba y no puede
// estarlo: siempre está disponible, sin importar Agent.enabledTools, así que
// ofrecerla en el selector de tools habilitadas sería una casilla que no
// cambia nada. Pero el probador (ítem 65) SÍ la ve aparecer en las tool calls
// de un turno, y ahí necesita un nombre.
export const REQUEST_HUMAN_HANDOFF_TOOL_NAME = "request_human_handoff";

// La tool del sistema de una clínica que manda una indicación tal cual
// (src/clinicas/toolDeIndicaciones.ts): mismo caso que la de derivar, no va en
// el selector y el probador la muestra con este nombre.
export const TOOL_DE_INDICACIONES = "send_care_instructions";

// El rótulo corto de una tool tal como llega en una tool call. Un nombre
// fuera del catálogo se muestra crudo —mismo criterio que
// modelProviderLabel—: el dato real informa más que un "—", y en una
// herramienta de diagnóstico es justamente lo que hay que poder leer.
export function toolLabel(name: string): string {
  if (name === REQUEST_HUMAN_HANDOFF_TOOL_NAME) return "Derivar a una persona";
  if (name === TOOL_DE_INDICACIONES) return "Mandar una indicación";
  return (
    [...AGENT_TOOL_OPTIONS, ...AGENT_TOOL_OPTIONS_DE_CLINICA].find(
      (option) => option.value === name,
    )?.label ?? name
  );
}

// Las acciones que, antes de ejecutarse, exigen el nombre y el apellido del
// cliente (y por el widget web un teléfono o un email): el backend las frena
// con un "pedíselo y guardalo con update_lead" (datosQueFaltanParaActuar en
// agentTools.service.ts). Guardar el nombre es cosa de create_lead o
// update_lead, así que un agente con una de estas y ninguna de aquellas nunca
// va a poder crear una oportunidad ni reservar: el aviso lo dice en la
// pantalla, que es donde se decide.
export const TOOLS_QUE_EXIGEN_EL_NOMBRE = [
  "create_opportunity",
  "create_booking",
  "reserve_vehicle",
];
export const TOOLS_QUE_GUARDAN_EL_NOMBRE = ["create_lead", "update_lead"];

// Con los rótulos y el término del contacto del rubro (agentToolOptions):
// sin pasarlos, los de una automotora.
export function avisoDeAccionesSinGuardarElNombre(
  enabledTools: string[],
  esClinica = false,
  vocabulario: VocabularioCompleto = VOCABULARIO_AUTOMOTORA_POR_DEFECTO,
): string | null {
  const exigen = TOOLS_QUE_EXIGEN_EL_NOMBRE.filter((tool) => enabledTools.includes(tool));
  if (exigen.length === 0 || TOOLS_QUE_GUARDAN_EL_NOMBRE.some((t) => enabledTools.includes(t))) {
    return null;
  }
  const opciones = agentToolOptions(enabledTools, esClinica, vocabulario);
  const rotulo = (tool: string) =>
    opciones.find((option) => option.value === tool)?.label ?? toolLabel(tool);
  const nombres = exigen.map((tool) => `«${rotulo(tool)}»`).join(", ");
  return `${nombres} ${exigen.length === 1 ? "exige" : "exigen"} el nombre ${concordancia(vocabulario.contacto).del} ${vocabulario.contacto.singular}: habilitá «${rotulo("update_lead")}» o «${rotulo("create_lead")}» para que pueda guardarlo.`;
}

// Las tools de AGENT_TOOL_OPTIONS que una clínica no tiene (ESPEJO A MANO de
// toolDelRubro en src/config/ediciones.ts: las de stock y oportunidades por su
// módulo, get_payment_info por TOOLS_FUERA_DEL_RUBRO). El backend no se las
// ofrece al modelo aunque estén habilitadas; el selector no las muestra.
const TOOLS_FUERA_DE_CLINICA: ReadonlySet<string> = new Set([
  "create_opportunity",
  "update_opportunity",
  "reserve_vehicle",
  "search_vehicles",
  "get_payment_info",
]);

// Los textos que nombran al contacto, al recurso o al tipo de servicio, con
// el vocabulario de la clínica (docs/rubros.md §3.1).
function conTextosDeClinica(
  option: MultiSelectOption<string>,
  v: VocabularioCompleto,
): MultiSelectOption<string> {
  const c = concordancia(v.contacto);
  const r = concordancia(v.reserva);
  switch (option.value) {
    case "create_booking":
      return {
        ...option,
        label: `Dar ${r.un} ${v.reserva.singular}`,
        subtitle: `Le da ${r.un} ${v.reserva.singular} ${c.al} ${v.contacto.singular}.`,
      };
    case "get_contact_bookings":
      return {
        ...option,
        label: `Ver ${v.reserva.plural} ${c.del} ${v.contacto.singular}`,
        subtitle: `Lista los próximos ${v.reserva.plural} ${c.del} ${v.contacto.singular} de la conversación.`,
      };
    case "reschedule_booking":
      return {
        ...option,
        subtitle: `Cambia el día, la hora o ${concordancia(v.recurso).el} ${v.recurso.singular} de ${r.un} ${v.reserva.singular} ${c.del} ${v.contacto.singular}.`,
      };
    case "cancel_booking":
      return {
        ...option,
        subtitle: `Cancela ${r.un} ${v.reserva.singular} ${c.del} ${v.contacto.singular}, con la anticipación mínima ${concordancia(v.sucursal).del} ${v.sucursal.singular}.`,
      };
    case "get_availability":
      return {
        ...option,
        subtitle: `Consulta los turnos libres de ${concordancia(v.recurso).un} ${v.recurso.singular}.`,
      };
    case "get_service_types":
      return {
        ...option,
        label: `Ver ${v.tipoDeServicio.plural}`,
        subtitle: `Lista ${concordancia(v.tipoDeServicio).los} ${v.tipoDeServicio.plural} ${concordancia(v.sucursal).del} ${v.sucursal.singular}.`,
      };
    case "mark_no_interest":
      return {
        ...option,
        subtitle: `Marca «sin interés» cuando el ${v.contacto.singular} dice que no quiere seguir.`,
      };
    default:
      return conTextosDelContacto(option, v);
  }
}

// Los textos que nombran al contacto en cualquier rubro (el vocabulario de la
// organización puede cambiar "cliente" o "paciente").
function conTextosDelContacto(
  option: MultiSelectOption<string>,
  v: VocabularioCompleto,
): MultiSelectOption<string> {
  if (option.value !== "update_lead") return option;
  const c = concordancia(v.contacto);
  return {
    ...option,
    label: `Guardar los datos ${c.del} ${v.contacto.singular}`,
    subtitle: `Guarda nombre y apellido ${c.del} ${v.contacto.singular} y actualiza su calificación.`,
  };
}

export function agentToolOptions(
  selected: string[],
  esClinica = false,
  // Sin pasarlo, el del rubro: el rótulo de update_lead nombra al contacto.
  vocabulario: VocabularioCompleto = esClinica
    ? VOCABULARIO_DE_CLINICA_POR_DEFECTO
    : VOCABULARIO_AUTOMOTORA_POR_DEFECTO,
): MultiSelectOption<string>[] {
  const base = esClinica
    ? [
        ...AGENT_TOOL_OPTIONS.filter((option) => !TOOLS_FUERA_DE_CLINICA.has(option.value)).map(
          (option) => conTextosDeClinica(option, vocabulario),
        ),
        ...AGENT_TOOL_OPTIONS_DE_CLINICA.map((option) => conTextosDeClinica(option, vocabulario)),
      ]
    : [...AGENT_TOOL_OPTIONS, ...AGENT_TOOL_OPTIONS_DE_TURNOS_DE_AUTOMOTORA].map((option) =>
        conTextosDelContacto(option, vocabulario),
      );
  const conocidas = new Set(base.map((option) => option.value));
  const extras = selected
    .filter((value) => !conocidas.has(value))
    .map((value) => ({
      value,
      label: value,
      subtitle: "No está en el catálogo de tools de esta versión del backend.",
    }));
  return [...base, ...extras];
}

// Las acciones con las que nace un agente nuevo de una clínica (decisión de
// Rocco, 2026-12-08): las de turnos más la que guarda el nombre, sin la cual
// "Dar un turno" no agenda. Es SOLO el valor inicial del formulario: el ADMIN
// puede desmarcarlas, y la API no agrega nada por su cuenta.
export const ACCIONES_POR_DEFECTO_DE_CLINICA: readonly string[] = [
  "get_service_types",
  "get_availability",
  "create_booking",
  "get_contact_bookings",
  "reschedule_booking",
  "cancel_booking",
  "update_lead",
];

// Lo que hace falta saber de un agente para decidir si puede dar turnos.
export interface AgenteParaTurnos {
  enabledTools: string[];
  channels: readonly string[];
  isActive: boolean;
  // null = sin nivel elegido: en COMPLETA el agente responde solo (el trigger
  // pone AUTONOMA); en ESENCIAL un agente sin nivel no se puede activar.
  participation: string | null;
}

export interface ProblemaParaDarTurnos {
  // Para la lista de agentes, debajo del nombre.
  corto: string;
  // Para la ventana que aparece al guardar.
  largo: string;
}

/** Por qué un agente que atiende no va a poder dar turnos, o null.
 *  Solo mira a los que atienden de verdad: activos, con algún canal y en el
 *  nivel "Responde sola". Primer contacto y Solo seguimiento no agendan a
 *  propósito (TOOLS_DE_PRIMER_CONTACTO en agentNivelDeIa.ts), y avisarles
 *  sería una falsa alarma.
 *   - En cualquier rubro: "Dar un turno" sin ninguna acción que guarde el
 *     nombre (el backend frena la reserva sin nombre y apellido).
 *   - En una clínica: sin "Dar un turno". */
export function problemaParaDarTurnos(
  agente: AgenteParaTurnos,
  esClinica: boolean,
  vocabulario: VocabularioCompleto,
): ProblemaParaDarTurnos | null {
  if (!agente.isActive || agente.channels.length === 0) return null;
  if (agente.participation !== null && agente.participation !== "AUTONOMA") return null;
  const opciones = agentToolOptions(agente.enabledTools, esClinica, vocabulario);
  const rotulo = (tool: string) =>
    opciones.find((option) => option.value === tool)?.label ?? toolLabel(tool);
  const tiene = (tool: string) => agente.enabledTools.includes(tool);
  const c = concordancia(vocabulario.contacto);
  if (tiene("create_booking")) {
    if (TOOLS_QUE_GUARDAN_EL_NOMBRE.some(tiene)) return null;
    return {
      corto: `Le falta «${rotulo("update_lead")}».`,
      largo: `Para dar un turno necesita guardar el nombre y el apellido ${c.del} ${vocabulario.contacto.singular}, y no tiene habilitada «${rotulo("update_lead")}». Habilitala en Acciones habilitadas.`,
    };
  }
  if (!esClinica) return null;
  return {
    corto: `Le falta «${rotulo("create_booking")}».`,
    largo: `No tiene habilitada «${rotulo("create_booking")}». Si querés que agende, habilitala junto con «${rotulo("get_availability")}» y «${rotulo("update_lead")}».`,
  };
}
