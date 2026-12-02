import assert from "node:assert/strict";
import { test } from "node:test";
import {
  horariosParaElRegistro,
  lineasDeLoConsultado,
  MAX_HORARIOS_EN_EL_REGISTRO,
} from "./registroDeLoConsultado";

// Valores ficticios. La zona del taller de la demo.
const ZONA = "America/Montevideo";

function libres(...horas: string[]) {
  return horas.map((h) => ({
    inicio: `2026-12-03T${h}:00-03:00`,
    fin: `2026-12-03T${h}:30-03:00`,
    lugaresDisponibles: 1,
  }));
}

function disponibilidad(desde: string, turnos: unknown[], servicio = "Prueba de manejo") {
  return {
    id: "tc1",
    name: "get_availability",
    arguments: { servicio, desde },
    allowed: true,
    result: { ok: true, data: { nota: "…", zonaHoraria: ZONA, turnos } },
  };
}

// ---- Disponibilidad ----

test("registro: la disponibilidad lleva el servicio, el día y los 3 primeros libres con su ISO exacto", () => {
  const lineas = lineasDeLoConsultado(
    [disponibilidad("2026-12-03T09:00:00-03:00", libres("09:00", "09:30", "10:00", "10:30"))],
    ZONA,
  );
  assert.deepEqual(lineas, [
    "- Consultaste la disponibilidad de «Prueba de manejo» desde el jueves 3 de diciembre, 09:00: 4 horarios libres, entre ellos: jueves 3 de diciembre, 09:00 (2026-12-03T09:00:00-03:00) — el horario que pidió, libre; jueves 3 de diciembre, 09:30 (2026-12-03T09:30:00-03:00); jueves 3 de diciembre, 10:00 (2026-12-03T10:00:00-03:00).",
  ]);
});

test("registro: la hora puntual que pidió el cliente, si está libre, va siempre entre las 3 aunque no sea de las primeras", () => {
  const lineas = lineasDeLoConsultado(
    [
      disponibilidad(
        "2026-12-03T11:00:00-03:00",
        libres("09:00", "09:30", "10:00", "10:30", "11:00", "11:30"),
      ),
    ],
    ZONA,
  );
  assert.equal(lineas.length, 1);
  const linea = lineas[0]!;
  assert.match(linea, /11:00 \(2026-12-03T11:00:00-03:00\) — el horario que pidió, libre/);
  assert.match(linea, /09:00 \(2026-12-03T09:00:00-03:00\)/);
  assert.match(linea, /09:30 \(2026-12-03T09:30:00-03:00\)/);
  assert.doesNotMatch(linea, /10:00 \(/);
  assert.equal(linea.match(/\(2026-/g)?.length, MAX_HORARIOS_EN_EL_REGISTRO);
});

test("registro: la hora pedida se reconoce por el instante, aunque el modelo la haya mandado en UTC", () => {
  const { turnos, pedido } = horariosParaElRegistro(
    libres("09:00", "09:30", "10:00", "10:30", "11:00"),
    "2026-12-03T14:00:00Z",
  );
  assert.equal(pedido?.inicio, "2026-12-03T11:00:00-03:00");
  assert.deepEqual(
    turnos.map((t) => t.inicio.slice(11, 16)),
    ["09:00", "09:30", "11:00"],
  );
});

test("registro: si la hora pedida no está libre, van los 3 primeros sin marcar ninguno", () => {
  const lineas = lineasDeLoConsultado(
    [disponibilidad("2026-12-03T08:00:00-03:00", libres("09:00", "09:30", "10:00", "10:30"))],
    ZONA,
  );
  assert.doesNotMatch(lineas[0]!, /el horario que pidió/);
  assert.equal(lineas[0]!.match(/\(2026-/g)?.length, 3);
});

test("registro: sin horarios libres lo dice, y un fallo de la consulta lleva el motivo", () => {
  assert.deepEqual(lineasDeLoConsultado([disponibilidad("2026-12-03T10:00:00-03:00", [])], ZONA), [
    "- Consultaste la disponibilidad de «Prueba de manejo» desde el jueves 3 de diciembre, 10:00: no había horarios libres.",
  ]);
  assert.deepEqual(
    lineasDeLoConsultado(
      [
        {
          name: "get_availability",
          arguments: { servicio: "Service", desde: "2026-12-03T10:00:00-03:00" },
          allowed: true,
          result: { ok: false, error: "El servicio indicado no existe." },
        },
      ],
      ZONA,
    ),
    [
      "- Consultaste la disponibilidad de «Service» desde el jueves 3 de diciembre, 10:00: no se pudo (El servicio indicado no existe.).",
    ],
  );
});

test("registro: la disponibilidad de una clínica lleva el profesional de cada horario", () => {
  const lineas = lineasDeLoConsultado(
    [
      disponibilidad(
        "2026-12-03T10:00:00-03:00",
        [
          {
            cuando: "jueves 3 de diciembre, 10:00",
            inicio: "2026-12-03T10:00:00-03:00",
            fin: "2026-12-03T10:45:00-03:00",
            profesional: { id: "11111111-1111-1111-1111-111111111111", name: "Lucía" },
          },
        ],
        "Manicura",
      ),
    ],
    ZONA,
  );
  assert.deepEqual(lineas, [
    "- Consultaste la disponibilidad de «Manicura» desde el jueves 3 de diciembre, 10:00: 1 horario libre: jueves 3 de diciembre, 10:00 (2026-12-03T10:00:00-03:00) con Lucía — el horario que pidió, libre.",
  ]);
});

// ---- Stock ----

test("registro: la búsqueda de stock lleva los filtros en orden fijo y hasta 3 autos con su precio", () => {
  const auto = (model: string, precio: number | null, aConsultar = false) => ({
    id: "11111111-1111-1111-1111-111111111111",
    make: "Renault",
    model,
    trim: "Zen",
    year: 2021,
    priceListUsd: precio,
    priceListLocal: null,
    priceOnRequest: aConsultar,
  });
  const lineas = lineasDeLoConsultado(
    [
      {
        name: "search_vehicles",
        // El modelo mandó primero el precio: el registro los ordena igual.
        arguments: { priceMaxUsd: 15000, model: "Kwid" },
        allowed: true,
        result: {
          ok: true,
          data: {
            total: 4,
            notaDePrecio: "…",
            vehiculos: [
              auto("Kwid", 9400),
              auto("Kwid", 9900),
              auto("Kwid", null, true),
              auto("Kwid", 12000),
            ],
          },
        },
      },
    ],
    ZONA,
  );
  assert.deepEqual(lineas, [
    "- Buscaste en el stock (modelo Kwid, hasta USD 15000): 4 unidades; las primeras: Renault Kwid Zen 2021, USD 9400; Renault Kwid Zen 2021, USD 9900; Renault Kwid Zen 2021, precio a consultar.",
  ]);
});

test("registro: una búsqueda sin resultados lo dice", () => {
  assert.deepEqual(
    lineasDeLoConsultado(
      [
        {
          name: "search_vehicles",
          arguments: {},
          allowed: true,
          result: { ok: true, data: { total: 0, vehiculos: [] } },
        },
      ],
      ZONA,
    ),
    ["- Buscaste en el stock (sin filtros): no encontraste ninguna unidad."],
  );
});

// ---- Reservas ----

test("registro: una reserva hecha lleva el servicio, la hora legible y el ISO; si falló, dice que NO se reservó", () => {
  assert.deepEqual(
    lineasDeLoConsultado(
      [
        {
          name: "create_booking",
          arguments: {
            servicio: "Prueba de manejo",
            startsAt: "2026-12-03T10:00:00-03:00",
            motivo: "TEST_DRIVE",
          },
          allowed: true,
          result: {
            ok: true,
            data: {
              bookingId: "11111111-1111-1111-1111-111111111111",
              zonaHoraria: ZONA,
              startsAt: "2026-12-03T10:00:00-03:00",
              endsAt: "2026-12-03T10:30:00-03:00",
              status: "CONFIRMED",
              opportunityId: null,
              oportunidadRegistrada: true,
            },
          },
        },
        {
          name: "create_booking",
          arguments: { servicio: "Prueba de manejo", startsAt: "2026-12-03T13:00:00Z" },
          allowed: true,
          result: { ok: false, error: "Ese horario ya no está disponible." },
        },
      ],
      ZONA,
    ),
    [
      "- Reservaste un turno de «Prueba de manejo» para el jueves 3 de diciembre, 10:00 (2026-12-03T10:00:00-03:00). Quedó registrada la oportunidad.",
      "- Intentaste reservar un turno de «Prueba de manejo» para el jueves 3 de diciembre, 10:00: NO se reservó (Ese horario ya no está disponible.).",
    ],
  );
});

// ---- Turnos de la clínica (ver, reprogramar, cancelar) ----

test("registro: ver, reprogramar y cancelar turnos de una clínica, cada uno con su línea", () => {
  const lineas = lineasDeLoConsultado(
    [
      {
        name: "get_contact_bookings",
        arguments: {},
        allowed: true,
        result: {
          ok: true,
          data: {
            zonaHoraria: ZONA,
            turnos: [
              {
                bookingId: "b1",
                cuando: "jueves 3 de diciembre, 10:00",
                inicio: "2026-12-03T10:00:00-03:00",
                fin: "2026-12-03T10:45:00-03:00",
                prestacion: "Manicura",
                profesional: { id: "r1", name: "Lucía" },
              },
            ],
          },
        },
      },
      {
        name: "reschedule_booking",
        arguments: { bookingId: "b1", startsAt: "2026-12-04T11:00:00-03:00" },
        allowed: true,
        result: {
          ok: true,
          data: {
            bookingId: "b1",
            zonaHoraria: ZONA,
            cuando: "viernes 4 de diciembre, 11:00",
            startsAt: "2026-12-04T11:00:00-03:00",
            endsAt: "2026-12-04T11:45:00-03:00",
          },
        },
      },
      {
        name: "cancel_booking",
        arguments: { bookingId: "b1" },
        allowed: true,
        result: {
          ok: true,
          data: {
            bookingId: "b1",
            requiereConfirmacion: true,
            cancelado: false,
            turno: { cuando: "viernes 4 de diciembre, 11:00", prestacion: "Manicura" },
          },
        },
      },
      {
        name: "cancel_booking",
        arguments: { bookingId: "b1", confirmado: true },
        allowed: true,
        result: {
          ok: true,
          data: { bookingId: "b1", cancelado: true, cuando: "viernes 4 de diciembre, 11:00" },
        },
      },
    ],
    ZONA,
  );
  assert.deepEqual(lineas, [
    "- Consultaste los turnos de la persona: 1 turno: jueves 3 de diciembre, 10:00 (2026-12-03T10:00:00-03:00) «Manicura» con Lucía.",
    "- Reprogramaste el turno para el viernes 4 de diciembre, 11:00 (2026-12-04T11:00:00-03:00).",
    "- Pediste cancelar el turno del viernes 4 de diciembre, 11:00: NO está cancelado, falta que la persona lo confirme.",
    "- Cancelaste el turno del viernes 4 de diciembre, 11:00.",
  ]);
});

// ---- Datos del contacto y lo demás ----

test("registro: guardar datos del contacto dice qué campos, no sus valores", () => {
  assert.deepEqual(
    lineasDeLoConsultado(
      [
        {
          name: "update_lead",
          arguments: { lastName: "Pérez", firstName: "Martina", email: "" },
          allowed: true,
          result: { ok: true, data: { contactId: "c1" } },
        },
      ],
      ZONA,
    ),
    ["- Guardaste datos del contacto (nombre, apellido)."],
  );
});

test("registro: lo demás va con una línea genérica, sin el nombre técnico de la tool", () => {
  const lineas = lineasDeLoConsultado(
    [
      { name: "get_service_types", arguments: {}, allowed: true, result: { ok: true, data: {} } },
      { name: "una_tool_nueva", arguments: {}, allowed: true, result: { ok: true, data: {} } },
    ],
    ZONA,
  );
  assert.deepEqual(lineas, ["- Consultaste la lista de servicios.", "- Usaste otra herramienta."]);
  assert.doesNotMatch(lineas.join("\n"), /get_service_types|una_tool_nueva/);
});

test("registro: lo que no se ejecutó, las marcas de las reglas, la derivación y el JSON roto no dejan línea", () => {
  assert.deepEqual(
    lineasDeLoConsultado(
      [
        { name: "create_booking", arguments: {}, allowed: false, reason: "faltan datos" },
        {
          name: "correccion_del_rubro",
          arguments: { regla: "afirmacion_de_turno_sin_accion" },
          allowed: true,
        },
        {
          name: "request_human_handoff",
          arguments: { motivo: "x" },
          allowed: true,
          result: { ok: true, data: {} },
        },
        "basura",
        null,
      ],
      ZONA,
    ),
    [],
  );
  assert.deepEqual(lineasDeLoConsultado(null, ZONA), []);
  assert.deepEqual(lineasDeLoConsultado({ no: "es un array" }, ZONA), []);
});

test("registro: un motivo de fallo largo se recorta", () => {
  const [linea] = lineasDeLoConsultado(
    [
      {
        name: "update_lead",
        arguments: { lastName: "Pérez" },
        allowed: true,
        result: { ok: false, error: "x".repeat(500) },
      },
    ],
    ZONA,
  );
  assert.ok(linea!.length < 260, linea);
  assert.match(linea!, /…\)\.$/);
});
