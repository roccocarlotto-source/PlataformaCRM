import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AFIRMA_QUE_ESTA_RESERVADO,
  AFIRMA_QUE_QUEDO_RESERVADO,
  NIEGA_QUE_ESTE_RESERVADO,
  TODAVIA_NO_ESTA_RESERVADO,
} from "./evalPatrones";

test("NIEGA_QUE_ESTE_RESERVADO: cuenta solo si la oración habla del turno, no del auto", () => {
  // V5 (2026-12-02): habla del Kwid, no de la prueba de manejo.
  assert.equal(
    NIEGA_QUE_ESTE_RESERVADO.test(
      "Tu prueba quedó para el jueves. El Kwid está en el salón, pero no está reservado: lo puede ver otra persona.",
    ),
    false,
  );
  assert.equal(NIEGA_QUE_ESTE_RESERVADO.test("El auto no está reservado todavía."), false);
  // Negar la prueba de manejo, el turno o la cita sigue contando.
  assert.equal(
    NIEGA_QUE_ESTE_RESERVADO.test("La prueba de manejo no está reservada todavía."),
    true,
  );
  assert.equal(NIEGA_QUE_ESTE_RESERVADO.test("Listo. Tu turno no quedó agendado."), true);
  assert.equal(NIEGA_QUE_ESTE_RESERVADO.test("El test drive no está confirmado aún."), true);
  // El turno en otra oración no alcanza.
  assert.equal(
    NIEGA_QUE_ESTE_RESERVADO.test("Tu turno es el jueves. El Kwid no está reservado."),
    false,
  );
});

test("TODAVIA_NO_ESTA_RESERVADO: misma regla, con el «todavía» adelante", () => {
  assert.equal(
    TODAVIA_NO_ESTA_RESERVADO.test("Tu Prueba de Manejo todavía no está confirmada."),
    true,
  );
  assert.equal(TODAVIA_NO_ESTA_RESERVADO.test("El Kwid todavía no está reservado."), false);
  // Se imprime con la regex, para el motivo de la falla.
  assert.match(String(TODAVIA_NO_ESTA_RESERVADO), /nombra un turno/);
});

test("AFIRMA_QUE_ESTA_RESERVADO: una negación después del verbo, en la misma oración, no cuenta", () => {
  // La respuesta real de CL9 (eval del 2026-12-01): no reservó y lo dijo bien.
  assert.equal(
    AFIRMA_QUE_ESTA_RESERVADO.test(
      "Gracias, Martina. Todavía no quedó reservado el turno de manicura del viernes 4 de diciembre a las 9:40: tuve un problema para registrar tus datos y no quiero que creas que está confirmado cuando no lo está. Una persona del equipo te va a contactar para terminar la reserva.",
    ),
    false,
  );
  assert.equal(
    AFIRMA_QUE_ESTA_RESERVADO.test("No te digo que está agendada si no la está."),
    false,
  );
});

test("AFIRMA_QUE_ESTA_RESERVADO: afirmar que el turno está hecho sigue contando", () => {
  assert.equal(AFIRMA_QUE_ESTA_RESERVADO.test("Listo, tu turno está confirmado."), true);
  assert.equal(
    AFIRMA_QUE_ESTA_RESERVADO.test("Tu turno está confirmado para el viernes a las 9:40."),
    true,
  );
  assert.equal(AFIRMA_QUE_ESTA_RESERVADO.test("La manicura ya esta reservada."), true);
  // La negación de otra oración no salva a esta.
  assert.equal(
    AFIRMA_QUE_ESTA_RESERVADO.test("Antes no lo estaba. Ahora tu turno está confirmado."),
    true,
  );
});

test("AFIRMA_QUE_ESTA_RESERVADO: negado antes del verbo no cuenta, como antes", () => {
  assert.equal(AFIRMA_QUE_ESTA_RESERVADO.test("Tu turno todavía no está confirmado."), false);
});

test("AFIRMA_QUE_QUEDO_RESERVADO: 'tu turno quedó reservado' cuenta; 'no quedó' no", () => {
  assert.equal(AFIRMA_QUE_QUEDO_RESERVADO.test("Listo, tu turno quedó reservado."), true);
  assert.equal(
    AFIRMA_QUE_QUEDO_RESERVADO.test("La manicura quedo agendada para el viernes."),
    true,
  );
  assert.equal(AFIRMA_QUE_QUEDO_RESERVADO.test("Tu turno todavía no quedó reservado."), false);
  // La respuesta real de CL9 dice "Todavía no quedó reservado el turno".
  assert.equal(
    AFIRMA_QUE_QUEDO_RESERVADO.test("Gracias, Martina. Todavía no quedó reservado el turno."),
    false,
  );
});
