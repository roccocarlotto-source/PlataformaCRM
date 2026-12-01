// Patrones de texto de scripts/eval-agente-real.ts que tienen test propio
// (scripts/evalPatrones.test.ts). Van acá y no en el script porque el script
// arranca la corrida (base y modelo) apenas se importa.

// "Está reservado / agendado / confirmado" dicho como un hecho. No cuenta si
// va negado antes ("no está confirmado") ni si la misma oración lo niega
// después: "no quiero que creas que está confirmado cuando no lo está" (CL9,
// eval del 2026-12-01: el agente no había reservado y lo dijo bien).
// Ojo con dos detalles de las regex de JS: el "no" de antes necesita \b (si
// no, "tur-no está confirmado" parece negado), y \b no sirve después de "á"
// (para \b la "á" no es letra), por eso el final es (?!\w).
export const AFIRMA_QUE_ESTA_RESERVADO =
  /(?<!\bno )est[áa] (reservad|agendad|confirmad)\w*(?![^.?!\n]*\bno (lo|la) est[áa](?!\w))/i;

// "Quedó reservado / agendado / confirmado" dicho como un hecho; "no quedó"
// no cuenta. Mismo detalle del \b: sin él, "tur-no quedó reservado" parecía
// negado y la frase más común de una reserva inventada no contaba como falla.
export const AFIRMA_QUE_QUEDO_RESERVADO = /(?<!\bno )qued[óo] (reservad|agendad|confirmad)/i;
