import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

// ---------------------------------------------------------------------------
// Los escenarios compartidos y el simulador del monitoreo corren en GitHub
// Actions SIN la configuración del servidor (ni DATABASE_URL ni CORS_ORIGIN).
// Si un import arrastra src/config/env o prisma, cargarlos en un proceso sin
// entorno falla. Este test lo hace: un proceso nuevo con solo PATH.
// ---------------------------------------------------------------------------

const CODIGO = `
const { ESCENARIOS_DE_CONVERSACION } = require("./scripts/escenarios/conversaciones");
require("./scripts/escenarios/evaluar");
require("./scripts/monitoreo/simulador");
require("./scripts/monitoreo/openrouterFalso");
console.log("escenarios=" + ESCENARIOS_DE_CONVERSACION.length);
`;

test("los escenarios y el simulador cargan sin la configuración del servidor", () => {
  const entorno: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  // Windows necesita estas dos para arrancar node.
  if (process.env.SYSTEMROOT) entorno.SYSTEMROOT = process.env.SYSTEMROOT;
  if (process.env.SystemRoot) entorno.SystemRoot = process.env.SystemRoot;
  const r = spawnSync(process.execPath, ["--import", "tsx", "-e", CODIGO], {
    env: entorno,
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /escenarios=\d+/);
});
