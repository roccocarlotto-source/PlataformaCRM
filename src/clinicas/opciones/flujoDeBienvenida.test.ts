import assert from "node:assert/strict";
import { test } from "node:test";
import { OPCIONES_DE_CLINICA } from "../../services/opciones/configuracion";
import type { ContextoDelFlujo, RespuestaDelFlujo } from "../../services/opciones/enrutador";
import { nuevoEstadoDelFlujo, type EstadoDelFlujo } from "../../services/opciones/estado";
import { leerIdDeOpcion } from "../../services/opciones/idDeOpcion";
import { validarOpciones } from "../../utils/opcionesDeWhatsapp";
import {
  CUERPO_DE_LA_TAREA_FUERA_DE_PLAZO,
  mensajeDeCambioFueraDePlazo,
} from "../config/textosDelAgente";
import {
  AVISO_DEL_MENU,
  crearFlujoDeBienvenida,
  esPalabraDeMenu,
  esSaludo,
  MENSAJE_DEL_MENU_EN_MODO_DERIVADO,
  TEXTOS_DE_LA_BIENVENIDA,
  type DepsDeLaBienvenida,
  type TurnoDelContacto,
} from "./flujoDeBienvenida";

// ---------------------------------------------------------------------------
// PR4 de docs/mensajes-con-opciones.md: la bienvenida (§4.1) y "Mis turnos"
// (§4.2), con dobles. Cuándo sale, el texto, los botones, y Confirmo /
// Cambiar horario / Cancelar con el plazo.
// ---------------------------------------------------------------------------

const ZONA = "America/Montevideo";
const AHORA = new Date("2026-12-01T12:00:00.000Z"); // martes 9:00 en Montevideo
const DIA = 24 * 60 * 60 * 1000;
const CONTEXTO_DE_LA_REGLA = { nombreDeLaOrganizacion: "Clínica Ejemplo" } as Parameters<
  NonNullable<RespuestaDelFlujo["derivar"]>
>[0];

const TURNO_1: TurnoDelContacto = {
  id: "11111111-1111-4111-8111-111111111111",
  startsAt: new Date("2026-12-04T18:30:00.000Z"), // viernes 15:30
  serviceTypeId: "33333333-3333-4333-8333-333333333333",
  prestacion: "Consulta dermatológica",
  resourceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  profesional: "Dra. Lucía Ejemplo",
};
const TURNO_2: TurnoDelContacto = {
  ...TURNO_1,
  id: "22222222-2222-4222-8222-222222222222",
  startsAt: new Date("2026-12-10T13:00:00.000Z"),
  prestacion: "Control",
};

function contexto(config: Partial<ContextoDelFlujo["configuracion"]> = {}): ContextoDelFlujo {
  return {
    organizationId: "org",
    conversationId: "conv",
    contactId: "contacto",
    agentId: "agente",
    branchId: "sede",
    canal: "WHATSAPP",
    configuracion: { ...OPCIONES_DE_CLINICA, activo: true, ...config },
    ahora: AHORA,
  };
}

interface Registro {
  confirmados: string[];
  cancelados: string[];
  reprogramaciones: string[];
}

type Revision = Awaited<ReturnType<DepsDeLaBienvenida["revisar"]>>;

function doblar(
  opciones: {
    anterior?: Date | null;
    rafaga?: string[];
    turnos?: TurnoDelContacto[] | null;
    revision?: Revision;
    cancelar?: Awaited<ReturnType<DepsDeLaBienvenida["cancelar"]>>;
  } = {},
) {
  const registro: Registro = { confirmados: [], cancelados: [], reprogramaciones: [] };
  const turnos = opciones.turnos === undefined ? [] : opciones.turnos;
  const deps: DepsDeLaBienvenida = {
    organizacion: () => Promise.resolve("Clínica Ejemplo"),
    historial: () =>
      Promise.resolve({ anterior: opciones.anterior ?? null, rafaga: opciones.rafaga ?? [] }),
    turnosDelContacto: () => Promise.resolve(turnos),
    zona: () => Promise.resolve(ZONA),
    confirmar: (_c, id) => {
      const ok = (turnos ?? []).some((t) => t.id === id);
      if (ok) registro.confirmados.push(id);
      return Promise.resolve(ok);
    },
    revisar: (_c, id) => {
      if (opciones.revision) return Promise.resolve(opciones.revision);
      const turno = (turnos ?? []).find((t) => t.id === id);
      return Promise.resolve(turno ? { ok: true, turno } : { ok: false, motivo: "noVigente" });
    },
    cancelar: (_c, id) => {
      if (opciones.cancelar) return Promise.resolve(opciones.cancelar);
      registro.cancelados.push(id);
      return Promise.resolve({ ok: true });
    },
    empezarReprogramacion: (_c, t) => {
      registro.reprogramaciones.push(t.bookingId);
      return Promise.resolve({
        cuerpo: `Elegí el nuevo horario para tu turno de ${t.prestacion}:`,
        paso: "horario",
        estado: { flujo: "reserva", paso: "horario", datos: { reprogramar: t.bookingId } },
      });
    },
  };
  return { flujo: crearFlujoDeBienvenida(deps), registro };
}

function idsDe(r: RespuestaDelFlujo | null): string[] {
  const o = r?.opciones;
  if (!o) return [];
  return o.tipo === "botones"
    ? o.botones.map((b) => b.id)
    : o.secciones.flatMap((s) => s.filas.map((f) => f.id));
}

function titulosDe(r: RespuestaDelFlujo | null): string[] {
  const o = r?.opciones;
  if (!o) return [];
  return o.tipo === "botones"
    ? o.botones.map((b) => b.titulo)
    : o.secciones.flatMap((s) => s.filas.map((f) => f.titulo));
}

function estadoDe(r: RespuestaDelFlujo | null): EstadoDelFlujo | null {
  return r?.estado ? nuevoEstadoDelFlujo(r.estado, AHORA) : null;
}

function cumpleLosTopes(r: RespuestaDelFlujo | null) {
  if (!r?.opciones) return;
  assert.deepEqual(validarOpciones({ cuerpo: r.cuerpo, opciones: r.opciones }), []);
}

async function tocar(
  flujo: ReturnType<typeof doblar>["flujo"],
  id: string,
  estado: EstadoDelFlujo | null,
  c = contexto(),
) {
  const leido = leerIdDeOpcion(id);
  assert.ok(leido, `id inválido: ${id}`);
  const r =
    flujo.esEntrada(leido.paso) || estado
      ? await flujo.resolver({ id: leido, estado, contexto: c })
      : await flujo.opcionVieja({ id: leido, estado, contexto: c });
  cumpleLosTopes(r);
  return r;
}

async function saludar(flujo: ReturnType<typeof doblar>["flujo"], texto: string, c = contexto()) {
  assert.ok(flujo.entradaPorTexto);
  const r = await flujo.entradaPorTexto({ texto, contexto: c });
  cumpleLosTopes(r);
  return r;
}

// ---- D2: cuándo es un saludo -------------------------------------------------

test("D2: un saludo o un mensaje muy corto de saludo recibe la bienvenida", () => {
  for (const texto of [
    "hola",
    "Hola!",
    "HOLA",
    "holaaa",
    "Hola, buenas",
    "buenas tardes",
    "Buenos días",
    "buen dia",
    "hola qué tal",
    "info",
    "Información",
    "hola, una consulta",
    "Hola 👋",
  ]) {
    assert.equal(esSaludo(texto), true, texto);
  }
});

test("D2: un mensaje que pide algo concreto va a la IA (ante la duda, la IA)", () => {
  for (const texto of [
    "Quiero un turno para mañana a la tarde",
    "hola quiero un turno",
    "hola, cuánto sale la consulta?",
    "turno",
    "precio",
    "hola buenas tardes como estas todo bien",
    "",
    "👋",
    "gracias",
  ]) {
    assert.equal(esSaludo(texto), false, texto);
  }
});

// ---- §4.1: cuándo sale, el texto y los botones ------------------------------

test("primer mensaje con un saludo: la bienvenida con 'Agendar un turno', 'Más información' y 'Hablar con alguien'", async () => {
  const { flujo } = doblar();
  const r = await saludar(flujo, "Hola");
  assert.ok(r);
  assert.equal(r.paso, "bienvenida");
  assert.deepEqual(titulosDe(r), ["Agendar un turno", "Más información", "Hablar con alguien"]);
  assert.deepEqual(idsDe(r), [
    "op1.reserva.empezar",
    "op1.bienvenida.informacion",
    "op1.bienvenida.humano",
  ]);
  assert.equal(r.opciones?.tipo, "botones");
});

test("D4: con nombreDeLaAsistente se presenta con el nombre; sin él, 'Soy la asistente virtual de…'", async () => {
  const { flujo } = doblar();
  const sin = await saludar(flujo, "hola");
  assert.equal(
    sin?.cuerpo,
    "¡Hola! Soy la asistente virtual de Clínica Ejemplo. ¿En qué te puedo ayudar?",
  );
  const con = await saludar(flujo, "hola", contexto({ nombreDeLaAsistente: "Sofía" }));
  assert.equal(
    con?.cuerpo,
    "¡Hola! Soy Sofía, la asistente virtual de Clínica Ejemplo. ¿En qué te puedo ayudar?",
  );
});

test("D3: no se repite antes de 7 días; sí después, y el plazo se configura", async () => {
  const hace6 = doblar({ anterior: new Date(AHORA.getTime() - 6 * DIA) });
  assert.equal(await saludar(hace6.flujo, "hola"), null);
  const hace8 = doblar({ anterior: new Date(AHORA.getTime() - 8 * DIA) });
  assert.ok(await saludar(hace8.flujo, "hola"));
  const conTres = contexto({
    bienvenida: { ...OPCIONES_DE_CLINICA.bienvenida, volverAMostrarTrasDias: 3 },
  });
  const hace4 = doblar({ anterior: new Date(AHORA.getTime() - 4 * DIA) });
  assert.ok(await saludar(hace4.flujo, "hola", conTres));
});

test("un mensaje concreto no saca la bienvenida, aunque sea el primero", async () => {
  const { flujo } = doblar();
  assert.equal(await saludar(flujo, "quiero un turno para el viernes"), null);
});

// Review #4 del PR4: la ráfaga "hola" + un pedido concreto va a la IA.
test("un saludo con un pedido concreto en la misma ráfaga va a la IA, no a la bienvenida", async () => {
  const conPedido = doblar({ rafaga: ["hola", "quiero un turno mañana a la tarde"] });
  assert.equal(await saludar(conPedido.flujo, "hola"), null);
  const soloSaludos = doblar({ rafaga: ["hola", "buenas tardes"] });
  assert.ok(await saludar(soloSaludos.flujo, "hola"));
});

// ---- §4.2: el contacto con turno futuro -------------------------------------

test("con un turno futuro, 'Mis turnos' reemplaza a 'Agendar un turno' (siguen siendo 3 botones)", async () => {
  const { flujo } = doblar({ turnos: [TURNO_1] });
  const r = await saludar(flujo, "hola");
  assert.deepEqual(titulosDe(r), ["Mis turnos", "Más información", "Hablar con alguien"]);
  assert.equal(idsDe(r)[0], "op1.bienvenida.misturnos");
});

test("con la identidad incompleta (no se pueden mostrar sus turnos), la bienvenida de siempre", async () => {
  const { flujo } = doblar({ turnos: null });
  const r = await saludar(flujo, "hola");
  assert.equal(titulosDe(r)[0], "Agendar un turno");
});

test("Mis turnos con un turno: el turno y Confirmo / Cambiar horario / Cancelar", async () => {
  const { flujo } = doblar({ turnos: [TURNO_1] });
  const r = await tocar(flujo, "op1.bienvenida.misturnos", null);
  assert.equal(r?.paso, "turno");
  assert.match(r?.cuerpo ?? "", /Tu próximo turno/);
  assert.match(r?.cuerpo ?? "", /Consulta dermatológica/);
  assert.match(r?.cuerpo ?? "", /Viernes 4 de diciembre, 15:30/);
  assert.match(r?.cuerpo ?? "", /Dra\. Lucía Ejemplo/);
  assert.deepEqual(titulosDe(r), ["Confirmo", "Cambiar horario", "Cancelar"]);
  assert.deepEqual(idsDe(r), [
    `op1.bienvenida.confirmo.${TURNO_1.id}`,
    `op1.bienvenida.cambiar.${TURNO_1.id}`,
    `op1.bienvenida.cancelar.${TURNO_1.id}`,
  ]);
});

test("Mis turnos con dos turnos: primero una lista para elegir cuál", async () => {
  const { flujo } = doblar({ turnos: [TURNO_1, TURNO_2] });
  const r = await tocar(flujo, "op1.bienvenida.misturnos", null);
  assert.equal(r?.opciones?.tipo, "lista");
  assert.deepEqual(idsDe(r), [
    `op1.bienvenida.turno.${TURNO_1.id}`,
    `op1.bienvenida.turno.${TURNO_2.id}`,
  ]);
  const elegido = await tocar(flujo, idsDe(r)[1], estadoDe(r));
  assert.match(elegido?.cuerpo ?? "", /Control/);
  assert.deepEqual(titulosDe(elegido), ["Confirmo", "Cambiar horario", "Cancelar"]);
});

test("Confirmo: confirma la asistencia y cierra", async () => {
  const { flujo, registro } = doblar({ turnos: [TURNO_1] });
  const r = await tocar(flujo, `op1.bienvenida.confirmo.${TURNO_1.id}`, null);
  assert.deepEqual(registro.confirmados, [TURNO_1.id]);
  assert.match(
    r?.cuerpo ?? "",
    /¡Gracias por confirmar! Te esperamos el viernes 4 de diciembre, 15:30/,
  );
  assert.equal(r?.estado, null);
});

test("Cambiar horario fuera del plazo: entra a la reserva en el paso de horario, en modo reprogramar", async () => {
  const { flujo, registro } = doblar({ turnos: [TURNO_1] });
  const r = await tocar(flujo, `op1.bienvenida.cambiar.${TURNO_1.id}`, null);
  assert.deepEqual(registro.reprogramaciones, [TURNO_1.id]);
  assert.equal(r?.estado?.flujo, "reserva");
  assert.equal(r?.estado?.datos.reprogramar, TURNO_1.id);
});

// Review #1 del PR4: la misma derivación por código que cuando la tool lo
// rechaza (mismo texto, misma tarea, con aviso fijo: sin brief ni modelo).
test("Cambiar horario o Cancelar dentro del plazo: no cambia nada y deriva con el texto y la tarea de siempre", async () => {
  for (const paso of ["cambiar", "cancelar"]) {
    const { flujo, registro } = doblar({
      turnos: [TURNO_1],
      revision: { ok: false, motivo: "plazo", horas: 24 },
    });
    const r = await tocar(flujo, `op1.bienvenida.${paso}.${TURNO_1.id}`, null);
    const decision = r?.derivar?.(CONTEXTO_DE_LA_REGLA);
    assert.equal(decision?.regla, "cambio_de_turno_fuera_de_plazo", paso);
    assert.equal(decision?.mensaje, mensajeDeCambioFueraDePlazo("Clínica Ejemplo"), paso);
    assert.equal(decision?.aviso.cuerpo, CUERPO_DE_LA_TAREA_FUERA_DE_PLAZO, paso);
    assert.equal(r?.cuerpo, "");
    assert.equal(r?.estado, null);
    assert.equal(registro.reprogramaciones.length + registro.cancelados.length, 0);
  }
});

test("Cancelar en dos pasos: primero pregunta; 'Sí, cancelar' cancela; 'No' lo deja como estaba", async () => {
  const { flujo, registro } = doblar({ turnos: [TURNO_1] });
  const pregunta = await tocar(flujo, `op1.bienvenida.cancelar.${TURNO_1.id}`, null);
  assert.match(
    pregunta?.cuerpo ?? "",
    /¿Confirmás que querés cancelar tu turno de Consulta dermatológica del viernes 4 de diciembre, 15:30\?/,
  );
  assert.deepEqual(titulosDe(pregunta), ["Sí, cancelar", "No"]);
  assert.equal(registro.cancelados.length, 0, "el primer paso no cancela");

  const no = await tocar(flujo, idsDe(pregunta)[1], estadoDe(pregunta));
  assert.equal(no?.cuerpo, TEXTOS_DE_LA_BIENVENIDA.sigue);
  assert.equal(registro.cancelados.length, 0);

  const si = await tocar(flujo, idsDe(pregunta)[0], estadoDe(pregunta));
  assert.deepEqual(registro.cancelados, [TURNO_1.id]);
  assert.match(si?.cuerpo ?? "", /Listo, cancelé tu turno de Consulta dermatológica/);
  assert.equal(si?.estado, null);
});

test("'Sí, cancelar' sin haber pasado por la pregunta (botón viejo o armado) vuelve a preguntar, sin cancelar", async () => {
  const { flujo, registro } = doblar({ turnos: [TURNO_1, TURNO_2] });
  const sinEstado = await tocar(flujo, `op1.bienvenida.cancelarsi.${TURNO_1.id}`, null);
  assert.match(sinEstado?.cuerpo ?? "", /¿Confirmás que querés cancelar/);
  // Con la pregunta de OTRO turno a la vista, tampoco.
  const pregunta2 = await tocar(flujo, `op1.bienvenida.cancelar.${TURNO_2.id}`, null);
  const cruzado = await tocar(
    flujo,
    `op1.bienvenida.cancelarsi.${TURNO_1.id}`,
    estadoDe(pregunta2),
  );
  assert.match(
    cruzado?.cuerpo ?? "",
    /¿Confirmás que querés cancelar tu turno de Consulta dermatológica/,
  );
  assert.equal(registro.cancelados.length, 0);
});

test("un turno ajeno o inventado (id armado a mano) no se toca: 'ya no está disponible'", async () => {
  const ajeno = "99999999-9999-4999-8999-999999999999";
  for (const paso of ["confirmo", "cambiar", "cancelar", "turno"]) {
    const { flujo, registro } = doblar({ turnos: [TURNO_1] });
    const r = await tocar(flujo, `op1.bienvenida.${paso}.${ajeno}`, null);
    assert.match(r?.cuerpo ?? "", /ya no está disponible/, paso);
    assert.equal(
      registro.confirmados.length + registro.cancelados.length + registro.reprogramaciones.length,
      0,
      paso,
    );
  }
  const { flujo } = doblar({ turnos: [TURNO_1] });
  const raro = await tocar(flujo, "op1.bienvenida.confirmo.no-es-un-uuid", null);
  assert.match(raro?.cuerpo ?? "", /ya no está disponible/);
});

test("Más información: pregunta qué quiere saber y deja que la IA responda lo siguiente (con una línea de contexto)", async () => {
  const { flujo } = doblar();
  const r = await tocar(flujo, "op1.bienvenida.informacion", null);
  assert.equal(r?.cuerpo, TEXTOS_DE_LA_BIENVENIDA.informacion);
  const estado = estadoDe(r);
  assert.ok(estado);
  assert.equal(
    flujo.aceptaTexto(estado.paso, "¿hacen limpieza facial?"),
    false,
    "lo responde la IA",
  );
  assert.match(flujo.lineaParaLaIA?.(estado) ?? "", /Más información/);
});

test("Hablar con alguien: la derivación de siempre con aviso fijo (sin brief), y el texto según el horario", async () => {
  const { flujo } = doblar();
  const r = await tocar(flujo, "op1.bienvenida.humano", null);
  const decision = r?.derivar?.(CONTEXTO_DE_LA_REGLA);
  assert.ok(decision?.aviso, "con aviso fijo: sin brief");
  assert.equal(decision?.mensaje, null, "el texto lo pone la derivación según el horario");
  assert.equal(r?.cuerpo, "");
  assert.equal(r?.estado, null);
});

test("'Sí, cancelar' sin quien firme: la derivación por código de siempre", async () => {
  const { flujo } = doblar({ turnos: [TURNO_1], cancelar: { ok: false, motivo: "sinAutor" } });
  const pregunta = await tocar(flujo, `op1.bienvenida.cancelar.${TURNO_1.id}`, null);
  const r = await tocar(flujo, idsDe(pregunta)[0], estadoDe(pregunta));
  assert.equal(r?.derivar?.(CONTEXTO_DE_LA_REGLA).regla, "cambio_de_turno_sin_autor");
});

test("Mis turnos sin turnos (botón viejo): lo dice y ofrece agendar", async () => {
  const { flujo } = doblar({ turnos: [] });
  const r = await tocar(flujo, "op1.bienvenida.misturnos", null);
  assert.equal(r?.cuerpo, TEXTOS_DE_LA_BIENVENIDA.sinTurnos);
  assert.deepEqual(idsDe(r), ["op1.reserva.empezar"]);
});

// ---- El atajo "menú" (decisión de Rocco del 2026-12-04) ----------------------

async function pedirMenu(
  flujo: ReturnType<typeof doblar>["flujo"],
  texto: string,
  modoDerivado = false,
  c = contexto(),
) {
  assert.ok(flujo.atajoPorTexto);
  const r = await flujo.atajoPorTexto({ texto, modoDerivado, contexto: c });
  cumpleLosTopes(r);
  return r;
}

test("menú: solo el mensaje entero es la palabra (menú, menu o inicio), sin importar tildes, mayúsculas ni signos alrededor", () => {
  for (const texto of [
    "menú",
    "menu",
    "Menú",
    "MENU",
    "menú.",
    "*menú*",
    " inicio ",
    "Inicio!",
    "menúuu",
  ]) {
    assert.equal(esPalabraDeMenu(texto), true, texto);
  }
  for (const texto of [
    "¿tienen menú?",
    "menú de tratamientos",
    "el menú",
    "volver al inicio",
    "inicio del tratamiento",
    "hola",
    "",
    "menúes",
  ]) {
    assert.equal(esPalabraDeMenu(texto), false, texto);
  }
});

test("menú: muestra la bienvenida aunque no sea el primer mensaje ni hayan pasado los días, y borra el flujo en curso", async () => {
  const { flujo } = doblar({ anterior: new Date(AHORA.getTime() - DIA) });
  const r = await pedirMenu(flujo, "Menú");
  assert.ok(r);
  assert.equal(r.paso, "menu");
  assert.equal(r.estado, null, "corta el flujo en curso");
  assert.deepEqual(titulosDe(r), ["Agendar un turno", "Más información", "Hablar con alguien"]);
  assert.equal(r.pie, AVISO_DEL_MENU);
});

test("menú: con un turno futuro, 'Mis turnos' como en la bienvenida", async () => {
  const { flujo } = doblar({ turnos: [TURNO_1] });
  const r = await pedirMenu(flujo, "menu");
  assert.equal(titulosDe(r)[0], "Mis turnos");
});

test("menú: otro texto no lo toma el atajo", async () => {
  const { flujo } = doblar();
  assert.equal(await pedirMenu(flujo, "hola"), null);
  assert.equal(await pedirMenu(flujo, "¿tienen menú de tratamientos?"), null);
});

test("menú: con un pedido concreto en la misma ráfaga, la IA (lee la ráfaga entera)", async () => {
  const { flujo } = doblar({ rafaga: ["menú", "quiero un turno mañana"] });
  assert.equal(await pedirMenu(flujo, "menú"), null);
  const conSaludo = doblar({ rafaga: ["hola", "menú"] }).flujo;
  assert.equal((await pedirMenu(conSaludo, "menú"))?.paso, "menu");
});

test("menú en modo derivado: un texto fijo, sin botones ni flujo", async () => {
  const { flujo } = doblar({ turnos: [TURNO_1] });
  const r = await pedirMenu(flujo, "menú", true);
  assert.ok(r);
  assert.equal(r.paso, "menu_derivada");
  assert.equal(r.cuerpo, MENSAJE_DEL_MENU_EN_MODO_DERIVADO);
  assert.equal(r.opciones, undefined);
  assert.equal(r.estado, null);
  assert.equal(await pedirMenu(flujo, "hola", true), null);
});

test("la bienvenida por saludo lleva el aviso del menú en el pie, dentro del tope de Meta", async () => {
  const { flujo } = doblar();
  const r = await saludar(flujo, "Hola");
  assert.equal(r?.pie, AVISO_DEL_MENU);
  assert.ok(AVISO_DEL_MENU.length <= 60);
});
