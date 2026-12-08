import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { logger } from "../lib/logger";
import type { ConteosDeEnvios } from "../repositories/alertaDeEnvios.repository";
import { chequeosEnAlerta, crearChequeoDeEnvios } from "./alertaDeEnvios.service";

// La alerta de envíos sin base: la decisión con los umbrales (3 fallas y 30 %
// en 30 min, entrante atascado, vencidos) y el caché de la ruta pública.

function conteos(
  cambios: Partial<{ [K in keyof ConteosDeEnvios]: Partial<ConteosDeEnvios[K]> }> = {},
) {
  return {
    salientes: { fallas: 0, intentos: 0, ...cambios.salientes },
    entrantes: { fallidos: 0, atascados: 0, minutosDelMasViejo: null, ...cambios.entrantes },
    vencidos: { cantidad: 0, minutosDelMasViejo: null, ...cambios.vencidos },
  } satisfies ConteosDeEnvios;
}

test("sin fallas ni pendientes: ningún chequeo en alerta", () => {
  assert.deepEqual(chequeosEnAlerta(conteos({ salientes: { intentos: 40 } })), []);
});

test("salientes: un error aislado no alcanza, hacen falta 3 fallas", () => {
  assert.deepEqual(chequeosEnAlerta(conteos({ salientes: { fallas: 2, intentos: 2 } })), []);
  assert.deepEqual(chequeosEnAlerta(conteos({ salientes: { fallas: 3, intentos: 3 } })), [
    "salientes",
  ]);
});

test("salientes: 3 fallas entre muchos envíos buenos no alcanzan, hace falta el 30 %", () => {
  // 3 de 11 = 27 %: no.
  assert.deepEqual(chequeosEnAlerta(conteos({ salientes: { fallas: 3, intentos: 11 } })), []);
  // 3 de 10 = 30 %: sí (el borde entra).
  assert.deepEqual(chequeosEnAlerta(conteos({ salientes: { fallas: 3, intentos: 10 } })), [
    "salientes",
  ]);
});

test("entrantes: uno atascado alcanza; los fallidos, desde 3", () => {
  assert.deepEqual(
    chequeosEnAlerta(conteos({ entrantes: { atascados: 1, minutosDelMasViejo: 11 } })),
    ["entrantes"],
  );
  assert.deepEqual(chequeosEnAlerta(conteos({ entrantes: { fallidos: 2 } })), []);
  assert.deepEqual(chequeosEnAlerta(conteos({ entrantes: { fallidos: 3 } })), ["entrantes"]);
});

test("vencidos: uno vencido alcanza (el umbral de minutos ya lo aplicó la consulta)", () => {
  assert.deepEqual(
    chequeosEnAlerta(conteos({ vencidos: { cantidad: 1, minutosDelMasViejo: 16 } })),
    ["vencidos"],
  );
});

test("varios a la vez: aparecen todos, en orden fijo", () => {
  assert.deepEqual(
    chequeosEnAlerta(
      conteos({
        salientes: { fallas: 5, intentos: 5 },
        entrantes: { atascados: 2 },
        vencidos: { cantidad: 4 },
      }),
    ),
    ["salientes", "entrantes", "vencidos"],
  );
});

function espiarLog() {
  const warn = mock.method(logger, "warn", () => undefined);
  const info = mock.method(logger, "info", () => undefined);
  const error = mock.method(logger, "error", () => undefined);
  return {
    warn,
    info,
    error,
    restaurar: () => [warn, info, error].forEach((m) => m.mock.restore()),
  };
}

test("caché: dentro de los 60 s no se vuelve a contar; después sí", async () => {
  const log = espiarLog();
  try {
    let reloj = 1_000;
    const contar = mock.fn(() => Promise.resolve(conteos()));
    const chequear = crearChequeoDeEnvios({ contar, ahora: () => reloj, ttlMs: 60_000 });

    assert.equal(await chequear(), "ok");
    reloj += 59_999;
    assert.equal(await chequear(), "ok");
    assert.equal(contar.mock.callCount(), 1);
    reloj += 1;
    assert.equal(await chequear(), "ok");
    assert.equal(contar.mock.callCount(), 2);
  } finally {
    log.restaurar();
  }
});

test("caché: dos pedidos al mismo tiempo comparten la misma consulta", async () => {
  const log = espiarLog();
  try {
    const contar = mock.fn(() => Promise.resolve(conteos()));
    const chequear = crearChequeoDeEnvios({ contar, ahora: () => 0, ttlMs: 60_000 });

    const [a, b] = await Promise.all([chequear(), chequear()]);
    assert.deepEqual([a, b], ["ok", "ok"]);
    assert.equal(contar.mock.callCount(), 1);
  } finally {
    log.restaurar();
  }
});

test("si no se puede contar (la base), es alerta, el error va al log y también queda en caché", async () => {
  const log = espiarLog();
  try {
    const caida = new Error("connect ECONNREFUSED");
    const contar = mock.fn(() => Promise.reject(caida));
    const chequear = crearChequeoDeEnvios({ contar, ahora: () => 0, ttlMs: 60_000 });

    assert.equal(await chequear(), "alerta");
    assert.equal(await chequear(), "alerta");
    assert.equal(contar.mock.callCount(), 1);
    assert.equal(log.error.mock.callCount(), 1);
    assert.equal((log.error.mock.calls[0].arguments[0] as { err: unknown }).err, caida);
    const [detalle] = log.warn.mock.calls[0].arguments as [{ alertaDeEnvios: unknown }];
    assert.deepEqual(detalle.alertaDeEnvios, { chequeos: ["sin-datos"], conteos: null });
  } finally {
    log.restaurar();
  }
});

test("log: la alerta dice qué chequeo y los conteos; la vuelta a la normalidad se anota una vez", async () => {
  const log = espiarLog();
  try {
    let reloj = 0;
    const respuestas = [
      conteos({ vencidos: { cantidad: 2, minutosDelMasViejo: 40 } }),
      conteos(),
      conteos(),
    ];
    const contar = mock.fn(() => Promise.resolve(respuestas.shift() ?? conteos()));
    const chequear = crearChequeoDeEnvios({ contar, ahora: () => reloj, ttlMs: 60_000 });

    assert.equal(await chequear(), "alerta");
    assert.equal(log.warn.mock.callCount(), 1);
    const [detalle, mensaje] = log.warn.mock.calls[0].arguments as [
      { alertaDeEnvios: { chequeos: string[]; conteos: ConteosDeEnvios } },
      string,
    ];
    assert.deepEqual(detalle.alertaDeEnvios.chequeos, ["vencidos"]);
    assert.equal(detalle.alertaDeEnvios.conteos.vencidos.minutosDelMasViejo, 40);
    assert.match(mensaje, /vencidos/);

    reloj += 60_000;
    assert.equal(await chequear(), "ok");
    reloj += 60_000;
    assert.equal(await chequear(), "ok");
    // "Volvió" una sola vez, no en cada chequeo bien.
    assert.equal(log.info.mock.callCount(), 1);
    assert.match(log.info.mock.calls[0].arguments[1] as string, /volvió/);
    assert.equal(log.warn.mock.callCount(), 1);
  } finally {
    log.restaurar();
  }
});
