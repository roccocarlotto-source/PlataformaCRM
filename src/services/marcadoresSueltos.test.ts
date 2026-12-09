import { test } from "node:test";
import assert from "node:assert/strict";
import { sinMarcadoresSueltos } from "./marcadoresSueltos";

const casos: [string, string, string][] = [
  ["el caso de B11-a", "Qué bueno que nos escribas, {nombre}.", "Qué bueno que nos escribas."],
  ["con signos de exclamación", "¡Hola, {nombre}! ¿En qué te ayudo?", "¡Hola! ¿En qué te ayudo?"],
  ["sin coma", "Hola {nombre}, ¿cómo estás?", "Hola, ¿cómo estás?"],
  ["al principio", "{nombre}, te cuento los horarios.", "Te cuento los horarios."],
  [
    "al principio de otra línea",
    "Hola.\n{nombre}: estos son los horarios.",
    "Hola.\nEstos son los horarios.",
  ],
  ["varios", "Hola {nombre}, tu turno es el {fecha} con Lucía.", "Hola, tu turno es el con Lucía."],
];

for (const [nombre, entrada, esperado] of casos) {
  test(`saca el marcador suelto: ${nombre}`, () => {
    const r = sinMarcadoresSueltos(entrada);
    assert.equal(r.texto, esperado);
    assert.ok(r.marcadores.length > 0);
  });
}

test("devuelve los marcadores que sacó", () => {
  assert.deepEqual(sinMarcadoresSueltos("Hola {nombre}, el {fecha}.").marcadores, [
    "{nombre}",
    "{fecha}",
  ]);
});

for (const texto of [
  "Hola, Natalia. Tu turno quedó para el viernes a las 15:30.",
  'El formato es {"dia": "viernes"}.',
  "Usá { } si hace falta.",
  "Precio: $U 1.200 {aprox. 3 cuotas}",
  "Te mando un 🙂",
  "",
]) {
  test(`no toca lo que no es un marcador: ${JSON.stringify(texto).slice(0, 40)}`, () => {
    assert.deepEqual(sinMarcadoresSueltos(texto), { texto, marcadores: [] });
  });
}
