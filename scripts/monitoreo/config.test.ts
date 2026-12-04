import assert from "node:assert/strict";
import { test } from "node:test";
import { ErrorDeConfiguracion, leerConfiguracion, MODELO_DEL_CLIENTE_POR_DEFECTO } from "./config";

const BASE = {
  MONITOREO_API_URL: "https://api.example.test/",
  QA_API_SECRETO: "secreto-de-prueba-123",
  OPENROUTER_API_KEY_SIMULADOR: "key-de-prueba-456",
  MONITOREO_TALLER_AGENTE: "11111111-1111-4111-8111-111111111111",
};

test("con lo mínimo: los topes del diseño (US$ 0,15 y 0,50) y el modelo barato por defecto", () => {
  const c = leerConfiguracion(BASE);
  assert.equal(c.apiUrl, "https://api.example.test");
  assert.deepEqual(c.topes, { corridaUsd: 0.15, diaUsd: 0.5 });
  assert.equal(c.cliente.modelo, MODELO_DEL_CLIENTE_POR_DEFECTO);
  assert.deepEqual(c.pausaMs, { min: 5_000, max: 20_000 });
  assert.deepEqual(c.organizaciones, {
    taller: { agentId: BASE.MONITOREO_TALLER_AGENTE, tokenDelWidget: null },
  });
});

test("un error de configuración nombra la variable y nunca muestra un valor", () => {
  const sinSecreto: Record<string, string> = { ...BASE };
  delete sinSecreto.QA_API_SECRETO;
  assert.throws(
    () => leerConfiguracion({ ...sinSecreto, MONITOREO_TOPE_DIA_USD: "mucho" }),
    (e: unknown) => {
      assert.ok(e instanceof ErrorDeConfiguracion);
      assert.match(e.message, /QA_API_SECRETO/);
      assert.match(e.message, /MONITOREO_TOPE_DIA_USD/);
      for (const valor of [BASE.OPENROUTER_API_KEY_SIMULADOR, "mucho"]) {
        assert.ok(!e.message.includes(valor), "el mensaje no muestra valores");
      }
      return true;
    },
  );
});

test("sin ningún agente de QA, o con un token del widget sin origen, no arranca", () => {
  const sinAgente: Record<string, string> = { ...BASE };
  delete sinAgente.MONITOREO_TALLER_AGENTE;
  assert.throws(() => leerConfiguracion(sinAgente), /MONITOREO_TALLER_AGENTE/);
  assert.throws(
    () => leerConfiguracion({ ...BASE, MONITOREO_TALLER_TOKEN_WIDGET: "token" }),
    /MONITOREO_ORIGEN_WIDGET/,
  );
  assert.throws(
    () => leerConfiguracion({ ...BASE, MONITOREO_PAUSA_MIN_MS: "9", MONITOREO_PAUSA_MAX_MS: "1" }),
    /MONITOREO_PAUSA_MIN_MS/,
  );
});
