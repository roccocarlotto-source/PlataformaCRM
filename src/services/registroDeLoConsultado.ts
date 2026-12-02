import { DateTime } from "luxon";

// ---------------------------------------------------------------------------
// EL REGISTRO DE LO QUE CONSULTÓ EL AGENTE EN SUS MENSAJES ANTERIORES
// ---------------------------------------------------------------------------
// aHistorial le pasa al modelo el TEXTO de sus respuestas anteriores, no las
// tools que usó para escribirlas (agentOrchestration.service.ts, "Los Message
// persistidos → el historial"). Con la regla de no afirmar lo que no hizo a la
// vista, después de un «sí» el modelo volvía a consultar la agenda y el stock
// («te lo dije sin consultarlo») y volvía a preguntar en vez de reservar (V4 y
// V5 de scripts/eval-agente-real.ts).
//
// El remedio es el de "lo registrado del contacto": darle el dato, no la
// llamada. Cada saliente guarda sus tools en Message.toolCalls (con argumentos
// y resultado), y findLastMessages ya las trae: de ahí sale, sin ninguna
// consulta más, una línea por tool que va pegada al mensaje del asistente que
// la usó.
//
// IGUAL BYTE A BYTE EN CADA TURNO, por la caché del prompt: el historial se
// manda entero en cada turno y lo viejo tiene que salir idéntico para leerse
// del caché. Por eso esta función depende SOLO de lo guardado y de la zona de
// la sede: fechas absolutas (nunca "hoy" ni "mañana"), orden y topes fijos, y
// nada que se lea de la base ni de "ahora" (nada de "sigue libre").
//
// Sin nombres de tools en el texto: si el modelo lo repitiera, la guarda de
// mencionaUnaTool descartaría la respuesta entera.
// ---------------------------------------------------------------------------

/** Cuántos horarios libres se anotan por consulta de disponibilidad. */
export const MAX_HORARIOS_EN_EL_REGISTRO = 3;
/** Cuántos autos se anotan por búsqueda de stock. */
export const MAX_AUTOS_EN_EL_REGISTRO = 3;
/** Cuántos turnos de la persona se anotan por consulta. */
export const MAX_TURNOS_EN_EL_REGISTRO = 3;
// El motivo de un fallo, recortado: es para saber que falló y por qué, no para
// copiar el texto entero de la tool.
const LARGO_MAXIMO_DEL_MOTIVO = 160;

type Registro = Record<string, unknown>;

interface LlamadaGuardada {
  name: string;
  arguments: Registro;
  result: { ok: true; data: Registro } | { ok: false; error: string };
}

function esRegistro(valor: unknown): valor is Registro {
  return typeof valor === "object" && valor !== null && !Array.isArray(valor);
}

function texto(valor: unknown): string | null {
  return typeof valor === "string" && valor.trim().length > 0 ? valor.trim() : null;
}

// Message.toolCalls es JSON: se lee a la defensiva. Entra solo lo que se
// ejecutó (allowed y con resultado): las marcas de las reglas del rubro, las
// correcciones de la salida y lo que no se permitió no tienen resultado.
function llamadasEjecutadas(toolCalls: unknown): LlamadaGuardada[] {
  if (!Array.isArray(toolCalls)) {
    return [];
  }
  const llamadas: LlamadaGuardada[] = [];
  for (const tc of toolCalls) {
    if (!esRegistro(tc) || tc.allowed !== true || typeof tc.name !== "string") {
      continue;
    }
    const result = tc.result;
    if (!esRegistro(result)) {
      continue;
    }
    const args = esRegistro(tc.arguments) ? tc.arguments : {};
    if (result.ok === true) {
      llamadas.push({
        name: tc.name,
        arguments: args,
        result: { ok: true, data: esRegistro(result.data) ? result.data : {} },
      });
    } else if (result.ok === false) {
      llamadas.push({
        name: tc.name,
        arguments: args,
        result: { ok: false, error: texto(result.error) ?? "sin motivo" },
      });
    }
  }
  return llamadas;
}

// "jueves 3 de diciembre, 10:00", en la zona de la sede. Un ISO que ya trae su
// offset se pasa a la zona igual: el instante es el mismo y la hora queda en la
// de la sede aunque el modelo haya mandado UTC.
function cuando(iso: string, zona: string): string | null {
  const fecha = DateTime.fromISO(iso, { zone: zona });
  if (!fecha.isValid) {
    return null;
  }
  return fecha.setLocale("es").toFormat("cccc d 'de' LLLL, HH:mm");
}

// La hora legible y el ISO exacto, que es lo que se le manda a la reserva.
function horario(iso: string, zona: string): string {
  const legible = cuando(iso, zona);
  return legible === null ? iso : `${legible} (${iso})`;
}

function mismoInstante(a: string, b: string): boolean {
  const x = Date.parse(a);
  return !Number.isNaN(x) && x === Date.parse(b);
}

function motivo(error: string): string {
  const limpio = error.replace(/\s+/g, " ").trim();
  return limpio.length > LARGO_MAXIMO_DEL_MOTIVO
    ? `${limpio.slice(0, LARGO_MAXIMO_DEL_MOTIVO).trimEnd()}…`
    : limpio;
}

function zonaDe(data: Registro, zona: string): string {
  return texto(data.zonaHoraria) ?? zona;
}

function delServicio(args: Registro): string {
  const servicio = texto(args.servicio);
  return servicio === null ? "" : ` de «${servicio}»`;
}

function nombreDe(valor: unknown): string | null {
  if (esRegistro(valor)) {
    return texto(valor.name);
  }
  return texto(valor);
}

// ---- Disponibilidad (automotora y clínica: el mismo nombre de tool) ----

// Los primeros N libres; si el cliente pidió una hora puntual (el `desde` de la
// consulta) y está libre, esa va siempre, aunque no esté entre los primeros.
export function horariosParaElRegistro<T extends { inicio: string }>(
  turnos: T[],
  desde: string | null,
): { turnos: T[]; pedido: T | null } {
  const pedido =
    desde === null ? null : (turnos.find((t) => mismoInstante(t.inicio, desde)) ?? null);
  const primeros = turnos.slice(0, MAX_HORARIOS_EN_EL_REGISTRO);
  if (pedido === null || primeros.includes(pedido)) {
    return { turnos: primeros, pedido };
  }
  const elegidos = [...turnos.slice(0, MAX_HORARIOS_EN_EL_REGISTRO - 1), pedido];
  // En el orden de la lista: cronológico, como vino.
  elegidos.sort((a, b) => turnos.indexOf(a) - turnos.indexOf(b));
  return { turnos: elegidos, pedido };
}

function lineaDeDisponibilidad(ll: LlamadaGuardada, zona: string): string {
  const desde = texto(ll.arguments.desde);
  const desdeLegible = desde === null ? null : cuando(desde, zona);
  const consulta = `Consultaste la disponibilidad${delServicio(ll.arguments)}${desdeLegible === null ? "" : ` desde el ${desdeLegible}`}`;
  if (!ll.result.ok) {
    return `${consulta}: no se pudo (${motivo(ll.result.error)}).`;
  }
  const data = ll.result.data;
  const z = zonaDe(data, zona);
  const turnos = (Array.isArray(data.turnos) ? data.turnos : []).flatMap((t) => {
    if (!esRegistro(t)) return [];
    const inicio = texto(t.inicio);
    return inicio === null ? [] : [{ inicio, profesional: nombreDe(t.profesional) }];
  });
  if (turnos.length === 0) {
    return `${consulta}: no había horarios libres.`;
  }
  const { turnos: elegidos, pedido } = horariosParaElRegistro(turnos, desde);
  const lista = elegidos
    .map((t) => {
      const conQuien = t.profesional === null ? "" : ` con ${t.profesional}`;
      const marca = t === pedido ? " — el horario que pidió, libre" : "";
      return `${horario(t.inicio, z)}${conQuien}${marca}`;
    })
    .join("; ");
  const cuantos =
    turnos.length === 1 ? "1 horario libre" : `${String(turnos.length)} horarios libres`;
  const cuales = turnos.length > elegidos.length ? `, entre ellos: ` : ": ";
  return `${consulta}: ${cuantos}${cuales}${lista}.`;
}

// ---- Stock ----

const FILTROS_DE_STOCK: Record<string, string> = {
  make: "marca",
  model: "modelo",
  year: "año",
  priceMinUsd: "desde USD",
  priceMaxUsd: "hasta USD",
  bodyType: "carrocería",
  condition: "condición",
  transmission: "transmisión",
  fuelType: "combustible",
  exteriorColor: "color",
  mileageMax: "hasta km",
  financingAvailable: "con financiación",
  acceptsTradeIn: "acepta permuta",
  texto: "texto",
};

function filtrosDeStock(args: Registro): string {
  // Orden fijo: el de las claves, no el que eligió el modelo.
  const partes = Object.keys(args)
    .sort()
    .flatMap((clave) => {
      const valor = args[clave];
      if (valor === undefined || valor === null || valor === "") return [];
      const etiqueta = FILTROS_DE_STOCK[clave] ?? clave;
      return [`${etiqueta} ${typeof valor === "string" ? valor : JSON.stringify(valor)}`];
    });
  return partes.length === 0 ? "sin filtros" : partes.join(", ");
}

function precioDe(v: Registro): string {
  if (v.priceOnRequest === true) return "precio a consultar";
  if (typeof v.priceListUsd === "number") return `USD ${String(v.priceListUsd)}`;
  if (typeof v.priceListLocal === "number") return `${String(v.priceListLocal)} en moneda local`;
  return "sin precio publicado";
}

function lineaDeStock(ll: LlamadaGuardada): string {
  const consulta = `Buscaste en el stock (${filtrosDeStock(ll.arguments)})`;
  if (!ll.result.ok) {
    return `${consulta}: no se pudo (${motivo(ll.result.error)}).`;
  }
  const data = ll.result.data;
  const vehiculos = (Array.isArray(data.vehiculos) ? data.vehiculos : []).filter(esRegistro);
  const total = typeof data.total === "number" ? data.total : vehiculos.length;
  if (vehiculos.length === 0) {
    return `${consulta}: no encontraste ninguna unidad.`;
  }
  const lista = vehiculos
    .slice(0, MAX_AUTOS_EN_EL_REGISTRO)
    .map((v) => {
      const nombre = [v.make, v.model, v.trim]
        .map(texto)
        .filter((p): p is string => p !== null)
        .join(" ");
      const anio = typeof v.year === "number" ? ` ${String(v.year)}` : "";
      return `${nombre}${anio}, ${precioDe(v)}`;
    })
    .join("; ");
  const cuantas = total === 1 ? "1 unidad" : `${String(total)} unidades`;
  return `${consulta}: ${cuantas}; ${total > MAX_AUTOS_EN_EL_REGISTRO ? "las primeras" : "son"}: ${lista}.`;
}

// ---- Reservas ----

function lineaDeReserva(ll: LlamadaGuardada, zona: string): string {
  const pedido = texto(ll.arguments.startsAt);
  if (!ll.result.ok) {
    const para = pedido === null ? "" : ` para el ${cuando(pedido, zona) ?? pedido}`;
    return `Intentaste reservar un turno${delServicio(ll.arguments)}${para}: NO se reservó (${motivo(ll.result.error)}).`;
  }
  const data = ll.result.data;
  const z = zonaDe(data, zona);
  const inicio = texto(data.startsAt) ?? pedido;
  const para = inicio === null ? "" : ` para el ${horario(inicio, z)}`;
  const oportunidad =
    data.oportunidadRegistrada === true ? " Quedó registrada la oportunidad." : "";
  return `Reservaste un turno${delServicio(ll.arguments)}${para}.${oportunidad}`;
}

function lineaDeTurnosDeLaPersona(ll: LlamadaGuardada, zona: string): string {
  if (!ll.result.ok) {
    return `Consultaste los turnos de la persona: no se pudo (${motivo(ll.result.error)}).`;
  }
  const data = ll.result.data;
  const z = zonaDe(data, zona);
  const turnos = (Array.isArray(data.turnos) ? data.turnos : []).filter(esRegistro);
  if (turnos.length === 0) {
    return "Consultaste los turnos de la persona: no tenía ninguno próximo.";
  }
  const lista = turnos
    .slice(0, MAX_TURNOS_EN_EL_REGISTRO)
    .map((t) => {
      const inicio = texto(t.inicio);
      const servicio = texto(t.prestacion) ?? texto(t.servicio);
      const conQuien = nombreDe(t.profesional) ?? nombreDe(t.recurso);
      return [
        inicio === null ? "sin fecha" : horario(inicio, z),
        servicio === null ? null : `«${servicio}»`,
        conQuien === null ? null : `con ${conQuien}`,
      ]
        .filter((p): p is string => p !== null)
        .join(" ");
    })
    .join("; ");
  const cuantos = turnos.length === 1 ? "1 turno" : `${String(turnos.length)} turnos`;
  return `Consultaste los turnos de la persona: ${cuantos}: ${lista}.`;
}

function lineaDeReprogramacion(ll: LlamadaGuardada, zona: string): string {
  if (!ll.result.ok) {
    return `Intentaste reprogramar un turno: NO se reprogramó (${motivo(ll.result.error)}).`;
  }
  const data = ll.result.data;
  const inicio = texto(data.startsAt);
  return `Reprogramaste el turno${inicio === null ? "" : ` para el ${horario(inicio, zonaDe(data, zona))}`}.`;
}

function lineaDeCancelacion(ll: LlamadaGuardada): string {
  if (!ll.result.ok) {
    return `Intentaste cancelar un turno: NO se canceló (${motivo(ll.result.error)}).`;
  }
  const data = ll.result.data;
  const turno = esRegistro(data.turno) ? data.turno : data;
  const de = texto(turno.cuando);
  const delTurno = de === null ? "el turno" : `el turno del ${de}`;
  if (data.cancelado === true) {
    return `Cancelaste ${delTurno}.`;
  }
  return `Pediste cancelar ${delTurno}: NO está cancelado, falta que la persona lo confirme.`;
}

// ---- Datos del contacto ----

const CAMPOS_DEL_CONTACTO: Record<string, string> = {
  firstName: "nombre",
  lastName: "apellido",
  email: "email",
  phone: "teléfono",
  vehiculoDeInteres: "auto de interés",
  serviceOfInterest: "servicio de interés",
  budgetAmount: "presupuesto",
  budgetCurrency: "moneda del presupuesto",
  intent: "intención",
  urgency: "urgencia",
  location: "ubicación",
  notes: "notas",
  score: "puntaje",
};

function lineaDeDatosDelContacto(ll: LlamadaGuardada): string {
  // Qué campos, no sus valores: los datos vigentes están en el bloque del
  // contacto del prompt, que manda.
  const campos = Object.keys(ll.arguments)
    .filter((c) => {
      const v = ll.arguments[c];
      return v !== undefined && v !== null && v !== "";
    })
    .sort()
    .map((c) => CAMPOS_DEL_CONTACTO[c] ?? c);
  const cuales = campos.length === 0 ? "" : ` (${campos.join(", ")})`;
  return ll.result.ok
    ? `Guardaste datos del contacto${cuales}.`
    : `Intentaste guardar datos del contacto${cuales}: NO se guardaron (${motivo(ll.result.error)}).`;
}

// ---- Lo demás: una línea genérica, sin el nombre de la tool ----

const ACCIONES: Record<string, string> = {
  get_service_types: "Consultaste la lista de servicios",
  create_opportunity: "Registraste una oportunidad",
  update_opportunity: "Actualizaste una oportunidad",
  reserve_vehicle: "Reservaste una unidad del stock",
  get_contact_info: "Consultaste los datos del contacto",
  get_contact_activities: "Consultaste las actividades del contacto",
};

// Las que no dejan nada que recordar: la derivación y el corte de la llamada
// tienen su propio efecto (el estado de la conversación).
const SIN_REGISTRO = new Set(["request_human_handoff", "end_call"]);

function lineaGenerica(ll: LlamadaGuardada): string {
  const accion = ACCIONES[ll.name] ?? "Usaste otra herramienta";
  return ll.result.ok ? `${accion}.` : `${accion}: no se pudo (${motivo(ll.result.error)}).`;
}

function lineaDe(ll: LlamadaGuardada, zona: string): string | null {
  if (SIN_REGISTRO.has(ll.name)) return null;
  switch (ll.name) {
    case "get_availability":
      return lineaDeDisponibilidad(ll, zona);
    case "search_vehicles":
      return lineaDeStock(ll);
    case "create_booking":
      return lineaDeReserva(ll, zona);
    case "get_contact_bookings":
      return lineaDeTurnosDeLaPersona(ll, zona);
    case "reschedule_booking":
      return lineaDeReprogramacion(ll, zona);
    case "cancel_booking":
      return lineaDeCancelacion(ll);
    case "update_lead":
    case "create_lead":
      return lineaDeDatosDelContacto(ll);
    default:
      return lineaGenerica(ll);
  }
}

/**
 * Las líneas del registro de un mensaje del asistente, en el orden en que usó
 * las tools. Vacío si no usó ninguna que deje registro. `zona`: la de la sede,
 * para las fechas que no traen la suya en el resultado.
 */
export function lineasDeLoConsultado(toolCalls: unknown, zona: string): string[] {
  return llamadasEjecutadas(toolCalls).flatMap((ll) => {
    const linea = lineaDe(ll, zona);
    return linea === null ? [] : [`- ${linea}`];
  });
}
