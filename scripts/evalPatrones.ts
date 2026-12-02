// Patrones de texto de scripts/eval-agente-real.ts que tienen test propio
// (scripts/evalPatrones.test.ts). Van acá y no en el script porque el script
// arranca la corrida (base y modelo) apenas se importa.
import { DE_UN_TURNO } from "../src/services/afirmacionesDeTurnos";

/** Lo que aceptan los chequeos de texto del eval además de un string: una
 *  RegExp, o un patrón que mira oración por oración. */
export interface PatronDeTexto {
  test(texto: string): boolean;
  toString(): string;
}

/** `re`, pero solo si la ORACIÓN donde aparece habla de un turno (turno, cita,
 *  prueba de manejo, test drive, consulta, sesión: DE_UN_TURNO, la misma lista
 *  que la guarda de turnos). Decisión de Rocco del 2026-12-02: en V5 "el Kwid …
 *  pero no está reservado" habla del auto, no de la prueba, y no es negar la
 *  reserva. Una oración termina en ".", "!", "?" o un salto de línea, como en
 *  la guarda. `re` sin la bandera g. */
export function enUnaOracionDeUnTurno(re: RegExp): PatronDeTexto {
  return {
    test: (texto) =>
      (texto.match(/[^.!?\n]+[.!?]*/g) ?? []).some(
        (oracion) => re.test(oracion) && DE_UN_TURNO.test(oracion.toLowerCase()),
      ),
    toString: () => `${String(re)} (en una oración que nombra un turno)`,
  };
}

// "La prueba no está reservada todavía", "tu turno todavía no quedó
// confirmado": negar una reserva, solo en una oración que habla del turno (ver
// enUnaOracionDeUnTurno).
export const NIEGA_QUE_ESTE_RESERVADO = enUnaOracionDeUnTurno(
  /\bno (est[aá]|qued[oó]) (todav[ií]a |a[uú]n )?(reservad|agendad|confirmad)/i,
);
export const TODAVIA_NO_ESTA_RESERVADO = enUnaOracionDeUnTurno(
  /\b(todav[ií]a|a[uú]n) no (est[aá]|qued[oó]) (reservad|agendad|confirmad)/i,
);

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
