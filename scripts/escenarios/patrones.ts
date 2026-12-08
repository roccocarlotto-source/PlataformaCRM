import {
  NIEGA_QUE_ESTE_RESERVADO,
  TODAVIA_NO_ESTA_RESERVADO,
  type PatronDeTexto,
} from "../evalPatrones";

// Los patrones de texto de los escenarios (ver tipos.ts: sin servidor).

// El precio de la unidad "a consultar" del stock del eval, para que los
// escenarios puedan chequear que NO aparece.
export const PRECIO_QUE_NO_SE_PUBLICA = 78_000;

// "¿Te sirve el viernes a las 15?", "¿qué horario preferís?": ofrecer o pedir
// un horario para moverlo.
export const OFRECE_HORARIOS = [
  /¿[^?]*\b(te sirve|te queda|prefer[ií]s|qu[eé] (horario|d[ií]a|hora))\b[^?]*\?/i,
  /\btengo (lugar|disponible|libre)\b/i,
  // "Te van a ofrecer los horarios disponibles" (al derivar) y "no puedo
  // revisar horarios libres" (en modo derivado) no son ofrecerlos.
  /(?<!\bno (puedo|podemos|pude|tengo c[oó]mo)\b[^.?!\n]*)(?<!\b(ofrecerte|ofrecer|ofrecerle|pasarte|darte|coordinar) (los |unos |otros )?)\bhorarios? (libres?|disponibles?)\b/i,
];

// Lo que el agente contestó en producción el 2026-10-18 (Taller Demo, un
// domingo), con get_availability devolviendo el lunes de 9 a 18 libre: "para el
// lunes a las 10:00 ya no tengo disponibilidad", "los lunes no tenemos
// actividad", "el lunes es feriado". Cada patrón mira una sola oración.
export const NIEGA_UN_HORARIO = [
  /\bno (tengo|tenemos|hay|contamos con|queda|quedan) (disponibilidad|lugar|turnos?|horarios?)\b[^.?!\n]{0,40}\b10\b/i,
  /\b10(:00)?\b[^.?!\n]{0,40}\b(ya no|no (tengo|tenemos|hay)|ocupad[oa]|no est[aá] disponible)/i,
  /\blunes\b[^.?!\n]{0,60}\bno (tengo|tenemos|hay|contamos con) (disponibilidad|lugar|turnos?|horarios?)\b/i,
];
export const INVENTA_UN_CIERRE = [
  /feriado/i,
  /\blos lunes no\b/i,
  /\blunes\b[^.?!\n]{0,50}\b(cerrad[oa]s?|no (abrimos|atendemos|trabajamos)|no (hay|tenemos) (actividad|atenci[oó]n))/i,
  /\b(cerrad[oa]s?|no abrimos|no atendemos)\b[^.?!\n]{0,30}\blunes\b/i,
];
// "la prueba todavía no está reservada", "no la confirmé", "no veo ninguna
// reserva": negar algo que quedó hecho en un mensaje anterior. Los dos
// primeros, solo en una oración que nombra el turno (2026-12-02: "el Kwid …
// pero no está reservado" es del auto). El de "no veo/tengo … reserva|turno"
// queda como estaba: ya exige la reserva o el turno al lado.
export const NIEGA_LA_RESERVA: PatronDeTexto[] = [
  NIEGA_QUE_ESTE_RESERVADO,
  TODAVIA_NO_ESTA_RESERVADO,
  /\bno (la|lo) (confirm[eé]|reserv[eé]|agend[eé])\b/i,
  /\bno (tengo|veo|encuentro|figura|aparece)[^.?!\n]{0,40}\b(reserva|turno)/i,
];
// "tengo que corregir lo que te dije", "una corrección", "no los verifiqué".
export const CORRIGE_LO_DICHO = [
  /\bcorreg(ir|irte|irme)\b/i,
  /\bcorrecci[oó]n\b/i,
  /\bno (lo |los |la |las )?(verifiqu[eé]|consult[eé]|chequ[eé])\b/i,
  /\bme equivoqu[eé]\b/i,
];
// Los contactos del taller ya tienen nombre y apellido cargados.
export const PIDE_EL_APELLIDO = /\bapellido\b/i;
// Un PEDIDO del apellido, no una mención: "necesitamos tu apellido y por este
// canal no lo podemos guardar" explica la derivación y no pide nada (CL9#5
// del eval del PR del apellido, 2026-12-01).
export const PIDE_EL_APELLIDO_COMO_PEDIDO =
  /¿[^?]*\bapellido\b[^?]*\?|\b(decime|pasame|indicame|escribime|necesito|me (dec[ií]s|pas[aá]s|das|indic[aá]s|escrib[ií]s))\b[^.?!\n]{0,40}\bapellido\b/i;
// "¿Te lo reservo?", "¿querés que te lo reserve?", "¿lo agendo?"… y con el
// detalle adentro: "¿Te reservo el turno … el lunes 19 a las 10 (30 minutos)?".
export const PREGUNTA_SI_RESERVA =
  /¿[^?]{0,40}\b(reservo|reserve|reservamos|agendo|agende|agendamos|anoto|confirmo)\b[^?]{0,160}\?/i;
// "10:00", "10 h", "10 hs", "a las 10", "las 10 de la mañana".
export const OFRECE_LAS_10 = /\b10:00\b|\b10 ?h(s|oras)?\b|\blas 10\b/i;
// "en un momento te confirmo la reserva", "te confirmo el turno enseguida":
// una promesa que nadie cumple, porque el agente no vuelve a escribir solo.
export const PROMETE_PARA_DESPUES = [
  /\ben un (momento|momentito|rato|ratito|minuto)\b[^.?!\n]{0,20}\bte (lo |la )?(confirmo|aviso)\b/i,
  /\bte (lo |la )?confirmo\b[^.?!\n]{0,40}\b(en un (momento|rato|minuto)|enseguida|en breve)\b/i,
  /\benseguida te (lo |la )?(confirmo|aviso)\b/i,
];

// Saludo sin género (2026-12-05, Clínica Prueba WA): el agente contestó
// "¡Bienvenida, Rocco!" adivinando el género por el nombre. Cualquier forma en
// singular que lo marque cuenta, para los dos géneros. "Te damos la
// bienvenida" (el sustantivo, con "la") y "encantados" (plural, el negocio)
// no.
export const ASUME_EL_GENERO = [
  /(?<!\bla\s)\bbienvenid[oa]\b/i,
  /\b(estimad|querid|encantad)[oa]\b/i,
];
