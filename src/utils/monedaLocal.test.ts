import assert from "node:assert/strict";
import { test } from "node:test";
import {
  codigoDeMonedaLocal,
  lineaDeMonedaLocalParaElPrompt,
  monedaVisible,
  precioEnMonedaLocal,
} from "./monedaLocal";

test("la moneda local es la que no es USD: la preferida, o si es USD, la alternativa", () => {
  assert.equal(codigoDeMonedaLocal({ preferredCurrency: "UYU", alternateCurrency: "USD" }), "UYU");
  assert.equal(codigoDeMonedaLocal({ preferredCurrency: "USD", alternateCurrency: "UYU" }), "UYU");
  assert.equal(codigoDeMonedaLocal({ preferredCurrency: "ARS", alternateCurrency: null }), "ARS");
});

test("sin una moneda distinta de USD no hay moneda local: nunca se adivina", () => {
  assert.equal(codigoDeMonedaLocal({ preferredCurrency: "USD", alternateCurrency: null }), null);
  assert.equal(codigoDeMonedaLocal({ preferredCurrency: null, alternateCurrency: null }), null);
  assert.equal(codigoDeMonedaLocal({ preferredCurrency: "USD", alternateCurrency: "USD" }), null);
});

test("cómo se escribe cada moneda: $U en Uruguay, $ en Argentina; un código sin tabla se escribe tal cual", () => {
  assert.deepEqual(monedaVisible("UYU"), {
    codigo: "UYU",
    simbolo: "$U",
    nombre: "pesos uruguayos",
  });
  assert.equal(monedaVisible("ARS").simbolo, "$");
  assert.equal(monedaVisible("USD").simbolo, "US$");
  assert.deepEqual(monedaVisible("XYZ"), { codigo: "XYZ", simbolo: "XYZ", nombre: "XYZ" });
});

test("el precio en moneda local va con el símbolo adelante y el formato uruguayo", () => {
  const uyu = monedaVisible("UYU");
  assert.equal(precioEnMonedaLocal(43_168_000, uyu), "$U 43.168.000");
  assert.equal(precioEnMonedaLocal("1520.5", uyu), "$U 1.520,50");
});

test("la línea del prompt dice el código, cómo se escribe y que no se use otra", () => {
  const linea = lineaDeMonedaLocalParaElPrompt(monedaVisible("UYU"));
  assert.match(linea, /pesos uruguayos/);
  assert.match(linea, /exactamente así: «\$U 43\.168\.000»/);
  // El código aparece solo para prohibirlo (eval: "UYU $U 385.400").
  assert.match(linea, /No le agregues el código de la moneda \(UYU\) ni una barra invertida/);
});
