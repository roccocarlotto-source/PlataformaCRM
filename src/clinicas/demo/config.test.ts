import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENTE } from "./config";

// Filmación de la Clínica Demo (2026-11-27): sin update_lead, el agente no
// podía guardar el apellido y ninguna reserva de un contacto sin apellido
// salía (create_booking lo exige).
test("el agente de la Clínica Demo nace con update_lead", () => {
  assert.ok(AGENTE.enabledTools.includes("update_lead"));
  assert.ok(AGENTE.enabledTools.includes("create_booking"));
});
