import { prisma } from "../../lib/prisma";
import type {
  ContextoDelFlujo,
  DerivacionDelFlujo,
  FlujoDeOpciones,
  RespuestaDelFlujo,
} from "../../services/opciones/enrutador";
import type { EstadoDelFlujo } from "../../services/opciones/estado";
import { armarIdDeOpcion, type IdDeOpcion } from "../../services/opciones/idDeOpcion";
import { AppError } from "../../utils/AppError";
import type { BotonDeRespuesta, MensajeConOpciones } from "../../utils/opcionesDeWhatsapp";
import {
  derivacionPorCambioFueraDePlazo,
  derivacionPorCambioSinAutor,
} from "../derivacionesDeTurnos";
import { confirmarAsistenciaDelContacto } from "../recordatorios/respuesta.service";
import { ACCIONES_DE_TURNOS_DE_CLINICA } from "../toolsDeTurnos";
import {
  capitalizar,
  contextoDeToolDelFlujo,
  cuando,
  depsDeLaReservaReales,
  FLUJO_DE_RESERVA,
  FLUJO_RESERVA,
  filaDeHorario,
  recortar,
  type FlujoDeReserva,
} from "./flujoDeReserva";

// ---------------------------------------------------------------------------
// La bienvenida y "Mis turnos" de una clínica (PR4 de
// docs/mensajes-con-opciones.md, §4.1 y §4.2).
//
// LA BIENVENIDA sale, sin flujo en curso, si el mensaje es un saludo (D2) y es
// el primero del contacto o vuelve después de `volverAMostrarTrasDias` (D3).
// Botones: "Agendar un turno" (la reserva del PR3), "Más información" (hasta
// el PR6, pregunta qué quiere saber y responde la IA) y "Hablar con alguien"
// (la derivación de siempre). Con un turno futuro, "Mis turnos" reemplaza a
// "Agendar un turno".
//
// "MIS TURNOS" usa las mismas acciones que las tools de turnos del agente
// (toolsDeTurnos.ts): el candado de identidad, el plazo minHoursToChangeBooking
// y quién firma la nota. Dentro del plazo no cambia nada y deriva.
//
// Ningún id se cree porque sí: el turno de cada botón se vuelve a buscar entre
// los del contacto (un id ajeno o inventado contesta "ya no está disponible").
// ---------------------------------------------------------------------------

export const FLUJO_BIENVENIDA = "bienvenida";
const id = (paso: string, valor?: string) => armarIdDeOpcion(FLUJO_BIENVENIDA, paso, valor);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIA_MS = 24 * 60 * 60 * 1000;

export const TEXTOS_DE_LA_BIENVENIDA = {
  informacion: "¿Qué querés saber? Escribime tu pregunta (horarios, precios, cómo llegar…).",
  sinTurnos: "No encontré turnos próximos a tu nombre. ¿Querés agendar uno?",
  sinIdentidad: "Escribime y te ayudo con tus turnos.",
  vieja: "Esa opción ya no está disponible.",
  unTurno: "Tu próximo turno:",
  elTurno: "Tu turno:",
  elegirTurno: "Tenés estos turnos. ¿Cuál querés ver?",
  confirmado: (cuandoEs: string) => `¡Gracias por confirmar! Te esperamos el ${cuandoEs}.`,
  preguntaCancelar: (prestacion: string, cuandoEs: string) =>
    `¿Confirmás que querés cancelar tu turno de ${prestacion} del ${cuandoEs}?`,
  cancelado: (prestacion: string, cuandoEs: string) =>
    `Listo, cancelé tu turno de ${prestacion} del ${cuandoEs}. Si querés otro día u horario, escribime.`,
  sigue: "Listo, tu turno sigue como estaba.",
} as const;

/** El aviso del atajo "menú", en el pie de la bienvenida: fijo en el código
 *  (el texto de la bienvenida lo puede cambiar cada clínica, el pie no). Tope
 *  de Meta para el pie: 60. */
export const AVISO_DEL_MENU = "Escribí «menú» para volver a ver estas opciones";

/** "menú" en modo derivado (decisión de Rocco del 2026-12-04): sin botones,
 *  porque agendar o mover turnos es lo que el modo derivado frena. */
export const MENSAJE_DEL_MENU_EN_MODO_DERIVADO =
  "Ya le pasamos tu pedido al equipo y una persona te va a escribir por acá. Mientras tanto, podés preguntarme horarios, precios o cómo llegar.";

/** "Hablar con alguien": la tarea con un aviso fijo (sin brief) y el texto
 *  de la derivación pedida según el horario de la sede (mensaje null). */
export const DERIVACION_PEDIDA: DerivacionDelFlujo = {
  regla: "pidio_hablar_con_alguien",
  motivo: "Pidió hablar con alguien del equipo con el botón del chat.",
  mensaje: null,
  aviso: {
    cuerpo: "Pidió hablar con alguien del equipo con el botón del chat. Ver la conversación.",
    urgente: false,
  },
};

// ---- D2: ¿es un saludo? ---------------------------------------------------

// Hasta 4 palabras, todas de esta lista (sin tildes, en minúscula, con las
// letras repetidas juntadas: "holaaa" = "hola"). Ante la duda, la IA.
const PALABRAS_DE_SALUDO: ReadonlySet<string> = new Set([
  "hola",
  "holi",
  "holis",
  "ola",
  "buenas",
  "buena",
  "buen",
  "buenos",
  "dia",
  "dias",
  "tarde",
  "tardes",
  "noche",
  "noches",
  "que",
  "tal",
  "como",
  "va",
  "info",
  "informacion",
  "una",
  "consulta",
  "saludos",
  "hey",
]);
const MAX_PALABRAS_DE_SALUDO = 4;

/** Las palabras de un mensaje, sin tildes, en minúscula y con las letras
 *  repetidas juntadas ("holaaa" = "hola"). */
function palabrasDe(texto: string): string[] {
  return texto
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/(\p{L})\1+/gu, "$1")
    .split(/[^\p{L}]+/u)
    .filter(Boolean);
}

export function esSaludo(texto: string): boolean {
  const palabras = palabrasDe(texto);
  return (
    palabras.length >= 1 &&
    palabras.length <= MAX_PALABRAS_DE_SALUDO &&
    palabras.every((p) => PALABRAS_DE_SALUDO.has(p))
  );
}

// ---- El atajo "menú" -------------------------------------------------------

// Solo si el mensaje ENTERO es una de estas palabras: "¿tienen menú?" o "el
// menú de tratamientos" son preguntas y van a la IA.
const PALABRAS_DE_MENU: ReadonlySet<string> = new Set(["menu", "inicio"]);

export function esPalabraDeMenu(texto: string): boolean {
  const palabras = palabrasDe(texto);
  return palabras.length === 1 && PALABRAS_DE_MENU.has(palabras[0]);
}

// ---- Lo que el flujo lee y escribe (inyectable para los tests) -------------

export interface TurnoDelContacto {
  id: string;
  startsAt: Date;
  serviceTypeId: string;
  prestacion: string;
  resourceId: string;
  profesional: string;
}

export interface DepsDeLaBienvenida {
  organizacion: (c: ContextoDelFlujo) => Promise<string>;
  /** La ráfaga de este turno (los entrantes desde el último saliente) y el
   *  último mensaje del contacto ANTES de ella, o null si es el primero (D3). */
  historial: (c: ContextoDelFlujo) => Promise<{ anterior: Date | null; rafaga: string[] }>;
  /** Sus próximos turnos; null = la identidad no alcanza para mostrarlos (el
   *  candado de get_contact_bookings). */
  turnosDelContacto: (c: ContextoDelFlujo) => Promise<TurnoDelContacto[] | null>;
  zona: (c: ContextoDelFlujo) => Promise<string>;
  /** "Confirmo": false si el turno no es de ese contacto, no está confirmado
   *  o ya pasó. */
  confirmar: (c: ContextoDelFlujo, bookingId: string) => Promise<boolean>;
  /** Las reglas de reschedule_booking y cancel_booking antes de tocar nada. */
  revisar: (
    c: ContextoDelFlujo,
    bookingId: string,
  ) => Promise<
    | { ok: true; turno: TurnoDelContacto }
    | { ok: false; motivo: "plazo"; horas: number }
    | { ok: false; motivo: "noVigente" }
  >;
  cancelar: (
    c: ContextoDelFlujo,
    bookingId: string,
  ) => Promise<
    | { ok: true }
    | { ok: false; motivo: "plazo"; horas: number }
    | { ok: false; motivo: "noVigente" | "sinAutor" }
  >;
  empezarReprogramacion: FlujoDeReserva["empezarReprogramacion"];
}

type TurnoDeLasAcciones = Parameters<typeof ACCIONES_DE_TURNOS_DE_CLINICA.reprogramarRevisado>[0];

function aTurnoDelContacto(t: TurnoDeLasAcciones): TurnoDelContacto {
  return {
    id: t.id,
    startsAt: t.startsAt,
    serviceTypeId: t.serviceTypeId,
    prestacion: t.serviceType.name,
    resourceId: t.resourceId,
    profesional: t.resource.name,
  };
}

const RAFAGA_MAX = 20;

export function crearDepsDeLaBienvenidaReales(reserva: FlujoDeReserva): DepsDeLaBienvenida {
  return {
    async organizacion(c) {
      const org = await prisma.organization.findFirst({
        where: { id: c.organizationId },
        select: { name: true },
      });
      return org?.name ?? "";
    },
    async historial(c) {
      // La ráfaga de este turno: los entrantes desde el último saliente.
      const recientes = await prisma.message.findMany({
        where: { organizationId: c.organizationId, conversation: { contactId: c.contactId } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: RAFAGA_MAX,
        select: { direction: true, createdAt: true, content: true },
      });
      let inicio: Date = c.ahora;
      const rafaga: string[] = [];
      for (const m of recientes) {
        if (m.direction !== "INBOUND") break;
        inicio = m.createdAt;
        rafaga.push(m.content);
      }
      const anterior = await prisma.message.findFirst({
        where: {
          organizationId: c.organizationId,
          direction: "INBOUND",
          senderType: "CONTACT",
          conversation: { contactId: c.contactId },
          createdAt: { lt: inicio },
        },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      });
      return { anterior: anterior?.createdAt ?? null, rafaga };
    },
    async turnosDelContacto(c) {
      const r = await ACCIONES_DE_TURNOS_DE_CLINICA.turnosFuturos(contextoDeToolDelFlujo(c));
      if (!r.ok) return null;
      return r.turnos.map((t) => ({
        id: t.id,
        startsAt: t.startsAt,
        serviceTypeId: t.serviceTypeId,
        prestacion: t.serviceType.name,
        resourceId: t.resource.id,
        profesional: t.resource.name,
      }));
    },
    zona: (c) => depsDeLaReservaReales.zona(c),
    confirmar: (c, bookingId) =>
      confirmarAsistenciaDelContacto(c.organizationId, c.contactId, bookingId),
    async revisar(c, bookingId) {
      const r = await ACCIONES_DE_TURNOS_DE_CLINICA.revisarTurno(
        bookingId,
        contextoDeToolDelFlujo(c),
      );
      if (r.ok) return { ok: true, turno: aTurnoDelContacto(r.turno) };
      if (r.motivo === "plazo") return { ok: false, motivo: "plazo", horas: r.horas };
      return { ok: false, motivo: "noVigente" };
    },
    async cancelar(c, bookingId) {
      const contexto = contextoDeToolDelFlujo(c);
      const r = await ACCIONES_DE_TURNOS_DE_CLINICA.revisarTurno(bookingId, contexto);
      if (!r.ok) {
        return r.motivo === "plazo"
          ? { ok: false, motivo: "plazo", horas: r.horas }
          : { ok: false, motivo: "noVigente" };
      }
      try {
        const hecho = await ACCIONES_DE_TURNOS_DE_CLINICA.cancelarRevisado(r.turno, contexto);
        return hecho ? { ok: true } : { ok: false, motivo: "sinAutor" };
      } catch (err) {
        // Se canceló entre la revisión y acá (otra persona).
        if (err instanceof AppError && err.statusCode === 409) {
          return { ok: false, motivo: "noVigente" };
        }
        throw err;
      }
    },
    empezarReprogramacion: (c, t) => reserva.empezarReprogramacion(c, t),
  };
}

// ---- El flujo -----------------------------------------------------------------

type Datos = EstadoDelFlujo["datos"];

export function crearFlujoDeBienvenida(
  deps: DepsDeLaBienvenida = crearDepsDeLaBienvenidaReales(FLUJO_DE_RESERVA),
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
        : { estado: estado === null ? null : { flujo: FLUJO_BIENVENIDA, paso, datos: estado } }),
    };
  }

  const botonDeAgendar = (c: ContextoDelFlujo): BotonDeRespuesta => ({
    id: armarIdDeOpcion(FLUJO_RESERVA, "empezar"),
    titulo: c.configuracion.bienvenida.titulos.agendar ?? "Agendar un turno",
  });

  async function bienvenida(c: ContextoDelFlujo): Promise<RespuestaDelFlujo | null> {
    const turnos = await deps.turnosDelContacto(c);
    const conTurnos = turnos !== null && turnos.length > 0;
    const { titulos } = c.configuracion.bienvenida;
    const botones: BotonDeRespuesta[] = [];
    for (const boton of c.configuracion.bienvenida.botones) {
      if (boton === "agendar") {
        botones.push(conTurnos ? { id: id("misturnos"), titulo: "Mis turnos" } : botonDeAgendar(c));
      } else if (boton === "informacion") {
        botones.push({ id: id("informacion"), titulo: titulos.informacion ?? "Más información" });
      } else if (boton === "humano") {
        botones.push({ id: id("humano"), titulo: titulos.humano ?? "Hablar con alguien" });
      }
      // "ver_autos" es de la automotora (PR10).
    }
    if (botones.length === 0) return null;
    const organizacion = await deps.organizacion(c);
    const nombre = c.configuracion.nombreDeLaAsistente;
    // D4: sin nombre, "Soy la asistente virtual de…".
    const texto = (
      nombre
        ? c.configuracion.bienvenida.texto
        : c.configuracion.bienvenida.texto.replace(
            "Soy {asistente}, la asistente virtual",
            "Soy la asistente virtual",
          )
    )
      .replaceAll("{asistente}", nombre ?? "la asistente virtual")
      .replaceAll("{organizacion}", organizacion);
    return {
      ...respuesta(texto, "bienvenida", undefined, { tipo: "botones", botones }),
      pie: AVISO_DEL_MENU,
    };
  }

  // ---- Mis turnos ----

  async function misTurnos(c: ContextoDelFlujo, previo = ""): Promise<RespuestaDelFlujo> {
    const turnos = await deps.turnosDelContacto(c);
    if (turnos === null)
      return respuesta(`${previo}${TEXTOS_DE_LA_BIENVENIDA.sinIdentidad}`, "fin", null);
    if (turnos.length === 0) {
      return respuesta(`${previo}${TEXTOS_DE_LA_BIENVENIDA.sinTurnos}`, "fin", null, {
        tipo: "botones",
        botones: [botonDeAgendar(c)],
      });
    }
    if (turnos.length === 1)
      return mostrarTurno(c, turnos[0], TEXTOS_DE_LA_BIENVENIDA.unTurno, previo);
    const zona = await deps.zona(c);
    return respuesta(
      `${previo}${TEXTOS_DE_LA_BIENVENIDA.elegirTurno}`,
      "misturnos",
      {},
      {
        tipo: "lista",
        textoDelBoton: "Ver turnos",
        secciones: [
          {
            filas: turnos.slice(0, 10).map((t) => ({
              id: id("turno", t.id),
              titulo: filaDeHorario(t.startsAt, zona),
              descripcion: recortar(`${t.prestacion} · ${t.profesional}`, 72),
            })),
          },
        ],
      },
    );
  }

  async function mostrarTurno(
    c: ContextoDelFlujo,
    t: TurnoDelContacto,
    titulo: string,
    previo = "",
  ): Promise<RespuestaDelFlujo> {
    const zona = await deps.zona(c);
    const lineas = [
      `${previo}${titulo}`,
      `• ${t.prestacion}`,
      `• ${capitalizar(cuando(t.startsAt, zona))}`,
      `• Con ${t.profesional}`,
    ];
    return respuesta(
      lineas.join("\n"),
      "turno",
      { bookingId: t.id },
      {
        tipo: "botones",
        botones: [
          { id: id("confirmo", t.id), titulo: "Confirmo" },
          { id: id("cambiar", t.id), titulo: "Cambiar horario" },
          { id: id("cancelar", t.id), titulo: "Cancelar" },
        ],
      },
    );
  }

  /** El turno del botón, entre los del contacto. null = ajeno, inventado o
   *  ya no vigente. */
  async function turnoDelBoton(
    c: ContextoDelFlujo,
    bookingId: string | null,
  ): Promise<TurnoDelContacto | null> {
    if (!bookingId || !UUID.test(bookingId)) return null;
    return (await deps.turnosDelContacto(c))?.find((t) => t.id === bookingId) ?? null;
  }

  const vieja = (c: ContextoDelFlujo) => misTurnos(c, `${TEXTOS_DE_LA_BIENVENIDA.vieja}\n\n`);

  // Fuera de plazo o sin quien firme: la misma derivación por código que
  // cuando la tool del agente lo rechaza (mismo texto, misma tarea, sin brief).
  function derivarPor(decidir: RespuestaDelFlujo["derivar"]): RespuestaDelFlujo {
    return { cuerpo: "", paso: "fin", estado: null, ...(decidir ? { derivar: decidir } : {}) };
  }
  const fueraDePlazo = () => derivarPor(derivacionPorCambioFueraDePlazo);

  async function preguntarCancelar(c: ContextoDelFlujo, bookingId: string | null) {
    if (!(await turnoDelBoton(c, bookingId))) return vieja(c);
    const r = await deps.revisar(c, bookingId ?? "");
    if (!r.ok) return r.motivo === "plazo" ? fueraDePlazo() : vieja(c);
    const zona = await deps.zona(c);
    return respuesta(
      TEXTOS_DE_LA_BIENVENIDA.preguntaCancelar(r.turno.prestacion, cuando(r.turno.startsAt, zona)),
      "cancelar",
      { bookingId: r.turno.id },
      {
        tipo: "botones",
        botones: [
          { id: id("cancelarsi", r.turno.id), titulo: "Sí, cancelar" },
          { id: id("cancelarno"), titulo: "No" },
        ],
      },
    );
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
    switch (opcion.paso) {
      case "informacion":
        return respuesta(TEXTOS_DE_LA_BIENVENIDA.informacion, "informacion", {});
      case "humano":
        return {
          cuerpo: "",
          paso: "humano",
          estado: null,
          derivar: () => DERIVACION_PEDIDA,
        };
      case "misturnos":
        return misTurnos(c);
      case "turno": {
        const t = await turnoDelBoton(c, opcion.valor);
        return t ? mostrarTurno(c, t, TEXTOS_DE_LA_BIENVENIDA.elTurno) : vieja(c);
      }
      case "confirmo": {
        const t = await turnoDelBoton(c, opcion.valor);
        if (!t || !(await deps.confirmar(c, t.id))) return vieja(c);
        const zona = await deps.zona(c);
        return respuesta(TEXTOS_DE_LA_BIENVENIDA.confirmado(cuando(t.startsAt, zona)), "fin", null);
      }
      case "cambiar": {
        if (!(await turnoDelBoton(c, opcion.valor))) return vieja(c);
        const r = await deps.revisar(c, opcion.valor ?? "");
        if (!r.ok) return r.motivo === "plazo" ? fueraDePlazo() : vieja(c);
        return deps.empezarReprogramacion(c, {
          bookingId: r.turno.id,
          serviceTypeId: r.turno.serviceTypeId,
          prestacion: r.turno.prestacion,
          resourceId: r.turno.resourceId,
        });
      }
      case "cancelar":
        return preguntarCancelar(c, opcion.valor);
      case "cancelarsi": {
        // Paso 2: solo con la pregunta de ESE turno a la vista. Si no, se
        // vuelve a preguntar (nunca se cancela por un botón viejo o armado).
        const vista =
          estado?.flujo === FLUJO_BIENVENIDA &&
          estado.paso === "cancelar" &&
          estado.datos.bookingId === opcion.valor;
        if (!vista) return preguntarCancelar(c, opcion.valor);
        const t = await turnoDelBoton(c, opcion.valor);
        if (!t) return vieja(c);
        const r = await deps.cancelar(c, t.id);
        if (!r.ok) {
          if (r.motivo === "plazo") return fueraDePlazo();
          if (r.motivo === "sinAutor") {
            return derivarPor(derivacionPorCambioSinAutor);
          }
          return vieja(c);
        }
        const zona = await deps.zona(c);
        return respuesta(
          TEXTOS_DE_LA_BIENVENIDA.cancelado(t.prestacion, cuando(t.startsAt, zona)),
          "fin",
          null,
        );
      }
      case "cancelarno":
        return respuesta(TEXTOS_DE_LA_BIENVENIDA.sigue, "fin", null);
      default:
        return null;
    }
  }

  // "Sí, cancelar" es el único paso que necesita el estado: todo lo demás
  // vuelve a validar el turno contra la base.
  const PASOS_DE_ENTRADA = new Set([
    "informacion",
    "humano",
    "misturnos",
    "turno",
    "confirmo",
    "cambiar",
    "cancelar",
    "cancelarno",
  ]);

  return {
    nombre: FLUJO_BIENVENIDA,
    esEntrada: (paso) => PASOS_DE_ENTRADA.has(paso),
    resolver,
    async opcionVieja(ctx) {
      if (!ctx.contexto) return null;
      // Un "Sí, cancelar" fuera de su mensaje: se vuelve a preguntar.
      if (ctx.id.paso === "cancelarsi") return preguntarCancelar(ctx.contexto, ctx.id.valor);
      return null;
    },
    aceptaTexto: () => false,
    resolverTexto: () => Promise.resolve(null),
    async entradaPorTexto({ texto, contexto }) {
      if (!contexto || !esSaludo(texto)) return null;
      const { anterior, rafaga } = await deps.historial(contexto);
      // Review #4 del PR4: "hola" y "quiero un turno mañana" seguidos son un
      // pedido concreto: si en la ráfaga hay algo que no es un saludo, la IA
      // (que lee la ráfaga entera) y no la bienvenida.
      if (rafaga.some((t) => !esSaludo(t))) return null;
      const dias = contexto.configuracion.bienvenida.volverAMostrarTrasDias;
      if (anterior && contexto.ahora.getTime() - anterior.getTime() < dias * DIA_MS) return null;
      return bienvenida(contexto);
    },
    // El atajo "menú": la bienvenida a pedido, sin esperar los días ni que sea
    // un saludo, y cortando el flujo en curso. En modo derivado, un texto fijo.
    async atajoPorTexto({ texto, modoDerivado, contexto }) {
      if (!contexto || !esPalabraDeMenu(texto)) return null;
      if (modoDerivado) {
        return respuesta(MENSAJE_DEL_MENU_EN_MODO_DERIVADO, "menu_derivada", null);
      }
      // Como en la bienvenida por saludo: con un pedido concreto en la misma
      // ráfaga, la IA (que la lee entera).
      const { rafaga } = await deps.historial(contexto);
      if (rafaga.some((t) => !esPalabraDeMenu(t) && !esSaludo(t))) return null;
      const menu = await bienvenida(contexto);
      return menu ? { ...menu, paso: "menu", estado: null } : null;
    },
    lineaParaLaIA(estado) {
      if (estado.paso === "informacion") {
        return "Contexto: la persona tocó «Más información» en el menú de bienvenida de este chat y ahora te escribe lo que quiere saber. Respondé con la información del negocio que tenés. No le ofrezcas reservar si no lo pide.";
      }
      return "Contexto: la persona estaba viendo su turno con los botones de este chat (Confirmo, Cambiar horario, Cancelar) y ahora te escribió. Atendé lo que te escribe como siempre, con tus herramientas. No le digas que confirmaste, cambiaste o cancelaste algo si no lo hiciste en este turno.";
    },
  };
}

export const FLUJO_DE_BIENVENIDA = crearFlujoDeBienvenida();
