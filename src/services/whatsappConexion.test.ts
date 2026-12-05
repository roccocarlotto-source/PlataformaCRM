import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { findBranchWhatsappPhoneNumberId } from "../repositories/agent.repository";
import { AppError } from "../utils/AppError";
import { depsDelRecordatorioReales } from "../clinicas/recordatorios/recordatorioWorker";
import { depsDeEnvioReales } from "../workers/agentInboundWorker";
import { depsDelCuponReales } from "../workers/discountVoucherFollowUpWorker";
import { depsDelSeguimientoDeConsultaReales } from "../workers/inquiryFollowUpWorker";
import { depsDelSeguimientoReales } from "../workers/qrFollowUpWorker";
import {
  conexionDeWhatsapp,
  credencialesPropiasDeWhatsappReal,
  depsDeConexionReales,
  tokenDeLaPlantilla,
  tokenDeWhatsappDe,
  wabaDeLaPlantilla,
  type DepsDeConexion,
} from "./whatsappConexion.service";
import { downloadWhatsappMediaReal } from "./whatsappGraph.service";
import { depsDeRespuestaHumanaReales } from "./conversationReply.service";
import { depsDelNumeroDeWhatsappReales } from "./agent.service";
import { depsDePlantillasReales } from "./whatsappTemplate.service";
import { depsDelEnvioReales as depsDelAvisoDeServiciosReales } from "../servicios/recordatorio/worker";

// ---------------------------------------------------------------------------
// El WABA y el token de cada organización (docs/whatsapp-alta-clinica.md): el
// punto único que los decide, y "automotora sin cambios" en todos los caminos
// de envío: sin app propia mandan con el token de la plataforma y desde el
// número de la sucursal, como antes.
// ---------------------------------------------------------------------------

const global: DepsDeConexion = {
  wabaId: () => "111111111111111",
  accessToken: () => "token-de-la-plataforma",
};

test("sin WABA propio (una automotora, AutoMax incluida): el WABA global exacto y el token de la plataforma", async () => {
  assert.deepEqual(await conexionDeWhatsapp("org", global), {
    wabaId: "111111111111111",
    accessToken: "token-de-la-plataforma",
    propio: false,
  });
  assert.deepEqual(
    await conexionDeWhatsapp("org", { ...global, wabaPropio: () => Promise.resolve(null) }),
    { wabaId: "111111111111111", accessToken: "token-de-la-plataforma", propio: false },
  );
});

test("con WABA propio: ese WABA, con el MISMO token de la plataforma (la clínica no da token)", async () => {
  const conPropio = { ...global, wabaPropio: () => Promise.resolve("222222222222222") };
  assert.deepEqual(await conexionDeWhatsapp("org", conPropio), {
    wabaId: "222222222222222",
    accessToken: "token-de-la-plataforma",
    propio: true,
  });
  // Con un WABA propio, el global no hace falta.
  assert.equal(
    (await conexionDeWhatsapp("org", { ...conPropio, wabaId: () => undefined })).wabaId,
    "222222222222222",
  );
});

test("sin token, o sin ningún WABA: 503", async () => {
  for (const deps of [
    { ...global, accessToken: () => "  " },
    { ...global, wabaId: () => undefined },
  ]) {
    await assert.rejects(
      conexionDeWhatsapp("org", deps),
      (err: unknown) => err instanceof AppError && err.statusCode === 503,
    );
  }
});

test("una plantilla se borra en el WABA donde se creó: el suyo, o el global si es anterior", () => {
  assert.equal(wabaDeLaPlantilla({ wabaId: "222222222222222" }, global), "222222222222222");
  assert.equal(wabaDeLaPlantilla({ wabaId: null }, global), "111111111111111");
  assert.equal(wabaDeLaPlantilla({ wabaId: null }, { wabaId: () => "" }), undefined);
});

// ---------------------------------------------------------------------------
// El token: el de la app propia o el global (migración 20261207120000)
// ---------------------------------------------------------------------------

const propiaDe = (org: string) => async (organizationId: string) =>
  organizationId === org ? { accessToken: "token-propio", appId: "app-propia" } : null;

test("tokenDeWhatsappDe: con app propia, el suyo; sin ella (o sin pasar el resolvedor), el global exacto", async () => {
  assert.equal(await tokenDeWhatsappDe("org", "global", propiaDe("org")), "token-propio");
  assert.equal(await tokenDeWhatsappDe("otra", "global", propiaDe("org")), "global");
  assert.equal(await tokenDeWhatsappDe("org", "global", undefined), "global");
  // Sin global, la app propia alcanza; sin ninguno, lo que falta sigue faltando.
  assert.equal(await tokenDeWhatsappDe("org", undefined, propiaDe("org")), "token-propio");
  assert.equal(await tokenDeWhatsappDe("otra", undefined, propiaDe("org")), undefined);
});

test("conexionDeWhatsapp con app propia: su WABA y su token, aunque no haya token global", async () => {
  const conPropia: DepsDeConexion = {
    ...global,
    accessToken: () => undefined,
    wabaPropio: () => Promise.resolve("222222222222222"),
    credencialesPropias: propiaDe("org"),
  };
  assert.deepEqual(await conexionDeWhatsapp("org", conPropia), {
    wabaId: "222222222222222",
    accessToken: "token-propio",
    propio: true,
  });
});

test("tokenDeLaPlantilla: el propio solo para una plantilla de su WABA; una del global o de otro WABA, el global", async () => {
  const deps: DepsDeConexion = {
    ...global,
    wabaPropio: () => Promise.resolve("222222222222222"),
    credencialesPropias: propiaDe("org"),
  };
  assert.equal(
    await tokenDeLaPlantilla("org", { wabaId: "222222222222222" }, deps),
    "token-propio",
  );
  assert.equal(await tokenDeLaPlantilla("org", { wabaId: null }, deps), "token-de-la-plataforma");
  assert.equal(
    await tokenDeLaPlantilla("org", { wabaId: "444444444444444" }, deps),
    "token-de-la-plataforma",
  );
  // De socio (sin credenciales propias): su WABA, con el global.
  assert.equal(
    await tokenDeLaPlantilla("otra", { wabaId: "222222222222222" }, deps),
    "token-de-la-plataforma",
  );
});

// ---------------------------------------------------------------------------
// Los caminos de envío: el cableado
// ---------------------------------------------------------------------------

test("todo camino que le habla a Meta en nombre de una organización lee sus credenciales propias", () => {
  const caminos: [string, { credencialesPropias?: unknown }][] = [
    ["respuesta del agente y descarga de media (agentInboundWorker)", depsDeEnvioReales],
    ["respuesta del equipo y cupón a mano (conversationReply)", depsDeRespuestaHumanaReales],
    ["QR de reseña al ganar (qrFollowUpWorker)", depsDelSeguimientoReales],
    ["seguimiento de consultas (inquiryFollowUpWorker)", depsDelSeguimientoDeConsultaReales],
    ["cupón de descuento (discountVoucherFollowUpWorker)", depsDelCuponReales],
    ["recordatorio, QR y control de la clínica (recordatorioWorker)", depsDelRecordatorioReales],
    ["aviso de servicio del taller (servicios/recordatorio)", depsDelAvisoDeServiciosReales],
    ["número del agente (agent.service)", depsDelNumeroDeWhatsappReales],
    ["plantillas (whatsappTemplate.service)", depsDePlantillasReales],
    ["la conexión (whatsappConexion.service)", depsDeConexionReales],
  ];
  for (const [nombre, deps] of caminos) {
    assert.equal(deps.credencialesPropias, credencialesPropiasDeWhatsappReal, nombre);
  }
});

const CAMINOS_DE_ENVIO = [
  "src/workers/agentInboundWorker.ts",
  "src/workers/qrFollowUpWorker.ts",
  "src/workers/inquiryFollowUpWorker.ts",
  "src/workers/discountVoucherFollowUpWorker.ts",
  "src/clinicas/recordatorios/recordatorioWorker.ts",
  "src/servicios/recordatorio/worker.ts",
  "src/services/conversationReply.service.ts",
  "src/services/discountVoucherManual.service.ts",
  "src/controllers/whatsappWebhook.controller.ts",
];

// El envío sale desde el número de la sede, que es lo que decide en qué WABA
// está: ningún camino elige un WABA. Del punto único solo leen el token
// (tokenDeWhatsappDe), nunca el WABA ni la tabla.
test("automotora sin cambios: ningún camino de envío elige el WABA", async () => {
  for (const archivo of CAMINOS_DE_ENVIO) {
    const fuente = await readFile(join(process.cwd(), archivo), "utf8");
    for (const prohibido of [
      "whatsappBusinessConnection",
      "findWabaPropio",
      "wabaPropio",
      "conexionDeWhatsapp",
    ]) {
      assert.ok(!fuente.includes(prohibido), `${archivo} usa ${prohibido}`);
    }
  }
});

test("automotora sin cambios: los envíos salen del número de la sucursal y bajan el media como antes", () => {
  // Respuestas del agente y descarga de media (agentInboundWorker).
  assert.equal(depsDeEnvioReales.downloadMedia, downloadWhatsappMediaReal);
  // Los cuatro workers que mandan plantillas, con el número de la sucursal.
  assert.equal(depsDelSeguimientoReales.numeroDeLaSucursal, findBranchWhatsappPhoneNumberId);
  assert.equal(
    depsDelSeguimientoDeConsultaReales.numeroDeLaSucursal,
    findBranchWhatsappPhoneNumberId,
  );
  assert.equal(depsDelCuponReales.numeroDeLaSucursal, findBranchWhatsappPhoneNumberId);
  assert.equal(depsDelRecordatorioReales.numeroDeLaSede, findBranchWhatsappPhoneNumberId);
});
