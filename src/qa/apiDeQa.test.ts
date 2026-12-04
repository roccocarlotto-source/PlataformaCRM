import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import express, { type Express } from "express";
import type { ConfiguracionDeQa, ServicioDeQa } from "./apiDeQa.routes";
import { coincideElSecretoDeQa, hashDelSecretoDeQa } from "./autenticacion";

// ---------------------------------------------------------------------------
// Las reglas de la API de QA que no necesitan base (docs/monitoreo-sintetico.md
// §4.5): apagada da 404 en todas las rutas aunque el secreto sea correcto; sin
// el secreto propio, 401; pasado el cupo, 429. En los tres casos el servicio
// (lo que lee o escribe) no se llama. La regla de las organizaciones de QA va
// en apiDeQa.integration-test.ts, contra la base.
//
// Los módulos que arrastran el logger se importan en before(), después de
// LOG_LEVEL (mismo motivo que src/routes/index.test.ts): cada 401, 404 y 429
// se loguea, y taparía la salida del suite unitario.
// ---------------------------------------------------------------------------

type Rutas = typeof import("./apiDeQa.routes");
type Servicio = typeof import("./apiDeQa.service");
type Errores = typeof import("../middlewares/errorHandler");
type NoEncontrada = typeof import("../middlewares/notFound");
type Limites = typeof import("../middlewares/rateLimit");
type Entorno = typeof import("../config/env");

let rutas: Rutas;
let servicioQa: Servicio;
let errores: Errores;
let noEncontrada: NoEncontrada;
let limites: Limites;
let entorno: Entorno;

const SECRETO = "secreto-de-la-api-de-qa";
const SECRETO_DE_VOZ = "secreto-de-un-acceso-de-voz";
const ID = "11111111-1111-4111-8111-111111111111";

const RUTAS: { metodo: "GET" | "POST"; path: string; body?: unknown }[] = [
  {
    metodo: "POST",
    path: `/api/qa/agentes/${ID}/whatsapp`,
    body: { mensaje: { from: "59800000000", id: "wamid.x", type: "text", text: { body: "hola" } } },
  },
  { metodo: "GET", path: `/api/qa/agentes/${ID}/conversaciones?telefono=59800000000` },
  { metodo: "GET", path: `/api/qa/conversaciones/${ID}` },
  { metodo: "POST", path: `/api/qa/turnos/${ID}/completar` },
  { metodo: "GET", path: "/api/qa/uso/hoy" },
];

function espia() {
  const llamadas: string[] = [];
  const servicio: ServicioDeQa = {
    inyectarEntrante: () => {
      llamadas.push("inyectar");
      return Promise.resolve({ resultado: "encolado" });
    },
    conversacionesDelTelefono: () => {
      llamadas.push("conversaciones");
      return Promise.resolve({ conversaciones: [] });
    },
    resultadosDeLaConversacion: () => {
      llamadas.push("resultados");
      return Promise.reject(new Error("no se usa"));
    },
    completarTurno: () => {
      llamadas.push("completar");
      return Promise.reject(new Error("no se usa"));
    },
    usoDeHoy: () => {
      llamadas.push("uso");
      return Promise.resolve({
        desde: new Date(0),
        uso: { turnos: 0, costoUsd: 0, turnosSinCosto: 0 },
      });
    },
  };
  return { llamadas, servicio };
}

function appCon(config: ConfiguracionDeQa, servicio: ServicioDeQa): Express {
  const app = express();
  app.use("/api/qa", rutas.crearRouterDeQa(config, servicio));
  app.use(noEncontrada.notFound);
  app.use(errores.errorHandler);
  return app;
}

async function levantar(app: Express) {
  return new Promise<{ base: string; cerrar: () => Promise<void> }>((resolve) => {
    const server = app.listen(0, () => {
      resolve({
        base: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
        cerrar: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function pedir(
  base: string,
  ruta: (typeof RUTAS)[number],
  authorization?: string,
): Promise<number> {
  const res = await fetch(`${base}${ruta.path}`, {
    method: ruta.metodo,
    headers: {
      ...(authorization ? { authorization } : {}),
      ...(ruta.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(ruta.body !== undefined ? { body: JSON.stringify(ruta.body) } : {}),
  });
  await res.arrayBuffer();
  return res.status;
}

// Prender un servidor por caso cuesta poco y deja cada cupo aislado.
async function conApp<T>(
  config: ConfiguracionDeQa,
  servicio: ServicioDeQa,
  fn: (base: string) => Promise<T>,
): Promise<T> {
  const { base, cerrar } = await levantar(appCon(config, servicio));
  try {
    return await fn(base);
  } finally {
    await cerrar();
  }
}

const prendida: ConfiguracionDeQa = {
  habilitada: true,
  secretoHash: hashDelSecretoDeQa(SECRETO),
};

// --- apagada -----------------------------------------------------------------

test("apagada: todas las rutas dan 404 aunque el secreto sea correcto, sin llamar al servicio", async () => {
  const { llamadas, servicio } = espia();
  await conApp({ ...prendida, habilitada: false }, servicio, async (base) => {
    for (const ruta of RUTAS) {
      assert.equal(await pedir(base, ruta, `Bearer ${SECRETO}`), 404, ruta.path);
    }
  });
  assert.deepEqual(llamadas, []);
});

let appReal: { base: string; cerrar: () => Promise<void> } | undefined;

before(async () => {
  process.env.LOG_LEVEL = "fatal";
  // La extensión .js es obligatoria en un import() dinámico (ver index.test.ts).
  rutas = await import("./apiDeQa.routes.js");
  servicioQa = await import("./apiDeQa.service.js");
  errores = await import("../middlewares/errorHandler.js");
  noEncontrada = await import("../middlewares/notFound.js");
  limites = await import("../middlewares/rateLimit.js");
  entorno = await import("../config/env.js");
  const { app }: { app: Express } = await import("../app.js");
  appReal = await levantar(app);
});

after(async () => {
  if (appReal) await appReal.cerrar();
});

test("la app real, con la configuración por defecto, no monta la API de QA: 404 con cualquier secreto", async (t) => {
  if (entorno.env.QA_API_HABILITADA) {
    t.skip("QA_API_HABILITADA está prendida en este entorno");
    return;
  }
  assert.ok(appReal);
  for (const ruta of RUTAS) {
    assert.equal(await pedir(appReal.base, ruta, `Bearer ${SECRETO}`), 404, ruta.path);
    assert.equal(await pedir(appReal.base, ruta), 404, ruta.path);
  }
});

// --- secreto -----------------------------------------------------------------

test("sin secreto, con uno incorrecto o con el de otra integración: 401 sin tocar nada", async () => {
  const { llamadas, servicio } = espia();
  await conApp(prendida, servicio, async (base) => {
    for (const ruta of RUTAS) {
      assert.equal(await pedir(base, ruta), 401, `sin secreto ${ruta.path}`);
      assert.equal(await pedir(base, ruta, "Bearer otro"), 401, `incorrecto ${ruta.path}`);
      assert.equal(await pedir(base, ruta, `Bearer ${SECRETO_DE_VOZ}`), 401, `voz ${ruta.path}`);
      assert.equal(await pedir(base, ruta, `Bearer ${SECRETO}x`), 401, `con algo más ${ruta.path}`);
      assert.equal(await pedir(base, ruta, `Basic ${SECRETO}`), 401, `otro esquema ${ruta.path}`);
      // El hash como secreto tampoco sirve: lo que se guarda no abre la API.
      assert.equal(
        await pedir(base, ruta, `Bearer ${hashDelSecretoDeQa(SECRETO)}`),
        401,
        `el hash ${ruta.path}`,
      );
    }
  });
  assert.deepEqual(llamadas, []);
});

test("prendida y sin hash cargado: falla cerrado, 401 a todo", async () => {
  const { llamadas, servicio } = espia();
  await conApp({ habilitada: true, secretoHash: undefined }, servicio, async (base) => {
    for (const ruta of RUTAS) {
      assert.equal(await pedir(base, ruta, `Bearer ${SECRETO}`), 401, ruta.path);
      assert.equal(await pedir(base, ruta), 401, ruta.path);
    }
  });
  assert.deepEqual(llamadas, []);
});

test("con el secreto correcto, cada ruta llega a su servicio", async () => {
  const { llamadas, servicio } = espia();
  await conApp(prendida, servicio, async (base) => {
    assert.equal(await pedir(base, RUTAS[0], `Bearer ${SECRETO}`), 200);
    assert.equal(await pedir(base, RUTAS[1], `Bearer ${SECRETO}`), 200);
    assert.equal(await pedir(base, RUTAS[2], `Bearer ${SECRETO}`), 500);
    assert.equal(await pedir(base, RUTAS[3], `Bearer ${SECRETO}`), 500);
    assert.equal(await pedir(base, RUTAS[4], `Bearer ${SECRETO}`), 200);
  });
  assert.deepEqual(llamadas, ["inyectar", "conversaciones", "resultados", "completar", "uso"]);
});

test("el día del uso arranca a las 00:00 UTC, como el de OpenRouter", () => {
  assert.equal(
    servicioQa.inicioDelDiaUtc(new Date("2026-12-03T02:30:00-03:00")).toISOString(),
    "2026-12-03T00:00:00.000Z",
  );
  // 23:30 en Montevideo ya es el día siguiente en UTC.
  assert.equal(
    servicioQa.inicioDelDiaUtc(new Date("2026-12-03T23:30:00-03:00")).toISOString(),
    "2026-12-04T00:00:00.000Z",
  );
});

test("el hash se compara entero y en tiempo constante", () => {
  const hash = hashDelSecretoDeQa(SECRETO);
  assert.equal(coincideElSecretoDeQa(hash, SECRETO), true);
  assert.equal(coincideElSecretoDeQa(hash, SECRETO_DE_VOZ), false);
  assert.equal(coincideElSecretoDeQa(undefined, SECRETO), false);
  assert.equal(coincideElSecretoDeQa("ab", SECRETO), false);
});

// --- cupo --------------------------------------------------------------------

test("el cupo propio es de 60 pedidos por minuto", () => {
  assert.equal(limites.QA_RATE_LIMIT_MAX, 60);
});

test("pasado el cupo: 429 y el pedido no se procesa; los pedidos sin secreto no gastan cupo", async () => {
  const { llamadas, servicio } = espia();
  await conApp({ ...prendida, maxPorMinuto: 2 }, servicio, async (base) => {
    // Sin secreto: 401, y no cuentan.
    for (let i = 0; i < 5; i++) assert.equal(await pedir(base, RUTAS[1]), 401);
    assert.equal(await pedir(base, RUTAS[1], `Bearer ${SECRETO}`), 200);
    assert.equal(await pedir(base, RUTAS[0], `Bearer ${SECRETO}`), 200);
    assert.equal(await pedir(base, RUTAS[0], `Bearer ${SECRETO}`), 429);
    assert.equal(await pedir(base, RUTAS[1], `Bearer ${SECRETO}`), 429);
  });
  assert.deepEqual(llamadas, ["conversaciones", "inyectar"]);
});

// --- servicio, lo que se decide sin base ---------------------------------------

async function estado(promesa: Promise<unknown>): Promise<{ status: number; message: string }> {
  try {
    await promesa;
  } catch (err) {
    const e = err as { statusCode: number; message: string };
    return { status: e.statusCode, message: e.message };
  }
  throw new Error("se esperaba un error");
}

test("un id mal formado da el mismo 404 que uno inexistente, sin tocar la base", async () => {
  const cuerpo = RUTAS[0].body;
  const noEncontrado = { status: 404, message: servicioQa.MENSAJE_NO_ENCONTRADO };
  assert.deepEqual(
    await estado(servicioQa.inyectarEntrante("no-es-un-uuid", cuerpo)),
    noEncontrado,
  );
  assert.deepEqual(
    await estado(servicioQa.resultadosDeLaConversacion("1; drop table")),
    noEncontrado,
  );
  assert.deepEqual(await estado(servicioQa.completarTurno("")), noEncontrado);
});

test("la inyección lee el mensaje con el lector del webhook: lo que no procesa es 400", async () => {
  const r = await estado(
    servicioQa.inyectarEntrante(ID, { mensaje: { from: "598", id: "x", type: "reaction" } }),
  );
  assert.equal(r.status, 400);
  const extra = await estado(
    servicioQa.inyectarEntrante(ID, { ...(RUTAS[0].body as object), org: ID }),
  );
  assert.equal(extra.status, 400);
});

test("un audio o una imagen se rechazan con 400: el worker los pediría a Meta", async () => {
  for (const mensaje of [
    { from: "598", id: "wamid.a", type: "audio", audio: { id: "m1", mime_type: "audio/ogg" } },
    { from: "598", id: "wamid.i", type: "image", image: { id: "m2", mime_type: "image/jpeg" } },
  ]) {
    const r = await estado(servicioQa.inyectarEntrante(ID, { mensaje }));
    assert.equal(r.status, 400, mensaje.type);
  }
});

test("la cuenta de un agente de QA no es un número y entra en la columna del job", () => {
  const cuenta = servicioQa.cuentaDeQa(ID);
  assert.ok(cuenta.length <= 40);
  assert.doesNotMatch(cuenta, /^\d+$/);
});
