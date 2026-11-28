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
}

function doblar(
  opciones: {
    prestaciones?: Prestacion[];
    libres?: ReturnType<typeof horarios>;
    contacto?: { firstName: string; lastName: string | null; nameSetByChannel: boolean } | null;
    previa?: Awaited<ReturnType<DepsDeLaReserva["antesDeReservar"]>>;
    crearFalla?: unknown;
  } = {},
) {
  const registro: Registro = { nombres: [], turnos: [] };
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
    contacto: () =>
      Promise.resolve(
        opciones.contacto === undefined
          ? { firstName: "Ana", lastName: "Pérez", nameSetByChannel: false }
          : opciones.contacto,
      ),
    antesDeReservar: () => Promise.resolve(opciones.previa ?? { ok: true, futuras: [] }),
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
    registro,
    ocupar: (inicio: Date) => {
      libres = libres.filter((h) => h.inicio.getTime() !== inicio.getTime());
    },
  };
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
  assert.equal([r1, r2, r3, r4].length, 4);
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

test("al confirmar: el tope de turnos y el turno repetido de la misma prestación cierran con su texto", async () => {
  const tope = doblar({ previa: { ok: false, rechazo: { codigo: "TOPE" } } });
  const h = await tocar(tope.flujo, `op1.reserva.prestacion.${P1}`, null);
  const r = await tocar(tope.flujo, idsDe(h)[0], estadoDe(h));
  const fin = await tocar(tope.flujo, "op1.reserva.confirmar", estadoDe(r));
  assert.equal(fin?.cuerpo, TEXTOS_DE_LA_RESERVA.tope);
  assert.equal(fin?.estado, null);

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

test("§7.3: Confirmar otra vez con el flujo cerrado contesta que ya quedó reservado, sin crear otro", async () => {
  const d = doblar({
    previa: {
      ok: true,
      futuras: [{ id: "t1", serviceTypeId: P1, startsAt: new Date("2026-12-02T12:00:00Z") }],
    },
  });
  const leido = leerIdDeOpcion("op1.reserva.confirmar");
  assert.ok(leido);
  const r = await d.flujo.opcionVieja({ id: leido, estado: null, contexto: CONTEXTO });
  assert.match(r?.cuerpo ?? "", /Tu turno ya quedó reservado/);
  assert.equal(d.registro.turnos.length, 0);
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
