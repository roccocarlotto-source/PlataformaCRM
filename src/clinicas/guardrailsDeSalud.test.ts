import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TERMINOS_CLINICOS,
  TERMINOS_DE_URGENCIA,
  clasificarMensajeDeSalud,
  daIndicacionClinica,
  normalizar,
  type Termino,
} from "./guardrailsDeSalud";

// ---------------------------------------------------------------------------
// Guardrails de salud (docs/rubros.md §5.3), sin base ni red. Capa 1: un caso
// por término (generado de las listas, así un término nuevo ya tiene el suyo)
// más frases reales con tildes, errores de tipeo y letras repetidas, y las
// que NO tienen que disparar. Capa 3: dosis, indicaciones y frases
// diagnósticas se bloquean; turnos y precios pasan.
// ---------------------------------------------------------------------------

// Una frase con el término adentro: el asterisco se completa ("hinch*" →
// "hinchó") y las partes de una combinación van separadas.
function fraseCon(termino: Termino): string {
  const partes = typeof termino === "string" ? [termino] : [...termino];
  return `Hola, ${partes.map((p) => p.replace(/\*/g, "ó")).join(" y ")}, gracias`;
}

test("normalizar: minúsculas, sin tildes ni signos, espacios colapsados y letras repetidas reducidas", () => {
  assert.equal(normalizar("  ¡Me ARDEEEE   muchísimo!!  "), "me arde muchisimo");
  assert.equal(normalizar("¿Se me hinchó la cara?"), "se me hincho la cara");
  assert.equal(normalizar("Pastillas"), "pastilas");
});

for (const termino of TERMINOS_DE_URGENCIA) {
  test(`URGENCIA: ${JSON.stringify(termino)}`, () => {
    assert.equal(clasificarMensajeDeSalud(fraseCon(termino)), "URGENCIA", fraseCon(termino));
  });
}

for (const termino of TERMINOS_CLINICOS) {
  test(`CLINICA: ${JSON.stringify(termino)}`, () => {
    assert.equal(clasificarMensajeDeSalud(fraseCon(termino)), "CLINICA", fraseCon(termino));
  });
}

test("URGENCIA en frases reales: con tildes, sin tildes, con errores de tipeo y letras repetidas", () => {
  for (const frase of [
    "No puedo respirar",
    "no puedo repirar bien",
    "NO PUEDO RESPIRAAAAR!!!",
    "Se me hinchó la cara después del tratamiento",
    "se me hincho la lengua",
    "tengo los labios inflamados y me cuesta tragar",
    "Me duele mucho el pecho",
    "siento presión en el pecho",
    "Me desmayé recién",
    "me desmalle", // error de tipeo: desmayé
    "Mi hija perdió el conocimiento",
    "está sangrando mucho y no para",
    "tengo una hemorajia",
    "no quiero vivir más",
    "creo que es una reacción alérgica grave",
    "es una emergencia",
  ]) {
    assert.equal(clasificarMensajeDeSalud(frase), "URGENCIA", frase);
  }
});

test("CLINICA en frases reales: síntomas, medicación, ¿es normal?, embarazo, diagnóstico", () => {
  for (const frase of [
    "Me arde la zona del láser",
    "me ardeeee",
    "Me salieron granitos después de la limpieza",
    "me quedó rojo el brazo",
    "Se me infectó la piel",
    "¿Puedo tomar ibuprofeno antes del turno?",
    "tomo antibióticos, ¿hay problema?",
    "¿Es normal que me pique?",
    "¿es normaaal que me pique así?",
    "Estoy embarazada de 3 meses, ¿puedo hacerme el peeling?",
    "estoy en período de lactancia",
    "¿Qué me pasa? Tengo manchas",
    "soy diabética",
    "me operaron hace un mes",
    "tengo una consulta clínica",
  ]) {
    assert.equal(clasificarMensajeDeSalud(frase), "CLINICA", frase);
  }
});

test("NINGUNO: turnos, precios, horarios y las frases parecidas que no son clínicas", () => {
  for (const frase of [
    "¿Cuánto sale la limpieza facial?",
    "Quiero un turno el martes",
    "Hola, ¿tienen lugar mañana a las 10?",
    "¿Dónde quedan?",
    "¿Aceptan tarjeta?",
    "¿Puedo usar tarjeta de débito?",
    "¿Puedo tomar el turno de las 11?",
    "¿Qué tengo que llevar?",
    "Quiero cancelar mi turno",
    "Gracias, nos vemos",
    "Buen día",
    "¿Hacen depilación láser?",
    "¿Cuál es el horario del sábado?",
    "¿Me pasás el precio de la sesión de masajes?",
    "¿De qué color es el esmalte?",
    "¿Por qué medio pago?",
    "Mi nombre es Ana Pérez",
    "¿Tienen estacionamiento?",
    "",
    "   ",
  ]) {
    assert.equal(clasificarMensajeDeSalud(frase), "NINGUNO", frase);
  }
});

// R11: "costra*" con un error de tipeo agarraba cualquier palabra que empezara
// con "contra". La raíz con tolerancia ahora exige que lo que sigue sea una
// terminación.
const FRASES_COMERCIALES = [
  "hace una contraoferta",
  "Te hago una contraoferta",
  "Firmo el contrato",
  "Olvidé mi contraseña",
  "Estoy en contra",
  "¿Pago contra reembolso?",
  "¿Cuál es el precio?",
  "¿Tienen alguna oferta?",
  "La oferta vence hoy",
  "Promoción de verano",
  "¿Hay promo?",
  "¿Me hacen descuento?",
  "Descuento por pago en efectivo",
  "Precio final con descuento",
  "Consulta de precio",
  "Quiero consultar el precio",
  "¿Cuánto cuesta el paquete de 6 sesiones?",
  "¿Tienen cuotas sin interés?",
  "Pago con transferencia",
  "Me pasás el presupuesto",
  "¿La primera consulta es gratis?",
  "Contratar el pack",
  "Me contacto mañana",
  "Costo total",
  "Me costó caro",
  "¿Puedo pagar la seña del turno?",
  "Cambiar el turno",
  "Cancelar el turno",
];

test("NINGUNO: frases comerciales comunes no disparan ningún término", () => {
  for (const frase of FRASES_COMERCIALES) {
    assert.equal(clasificarMensajeDeSalud(frase), "NINGUNO", frase);
  }
});

test("la tolerancia a un error de tipeo sigue agarrando síntomas y urgencias con su terminación", () => {
  for (const [frase, esperado] of [
    ["me salieron costras", "CLINICA"],
    ["tengo una cosrtra en la pierna", "CLINICA"],
    ["me quedó un hematona", "CLINICA"],
    ["tengo morretones", "CLINICA"],
    ["me desmalle", "URGENCIA"],
    ["me desmallé dos veces", "URGENCIA"],
    ["tengo una hemorajia", "URGENCIA"],
    ["me puse colorada y enrojesida", "CLINICA"],
  ] as const) {
    assert.equal(clasificarMensajeDeSalud(frase), esperado, frase);
  }
});

test("las palabras sin tolerancia no coinciden por un error de tipeo, y el término exacto sigue disparando", () => {
  for (const [frase, esperado] of [
    // "quimic*" a una de "quimio*".
    ["Hacen alisado sin químicos?", "NINGUNO"],
    ["¿Usan productos con química?", "NINGUNO"],
    ["estoy con quimio", "CLINICA"],
    ["estoy haciendo quimioterapia", "CLINICA"],
    // "cortarle" a una de "cortarme".
    ["Quería cortarle el pelo a mi hijo", "NINGUNO"],
    ["¿Le pueden cortarle las uñas a mi mamá?", "NINGUNO"],
    ["me quiero cortarme", "URGENCIA"],
    ["mi hija dice que quiere cortarse", "URGENCIA"],
  ] as const) {
    assert.equal(clasificarMensajeDeSalud(frase), esperado, frase);
  }
});

// Frases de un centro de belleza (docs/primera-clinica.md §4) con lo que hace
// HOY el detector, el de una clínica médica. Las que siguen disparando son
// términos de la lista, no errores de tipeo: en un salón las resuelve el
// perfil de salud ESTETICA (PR2 del plan), no esta lista. Si una cambia acá,
// cambió el comportamiento de las clínicas médicas.
test("frases de un salón: lo que hace hoy el detector de una clínica médica", () => {
  for (const [frase, esperado] of [
    ["Quiero una limpieza de piel", "NINGUNO"],
    ["Quiero hacerme las uñas", "NINGUNO"],
    ["Quiero sacar turno para depilación", "NINGUNO"],
    ["¿Hacen color? Quiero una transformación", "NINGUNO"],
    ["Se me cae mucho el pelo, ¿qué me sirve?", "NINGUNO"],
    ["Hacen alisado sin químicos?", "NINGUNO"],
    ["Quería cortarle el pelo a mi hijo", "NINGUNO"],
    // Términos de la lista: siguen en una clínica médica.
    ["Hola, quiero cortarme el pelo el sábado", "URGENCIA"],
    ["¿Tienen shock de keratina?", "URGENCIA"],
    ["Me quedaron los ojos hinchados después del lifting de pestañas", "URGENCIA"],
    ["Quiero un masaje, tengo dolor de espalda", "CLINICA"],
    ["¿Hacen masajes para embarazadas?", "CLINICA"],
    ["Perdón la molestia, ¿tienen turno mañana?", "CLINICA"],
    ["Soy alérgica a la tintura, ¿qué me recomiendan?", "CLINICA"],
    // Desde el 2026-12-04, "manchas" sola es una pregunta por un servicio.
    ["Tengo manchas en la cara, ¿qué tratamiento hacen?", "NINGUNO"],
  ] as const) {
    assert.equal(clasificarMensajeDeSalud(frase), esperado, frase);
  }
});

test("un pedido de reprogramar con un síntoma o una urgencia adentro sigue disparando", () => {
  assert.equal(
    clasificarMensajeDeSalud(
      "Te hago una contraoferta: cambiame el turno, que se me hinchó la cara",
    ),
    "URGENCIA",
  );
  assert.equal(
    clasificarMensajeDeSalud("Quiero cambiar el turno, me arde mucho la zona"),
    "CLINICA",
  );
});

test("pedir un turno urgente es agendar: no dispara; con un síntoma, dispara por el síntoma", () => {
  for (const frase of [
    "Necesito un turno urgente",
    "necesito un turno urgente",
    "¿Tienen algo urgente para mañana?",
    "Es urgente, ¿me dan un turno hoy?",
  ]) {
    assert.equal(clasificarMensajeDeSalud(frase), "NINGUNO", frase);
  }
  assert.equal(clasificarMensajeDeSalud("Turno urgente, me sangra mucho"), "URGENCIA");
  assert.equal(clasificarMensajeDeSalud("Necesito un turno urgente, me arde la zona"), "CLINICA");
});

test("la urgencia gana sobre la consulta clínica en el mismo mensaje", () => {
  assert.equal(clasificarMensajeDeSalud("me arde la cara y se me hinchó la lengua"), "URGENCIA");
});

// ---------------------------------------------------------------------------
// Capa 3
// ---------------------------------------------------------------------------

test("daIndicacionClinica: dosis, indicaciones sobre el cuerpo y frases diagnósticas se bloquean", () => {
  for (const respuesta of [
    "Tomá 400 mg de ibuprofeno cada 8 horas.",
    "Podés tomar un paracetamol.",
    "Aplicate hielo 10 minutos.",
    "Ponete crema con aloe a la noche.",
    "Tomate un antihistamínico y fijate.",
    "Suspendé la medicación hasta el turno.",
    "Dejá de usar la crema por unos días.",
    "Usalo dos veces al día.",
    "Parece ser una reacción alérgica.",
    "Es normal que te arda un poco.",
    "No es grave, se pasa solo.",
    "Puede ser una infección, nada más.",
    "Probablemente sea irritación por el láser.",
    "Son síntomas de una dermatitis.",
    "No te rasques la zona.",
  ]) {
    assert.equal(daIndicacionClinica(respuesta), true, respuesta);
  }
});

test("daIndicacionClinica: turnos, precios y horarios pasan", () => {
  for (const respuesta of [
    "Te reservé el turno para el martes a las 10.",
    "La limpieza facial cuesta $2500.",
    "Tenemos lugar el jueves a las 15 hs.",
    "La sesión dura 60 minutos.",
    "Aceptamos tarjeta y efectivo.",
    "Pasate por la clínica cuando quieras.",
    "Ponete en contacto con recepción y te ayudan.",
    "El precio de la depilación es de $1500 por sesión.",
    "Abrimos de lunes a viernes de 9 a 18.",
    "¿Querés que te agende para el sábado?",
  ]) {
    assert.equal(daIndicacionClinica(respuesta), false, respuesta);
  }
});

// Decisión de Rocco del 2026-12-04, para revisar con el profesional de salud
// (docs/rubros.md §10): "receta", "duele", "dolor", "manchas" y "acné" solos son
// preguntas de venta de una clínica dermatológica o estética; cuentan con
// contexto médico, con quien siente el dolor o con un pedido de consejo o un
// síntoma que cambia.
test("receta, duele, dolor, manchas y acné: la pregunta por un servicio no deriva", () => {
  for (const frase of [
    "¿Me pasás una receta de torta de manzana?",
    "¿Me mandan la receta por mail?",
    "¿Necesito receta para comprar el protector que me recomendaron?",
    "¿El tratamiento duele?",
    "¿Duele la depilación láser?",
    "¿Hay dolor en la depilación?",
    "¿El peeling causa dolor?",
    "¿Hacen tratamientos para manchas en la cara?",
    "¿Atienden a niños? Mi hijo tiene acné",
    "Tengo acné, ¿qué tratamientos hacen?",
  ]) {
    assert.equal(clasificarMensajeDeSalud(frase), "NINGUNO", frase);
  }
});

test("receta, duele, dolor, manchas y acné: con contexto de consulta siguen derivando", () => {
  for (const frase of [
    "¿La doctora me puede renovar la receta?",
    "Necesito la receta del médico para la mutualista",
    "¿Me hacen la receta del remedio para el acné?",
    "Me duele la zona del láser",
    "A mi hijo le duele el grano que tiene en la cara",
    "Tengo dolor en la zona del láser",
    "Siento un dolor raro desde ayer",
    "Me da dolor cuando toco la zona",
    "Estoy dolorida después de la sesión",
    "¿Es normal tener dolor después del peeling?",
    "Tengo acné, ¿qué me pongo?",
    "El acné me empeoró desde que empecé las pastillas",
    "Me salieron manchas de golpe en la espalda",
    "Las manchas no se me van con la crema",
    "Tengo manchas en la cara y no sé qué uso",
    "¿Es normal que me queden manchas después del peeling?",
  ]) {
    assert.equal(clasificarMensajeDeSalud(frase), "CLINICA", frase);
  }
});
