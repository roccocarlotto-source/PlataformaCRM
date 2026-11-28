import { DateTime } from "luxon";
import { findContactById } from "../../repositories/contact.repository";
import { findManyServiceTypes } from "../../repositories/serviceType.repository";
import { MAX_TIPOS_DE_SERVICIO } from "../../services/agentTools.service";
import { qualifyLead } from "../../services/contact.service";
import { findBranchById } from "../../repositories/branch.repository";
import type {
  ContextoDelFlujo,
  FlujoDeOpciones,
  RespuestaDelFlujo,
} from "../../services/opciones/enrutador";
import type { EstadoDelFlujo } from "../../services/opciones/estado";
import { armarIdDeOpcion, type IdDeOpcion } from "../../services/opciones/idDeOpcion";
import { turnoDelMismoServicio } from "../../services/turnoRepetido";
import { AppError } from "../../utils/AppError";
import { esNombreProvisorio } from "../../utils/nombreProvisorio";
import type { FilaDeLista, MensajeConOpciones } from "../../utils/opcionesDeWhatsapp";
import { profesionalesDeLasPrestaciones } from "../repositories/serviceTypeResource.repository";
import {
  crearTurnoDeClinica,
  disponibilidadDeLaPrestacion,
} from "../services/agendaClinica.service";
import { antesDeReservar, type RechazoAntesDeReservar } from "../services/validacionDeReserva";

// ---------------------------------------------------------------------------
// La reserva por opciones de una clínica (PR3 de docs/mensajes-con-opciones.md):
//
//   prestación → profesional (si hay más de uno, D7) → horario → apellido (si
//   falta) → resumen con Confirmar / Cambiar en un mensaje (D8) → confirmación
//
// Reusa lo mismo que las tools del agente: las prestaciones de la sede (como
// get_service_types), la disponibilidad con el `hasta` que cuenta inicios
// (#668), el guardado del nombre de update_lead (qualifyLead) y la creación del
// turno con las validaciones de create_booking (antesDeReservar,
// turnoDelMismoServicio, crearTurnoDeClinica). Ningún id se cree porque sí:
// todo valor se vuelve a validar contra la base (§1.3).
//
// Mensajes por reserva en el caso habitual: 4 (prestaciones, horarios,
// resumen, confirmación); 3 con una sola prestación; +1 por elegir
// profesional, +1 si falta el apellido, +1 por "Otro día".
// ---------------------------------------------------------------------------

export const FLUJO_RESERVA = "reserva";
// Una lista admite 10 filas (§2): 9 opciones y una décima para seguir.
export const POR_PAGINA = 9;
const DIAS_PARA_BUSCAR = [3, 7, 14] as const;
const DIAS_DE_OTRO_DIA = 30;
const MAX_DIAS_EN_LISTA = 10;
const CUALQUIERA = "cualquiera";

const id = (paso: string, valor?: string) => armarIdDeOpcion(FLUJO_RESERVA, paso, valor);

export const TEXTOS_DE_LA_RESERVA = {
  prestaciones: "¿Qué turno querés reservar?",
  profesionales: "¿Con quién querés atenderte?",
  horarios: (prestacion: string) => `Estos son los horarios más cercanos para ${prestacion}:`,
  horariosDelDia: (dia: string) => `Horarios libres del ${dia}:`,
  dias: "Elegí un día:",
  ocupado: "Ese horario se acaba de ocupar. Estos son los más cercanos:",
  vieja: "Esa opción ya no está disponible.",
  sinPrestaciones:
    "Por acá todavía no puedo agendar turnos. Si querés, escribime y te contacta alguien del equipo.",
  sinHorarios: (prestacion: string) =>
    `Por ahora no hay horarios libres para ${prestacion} en los próximos ${String(DIAS_DE_OTRO_DIA)} días. Si querés, escribime y te contacta alguien del equipo.`,
  pedirApellido: "Para reservarlo necesito tu apellido. ¿Me lo escribís?",
  pedirNombre: "Para reservarlo necesito tu nombre y apellido. ¿Me los escribís?",
  resumen: "Revisá los datos del turno:",
  confirmado: (nombre: string) => `¡Listo, ${nombre}! Tu turno quedó reservado:`,
  yaReservado: "Tu turno ya quedó reservado:",
  tope: "Ya tenés el máximo de turnos que se pueden reservar por acá. Si necesitás otro, escribime y te contacta alguien del equipo.",
  repetido: (prestacion: string, cuando: string) =>
    `Ya tenés un turno de ${prestacion} el ${cuando}. Si querés cambiarlo, escribime y te ayudo.`,
  sinContacto: "No pude reservar el turno. Escribime y te ayuda alguien del equipo.",
} as const;

// ---- Lo que el flujo lee y escribe (inyectable para los tests) -------------

export interface Prestacion {
  id: string;
  name: string;
  durationMin: number;
  profesionales: { id: string; name: string }[];
}

export interface Horario {
  inicio: Date;
  profesional: { id: string; name: string };
}

export interface DepsDeLaReserva {
  prestaciones: (c: ContextoDelFlujo) => Promise<Prestacion[]>;
  disponibilidad: (
    c: ContextoDelFlujo,
    q: { serviceTypeId: string; resourceId: string | null; desde: Date; hasta: Date },
  ) => Promise<Horario[]>;
  zona: (c: ContextoDelFlujo) => Promise<string>;
  contacto: (c: ContextoDelFlujo) => Promise<{
    firstName: string;
    lastName: string | null;
    nameSetByChannel: boolean;
  } | null>;
  antesDeReservar: (c: ContextoDelFlujo) => ReturnType<typeof antesDeReservar>;
  guardarNombre: (c: ContextoDelFlujo, n: { firstName: string; lastName: string }) => Promise<void>;
  crearTurno: (
    c: ContextoDelFlujo,
    t: { serviceTypeId: string; startsAt: Date; resourceId: string | null },
  ) => Promise<{ startsAt: Date; resourceId: string }>;
}

export const depsDeLaReservaReales: DepsDeLaReserva = {
  async prestaciones(c) {
    const lista = await findManyServiceTypes(
      c.organizationId,
      { branchId: c.branchId },
      { skip: 0, take: MAX_TIPOS_DE_SERVICIO },
      { sortBy: "name", sortOrder: "asc" },
    );
    const profesionales = await profesionalesDeLasPrestaciones(c.organizationId, lista);
    return lista.map((p) => ({
      id: p.id,
      name: p.name,
      durationMin: p.durationMin,
      profesionales: (profesionales.get(p.id) ?? []).map((r) => ({ id: r.id, name: r.name })),
    }));
  },
  async disponibilidad(c, q) {
    const turnos = await disponibilidadDeLaPrestacion(c.organizationId, {
      serviceTypeId: q.serviceTypeId,
      ...(q.resourceId ? { resourceId: q.resourceId } : {}),
      desde: q.desde,
      hasta: q.hasta,
      hastaCuentaInicios: true,
    });
    return turnos.map((t) => ({ inicio: t.inicio, profesional: t.profesional }));
  },
  async zona(c) {
    return (await findBranchById(c.branchId, c.organizationId))?.timezone ?? "America/Montevideo";
  },
  async contacto(c) {
    return findContactById(c.contactId, c.organizationId);
  },
  antesDeReservar: (c) =>
    antesDeReservar({ organizationId: c.organizationId, contactId: c.contactId, channel: c.canal }),
  async guardarNombre(c, n) {
    await qualifyLead(c.organizationId, c.contactId, n);
  },
  async crearTurno(c, t) {
    const booking = await crearTurnoDeClinica(c.organizationId, {
      serviceTypeId: t.serviceTypeId,
      contactId: c.contactId,
      startsAt: t.startsAt,
      ...(t.resourceId ? { resourceId: t.resourceId } : {}),
    });
    return { startsAt: booking.startsAt, resourceId: booking.resourceId };
  },
};

// ---- El texto que acepta el paso del nombre ---------------------------------

// Letras de cualquier idioma (tildes, ñ, ü), con guion o apóstrofo adentro:
// Muñoz, Pérez-García, O'Neill, D’Alessandro.
const PALABRA_DE_NOMBRE = /^\p{L}+(?:['’-]\p{L}+)*$/u;

export function esNombreValido(texto: string, palabras: { min: number; max: number }): boolean {
  const partes = texto.trim().split(/\s+/).filter(Boolean);
  return (
    partes.length >= palabras.min &&
    partes.length <= palabras.max &&
    partes.every((p) => PALABRA_DE_NOMBRE.test(p) && p.length <= 40)
  );
}

// ---- Formato ----------------------------------------------------------------

function recortar(texto: string, max: number): string {
  return texto.length <= max ? texto : `${texto.slice(0, max - 1)}…`;
}

function capitalizar(texto: string): string {
  return texto.charAt(0).toUpperCase() + texto.slice(1);
}

/** "Vie 4/12 · 15:30": entra en los 24 de una fila. */
function filaDeHorario(inicio: Date, zona: string): string {
  const d = DateTime.fromJSDate(inicio, { zone: zona }).setLocale("es");
  return capitalizar(`${d.toFormat("ccc d/L").replace(".", "")} · ${d.toFormat("HH:mm")}`);
}

function cuando(inicio: Date, zona: string): string {
  return DateTime.fromJSDate(inicio, { zone: zona })
    .setLocale("es")
    .toFormat("cccc d 'de' LLLL, HH:mm");
}

/** El instante en el id: UTC compacto, sin ":" (no entra en el id). */
function instanteParaId(fecha: Date): string {
  return DateTime.fromJSDate(fecha, { zone: "utc" }).toFormat("yyyyLLdd'T'HHmmss'Z'");
}

function instanteDelId(valor: string): Date | null {
  const d = DateTime.fromFormat(valor, "yyyyLLdd'T'HHmmss'Z'", { zone: "utc" });
  return d.isValid ? d.toJSDate() : null;
}

function diaParaId(fecha: DateTime): string {
  return fecha.toFormat("yyyyLLdd");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---- El flujo -----------------------------------------------------------------

type Datos = EstadoDelFlujo["datos"];

export function crearFlujoDeReserva(
  deps: DepsDeLaReserva = depsDeLaReservaReales,
): FlujoDeOpciones {
  function respuesta(
    cuerpo: string,
    paso: string,
    estado: Datos | null | undefined,
    opciones?: MensajeConOpciones["opciones"],
  ): RespuestaDelFlujo {
    return {
      cuerpo,
      paso,
      ...(opciones ? { opciones } : {}),
      ...(estado === undefined
        ? {}
        : { estado: estado === null ? null : { flujo: FLUJO_RESERVA, paso, datos: estado } }),
    };
  }

  function lista(textoDelBoton: string, filas: FilaDeLista[]): MensajeConOpciones["opciones"] {
    return { tipo: "lista", textoDelBoton, secciones: [{ filas }] };
  }

  async function mostrarPrestaciones(
    c: ContextoDelFlujo,
    pagina: number,
    previo = "",
  ): Promise<RespuestaDelFlujo> {
    const prestaciones = await deps.prestaciones(c);
    if (prestaciones.length === 0)
      return respuesta(TEXTOS_DE_LA_RESERVA.sinPrestaciones, "fin", null);
    if (prestaciones.length === 1 && pagina === 1) {
      return elegirPrestacion(c, prestaciones[0], previo);
    }
    const desde = (pagina - 1) * POR_PAGINA;
    const esta = prestaciones.slice(desde, desde + POR_PAGINA);
    const filas: FilaDeLista[] = esta.map((p) => ({
      id: id("prestacion", p.id),
      titulo: recortar(p.name, 24),
      descripcion: recortar(
        [p.name.length > 24 ? p.name : null, `${String(p.durationMin)} min`]
          .filter(Boolean)
          .join(" · "),
        72,
      ),
    }));
    if (desde + POR_PAGINA < prestaciones.length) {
      filas.push({ id: id("prestaciones", `p${String(pagina + 1)}`), titulo: "Ver más" });
    }
    return respuesta(
      `${previo}${TEXTOS_DE_LA_RESERVA.prestaciones}`,
      "prestacion",
      {},
      lista("Ver prestaciones", filas),
    );
  }

  async function prestacionDelId(c: ContextoDelFlujo, serviceTypeId: string | null | undefined) {
    if (!serviceTypeId) return null;
    return (await deps.prestaciones(c)).find((p) => p.id === serviceTypeId) ?? null;
  }

  async function elegirPrestacion(
    c: ContextoDelFlujo,
    p: Prestacion,
    previo = "",
  ): Promise<RespuestaDelFlujo> {
    const elegir =
      c.configuracion.reserva.elegirProfesional === "si_hay_mas_de_uno" &&
      p.profesionales.length > 1;
    if (elegir) return mostrarProfesionales(c, p, 1, previo);
    return mostrarHorarios(
      c,
      { serviceTypeId: p.id, prestacion: p.name, resourceId: CUALQUIERA },
      previo,
    );
  }

  function mostrarProfesionales(
    c: ContextoDelFlujo,
    p: Prestacion,
    pagina: number,
    previo = "",
  ): RespuestaDelFlujo {
    // "Cualquiera" primero (D7), solo en la primera página.
    const todos = [{ id: CUALQUIERA, name: "Cualquier profesional" }, ...p.profesionales];
    const desde = (pagina - 1) * POR_PAGINA;
    const filas: FilaDeLista[] = todos.slice(desde, desde + POR_PAGINA).map((r) => ({
      id: id("profesional", r.id),
      titulo: recortar(r.name, 24),
    }));
    if (desde + POR_PAGINA < todos.length) {
      filas.push({ id: id("profesionales", `p${String(pagina + 1)}`), titulo: "Ver más" });
    }
    return respuesta(
      `${previo}${TEXTOS_DE_LA_RESERVA.profesionales}`,
      "profesional",
      { serviceTypeId: p.id, prestacion: recortar(p.name, 200) },
      lista("Ver profesionales", filas),
    );
  }

  async function buscarHorarios(
    c: ContextoDelFlujo,
    d: Datos,
    desde: Date,
    hasta: Date,
  ): Promise<Horario[]> {
    const resourceId = d.resourceId && d.resourceId !== CUALQUIERA ? d.resourceId : null;
    const turnos = await deps.disponibilidad(c, {
      serviceTypeId: d.serviceTypeId ?? "",
      resourceId,
      desde,
      hasta,
    });
    // Con "Cualquiera", un horario una sola vez (el primero libre lo elige
    // crearTurnoDeClinica al reservar).
    const vistos = new Set<number>();
    return turnos.filter((t) => {
      if (vistos.has(t.inicio.getTime())) return false;
      vistos.add(t.inicio.getTime());
      return true;
    });
  }

  function filasDeHorarios(horarios: Horario[], d: Datos, zona: string): FilaDeLista[] {
    const conProfesional = !d.resourceId || d.resourceId === CUALQUIERA;
    return horarios.map((h) => ({
      id: id("horario", `${instanteParaId(h.inicio)}.${d.resourceId ?? CUALQUIERA}`),
      titulo: filaDeHorario(h.inicio, zona),
      ...(conProfesional ? { descripcion: recortar(h.profesional.name, 72) } : {}),
    }));
  }

  async function mostrarHorarios(
    c: ContextoDelFlujo,
    d: Datos,
    previo = "",
    conOtraPrestacion = false,
  ): Promise<RespuestaDelFlujo> {
    const zona = await deps.zona(c);
    let horarios: Horario[] = [];
    for (const dias of DIAS_PARA_BUSCAR) {
      horarios = await buscarHorarios(
        c,
        d,
        c.ahora,
        new Date(c.ahora.getTime() + dias * 24 * 60 * 60 * 1000),
      );
      if (horarios.length >= POR_PAGINA) break;
    }
    if (horarios.length === 0) {
      return respuesta(
        TEXTOS_DE_LA_RESERVA.sinHorarios(d.prestacion ?? "esa prestación"),
        "fin",
        null,
      );
    }
    const filas = filasDeHorarios(horarios.slice(0, conOtraPrestacion ? 8 : POR_PAGINA), d, zona);
    filas.push({ id: id("otrodia"), titulo: "Otro día" });
    if (conOtraPrestacion) filas.push({ id: id("otraprestacion"), titulo: "Otra prestación" });
    return respuesta(
      `${previo}${TEXTOS_DE_LA_RESERVA.horarios(d.prestacion ?? "el turno")}`,
      "horario",
      {
        serviceTypeId: d.serviceTypeId ?? null,
        prestacion: d.prestacion ?? null,
        resourceId: d.resourceId ?? CUALQUIERA,
      },
      lista("Ver horarios", filas),
    );
  }

  async function mostrarDias(c: ContextoDelFlujo, d: Datos): Promise<RespuestaDelFlujo> {
    const zona = await deps.zona(c);
    const horarios = await buscarHorarios(
      c,
      d,
      c.ahora,
      new Date(c.ahora.getTime() + DIAS_DE_OTRO_DIA * 24 * 60 * 60 * 1000),
    );
    const porDia = new Map<string, { dia: DateTime; cuantos: number }>();
    for (const h of horarios) {
      const dia = DateTime.fromJSDate(h.inicio, { zone: zona }).startOf("day");
      const clave = diaParaId(dia);
      const previo = porDia.get(clave);
      porDia.set(clave, { dia, cuantos: (previo?.cuantos ?? 0) + 1 });
    }
    if (porDia.size === 0) {
      return respuesta(
        TEXTOS_DE_LA_RESERVA.sinHorarios(d.prestacion ?? "esa prestación"),
        "fin",
        null,
      );
    }
    const filas: FilaDeLista[] = [...porDia.entries()]
      .slice(0, MAX_DIAS_EN_LISTA)
      .map(([clave, v]) => ({
        id: id("dia", clave),
        titulo: capitalizar(v.dia.setLocale("es").toFormat("cccc d/L")).slice(0, 24),
        descripcion: `${String(v.cuantos)} ${v.cuantos === 1 ? "horario libre" : "horarios libres"}`,
      }));
    return respuesta(TEXTOS_DE_LA_RESERVA.dias, "dia", d, lista("Ver días", filas));
  }

  async function mostrarHorariosDelDia(
    c: ContextoDelFlujo,
    d: Datos,
    dia: string,
    pagina: number,
  ): Promise<RespuestaDelFlujo> {
    const zona = await deps.zona(c);
    const inicioDelDia = DateTime.fromFormat(dia, "yyyyLLdd", { zone: zona });
    if (!inicioDelDia.isValid) return mostrarDias(c, d);
    const desde = DateTime.max(inicioDelDia, DateTime.fromJSDate(c.ahora, { zone: zona }));
    const horarios = await buscarHorarios(
      c,
      d,
      desde.toJSDate(),
      inicioDelDia.plus({ days: 1 }).toJSDate(),
    );
    if (horarios.length === 0) return mostrarDias(c, d);
    const desdeIndice = (pagina - 1) * POR_PAGINA;
    const filas = filasDeHorarios(horarios.slice(desdeIndice, desdeIndice + POR_PAGINA), d, zona);
    if (desdeIndice + POR_PAGINA < horarios.length) {
      filas.push({ id: id("mashorarios", `${dia}.${String(pagina + 1)}`), titulo: "Más horarios" });
    } else {
      filas.push({ id: id("otrodia"), titulo: "Otro día" });
    }
    const nombreDelDia = inicioDelDia.setLocale("es").toFormat("cccc d 'de' LLLL");
    return respuesta(
      TEXTOS_DE_LA_RESERVA.horariosDelDia(nombreDelDia),
      "horario",
      d,
      lista("Ver horarios", filas),
    );
  }

  // Elegido un horario: ¿sigue libre? ¿falta el nombre? Si no, el resumen.
  async function elegirHorario(
    c: ContextoDelFlujo,
    d: Datos,
    inicio: Date,
  ): Promise<RespuestaDelFlujo> {
    const libre = (await buscarHorarios(c, d, inicio, new Date(inicio.getTime() + 60 * 1000))).find(
      (h) => h.inicio.getTime() === inicio.getTime(),
    );
    if (!libre) return mostrarHorarios(c, d, `${TEXTOS_DE_LA_RESERVA.ocupado}\n\n`);
    const datos: Datos = {
      ...d,
      inicio: inicio.toISOString(),
      profesional:
        d.resourceId && d.resourceId !== CUALQUIERA ? recortar(libre.profesional.name, 200) : null,
    };
    const contacto = await deps.contacto(c);
    if (!contacto) return respuesta(TEXTOS_DE_LA_RESERVA.sinContacto, "fin", null);
    // Un nombre provisorio ("Contacto de WhatsApp", "WhatsApp") no cuenta.
    const tieneNombre = !esNombreProvisorio(contacto) && /\p{L}/u.test(contacto.firstName);
    const tieneApellido = /\p{L}/u.test(contacto.lastName ?? "");
    if (!tieneNombre) {
      return respuesta(TEXTOS_DE_LA_RESERVA.pedirNombre, "nombre", datos);
    }
    if (!tieneApellido) return respuesta(TEXTOS_DE_LA_RESERVA.pedirApellido, "apellido", datos);
    return resumen(c, datos);
  }

  async function resumen(c: ContextoDelFlujo, d: Datos): Promise<RespuestaDelFlujo> {
    const zona = await deps.zona(c);
    const inicio = d.inicio ? new Date(d.inicio) : null;
    if (!inicio) return mostrarPrestaciones(c, 1, `${TEXTOS_DE_LA_RESERVA.vieja}\n\n`);
    // §7.2: antes de mostrar Confirmar, ¿sigue libre?
    const libre = (await buscarHorarios(c, d, inicio, new Date(inicio.getTime() + 60 * 1000))).some(
      (h) => h.inicio.getTime() === inicio.getTime(),
    );
    if (!libre) return mostrarHorarios(c, d, `${TEXTOS_DE_LA_RESERVA.ocupado}\n\n`);
    const contacto = await deps.contacto(c);
    const nombre = contacto ? `${contacto.firstName} ${contacto.lastName ?? ""}`.trim() : "";
    const lineas = [
      TEXTOS_DE_LA_RESERVA.resumen,
      `• Nombre: ${nombre}`,
      `• Prestación: ${d.prestacion ?? ""}`,
      `• Día y hora: ${cuando(inicio, zona)}`,
      `• Profesional: ${d.profesional ?? "el primero libre"}`,
    ];
    return respuesta(lineas.join("\n"), "confirmar", d, {
      tipo: "botones",
      botones: [
        { id: id("confirmar"), titulo: "Confirmar" },
        { id: id("cambiar"), titulo: "Cambiar" },
      ],
    });
  }

  function textoDelRechazo(r: RechazoAntesDeReservar): string {
    if (r.codigo === "TOPE") return TEXTOS_DE_LA_RESERVA.tope;
    if (r.codigo === "SIN_CONTACTO") return TEXTOS_DE_LA_RESERVA.sinContacto;
    return TEXTOS_DE_LA_RESERVA.pedirApellido;
  }

  async function confirmar(c: ContextoDelFlujo, d: Datos): Promise<RespuestaDelFlujo> {
    const zona = await deps.zona(c);
    const inicio = d.inicio ? new Date(d.inicio) : null;
    if (!inicio || !d.serviceTypeId) {
      return mostrarPrestaciones(c, 1, `${TEXTOS_DE_LA_RESERVA.vieja}\n\n`);
    }
    const previa = await deps.antesDeReservar(c);
    if (!previa.ok) {
      if (previa.rechazo.codigo === "FALTA_IDENTIDAD") {
        return respuesta(TEXTOS_DE_LA_RESERVA.pedirApellido, "apellido", d);
      }
      return respuesta(textoDelRechazo(previa.rechazo), "fin", null);
    }
    const repetido = turnoDelMismoServicio(previa.futuras, d.serviceTypeId);
    if (repetido) {
      return respuesta(
        TEXTOS_DE_LA_RESERVA.repetido(
          d.prestacion ?? "esa prestación",
          cuando(repetido.startsAt, zona),
        ),
        "fin",
        null,
      );
    }
    let turno: { startsAt: Date; resourceId: string };
    try {
      turno = await deps.crearTurno(c, {
        serviceTypeId: d.serviceTypeId,
        startsAt: inicio,
        resourceId: d.resourceId && d.resourceId !== CUALQUIERA ? d.resourceId : null,
      });
    } catch (err) {
      // §7.2: se ocupó entre que se ofreció y se confirmó (409), o ya pasó.
      if (err instanceof AppError && (err.statusCode === 409 || err.statusCode === 400)) {
        return mostrarHorarios(c, d, `${TEXTOS_DE_LA_RESERVA.ocupado}\n\n`);
      }
      throw err;
    }
    const contacto = await deps.contacto(c);
    const nombre = contacto ? `${contacto.firstName} ${contacto.lastName ?? ""}`.trim() : "";
    const prestacion = await prestacionDelId(c, d.serviceTypeId);
    const profesional =
      prestacion?.profesionales.find((p) => p.id === turno.resourceId)?.name ?? d.profesional;
    const lineas = [
      TEXTOS_DE_LA_RESERVA.confirmado(nombre),
      `• ${d.prestacion ?? ""}`,
      `• ${capitalizar(cuando(turno.startsAt, zona))}`,
      ...(profesional ? [`• Con ${profesional}`] : []),
    ];
    return respuesta(lineas.join("\n"), "fin", null);
  }

  async function resolver({
    id: opcion,
    estado,
    contexto,
  }: {
    id: IdDeOpcion;
    estado: EstadoDelFlujo | null;
    contexto?: ContextoDelFlujo;
  }): Promise<RespuestaDelFlujo | null> {
    if (!contexto) return null;
    const c = contexto;
    const d: Datos = estado?.datos ?? {};
    switch (opcion.paso) {
      case "empezar":
      case "otraprestacion":
        return mostrarPrestaciones(c, 1);
      case "prestaciones": {
        const pagina = Number(/^p(\d{1,2})$/.exec(opcion.valor ?? "")?.[1] ?? "1");
        return mostrarPrestaciones(c, pagina);
      }
      case "prestacion": {
        const p = await prestacionDelId(c, opcion.valor);
        if (!p) return mostrarPrestaciones(c, 1, `${TEXTOS_DE_LA_RESERVA.vieja}\n\n`);
        return elegirPrestacion(c, p);
      }
      case "profesionales":
      case "profesional": {
        const p = await prestacionDelId(c, d.serviceTypeId);
        if (!p) return mostrarPrestaciones(c, 1, `${TEXTOS_DE_LA_RESERVA.vieja}\n\n`);
        if (opcion.paso === "profesionales") {
          const pagina = Number(/^p(\d{1,2})$/.exec(opcion.valor ?? "")?.[1] ?? "1");
          return mostrarProfesionales(c, p, pagina);
        }
        const valor = opcion.valor ?? "";
        const valido = valor === CUALQUIERA || p.profesionales.some((r) => r.id === valor);
        if (!valido) return mostrarProfesionales(c, p, 1, `${TEXTOS_DE_LA_RESERVA.vieja}\n\n`);
        return mostrarHorarios(c, { serviceTypeId: p.id, prestacion: p.name, resourceId: valor });
      }
      case "horario": {
        const [instante, recurso] = (opcion.valor ?? "").split(".");
        const inicio = instante ? instanteDelId(instante) : null;
        const p = await prestacionDelId(c, d.serviceTypeId);
        if (!p || !inicio || (recurso !== CUALQUIERA && !UUID.test(recurso ?? ""))) {
          return mostrarPrestaciones(c, 1, `${TEXTOS_DE_LA_RESERVA.vieja}\n\n`);
        }
        return elegirHorario(
          c,
          { ...d, prestacion: p.name, resourceId: recurso ?? CUALQUIERA },
          inicio,
        );
      }
      case "otrodia":
        if (!(await prestacionDelId(c, d.serviceTypeId))) return mostrarPrestaciones(c, 1);
        return mostrarDias(c, d);
      case "dia":
        if (!(await prestacionDelId(c, d.serviceTypeId))) return mostrarPrestaciones(c, 1);
        return mostrarHorariosDelDia(c, d, opcion.valor ?? "", 1);
      case "mashorarios": {
        if (!(await prestacionDelId(c, d.serviceTypeId))) return mostrarPrestaciones(c, 1);
        const [dia, pagina] = (opcion.valor ?? "").split(".");
        return mostrarHorariosDelDia(c, d, dia ?? "", Number(pagina ?? "1") || 1);
      }
      case "confirmar":
        return confirmar(c, d);
      case "cambiar":
        if (!(await prestacionDelId(c, d.serviceTypeId))) return mostrarPrestaciones(c, 1);
        return mostrarHorarios(c, d, "", true);
      default:
        return null;
    }
  }

  return {
    nombre: FLUJO_RESERVA,
    esEntrada: (paso) => paso === "empezar",
    resolver,
    async opcionVieja(ctx) {
      if (!ctx.contexto) return null;
      // Confirmar otra vez, con el flujo ya cerrado: el turno ya existe.
      if (ctx.id.paso === "confirmar" && !ctx.estado) {
        const previa = await deps.antesDeReservar(ctx.contexto);
        const zona = await deps.zona(ctx.contexto);
        const futuras = previa.ok ? previa.futuras : [];
        const ultimo = futuras.at(-1);
        if (ultimo) {
          return respuesta(
            `${TEXTOS_DE_LA_RESERVA.yaReservado}\n• ${capitalizar(cuando(ultimo.startsAt, zona))}`,
            "fin",
            undefined,
          );
        }
      }
      // Con el estado del flujo, la opción se revalida contra la base: si
      // sigue valiendo, sigue; si no, la lista actual.
      if (ctx.estado?.flujo === FLUJO_RESERVA) return resolver(ctx);
      return mostrarPrestaciones(ctx.contexto, 1, `${TEXTOS_DE_LA_RESERVA.vieja}\n\n`);
    },
    aceptaTexto: (paso, texto) =>
      (paso === "apellido" && esNombreValido(texto, { min: 1, max: 3 })) ||
      (paso === "nombre" && esNombreValido(texto, { min: 2, max: 4 })),
    async resolverTexto({ texto, estado, contexto }) {
      if (!contexto) return null;
      const contacto = await deps.contacto(contexto);
      if (!contacto) return respuesta(TEXTOS_DE_LA_RESERVA.sinContacto, "fin", null);
      const partes = texto.trim().split(/\s+/);
      const nombre =
        estado.paso === "nombre"
          ? { firstName: partes[0], lastName: partes.slice(1).join(" ") }
          : { firstName: contacto.firstName, lastName: partes.join(" ") };
      await deps.guardarNombre(contexto, nombre);
      return resumen(contexto, estado.datos);
    },
    lineaParaLaIA(estado) {
      const que =
        estado.paso === "horario" || estado.paso === "dia"
          ? "eligiendo un horario"
          : estado.paso === "confirmar"
            ? "por confirmar un turno"
            : estado.paso === "apellido" || estado.paso === "nombre"
              ? "por darte su nombre para reservar"
              : "eligiendo un turno";
      const para = estado.datos.prestacion ? ` de ${estado.datos.prestacion}` : "";
      return `Contexto: la persona estaba ${que}${para} con los botones de este chat, y ahora te escribió. Atendé lo que te escribe como siempre, con tus herramientas: si te pide un horario o una prestación, consultá y reservá vos. No le digas que el turno quedó reservado si no lo reservaste en este turno. Si prefiere seguir con los botones, puede tocar la lista que ya le llegó.`;
    },
  };
}

export const FLUJO_DE_RESERVA = crearFlujoDeReserva();
