import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolCallDelTurno } from "../services/agentOrchestration.service";
import { accionesAfirmadas, REGLA_AFIRMACION_SIN_ACCION } from "../services/afirmacionesDeTurnos";
import {
  MENSAJE_AFIRMACION_SIN_ACCION_DE_AUTOMOTORA,
  primeraCorreccionDeSalida,
  reglasDelRubro,
} from "../services/reglasDelRubro";
import { lineasDeLoConsultado } from "../services/registroDeLoConsultado";
import {
  CODIGO_TURNO_REPETIDO,
  CUERPO_DE_LA_TAREA_TURNO_REPETIDO,
  MOTIVO_CAMBIO_DE_TURNO_POR_EL_CHAT,
  mensajeDeTurnoRepetido,
} from "../services/turnoRepetido";
import { MENSAJE_AFIRMACION_SIN_ACCION } from "./config/textosDelAgente";
import { daIndicacionClinica } from "./guardrailsDeSalud";
import { CODIGO_FUERA_DE_PLAZO } from "./toolsDeTurnos";

// ---------------------------------------------------------------------------
// Las reglas de cada rubro sobre los turnos del agente (el detector, en
// src/services/afirmacionesDeTurnos.test.ts):
//   - la guarda de salida: un turno afirmado o prometido sin la tool que lo
//     hace no sale, y va el mensaje fijo del rubro (los dos rubros desde la QA
//     de la primera clínica, 2026-11-21);
//   - la derivación desde el código cuando create_booking rechaza por un turno
//     repetido (src/services/turnoRepetido.ts), en los dos rubros.
// ---------------------------------------------------------------------------

const contexto = { nombreDeLaOrganizacion: "Negocio Ejemplo" };
const PROMESA = "Te reservo el turno del viernes a las 9:40. En un momento te confirmo la reserva.";

test("los dos rubros corrigen una afirmación o una promesa sin respaldo, cada uno con su mensaje fijo", () => {
  for (const [rubro, mensaje] of [
    ["CLINICA", MENSAJE_AFIRMACION_SIN_ACCION],
    ["AUTOMOTORA", MENSAJE_AFIRMACION_SIN_ACCION_DE_AUTOMOTORA],
  ] as const) {
    const correcciones = reglasDelRubro(rubro).correccionesDeSalida;
    for (const respuesta of [
      "Te reservé el turno del lunes.",
      PROMESA,
      "Te reservé el test drive.",
    ]) {
      assert.deepEqual(
        primeraCorreccionDeSalida(correcciones, respuesta, [], contexto),
        { regla: REGLA_AFIRMACION_SIN_ACCION, mensaje },
        `${rubro}: ${respuesta}`,
      );
    }
    // Una pregunta, o la reserva hecha en este turno, salen.
    assert.equal(
      primeraCorreccionDeSalida(correcciones, "¿Te reservo el lunes a las 9?", [], contexto),
      null,
    );
    const reserva: ToolCallDelTurno = {
      id: "c1",
      name: "create_booking",
      arguments: {},
      allowed: true,
      result: { ok: true, data: { bookingId: "b1" } },
    };
    assert.equal(primeraCorreccionDeSalida(correcciones, PROMESA, [reserva], contexto), null);
    // El mensaje fijo no afirma nada.
    assert.deepEqual([...accionesAfirmadas(mensaje)], [], mensaje);
  }
  // Y el de una clínica tampoco dispara la capa 3.
  assert.equal(daIndicacionClinica(MENSAJE_AFIRMACION_SIN_ACCION), false);
});

// ---- El reemplazo con el horario consultado (decisión de Rocco, 2026-12-02) ----

const ZONA = "America/Montevideo";

function consulta(desde: string, horas: string[], profesional?: string): ToolCallDelTurno {
  return {
    id: "c0",
    name: "get_availability",
    arguments: { servicio: "Prueba de manejo", desde },
    allowed: true,
    result: {
      ok: true,
      data: {
        zonaHoraria: ZONA,
        turnos: horas.map((h) => ({
          inicio: `2026-12-03T${h}:00-03:00`,
          fin: `2026-12-03T${h}:30-03:00`,
          ...(profesional === undefined
            ? {}
            : { profesional: { id: "11111111-1111-1111-1111-111111111111", name: profesional } }),
        })),
      },
    },
  };
}

const AFIRMA = "Listo, te reservé el turno del jueves a las 11.";

test("con un horario consultado en este turno, cada rubro lo nombra y ofrece reservarlo", () => {
  const automotora = reglasDelRubro("AUTOMOTORA").correccionesDeSalida;
  const clinica = reglasDelRubro("CLINICA").correccionesDeSalida;
  // Un horario, el pedido.
  assert.deepEqual(
    primeraCorreccionDeSalida(
      automotora,
      AFIRMA,
      [consulta("2026-12-03T11:00:00-03:00", ["11:00"])],
      contexto,
    ),
    {
      regla: REGLA_AFIRMACION_SIN_ACCION,
      mensaje: "Tengo lugar el jueves 3 de diciembre a las 11:00. ¿Te lo reservo?",
    },
  );
  assert.deepEqual(
    primeraCorreccionDeSalida(
      clinica,
      AFIRMA,
      [consulta("2026-12-03T11:00:00-03:00", ["11:00"], "Lucía")],
      contexto,
    ),
    {
      regla: REGLA_AFIRMACION_SIN_ACCION,
      mensaje:
        "Tengo un turno libre el jueves 3 de diciembre a las 11:00 con Lucía. ¿Te lo reservo?",
    },
  );
  // Varios, con el pedido: el pedido.
  const varios = consulta("2026-12-03T11:00:00-03:00", ["10:00", "10:30", "11:00", "11:30"]);
  assert.equal(
    primeraCorreccionDeSalida(automotora, AFIRMA, [varios], contexto)?.mensaje,
    "Tengo lugar el jueves 3 de diciembre a las 11:00. ¿Te lo reservo?",
  );
  assert.equal(
    primeraCorreccionDeSalida(clinica, AFIRMA, [varios], contexto)?.mensaje,
    "Tengo un turno libre el jueves 3 de diciembre a las 11:00. ¿Te lo reservo?",
  );
  // Los mensajes con horario no afirman nada ni disparan la capa 3.
  for (const mensaje of [
    "Tengo lugar el jueves 3 de diciembre a las 11:00. ¿Te lo reservo?",
    "Tengo un turno libre el jueves 3 de diciembre a las 11:00 con Lucía. ¿Te lo reservo?",
  ]) {
    assert.deepEqual([...accionesAfirmadas(mensaje)], [], mensaje);
    assert.equal(daIndicacionClinica(mensaje), false, mensaje);
  }
});

test("en una llamada, el horario que ofrece la guarda va en palabras, en los dos rubros", () => {
  const enVoz = { ...contexto, enVoz: true };
  const casos: [string, string][] = [
    // [hora, cómo se dice]
    ["11:00", "a las once"],
    ["10:30", "a las diez y media"],
    ["10:15", "a las diez y cuarto"],
    ["11:20", "a las once y veinte"],
    ["12:00", "a las doce del mediodía"],
    ["13:00", "a la una de la tarde"],
    ["15:00", "a las tres de la tarde"],
  ];
  for (const [hora, dicha] of casos) {
    const pedido = `2026-12-03T${hora}:00-03:00`;
    assert.equal(
      primeraCorreccionDeSalida(
        reglasDelRubro("AUTOMOTORA").correccionesDeSalida,
        AFIRMA,
        [consulta(pedido, ["09:00", hora])],
        enVoz,
      )?.mensaje,
      `Tengo lugar el jueves 3 de diciembre ${dicha}. ¿Te lo reservo?`,
    );
    assert.equal(
      primeraCorreccionDeSalida(
        reglasDelRubro("CLINICA").correccionesDeSalida,
        AFIRMA,
        [consulta(pedido, ["09:00", hora], "Lucía")],
        enVoz,
      )?.mensaje,
      `Tengo un turno libre el jueves 3 de diciembre ${dicha} con Lucía. ¿Te lo reservo?`,
    );
  }
  // Por escrito (sin enVoz, o en false), en cifras.
  assert.equal(
    primeraCorreccionDeSalida(
      reglasDelRubro("AUTOMOTORA").correccionesDeSalida,
      AFIRMA,
      [consulta("2026-12-03T10:30:00-03:00", ["10:30"])],
      { ...contexto, enVoz: false },
    )?.mensaje,
    "Tengo lugar el jueves 3 de diciembre a las 10:30. ¿Te lo reservo?",
  );
  // Y los mensajes dichos tampoco afirman nada.
  const dicho =
    "Tengo un turno libre el jueves 3 de diciembre a la una de la tarde con Lucía. ¿Te lo reservo?";
  assert.deepEqual([...accionesAfirmadas(dicho)], []);
  assert.equal(daIndicacionClinica(dicho), false);
});

test("sin un horario para nombrar, o si lo afirmado no es solo agendar, sale el mensaje genérico de siempre", () => {
  const fallida: ToolCallDelTurno = {
    id: "c0",
    name: "get_availability",
    arguments: { desde: "2026-12-03T11:00:00-03:00" },
    allowed: true,
    result: { ok: false, error: "El servicio indicado no existe." },
  };
  for (const [rubro, generico] of [
    ["CLINICA", MENSAJE_AFIRMACION_SIN_ACCION],
    ["AUTOMOTORA", MENSAJE_AFIRMACION_SIN_ACCION_DE_AUTOMOTORA],
  ] as const) {
    const correcciones = reglasDelRubro(rubro).correccionesDeSalida;
    const casos: [string, ToolCallDelTurno[], string][] = [
      ["sin consulta", [], AFIRMA],
      ["consulta fallida", [fallida], AFIRMA],
      ["sin libres", [consulta("2026-12-03T11:00:00-03:00", [])], AFIRMA],
      // Decisión de Rocco (2026-12-02): pidió las 9 y el único libre es a las 11.
      ["uno solo que no es el pedido", [consulta("2026-12-03T09:00:00-03:00", ["11:00"])], AFIRMA],
      [
        "varios sin el pedido",
        [consulta("2026-12-03T09:00:00-03:00", ["10:00", "10:30", "11:00"])],
        AFIRMA,
      ],
      [
        "con un cancelar sin respaldo",
        [consulta("2026-12-03T11:00:00-03:00", ["11:00"])],
        "Cancelé tu turno del lunes y te reservé el turno del jueves.",
      ],
      [
        "con una reserva que falló",
        [
          consulta("2026-12-03T11:00:00-03:00", ["11:00"]),
          { ...rechazo("OTRO"), result: { ok: false, error: "Ese horario ya no está." } },
        ],
        AFIRMA,
      ],
    ];
    for (const [caso, tools, respuesta] of casos) {
      assert.deepEqual(
        primeraCorreccionDeSalida(correcciones, respuesta, tools, contexto),
        { regla: REGLA_AFIRMACION_SIN_ACCION, mensaje: generico },
        `${rubro}: ${caso}`,
      );
    }
  }
});

test("la marca de la corrección, tal como se guarda, deja la línea en el registro del historial", () => {
  const correccion = primeraCorreccionDeSalida(
    reglasDelRubro("AUTOMOTORA").correccionesDeSalida,
    AFIRMA,
    [],
    contexto,
  );
  assert.ok(correccion);
  // Como la guarda agentOrchestration.service.ts (correccion_del_rubro).
  const marca = {
    id: "correccion_del_rubro-salida",
    name: "correccion_del_rubro",
    arguments: { regla: correccion.regla, respuestaBloqueada: AFIRMA },
    allowed: true,
  };
  assert.deepEqual(lineasDeLoConsultado([marca], ZONA), [
    "- Tu respuesta se corrigió antes de salir porque daba por hecha una reserva que no estaba hecha.",
  ]);
});

function rechazo(codigo: string): ToolCallDelTurno {
  return {
    id: "c1",
    name: "create_booking",
    arguments: {},
    allowed: true,
    result: { ok: false, error: "ya tiene un turno de ese servicio", codigo },
  };
}

test("un turno repetido sin reschedule_booking deriva desde el código, con tarea 'quiere cambiar su turno', en los dos rubros", () => {
  for (const rubro of ["CLINICA", "AUTOMOTORA"] as const) {
    const desenlace = reglasDelRubro(rubro).desenlaceDeLasTools;
    assert.ok(desenlace, rubro);
    assert.deepEqual(desenlace([rechazo(CODIGO_TURNO_REPETIDO)], contexto), {
      tipo: "derivar",
      decision: {
        regla: "turno_del_mismo_servicio",
        motivo: MOTIVO_CAMBIO_DE_TURNO_POR_EL_CHAT,
        mensaje: mensajeDeTurnoRepetido("Negocio Ejemplo"),
        aviso: { cuerpo: CUERPO_DE_LA_TAREA_TURNO_REPETIDO, urgente: false },
      },
    });
    // Un rechazo sin código (con reschedule_booking, el modelo la usa) no deriva.
    const sinCodigo: ToolCallDelTurno = {
      ...rechazo(CODIGO_TURNO_REPETIDO),
      result: { ok: false, error: "usá reschedule_booking" },
    };
    assert.equal(desenlace([sinCodigo], contexto), null, rubro);
  }
  assert.match(CUERPO_DE_LA_TAREA_TURNO_REPETIDO, /^Quiere cambiar su turno/);
  // El "fuera de plazo" sigue siendo solo de clínica.
  assert.equal(
    reglasDelRubro("AUTOMOTORA").desenlaceDeLasTools?.([rechazo(CODIGO_FUERA_DE_PLAZO)], contexto),
    null,
  );
  // El mensaje a la persona no afirma un turno hecho.
  assert.deepEqual([...accionesAfirmadas(mensajeDeTurnoRepetido("Negocio Ejemplo"))], []);
});
