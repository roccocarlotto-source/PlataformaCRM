import assert from "node:assert/strict";
import { test } from "node:test";
import {
  horarioConsultadoParaOfrecer,
  horarioPedidoLibre,
  horariosParaElRegistro,
  LINEA_DE_RESPUESTA_CORREGIDA,
  lineasDeLoConsultado,
  MAX_HORARIOS_EN_EL_REGISTRO,
  REGLA_AFIRMACION_SIN_ACCION,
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

// T6 del eval (2026-12-02): con solo nombre, año y precio en el registro, en el
// turno siguiente el modelo "corregía" el kilometraje, el color y la
// transmisión que había dicho bien.
test("registro: cada auto lleva sus datos en orden fijo, con los rótulos de la pantalla; lo que falta no se nombra", () => {
  const lineas = lineasDeLoConsultado(
    [
      {
        name: "search_vehicles",
        arguments: { model: "Kwid" },
        allowed: true,
        result: {
          ok: true,
          data: {
            total: 2,
            vehiculos: [
              {
                id: "11111111-1111-1111-1111-111111111111",
                make: "Renault",
                model: "Kwid",
                trim: "Zen",
                year: 2021,
                bodyType: "HATCHBACK",
                mileage: 42000,
                transmission: "MANUAL",
                fuelType: "GASOLINE",
                exteriorColor: "Blanco",
                priceListUsd: 9400,
                priceListLocal: { monto: 380000, moneda: "UYU", seEscribe: "$U 380.000" },
                priceOnRequest: false,
                financingAvailable: true,
                acceptsTradeIn: false,
              },
              {
                id: "22222222-2222-2222-2222-222222222222",
                make: "Toyota",
                model: "Hilux",
                trim: null,
                year: 2019,
                bodyType: null,
                mileage: null,
                transmission: "AUTOMATIC_SEQUENTIAL",
                fuelType: null,
                exteriorColor: "  ",
                priceListUsd: null,
                // Un resultado guardado antes de que el precio llevara la
                // moneda adentro: un número suelto.
                priceListLocal: 1500000,
                priceOnRequest: false,
                financingAvailable: null,
                acceptsTradeIn: true,
              },
            ],
          },
        },
      },
    ],
    ZONA,
  );
  assert.deepEqual(lineas, [
    "- Buscaste en el stock (modelo Kwid): 2 unidades; son: Renault Kwid Zen 2021, USD 9400 o $U 380.000, 42000 km, Manual, Nafta, Hatchback, color Blanco, con financiación, no acepta permuta; Toyota Hilux 2019, 1500000 en moneda local, Automática secuencial, acepta permuta.",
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
          name: "regla_del_rubro",
          arguments: { regla: "consulta_clinica", motivo: "CONSULTA_CLINICA" },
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

// ---- La respuesta corregida por la guarda de turnos (2026-12-02) ----

// La marca tal como la escribe agentOrchestration.service.ts.
const CORRECCION = {
  id: "correccion_del_rubro-salida",
  name: "correccion_del_rubro",
  arguments: {
    regla: REGLA_AFIRMACION_SIN_ACCION,
    respuestaBloqueada: "Listo, te reservé la prueba de manejo del jueves a las 11.",
  },
  allowed: true,
};

test("registro: una respuesta corregida por la guarda de turnos suma la línea fija al final, sin el texto original", () => {
  const lineas = lineasDeLoConsultado(
    [disponibilidad("2026-12-03T11:00:00-03:00", libres("11:00")), CORRECCION],
    ZONA,
  );
  assert.equal(lineas.length, 2);
  assert.match(lineas[0]!, /^- Consultaste la disponibilidad/);
  assert.equal(
    lineas[1],
    "- Tu respuesta se corrigió antes de salir porque daba por hecha una reserva que no estaba hecha.",
  );
  assert.equal(lineas[1], `- ${LINEA_DE_RESPUESTA_CORREGIDA}`);
  assert.doesNotMatch(lineas.join("\n"), /te reservé/);
  // Sin el nombre técnico de nada.
  assert.doesNotMatch(lineas.join("\n"), /correccion_del_rubro|afirmacion_de_turno/);
});

test("registro: la línea de la corrección va aunque el mensaje no haya usado ninguna tool", () => {
  assert.deepEqual(lineasDeLoConsultado([CORRECCION], ZONA), [`- ${LINEA_DE_RESPUESTA_CORREGIDA}`]);
  // Otra corrección u otra regla no la llevan.
  assert.deepEqual(
    lineasDeLoConsultado(
      [{ ...CORRECCION, arguments: { regla: "otra_regla", respuestaBloqueada: "x" } }],
      ZONA,
    ),
    [],
  );
});

test("registro: la línea de la corrección sale igual byte a byte, sin importar el reloj", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-02T15:00:00Z") });
  const antes = JSON.stringify(lineasDeLoConsultado([CORRECCION], ZONA));
  t.mock.timers.setTime(new Date("2027-03-09T03:30:00Z").getTime());
  assert.equal(JSON.stringify(lineasDeLoConsultado([CORRECCION], ZONA)), antes);
});

// ---- El horario para ofrecer en lugar de una reserva afirmada ----

test("horarioPedidoLibre: el que empieza en el instante pedido, o null", () => {
  const turnos = libres("10:00", "11:00");
  assert.equal(horarioPedidoLibre(turnos, "2026-12-03T14:00:00Z"), turnos[1]);
  assert.equal(horarioPedidoLibre(turnos, "2026-12-03T12:00:00-03:00"), null);
  assert.equal(horarioPedidoLibre(turnos, null), null);
});

test("horario para ofrecer: solo el horario que pidió el cliente; uno solo libre que no es el pedido no cuenta", () => {
  assert.deepEqual(
    horarioConsultadoParaOfrecer([disponibilidad("2026-12-03T11:00:00-03:00", libres("11:00"))]),
    { cuando: "jueves 3 de diciembre a las 11:00", profesional: null },
  );
  // Decisión de Rocco (2026-12-02): pidió las 9 y el único libre es a las 11.
  assert.equal(
    horarioConsultadoParaOfrecer([disponibilidad("2026-12-03T09:00:00-03:00", libres("11:00"))]),
    null,
  );
});

test("horario para ofrecer: con varios, el que pidió el cliente; sin uno pedido, ninguno", () => {
  const varios = libres("10:00", "10:30", "11:00", "11:30");
  assert.deepEqual(
    horarioConsultadoParaOfrecer([disponibilidad("2026-12-03T11:00:00-03:00", varios)]),
    { cuando: "jueves 3 de diciembre a las 11:00", profesional: null },
  );
  assert.equal(
    horarioConsultadoParaOfrecer([disponibilidad("2026-12-03T09:00:00-03:00", varios)]),
    null,
  );
});

test("horario para ofrecer: sin consulta, con la consulta fallida, sin libres o con una reserva intentada, ninguno", () => {
  assert.equal(horarioConsultadoParaOfrecer([]), null);
  assert.equal(horarioConsultadoParaOfrecer(null), null);
  assert.equal(horarioConsultadoParaOfrecer([CORRECCION]), null);
  assert.equal(
    horarioConsultadoParaOfrecer([
      {
        name: "get_availability",
        arguments: { desde: "2026-12-03T11:00:00-03:00" },
        allowed: true,
        result: { ok: false, error: "El servicio indicado no existe." },
      },
    ]),
    null,
  );
  assert.equal(
    horarioConsultadoParaOfrecer([disponibilidad("2026-12-03T11:00:00-03:00", [])]),
    null,
  );
  // La última consulta manda: si la última falló, aunque una anterior saliera bien.
  assert.equal(
    horarioConsultadoParaOfrecer([
      disponibilidad("2026-12-03T11:00:00-03:00", libres("11:00")),
      {
        name: "get_availability",
        arguments: { desde: "2026-12-04T11:00:00-03:00" },
        allowed: true,
        result: { ok: false, error: "x" },
      },
    ]),
    null,
  );
  // Un create_booking que falló (el horario pudo ocuparse) tampoco deja ofrecerlo.
  assert.equal(
    horarioConsultadoParaOfrecer([
      disponibilidad("2026-12-03T11:00:00-03:00", libres("11:00")),
      {
        name: "create_booking",
        arguments: { startsAt: "2026-12-03T11:00:00-03:00" },
        allowed: true,
        result: { ok: false, error: "Ese horario ya no está disponible." },
      },
    ]),
    null,
  );
});

test("horario para ofrecer: la fecha sale en la zona de la sede y en español, sin depender del reloj ni del ISO en UTC", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2027-07-01T02:00:00Z") });
  // El resultado trae el ISO en UTC: igual se nombra en la hora de la sede.
  const enUtc = [{ inicio: "2026-12-03T14:00:00.000Z", fin: "2026-12-03T14:30:00.000Z" }];
  assert.deepEqual(horarioConsultadoParaOfrecer([disponibilidad("2026-12-03T14:00:00Z", enUtc)]), {
    cuando: "jueves 3 de diciembre a las 11:00",
    profesional: null,
  });
  // Sin la zona en el resultado: la de la sede que se le pasa.
  const sinZona = (desde: string, turnos: unknown[]) => ({
    name: "get_availability",
    arguments: { desde },
    allowed: true,
    result: { ok: true, data: { turnos } },
  });
  assert.equal(
    horarioConsultadoParaOfrecer([sinZona("2026-12-03T14:00:00Z", enUtc)], {
      zonaDeLaSede: ZONA,
    })?.cuando,
    "jueves 3 de diciembre a las 11:00",
  );
  // Y sin ninguna de las dos, la del offset del ISO.
  assert.equal(
    horarioConsultadoParaOfrecer([sinZona("2026-12-03T13:00:00-03:00", libres("13:00"))])?.cuando,
    "jueves 3 de diciembre a las 13:00",
  );
  // La una: "a la".
  assert.equal(
    horarioConsultadoParaOfrecer([disponibilidad("2026-12-03T01:00:00-03:00", libres("01:00"))])
      ?.cuando,
    "jueves 3 de diciembre a la 01:00",
  );
});

test("horario para ofrecer: en una llamada la hora va en palabras y el día en cifras", () => {
  const enVoz = (hora: string) =>
    horarioConsultadoParaOfrecer(
      [disponibilidad(`2026-12-03T${hora}:00-03:00`, libres("09:00", hora))],
      { enVoz: true },
    )?.cuando;
  assert.equal(enVoz("11:00"), "jueves 3 de diciembre a las once");
  assert.equal(enVoz("10:30"), "jueves 3 de diciembre a las diez y media");
  assert.equal(enVoz("10:15"), "jueves 3 de diciembre a las diez y cuarto");
  assert.equal(enVoz("11:20"), "jueves 3 de diciembre a las once y veinte");
  assert.equal(enVoz("12:00"), "jueves 3 de diciembre a las doce del mediodía");
  assert.equal(enVoz("13:00"), "jueves 3 de diciembre a la una de la tarde");
  assert.equal(enVoz("15:00"), "jueves 3 de diciembre a las tres de la tarde");
  // Por escrito, igual que siempre.
  assert.equal(
    horarioConsultadoParaOfrecer([
      disponibilidad("2026-12-03T10:30:00-03:00", libres("09:00", "10:30")),
    ])?.cuando,
    "jueves 3 de diciembre a las 10:30",
  );
});

test("horario para ofrecer: en una clínica, con el profesional", () => {
  assert.deepEqual(
    horarioConsultadoParaOfrecer([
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
    ]),
    { cuando: "jueves 3 de diciembre a las 10:00", profesional: "Lucía" },
  );
});
