import assert from "node:assert/strict";
import { test } from "node:test";
import { MOTIVO_TURNO_NO_VIGENTE, MOTIVO_TURNO_YA_EMPEZO } from "./config";
import type { RecordatorioParaEnviar } from "./repository";
import { motivoParaNoMandar } from "./recordatorioWorker";

// ---------------------------------------------------------------------------
// La revalidación del recordatorio al MANDARLO. Al agendar ya se descarta un
// turno que empezó, pero la fila puede salir tarde (workers apagados, cola
// atrasada, reintentos) y el turno sigue CONFIRMED hasta el cierre automático:
// sin este control le preguntaría "¿venís?" a alguien cuyo turno ya empezó.
// Con teléfono y sin control de "turno futuro" (eso es del CONTROL), un
// recordatorio no toca la base: alcanza con la fila.
// ---------------------------------------------------------------------------

const INICIO = new Date("2027-03-01T13:00:00Z");

function recordatorio(cambios: { status?: string; startsAt?: Date } = {}): RecordatorioParaEnviar {
  return {
    organizationId: "11111111-1111-4111-8111-111111111111",
    contactId: "22222222-2222-4222-8222-222222222222",
    kind: "REMINDER",
    bookingStartsAt: INICIO,
    automation: { isActive: true, deletedAt: null },
    contact: { phone: "+59899000000", deletedAt: null, noInterestAt: null },
    booking: {
      status: cambios.status ?? "CONFIRMED",
      startsAt: cambios.startsAt ?? INICIO,
      branch: { deletedAt: null },
    },
  } as unknown as RecordatorioParaEnviar;
}

const MINUTO = 60 * 1000;

test("un turno que todavía no empezó: el recordatorio sale", async () => {
  assert.equal(await motivoParaNoMandar(recordatorio(), new Date(INICIO.getTime() - MINUTO)), null);
});

test("un turno que empieza justo ahora o ya empezó: no sale", async () => {
  assert.equal(await motivoParaNoMandar(recordatorio(), INICIO), MOTIVO_TURNO_YA_EMPEZO);
  assert.equal(
    await motivoParaNoMandar(recordatorio(), new Date(INICIO.getTime() + 2 * 60 * MINUTO)),
    MOTIVO_TURNO_YA_EMPEZO,
  );
});

test("un turno pasado que además se canceló sigue dando el motivo de antes", async () => {
  assert.equal(
    await motivoParaNoMandar(
      recordatorio({ status: "CANCELLED" }),
      new Date(INICIO.getTime() + MINUTO),
    ),
    MOTIVO_TURNO_NO_VIGENTE,
  );
});
