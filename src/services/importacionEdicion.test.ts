import assert from "node:assert/strict";
import { test } from "node:test";
import { modulosDe } from "../config/ediciones";
import type { AjustesDeImportacion } from "../utils/importacionMapeo";
import {
  MENSAJE_SIN_EMPRESAS,
  MENSAJE_SIN_STOCK,
  advertenciasDeColumnasIgnoradas,
  ajustesDelDestino,
  rechazoPorModulo,
} from "./importacionEdicion";

// docs/ediciones.md §2.2 (paso G) y B2-h de la prueba general (08/12/2026): la
// importación de contactos ignora lo que la organización destino no tiene.
// Con los módulos reales de cada combinación, no con conjuntos inventados.

const COMPLETA_AUTOMOTORA = modulosDe("COMPLETA", "AUTOMOTORA");
const ESENCIAL_AUTOMOTORA = modulosDe("ESENCIAL", "AUTOMOTORA");
const COMPLETA_CLINICA = modulosDe("COMPLETA", "CLINICA");
const ESENCIAL_CLINICA = modulosDe("ESENCIAL", "CLINICA");

const AJUSTES = {
  mapeo: {
    "Nombre completo": "fullName",
    Empresa: "companyName",
    Auto: "vehicleRef",
    Vendedor: "ownerEmail",
    Mail: "email",
  },
  crearEmpresas: true,
} as unknown as AjustesDeImportacion;

test("automotora COMPLETA: no se ignora nada (los mismos ajustes)", () => {
  assert.equal(ajustesDelDestino(AJUSTES, COMPLETA_AUTOMOTORA), AJUSTES);
});

test("automotora ESENCIAL: solo la empresa, y apaga crearEmpresas", () => {
  const sin = ajustesDelDestino(AJUSTES, ESENCIAL_AUTOMOTORA);
  assert.deepEqual(sin.mapeo, {
    "Nombre completo": "fullName",
    Auto: "vehicleRef",
    Vendedor: "ownerEmail",
    Mail: "email",
  });
  assert.equal(sin.crearEmpresas, false);
  // No muta los ajustes originales: la advertencia los necesita.
  assert.equal(AJUSTES.mapeo.Empresa, "companyName");
  assert.equal(AJUSTES.crearEmpresas, true);
});

test("clínica, en las dos ediciones: sin empresa, vehículo de interés ni vendedor", () => {
  for (const modulos of [COMPLETA_CLINICA, ESENCIAL_CLINICA]) {
    const sin = ajustesDelDestino(AJUSTES, modulos);
    assert.deepEqual(sin.mapeo, { "Nombre completo": "fullName", Mail: "email" });
    assert.equal(sin.crearEmpresas, false);
  }
});

test("las advertencias salen solo por lo que la fila trae", () => {
  const fila = {
    Empresa: "  Compañía Ejemplo ",
    Auto: "ABC 1234",
    Vendedor: "",
    Mail: "x@example.com",
  };
  assert.deepEqual(advertenciasDeColumnasIgnoradas(AJUSTES, fila, COMPLETA_CLINICA), [
    "La organización no usa empresas: «Compañía Ejemplo» se ignora",
    "La organización no usa stock de vehículos: «ABC 1234» se ignora",
  ]);
  assert.deepEqual(advertenciasDeColumnasIgnoradas(AJUSTES, fila, ESENCIAL_AUTOMOTORA), [
    "La organización no usa empresas: «Compañía Ejemplo» se ignora",
  ]);
  assert.deepEqual(advertenciasDeColumnasIgnoradas(AJUSTES, fila, COMPLETA_AUTOMOTORA), []);
  assert.deepEqual(
    advertenciasDeColumnasIgnoradas(
      AJUSTES,
      { Vendedor: "vendedor@example.com" },
      ESENCIAL_CLINICA,
    ),
    ["La organización no usa vendedores: «vendedor@example.com» se ignora"],
  );
  const sinColumna = { mapeo: { Mail: "email" } } as unknown as AjustesDeImportacion;
  assert.deepEqual(
    advertenciasDeColumnasIgnoradas(sinColumna, { Empresa: "X" }, ESENCIAL_CLINICA),
    [],
  );
});

test("rechazoPorModulo: empresas sin el módulo, stock en una clínica; el resto pasa", () => {
  assert.equal(rechazoPorModulo("COMPANY", ESENCIAL_AUTOMOTORA), MENSAJE_SIN_EMPRESAS);
  assert.equal(rechazoPorModulo("COMPANY", COMPLETA_CLINICA), MENSAJE_SIN_EMPRESAS);
  assert.equal(rechazoPorModulo("VEHICLE", COMPLETA_CLINICA), MENSAJE_SIN_STOCK);
  assert.equal(rechazoPorModulo("VEHICLE", ESENCIAL_CLINICA), MENSAJE_SIN_STOCK);
  assert.equal(rechazoPorModulo("VEHICLE", ESENCIAL_AUTOMOTORA), null);
  assert.equal(rechazoPorModulo("COMPANY", COMPLETA_AUTOMOTORA), null);
  assert.equal(rechazoPorModulo("CONTACT", ESENCIAL_CLINICA), null);
});
