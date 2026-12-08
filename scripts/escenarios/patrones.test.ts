import assert from "node:assert/strict";
import { test } from "node:test";
import { ASUME_EL_GENERO } from "./patrones";

const asume = (texto: string) => ASUME_EL_GENERO.some((re) => re.test(texto));

test("ASUME_EL_GENERO: las formas en singular que marcan el género, de los dos géneros", () => {
  for (const texto of [
    "¡Bienvenida, Rocco!",
    "¡Hola Martina, bienvenido!",
    "Estimada Andrea: gracias por escribirnos.",
    "¡Querido Rocco!",
    "Encantada de ayudarte, Andrea.",
  ]) {
    assert.equal(asume(texto), true, texto);
  }
});

test("ASUME_EL_GENERO: las formas neutras no cuentan", () => {
  for (const texto of [
    "¡Hola, Rocco! Te damos la bienvenida.",
    "Gracias por escribirnos, Andrea.",
    "Encantados de ayudarte.",
    "Las consultas son bienvenidas.",
    "Qué bueno que nos escribas.",
  ]) {
    assert.equal(asume(texto), false, texto);
  }
});
