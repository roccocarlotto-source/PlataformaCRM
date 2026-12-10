import assert from "node:assert/strict";
import { test } from "node:test";
import { HORA_DEL_BARRIDO, corteDelBarrido } from "./inquiryStalledWorker";

// B5: el corte del barrido de consultas sin avance, las 10:00 de la zona.

test("corteDelBarrido: antes de las 10:00 locales no hay corte", () => {
  // 12:59Z = 9:59 en Montevideo (UTC-3).
  assert.equal(corteDelBarrido(new Date("2027-03-10T12:59:00Z"), "America/Montevideo"), null);
});

test("corteDelBarrido: desde las 10:00 locales, el corte es las 10:00 de hoy", () => {
  const diezDeMontevideo = new Date("2027-03-10T13:00:00Z");
  assert.equal(HORA_DEL_BARRIDO, 10);
  assert.deepEqual(corteDelBarrido(diezDeMontevideo, "America/Montevideo"), diezDeMontevideo);
  // A la noche sigue siendo las 10:00 del mismo día local, aunque en UTC ya
  // sea el día siguiente (23:30 de Montevideo = 02:30Z del 11).
  assert.deepEqual(
    corteDelBarrido(new Date("2027-03-11T02:30:00Z"), "America/Montevideo"),
    diezDeMontevideo,
  );
});

test("corteDelBarrido: la zona de cada organización", () => {
  // 10:30Z: en UTC ya pasaron las 10; en Montevideo son las 7:30.
  const ahora = new Date("2027-03-10T10:30:00Z");
  assert.deepEqual(corteDelBarrido(ahora, "UTC"), new Date("2027-03-10T10:00:00Z"));
  assert.equal(corteDelBarrido(ahora, "America/Montevideo"), null);
  // 10:30Z = 11:30 en Madrid (UTC+1 en marzo, antes del cambio de hora).
  assert.deepEqual(corteDelBarrido(ahora, "Europe/Madrid"), new Date("2027-03-10T09:00:00Z"));
});

test("corteDelBarrido: una zona inválida se toma como UTC", () => {
  const ahora = new Date("2027-03-10T10:30:00Z");
  assert.deepEqual(corteDelBarrido(ahora, "No/Existe"), new Date("2027-03-10T10:00:00Z"));
});
