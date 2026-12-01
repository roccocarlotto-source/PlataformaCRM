import assert from "node:assert/strict";
import { test } from "node:test";
import { borrarEstadoDelFlujoSinRomper } from "./toolsDeAgenda";

// Review #8 del #671: después de reservar, borrar el estado del flujo de
// opciones no puede hacer fallar a create_booking (el turno ya existe).
test("borrar el estado del flujo después de reservar: si falla, no lanza", async () => {
  let llamado = false;
  await borrarEstadoDelFlujoSinRomper("conv", "org", () => {
    llamado = true;
    return Promise.reject(new Error("la base no responde"));
  });
  assert.equal(llamado, true);
});

test("borrar el estado del flujo después de reservar: con la base bien, borra", async () => {
  const borrados: string[] = [];
  await borrarEstadoDelFlujoSinRomper("conv", "org", (id, org) => {
    borrados.push(`${org}/${id}`);
    return Promise.resolve({ count: 1 });
  });
  assert.deepEqual(borrados, ["org/conv"]);
});
