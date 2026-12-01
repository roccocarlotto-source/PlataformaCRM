import assert from "node:assert/strict";
import { test } from "node:test";
import { OPCIONES_DE_CLINICA } from "../../services/opciones/configuracion";
import type { ContextoDelFlujo, RespuestaDelFlujo } from "../../services/opciones/enrutador";
import { nuevoEstadoDelFlujo, type EstadoDelFlujo } from "../../services/opciones/estado";
import { leerIdDeOpcion } from "../../services/opciones/idDeOpcion";
import { AppError } from "../../utils/AppError";
import { validarOpciones } from "../../utils/opcionesDeWhatsapp";
import {
  crearFlujoDeReserva,
  esNombreValido,
  TEXTOS_DE_LA_RESERVA,
  type DepsDeLaReserva,
  type Prestacion,
} from "./flujoDeReserva";

// ---------------------------------------------------------------------------
// PR3 de docs/mensajes-con-opciones.md: la reserva por opciones, con dobles.
// Los ids, los topes de Meta, el paginado, el apellido, el horario que se
// ocupa y la cantidad de mensajes.
// ---------------------------------------------------------------------------

const ZONA = "America/Montevideo";
const AHORA = new Date("2026-12-01T12:00:00.000Z"); // martes 9:00 en Montevideo
const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";
const LUCIA = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "Dra. Lucía Ejemplo" };
const JUAN = { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", name: "Dr. Juan Ejemplo" };

const CONTEXTO: ContextoDelFlujo = {
  organizationId: "org",
  conversationId: "conv",
  contactId: "contacto",
  agentId: "agente",
  branchId: "sede",
  canal: "WHATSAPP",
  configuracion: { ...OPCIONES_DE_CLINICA, activo: true },
  ahora: AHORA,
};

// Horarios de 30 min desde las 9 (Montevideo, UTC-3) del día siguiente.
function horarios(cuantos: number, profesional = LUCIA) {
  return Array.from({ length: cuantos }, (_, i) => ({
    inicio: new Date(Date.UTC(2026, 11, 2, 12, 0) + i * 30 * 60 * 1000),
    profesional,
  }));
}

interface Registro {
  nombres: { firstName: string; lastName: string }[];
  turnos: { serviceTypeId: string; startsAt: Date; resourceId: string | null }[];
  reprogramados: { bookingId: string; startsAt: Date }[];
}

function doblar(
  opciones: {
    prestaciones?: Prestacion[];
    libres?: ReturnType<typeof horarios>;
    contacto?: { firstName: string; lastName: string | null; nameSetByChannel: boolean } | null;
    previa?: Awaited<ReturnType<DepsDeLaReserva["antesDeReservar"]>>;
    crearFalla?: unknown;
    ultimoTurno?: { startsAt: Date } | null;
    reprogramarFalla?: unknown;
    reprogramarNo?: "plazo" | "sinAutor" | "noVigente";
  } = {},
) {
  const registro: Registro = { nombres: [], turnos: [], reprogramados: [] };
  // Como el real: lo que falta sale del contacto (nombre provisorio o sin
  // apellido), salvo que el test fije otra cosa.
  const contactoActual = () =>
    opciones.contacto === undefined
      ? { firstName: "Ana", lastName: "Pérez", nameSetByChannel: false }
      : opciones.contacto;
  const previaPorDefecto = (): Awaited<ReturnType<DepsDeLaReserva["antesDeReservar"]>> => {
    const c = contactoActual();
    if (!c) return { ok: false, rechazo: { codigo: "SIN_CONTACTO" } };
    if (c.firstName === "Contacto" && c.lastName === "de WhatsApp") {
      return {
        ok: false,
        rechazo: { codigo: "FALTA_IDENTIDAD", faltan: ["el nombre y el apellido"] },
      };
    }
    if (!c.lastName) {
      return { ok: false, rechazo: { codigo: "FALTA_IDENTIDAD", faltan: ["el apellido"] } };
    }
    return { ok: true, futuras: [] };
  };
  let libres = opciones.libres ?? horarios(12);
  const deps: DepsDeLaReserva = {
    prestaciones: () =>
      Promise.resolve(
        opciones.prestaciones ?? [
          { id: P1, name: "Consulta dermatológica", durationMin: 30, profesionales: [LUCIA] },
          { id: P2, name: "Control", durationMin: 30, profesionales: [LUCIA] },
        ],
      ),
    disponibilidad: (_c, q) =>
      Promise.resolve(
        libres.filter(
          (h) =>
            h.inicio >= q.desde &&
            h.inicio < q.hasta &&
            (q.resourceId === null || h.profesional.id === q.resourceId),
        ),
      ),
    zona: () => Promise.resolve(ZONA),
    contacto: () => Promise.resolve(contactoActual()),
    antesDeReservar: () => Promise.resolve(opciones.previa ?? previaPorDefecto()),
    ultimoTurnoCreado: () => Promise.resolve(opciones.ultimoTurno ?? null),
    reprogramar: (_c, r) => {
      if (opciones.reprogramarFalla) return Promise.reject(opciones.reprogramarFalla);
      if (opciones.reprogramarNo) {
        return Promise.resolve({ ok: false as const, motivo: opciones.reprogramarNo });
      }
      registro.reprogramados.push(r);
      return Promise.resolve({ ok: true as const, startsAt: r.startsAt, resourceId: LUCIA.id });
    },
    guardarNombre: (_c, n) => {
      registro.nombres.push(n);
      return Promise.resolve();
    },
    crearTurno: (_c, t) => {
      if (opciones.crearFalla) return Promise.reject(opciones.crearFalla);
      registro.turnos.push(t);
      return Promise.resolve({ startsAt: t.startsAt, resourceId: t.resourceId ?? LUCIA.id });
    },
  };
  return {
    flujo: crearFlujoDeReserva(deps),
    deps,
    registro,
    ocupar: (inicio: Date) => {
      libres = libres.filter((h) => h.inicio.getTime() !== inicio.getTime());
    },
  };
}

function depsDe(d: ReturnType<typeof doblar>): DepsDeLaReserva {
  return d.deps;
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
) {
  const leido = leerIdDeOpcion(id);
  assert.ok(leido, `id inválido: ${id}`);
  const r = await flujo.resolver({ id: leido, estado, contexto: CONTEXTO });
  cumpleLosTopes(r);
  return r;
}

// ---- El apellido -----------------------------------------------------------

test("el apellido acepta tildes, ñ, guiones y apóstrofos (Muñoz, Pérez-García, O'Neill, D'Alessandro)", () => {
  for (const apellido of [
    "Muñoz",
    "Pérez-García",
    "O'Neill",
    "D'Alessandro",
    "D’Alessandro",
    "Müller",
    "de la Fuente",
  ]) {
    assert.equal(esNombreValido(apellido, { min: 1, max: 3 }), true, apellido);
  }
  for (const texto of ["123", "Ana2", "uno dos tres cuatro", "😀", "-Pérez", "O''Neill", ""]) {
    assert.equal(esNombreValido(texto, { min: 1, max: 3 }), false, texto);
  }
  assert.equal(esNombreValido("Ana Muñoz", { min: 2, max: 4 }), true);
  assert.equal(esNombreValido("Ana", { min: 2, max: 4 }), false);
});

// ---- Prestaciones, profesionales y horarios --------------------------------

test("empezar: la lista de prestaciones; con una sola prestación, directo a los horarios", async () => {
  const { flujo } = doblar();
  const r = await tocar(flujo, "op1.reserva.empezar", null);
  assert.equal(r?.cuerpo, TEXTOS_DE_LA_RESERVA.prestaciones);
  assert.deepEqual(idsDe(r), [`op1.reserva.prestacion.${P1}`, `op1.reserva.prestacion.${P2}`]);

  const una = doblar({
    prestaciones: [{ id: P1, name: "Consulta", durationMin: 30, profesionales: [LUCIA] }],
  });
  const directo = await tocar(una.flujo, "op1.reserva.empezar", null);
  assert.equal(directo?.paso, "horario");
});

test("más de 9 prestaciones: 9 y 'Ver más', que pagina", async () => {
  const muchas = Array.from({ length: 12 }, (_, i) => ({
    id: `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`,
    name: `Prestación ${String(i + 1)}`,
    durationMin: 30,
    profesionales: [LUCIA],
  }));
  const { flujo } = doblar({ prestaciones: muchas });
  const p1 = await tocar(flujo, "op1.reserva.empezar", null);
  assert.equal(titulosDe(p1).length, 10);
  assert.equal(titulosDe(p1).at(-1), "Ver más");
  assert.equal(idsDe(p1).at(-1), "op1.reserva.prestaciones.p2");
  const p2 = await tocar(flujo, "op1.reserva.prestaciones.p2", null);
  assert.equal(titulosDe(p2).length, 3);
});

test("un nombre de prestación largo se corta en 24 y el completo va en la descripción", async () => {
  const largo = "Limpieza facial profunda con extracción";
  const { flujo } = doblar({
    prestaciones: [
      { id: P1, name: largo, durationMin: 60, profesionales: [LUCIA] },
      { id: P2, name: "Control", durationMin: 30, profesionales: [LUCIA] },
    ],
  });
  const r = await tocar(flujo, "op1.reserva.empezar", null);
  const fila = r?.opciones?.tipo === "lista" ? r.opciones.secciones[0].filas[0] : null;
  assert.ok(fila && fila.titulo.length <= 24 && fila.titulo.endsWith("…"));
  assert.match(fila?.descripcion ?? "", /Limpieza facial profunda con extracción/);
});

test("D7: con más de un profesional, se elige, con 'Cualquier profesional' primero", async () => {
  const { flujo } = doblar({
    prestaciones: [
      { id: P1, name: "Consulta", durationMin: 30, profesionales: [LUCIA, JUAN] },
      { id: P2, name: "Control", durationMin: 30, profesionales: [LUCIA] },
    ],
  });
  const r = await tocar(flujo, `op1.reserva.prestacion.${P1}`, null);
  assert.equal(r?.paso, "profesional");
  assert.deepEqual(titulosDe(r), ["Cualquier profesional", LUCIA.name, JUAN.name]);
});

test("horarios: los 9 más cercanos y 'Otro día'; 'Otro día' lista los días con lugar", async () => {
  const { flujo } = doblar();
  const r = await tocar(flujo, `op1.reserva.prestacion.${P1}`, null);
  assert.equal(r?.paso, "horario");
  assert.equal(titulosDe(r).length, 10);
  assert.equal(titulosDe(r)[0], "Mié 2/12 · 09:00");
  assert.equal(titulosDe(r).at(-1), "Otro día");
  const dias = await tocar(flujo, "op1.reserva.otrodia", estadoDe(r));
  assert.equal(dias?.paso, "dia");
  assert.deepEqual(idsDe(dias), ["op1.reserva.dia.20261202"]);
  const delDia = await tocar(flujo, "op1.reserva.dia.20261202", estadoDe(dias));
  assert.equal(titulosDe(delDia).at(-1), "Más horarios", "12 libres: 9 y 'Más horarios'");
});

// ---- Horario, nombre, resumen y confirmación -------------------------------

test("4 mensajes en el caso habitual: prestaciones → horarios → resumen → confirmación", async () => {
  const { flujo, registro } = doblar();
  const r1 = await tocar(flujo, "op1.reserva.empezar", null);
  const r2 = await tocar(flujo, idsDe(r1)[0], estadoDe(r1));
  const r3 = await tocar(flujo, idsDe(r2)[0], estadoDe(r2));
  assert.equal(r3?.paso, "confirmar");
  assert.deepEqual(titulosDe(r3), ["Confirmar", "Cambiar"]);
  assert.match(r3?.cuerpo ?? "", /Nombre: Ana Pérez/);
  assert.match(r3?.cuerpo ?? "", /miércoles 2 de diciembre, 09:00/);
  const r4 = await tocar(flujo, "op1.reserva.confirmar", estadoDe(r3));
  assert.equal(r4?.estado, null, "el flujo termina");
  assert.match(r4?.cuerpo ?? "", /¡Listo, Ana Pérez! Tu turno quedó reservado/);
  assert.equal(registro.turnos.length, 1);
  assert.equal(registro.turnos[0].serviceTypeId, P1);
  // Review #9: el recorrido exacto, un mensaje por toque y sin pasos de más.
  assert.deepEqual(
    [r1, r2, r3, r4].map((r) => r?.paso),
    ["prestacion", "horario", "confirmar", "fin"],
  );
  assert.deepEqual(
    [r1, r2, r3].map((r) => r?.opciones?.tipo),
    ["lista", "lista", "botones"],
  );
  assert.equal(r4?.opciones, undefined, "la confirmación es texto: no pide otro toque");
});

test("sin apellido pide solo el apellido y lo guarda sin pisar el nombre; sin nombre (provisorio) pide los dos", async () => {
  const sinApellido = doblar({
    contacto: { firstName: "Martina", lastName: "", nameSetByChannel: true },
  });
  const horario = await tocar(sinApellido.flujo, `op1.reserva.prestacion.${P1}`, null);
  const pide = await tocar(sinApellido.flujo, idsDe(horario)[0], estadoDe(horario));
  assert.equal(pide?.paso, "apellido");
  assert.equal(pide?.cuerpo, TEXTOS_DE_LA_RESERVA.pedirApellido);
  const estado = estadoDe(pide);
  assert.ok(estado);
  assert.equal(sinApellido.flujo.aceptaTexto("apellido", "Muñoz"), true);
  const resumen = await sinApellido.flujo.resolverTexto({
    texto: "Muñoz",
    estado,
    contexto: CONTEXTO,
  });
  assert.deepEqual(sinApellido.registro.nombres, [{ firstName: "Martina", lastName: "Muñoz" }]);
  assert.equal(resumen?.paso, "confirmar");

  const provisorio = doblar({
    contacto: { firstName: "Contacto", lastName: "de WhatsApp", nameSetByChannel: true },
  });
  const h = await tocar(provisorio.flujo, `op1.reserva.prestacion.${P1}`, null);
  const pideLosDos = await tocar(provisorio.flujo, idsDe(h)[0], estadoDe(h));
  assert.equal(pideLosDos?.paso, "nombre");
});

test("§7.2: el horario se ocupó al elegirlo, o al confirmar (409): 'se acaba de ocupar' y la lista nueva", async () => {
  const d = doblar();
  const h = await tocar(d.flujo, `op1.reserva.prestacion.${P1}`, null);
  const primero = horarios(1)[0].inicio;
  d.ocupar(primero);
  const alElegir = await tocar(d.flujo, idsDe(h)[0], estadoDe(h));
  assert.equal(alElegir?.paso, "horario");
  assert.match(alElegir?.cuerpo ?? "", /se acaba de ocupar/);

  const conflicto = doblar({ crearFalla: new AppError("Ese horario ya está reservado", 409) });
  const h2 = await tocar(conflicto.flujo, `op1.reserva.prestacion.${P1}`, null);
  const resumen = await tocar(conflicto.flujo, idsDe(h2)[0], estadoDe(h2));
  const alConfirmar = await tocar(conflicto.flujo, "op1.reserva.confirmar", estadoDe(resumen));
  assert.equal(alConfirmar?.paso, "horario");
  assert.match(alConfirmar?.cuerpo ?? "", /se acaba de ocupar/);
  assert.equal(conflicto.registro.turnos.length, 0);
});

test("el tope de turnos cierra al elegir el horario (antes del resumen); el turno repetido, al confirmar", async () => {
  const tope = doblar({ previa: { ok: false, rechazo: { codigo: "TOPE" } } });
  const h = await tocar(tope.flujo, `op1.reserva.prestacion.${P1}`, null);
  const fin = await tocar(tope.flujo, idsDe(h)[0], estadoDe(h));
  assert.equal(fin?.cuerpo, TEXTOS_DE_LA_RESERVA.tope);
  assert.equal(fin?.estado, null);
  assert.equal(tope.registro.turnos.length, 0);

  const repetido = doblar({
    previa: {
      ok: true,
      futuras: [{ id: "t1", serviceTypeId: P1, startsAt: new Date("2026-12-05T13:00:00Z") }],
    },
  });
  const h2 = await tocar(repetido.flujo, `op1.reserva.prestacion.${P1}`, null);
  const r2 = await tocar(repetido.flujo, idsDe(h2)[0], estadoDe(h2));
  const fin2 = await tocar(repetido.flujo, "op1.reserva.confirmar", estadoDe(r2));
  assert.match(fin2?.cuerpo ?? "", /Ya tenés un turno de Consulta dermatológica/);
  assert.equal(repetido.registro.turnos.length, 0);
});

test("Cambiar vuelve a los horarios de la misma prestación, con 'Otra prestación'", async () => {
  const { flujo } = doblar();
  const h = await tocar(flujo, `op1.reserva.prestacion.${P1}`, null);
  const r = await tocar(flujo, idsDe(h)[0], estadoDe(h));
  const cambiar = await tocar(flujo, "op1.reserva.cambiar", estadoDe(r));
  assert.equal(cambiar?.paso, "horario");
  assert.deepEqual(titulosDe(cambiar).slice(-2), ["Otro día", "Otra prestación"]);
});

// Review #5: aunque el turno recién creado sea el que llegó al tope (TOPE en
// antesDeReservar), Confirmar otra vez contesta "ya quedó reservado" con el
// último turno CREADO.
test("§7.3: Confirmar otra vez con el flujo cerrado contesta que ya quedó reservado (también en el tope), sin crear otro", async () => {
  const d = doblar({
    previa: { ok: false, rechazo: { codigo: "TOPE" } },
    ultimoTurno: { startsAt: new Date("2026-12-02T12:00:00Z") },
  });
  const leido = leerIdDeOpcion("op1.reserva.confirmar");
  assert.ok(leido);
  const r = await d.flujo.opcionVieja({ id: leido, estado: null, contexto: CONTEXTO });
  assert.match(r?.cuerpo ?? "", /Tu turno ya quedó reservado/);
  assert.match(r?.cuerpo ?? "", /Miércoles 2 de diciembre, 09:00/);
  assert.equal(d.registro.turnos.length, 0);
});

// ---- Review del #671 ---------------------------------------------------------

// #1: por WhatsApp sin teléfono (solo BSUID) falta "un teléfono o un email".
// Antes se pedía el apellido una y otra vez.
test("#1: si falta un dato que no es el nombre (teléfono o email), el flujo cierra y sigue la IA: sin bucle", async () => {
  for (const faltan of [["un teléfono o un email"], ["el apellido", "un teléfono o un email"]]) {
    const d = doblar({ previa: { ok: false, rechazo: { codigo: "FALTA_IDENTIDAD", faltan } } });
    const h = await tocar(d.flujo, `op1.reserva.prestacion.${P1}`, null);
    const r = await tocar(d.flujo, idsDe(h)[0], estadoDe(h));
    assert.equal(r?.cuerpo, TEXTOS_DE_LA_RESERVA.sinMedioDeContacto, faltan.join(", "));
    assert.equal(r?.estado, null, "el flujo termina");
    assert.equal(d.registro.turnos.length, 0);
  }
});

// #2: una página fuera de rango (id viejo o armado) no deja una lista vacía.
test("#2: 'Ver más' con una página fuera de rango (p0, p99) muestra una lista válida, nunca vacía", async () => {
  const muchas = Array.from({ length: 12 }, (_, i) => ({
    id: `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`,
    name: `Prestación ${String(i + 1)}`,
    durationMin: 30,
    profesionales: [LUCIA, JUAN],
  }));
  const { flujo } = doblar({ prestaciones: muchas });
  for (const pagina of ["p0", "p99"]) {
    const r = await tocar(flujo, `op1.reserva.prestaciones.${pagina}`, null);
    assert.ok(titulosDe(r).length > 0, pagina);
  }
  const prof = await tocar(flujo, `op1.reserva.prestacion.${muchas[0].id}`, null);
  const p99 = await tocar(flujo, "op1.reserva.profesionales.p99", estadoDe(prof));
  assert.ok(titulosDe(p99).length > 0);
});

// #3: un profesional armado a mano (que no atiende esa prestación).
test("#3: un horario con un profesional que no atiende esa prestación contesta 'ya no está disponible', sin romper ni reservar", async () => {
  const { flujo, registro } = doblar();
  const h = await tocar(flujo, `op1.reserva.prestacion.${P1}`, null);
  const ajeno = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const id = idsDe(h)[0].replace(".cualquiera.", `.${ajeno}.`);
  const r = await tocar(flujo, id, estadoDe(h));
  assert.equal(r?.paso, "horario");
  assert.match(r?.cuerpo ?? "", /ya no está disponible/);
  assert.equal(registro.turnos.length, 0);
});

// #4: respuestas comunes en el paso del apellido (Rocco, 2026-11-28).
test("#4: 'gracias', 'dale', 'ok', 'sí', 'no', 'listo', 'perfecto', 'bueno', 'hola', 'chau' no cuentan como apellido (con y sin tildes y mayúsculas)", () => {
  for (const texto of [
    "gracias",
    "Gracias",
    "GRACIAS",
    "dale",
    "Dale",
    "ok",
    "OK",
    "Ok",
    "sí",
    "Sí",
    "SÍ",
    "si",
    "SI",
    "no",
    "No",
    "listo",
    "Listo",
    "perfecto",
    "Perfecto",
    "bueno",
    "Bueno",
    "hola",
    "Hola",
    "chau",
    "Chau",
    "ok gracias",
    "Hola buenas",
  ]) {
    assert.equal(esNombreValido(texto, { min: 1, max: 3 }), false, texto);
  }
  // Un apellido de verdad que incluye una de esas palabras, sí.
  assert.equal(esNombreValido("Pérez Bueno", { min: 1, max: 3 }), true);
  const { flujo } = doblar();
  assert.equal(flujo.aceptaTexto("apellido", "Gracias"), false);
  assert.equal(flujo.aceptaTexto("apellido", "Muñoz"), true);
});

// #6: un horario viejo de otra prestación se aplica a SU prestación.
test("#6: un horario viejo de la prestación A, tocado eligiendo la B, arma el resumen de A", async () => {
  const { flujo } = doblar();
  const deA = await tocar(flujo, `op1.reserva.prestacion.${P1}`, null);
  const deB = await tocar(flujo, `op1.reserva.prestacion.${P2}`, null);
  const r = await tocar(flujo, idsDe(deA)[0], estadoDe(deB));
  assert.equal(r?.paso, "confirmar");
  assert.match(r?.cuerpo ?? "", /Prestación: Consulta dermatológica/);
});

// #7: después de "Otro día", un Confirmar viejo no reserva el horario anterior.
test("#7: resumen → 'Otro día' → un Confirmar viejo no reserva: 'ya no está disponible'", async () => {
  const { flujo, registro } = doblar();
  const h = await tocar(flujo, `op1.reserva.prestacion.${P1}`, null);
  const resumen = await tocar(flujo, idsDe(h)[0], estadoDe(h));
  const dias = await tocar(flujo, "op1.reserva.otrodia", estadoDe(resumen));
  assert.equal(estadoDe(dias)?.datos.inicio, undefined, "el horario elegido dejó de valer");
  const leido = leerIdDeOpcion("op1.reserva.confirmar");
  assert.ok(leido);
  const viejo = await flujo.opcionVieja({ id: leido, estado: estadoDe(dias), contexto: CONTEXTO });
  assert.match(viejo?.cuerpo ?? "", /ya no está disponible/);
  assert.equal(registro.turnos.length, 0);
});

// Ids armados a mano: un instante fuera de la grilla o ya pasado.
test("un instante inventado (fuera de la grilla, o ya pasado) no reserva: vuelve a la lista", async () => {
  const { flujo, registro } = doblar();
  const h = await tocar(flujo, `op1.reserva.prestacion.${P1}`, null);
  const base = idsDe(h)[0];
  for (const instante of ["20261202T120700Z", "20200101T120000Z"]) {
    const id = base.replace(/\.\d{8}T\d{6}Z\./, `.${instante}.`);
    const r = await tocar(flujo, id, estadoDe(h));
    assert.equal(r?.paso, "horario", instante);
    assert.match(r?.cuerpo ?? "", /se acaba de ocupar/, instante);
  }
  assert.equal(registro.turnos.length, 0);
});

test("si armar el mensaje de confirmación falla después de reservar, sale igual y el flujo termina", async () => {
  let llamadas = 0;
  const d = doblar();
  const h = await tocar(d.flujo, `op1.reserva.prestacion.${P1}`, null);
  const resumen = await tocar(d.flujo, idsDe(h)[0], estadoDe(h));
  const conFalla = crearFlujoDeReserva({
    ...depsDe(d),
    contacto: () => {
      llamadas += 1;
      return Promise.reject(new Error("la base no responde"));
    },
  });
  const leido = leerIdDeOpcion("op1.reserva.confirmar");
  assert.ok(leido);
  const r = await conFalla.resolver({ id: leido, estado: estadoDe(resumen), contexto: CONTEXTO });
  assert.equal(r?.estado, null);
  assert.match(r?.cuerpo ?? "", /Tu turno quedó reservado/);
  assert.equal(llamadas, 1);
});

test("un id de prestación que no es de la sede vuelve a la lista con 'ya no está disponible'", async () => {
  const { flujo } = doblar();
  const r = await tocar(flujo, "op1.reserva.prestacion.99999999-9999-4999-8999-999999999999", null);
  assert.equal(r?.paso, "prestacion");
  assert.match(r?.cuerpo ?? "", /ya no está disponible/);
});

test("la línea para la IA nombra el paso y la prestación", () => {
  const { flujo } = doblar();
  const linea = flujo.lineaParaLaIA?.(
    nuevoEstadoDelFlujo(
      { flujo: "reserva", paso: "horario", datos: { prestacion: "Consulta dermatológica" } },
      AHORA,
    ),
  );
  assert.match(linea ?? "", /eligiendo un horario de Consulta dermatológica/);
  assert.match(linea ?? "", /No le digas que el turno quedó reservado si no lo reservaste/);
});

// ---- PR4: "Cambiar horario" desde "Mis turnos" ------------------------------

const TURNO_A_CAMBIAR = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

test("cambiar horario: los horarios de la prestación del turno, sin 'Otra prestación'; al confirmar reprograma ESE turno y no crea otro", async () => {
  // Al tope (TOPE): reprogramar no lo mira, el turno ya existe.
  const d = doblar({ previa: { ok: false, rechazo: { codigo: "TOPE" } } });
  const h = await d.flujo.empezarReprogramacion(CONTEXTO, {
    bookingId: TURNO_A_CAMBIAR,
    serviceTypeId: P1,
    prestacion: "Consulta dermatológica",
    resourceId: LUCIA.id,
  });
  assert.equal(h.paso, "horario");
  assert.match(h.cuerpo, /Elegí el nuevo horario para tu turno de Consulta dermatológica/);
  assert.equal(estadoDe(h)?.datos.reprogramar, TURNO_A_CAMBIAR);
  const resumen = await tocar(d.flujo, idsDe(h)[0], estadoDe(h));
  assert.equal(resumen?.paso, "confirmar");
  assert.match(resumen?.cuerpo ?? "", /Revisá el cambio de tu turno/);
  // "Cambiar" en el resumen: sigue siendo el mismo turno y sin otra prestación.
  const cambiar = await tocar(d.flujo, "op1.reserva.cambiar", estadoDe(resumen));
  assert.equal(estadoDe(cambiar)?.datos.reprogramar, TURNO_A_CAMBIAR);
  assert.equal(titulosDe(cambiar).includes("Otra prestación"), false);
  const resumen2 = await tocar(d.flujo, idsDe(cambiar)[1], estadoDe(cambiar));
  const fin = await tocar(d.flujo, "op1.reserva.confirmar", estadoDe(resumen2));
  assert.equal(fin?.estado, null);
  assert.match(fin?.cuerpo ?? "", /Tu turno quedó cambiado/);
  assert.equal(d.registro.turnos.length, 0, "no crea un turno nuevo");
  assert.equal(d.registro.reprogramados.length, 1);
  assert.equal(d.registro.reprogramados[0].bookingId, TURNO_A_CAMBIAR);
});

test("cambiar horario: si el horario se ocupó al confirmar, 'se acaba de ocupar' con la lista; si ya no se puede cambiar, deriva como la tool", async () => {
  const empezar = (d: ReturnType<typeof doblar>) =>
    d.flujo.empezarReprogramacion(CONTEXTO, {
      bookingId: TURNO_A_CAMBIAR,
      serviceTypeId: P1,
      prestacion: "Consulta dermatológica",
      resourceId: LUCIA.id,
    });
  const ocupado = doblar({ reprogramarFalla: new AppError("Ese horario ya está reservado", 409) });
  const h = await empezar(ocupado);
  const r = await tocar(ocupado.flujo, idsDe(h)[0], estadoDe(h));
  const alConfirmar = await tocar(ocupado.flujo, "op1.reserva.confirmar", estadoDe(r));
  assert.equal(alConfirmar?.paso, "horario");
  assert.match(alConfirmar?.cuerpo ?? "", /se acaba de ocupar/);
  assert.equal(estadoDe(alConfirmar)?.datos.reprogramar, TURNO_A_CAMBIAR);

  // Review #2 del PR4: si el plazo se venció mientras elegía (o no hay quien
  // firme), la derivación por código de siempre; si el turno ya no está, lo dice.
  const contextoDeLaRegla = { nombreDeLaOrganizacion: "Clínica Ejemplo" } as Parameters<
    NonNullable<RespuestaDelFlujo["derivar"]>
  >[0];
  for (const [motivo, regla] of [
    ["plazo", "cambio_de_turno_fuera_de_plazo"],
    ["sinAutor", "cambio_de_turno_sin_autor"],
  ] as const) {
    const vencido = doblar({ reprogramarNo: motivo });
    const h2 = await empezar(vencido);
    const r2 = await tocar(vencido.flujo, idsDe(h2)[0], estadoDe(h2));
    const fin = await tocar(vencido.flujo, "op1.reserva.confirmar", estadoDe(r2));
    assert.equal(fin?.estado, null, motivo);
    const decision = fin?.derivar?.(contextoDeLaRegla);
    assert.equal(decision?.regla, regla, motivo);
    assert.match(decision?.mensaje ?? "", /Ya le pasé tu pedido al equipo de Clínica Ejemplo/);
    assert.ok(decision?.aviso, "con aviso fijo: sin brief");
  }
  const cancelado = doblar({ reprogramarNo: "noVigente" });
  const h3 = await empezar(cancelado);
  const r3 = await tocar(cancelado.flujo, idsDe(h3)[0], estadoDe(h3));
  const fin3 = await tocar(cancelado.flujo, "op1.reserva.confirmar", estadoDe(r3));
  assert.equal(fin3?.cuerpo, TEXTOS_DE_LA_RESERVA.noSePudoCambiar);
  assert.equal(fin3?.derivar, undefined);
});

// Review #3 del PR4: en modo reprogramar, una fila de otro profesional (vieja o
// armada) no cambia el profesional: el resumen y el cambio son con el del turno.
test("cambiar horario: un horario de otro profesional no cambia el profesional del turno", async () => {
  const d = doblar({
    prestaciones: [
      { id: P1, name: "Consulta dermatológica", durationMin: 30, profesionales: [LUCIA, JUAN] },
    ],
  });
  const h = await d.flujo.empezarReprogramacion(CONTEXTO, {
    bookingId: TURNO_A_CAMBIAR,
    serviceTypeId: P1,
    prestacion: "Consulta dermatológica",
    resourceId: LUCIA.id,
  });
  const deJuan = idsDe(h)[0].replace(`.${LUCIA.id}.`, `.${JUAN.id}.`);
  assert.notEqual(deJuan, idsDe(h)[0]);
  const resumen = await tocar(d.flujo, deJuan, estadoDe(h));
  assert.equal(estadoDe(resumen)?.datos.resourceId, LUCIA.id);
  assert.equal(estadoDe(resumen)?.datos.reprogramar, TURNO_A_CAMBIAR);
  assert.match(resumen?.cuerpo ?? "", /Profesional: Dra\. Lucía Ejemplo/);
});

test("un horario de reprogramar tocado sin estado (vencido) no reprograma ni reserva: vuelve a la lista", async () => {
  const d = doblar({
    previa: {
      ok: true,
      futuras: [
        { id: TURNO_A_CAMBIAR, serviceTypeId: P1, startsAt: new Date("2026-12-09T13:00:00Z") },
      ],
    },
  });
  const h = await d.flujo.empezarReprogramacion(CONTEXTO, {
    bookingId: TURNO_A_CAMBIAR,
    serviceTypeId: P1,
    prestacion: "Consulta dermatológica",
    resourceId: LUCIA.id,
  });
  const leido = leerIdDeOpcion(idsDe(h)[0]);
  assert.ok(leido);
  const r = await d.flujo.opcionVieja({ id: leido, estado: null, contexto: CONTEXTO });
  assert.match(r?.cuerpo ?? "", /ya no está disponible/);
  assert.equal(r?.paso, "prestacion");
  assert.equal(d.registro.reprogramados.length, 0);
  assert.equal(d.registro.turnos.length, 0);
});
