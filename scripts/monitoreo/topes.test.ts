import assert from "node:assert/strict";
import { test } from "node:test";
import { COSTO_ESTIMADO_DE_UNA_CONVERSACION_USD, ControlDeGasto } from "./topes";

const TOPES = { corridaUsd: 0.15, diaUsd: 0.5 };
const DIA_VACIO = { agentesUsd: 0, clienteUsd: 0 };
const casi = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);

test("corta ANTES de la conversación que pasaría el tope de la corrida", () => {
  const g = new ControlDeGasto(TOPES);
  assert.equal(g.antesDeOtra(DIA_VACIO), null);
  g.sumarAgente(0.125);
  g.sumarCliente(0.01);
  assert.ok(0.135 + COSTO_ESTIMADO_DE_UNA_CONVERSACION_USD > 0.15);
  assert.equal(g.antesDeOtra(DIA_VACIO), "tope-de-la-corrida");
});

test("el del día suma los agentes de QA y la key del simulador", () => {
  const g = new ControlDeGasto(TOPES);
  assert.equal(g.antesDeOtra({ agentesUsd: 0.3, clienteUsd: 0.19 }), "tope-del-dia");
  assert.equal(g.antesDeOtra({ agentesUsd: 0.3, clienteUsd: 0.1 }), null);
});

test("si OpenRouter no informa el gasto del día de la key, cuenta al menos el de esta corrida", () => {
  const g = new ControlDeGasto(TOPES);
  g.sumarCliente(0.05);
  casi(g.totalDelDia({ agentesUsd: 0.1, clienteUsd: null }), 0.15);
  // Lo que informa OpenRouter ya incluye lo de esta corrida: no se suma dos veces.
  casi(g.totalDelDia({ agentesUsd: 0.1, clienteUsd: 0.2 }), 0.3);
});

test("una llamada sin costo informado se cuenta aparte", () => {
  const g = new ControlDeGasto(TOPES);
  g.sumarCliente(null);
  g.sumarAgente(0.01, 2);
  assert.equal(g.sinCosto, 3);
  assert.equal(g.corrida.totalUsd, 0.01);
});
