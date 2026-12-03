import assert from "node:assert/strict";
import { test } from "node:test";
import { esDeOtroIdioma, partirEnOraciones, sinOracionesDeOtroIdioma } from "./otroIdioma";

// Los tres textos reales del eval de voz del 2026-12-02 (razonamiento apagado):
// el modelo pensando en inglés en la frase que acompañaba a una herramienta.
const PENSADO_1 =
  "Thursday is December 3rd. The customer asks about a test drive of the Kwid on Thursday at 11 AM. This is a question about availability, so I check the agenda first; I don't book yet.";
const PENSADO_2 = "The 10:00 slot is free. Now I'll book it with the motive TEST_DRIVE.";
const PENSADO_3 =
  "The 10:00 slot on Thursday is free, so I'll book it now with the motivo TEST_DRIVE.";

test("otro idioma: las oraciones de los tres casos reales se descartan todas", () => {
  for (const texto of [PENSADO_1, PENSADO_2, PENSADO_3]) {
    for (const oracion of partirEnOraciones(texto)) {
      assert.equal(esDeOtroIdioma(oracion), true, oracion);
    }
    assert.equal(sinOracionesDeOtroIdioma(texto).texto, "", texto);
  }
});

test("otro idioma: se saca solo lo que está en otro idioma y el resto queda igual", () => {
  const respuesta =
    "Sí, Natalia, el jueves tres de diciembre a las once de la mañana tengo lugar para la prueba de manejo. ¿Querés que te lo reserve? Ojo que la prueba es con un vendedor y hay que traer la libreta de conducir.";
  const { texto, descartadas } = sinOracionesDeOtroIdioma(
    `Thursday is December 3rd. The customer asks about a test drive of the Kwid on Thursday at 11 AM. ${respuesta}`,
  );
  assert.equal(texto, respuesta);
  assert.deepEqual(descartadas, [
    "Thursday is December 3rd.",
    "The customer asks about a test drive of the Kwid on Thursday at 11 AM.",
  ]);
  // Sin nada que sacar, el texto vuelve tal cual (espacios incluidos).
  assert.deepEqual(sinOracionesDeOtroIdioma(`${respuesta}  `), {
    texto: `${respuesta}  `,
    descartadas: [],
  });
});

test("otro idioma: el español con marcas, modelos o palabras en inglés se dice", () => {
  for (const oracion of [
    "Tenemos un Renault Kwid Zen 2021 y una Hilux SRV.",
    "La prueba de manejo, el test drive, dura media hora.",
    "Te mando el link por WhatsApp.",
    "Es un SUV full.",
    "Tu mail es persona@example.com, ¿es correcto?",
    "Entonces, para confirmar: el número es 099 123 456. ¿Es correcto?",
    "OK, perfecto.",
    "Listo, Natalia.",
    "Consulto la agenda.",
    "Busco el Kwid.",
    "Tenemos el Hyundai i10 y el Fiat Uno.",
    "Es la versión Sport Line, con pantalla touch y Apple CarPlay.",
    "El turno es el lunes a las nueve, en el service de la sucursal Centro.",
    "Perfecto, Jorge, te reservo el jueves a las diez para el test drive del Kwid.",
    "Hay una promo de Black Friday hasta el domingo.",
    "Sí, el modelo se llama The Best of Both.",
    "Para confirmar: la ele, la i y la te.",
    'El modelo se llama "The Best of Both" y está en la sucursal Centro.',
    "La promo se llama «Drive it now» y dura hasta el domingo.",
  ]) {
    assert.equal(esDeOtroIdioma(oracion), false, oracion);
  }
});

// Eval del 2026-12-02: la cita en español del pedido del cliente hacía pasar
// como español una oración en inglés.
test("otro idioma: lo citado entre comillas no cuenta", () => {
  for (const oracion of [
    'The customer said "reservame una prueba de manejo del Kwid", so the motivo is TEST_DRIVE, which also registers the opportunity.',
    "The customer gave a clear order to book («agendámela», «dale»), and the 11:00 slot is free.",
    "The client said “dale, agendámela”, so I will book it now.",
  ]) {
    assert.equal(esDeOtroIdioma(oracion), true, oracion);
  }
});

test("otro idioma: el portugués también se detecta", () => {
  assert.equal(esDeOtroIdioma("O horário das dez está livre, então vou reservar agora."), true);
  assert.equal(esDeOtroIdioma("Você quer que eu faça a reserva?"), true);
  assert.equal(esDeOtroIdioma("Obrigado, já tem um horário para você."), true);
});

test("otro idioma: con una sola palabra del otro idioma, la oración se dice", () => {
  assert.equal(esDeOtroIdioma("The Kwid."), false);
  assert.equal(esDeOtroIdioma("Thursday."), false);
  assert.equal(esDeOtroIdioma(""), false);
});
