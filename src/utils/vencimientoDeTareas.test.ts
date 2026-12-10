import assert from "node:assert/strict";
import { test } from "node:test";
import { vencimientoDeTareaDeBloqueo, vencimientoEnHorario } from "./vencimientoDeTareas";

const ZONA = "America/Montevideo"; // UTC-3, sin horario de verano
const LUN_A_VIE_9_A_18 = (["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"] as const).map(
  (weekday) => ({ weekday, startMinute: 9 * 60, endMinute: 18 * 60 }),
);
// 2027-03-01 es lunes.
const uy = (iso: string) => new Date(`${iso}-03:00`);

test("vencimientoEnHorario: con la sede abierta, vence en 2 h", () => {
  const ahora = uy("2027-03-01T10:15:00");
  assert.equal(
    vencimientoEnHorario(LUN_A_VIE_9_A_18, ZONA, ahora).toISOString(),
    uy("2027-03-01T12:15:00").toISOString(),
  );
});

test("vencimientoEnHorario: con la sede cerrada, vence 2 h después de que abre", () => {
  // viernes 20:00 → abre el lunes a las 9 → vence el lunes a las 11
  assert.equal(
    vencimientoEnHorario(LUN_A_VIE_9_A_18, ZONA, uy("2027-03-05T20:00:00")).toISOString(),
    uy("2027-03-08T11:00:00").toISOString(),
  );
});

test("vencimientoEnHorario: sin horario cargado rige el de por defecto (lun-sáb 9-20)", () => {
  // domingo 15:00 → lunes 9 → 11
  assert.equal(
    vencimientoEnHorario([], ZONA, uy("2027-03-07T15:00:00")).toISOString(),
    uy("2027-03-08T11:00:00").toISOString(),
  );
});

test("bloqueo: turno de otro día → vence ese día a las 9 de la sede", () => {
  assert.equal(
    vencimientoDeTareaDeBloqueo(
      uy("2027-03-03T11:00:00"),
      ZONA,
      uy("2027-03-01T16:00:00"),
    ).toISOString(),
    uy("2027-03-03T09:00:00").toISOString(),
  );
});

test("bloqueo: turno de hoy → vence en 2 h", () => {
  assert.equal(
    vencimientoDeTareaDeBloqueo(
      uy("2027-03-01T17:00:00"),
      ZONA,
      uy("2027-03-01T10:00:00"),
    ).toISOString(),
    uy("2027-03-01T12:00:00").toISOString(),
  );
});

test("bloqueo: nunca vence después del turno", () => {
  // hoy, turno en 1 h → vence a la hora del turno
  assert.equal(
    vencimientoDeTareaDeBloqueo(
      uy("2027-03-01T11:00:00"),
      ZONA,
      uy("2027-03-01T10:00:00"),
    ).toISOString(),
    uy("2027-03-01T11:00:00").toISOString(),
  );
  // otro día, turno a las 8 → vence a las 8, no a las 9
  assert.equal(
    vencimientoDeTareaDeBloqueo(
      uy("2027-03-03T08:00:00"),
      ZONA,
      uy("2027-03-01T10:00:00"),
    ).toISOString(),
    uy("2027-03-03T08:00:00").toISOString(),
  );
});

test("bloqueo: bloqueo a la noche con un turno de mañana → vence mañana a las 9", () => {
  assert.equal(
    vencimientoDeTareaDeBloqueo(
      uy("2027-03-02T15:00:00"),
      ZONA,
      uy("2027-03-01T23:30:00"),
    ).toISOString(),
    uy("2027-03-02T09:00:00").toISOString(),
  );
});
