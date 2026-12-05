import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, beforeEach, test } from "node:test";
import type { OrganizationIndustry, Prisma } from "@prisma/client";
import { TEXTO_POR_DEFECTO_DEL_RECORDATORIO } from "../clinicas/recordatorios/config";
import { prisma } from "../lib/prisma";
import { findEdicionYRubro } from "../repositories/organization.repository";
import { findWabaPropio } from "../repositories/whatsappBusinessConnection.repository";
import { AppError } from "../utils/AppError";
import { registroDeAcciones } from "./automationActions";
import { registrarAutomatizaciones } from "./automationRegistrations";
import {
  TOKEN_DE_OTRA_APP,
  cambiarTokenDeLaAppPropia,
  conectarAppPropiaDeLaClinica,
  conectarWabaDeLaClinica,
  desconectarWabaDeLaClinica,
  obtenerConexionDeWhatsapp,
  type DepsDeAppPropia,
} from "./whatsappBusinessConnection.service";
import {
  conexionDelWebhookReal,
  credencialesPropiasDeWhatsappReal,
  hashDelVerifyToken,
} from "./whatsappConexion.service";
import { wabaDePrueba } from "./whatsappAppPropia.test-helper";
import {
  WhatsappGraphError,
  type CreateWhatsappTemplateInput,
  type DeleteWhatsappTemplateInput,
} from "./whatsappGraph.service";
import type { DepsDePlantillas } from "./whatsappTemplate.service";

// ---------------------------------------------------------------------------
// El alta con APP PROPIA de una clínica, contra la base local
// (docs/whatsapp-alta-clinica.md):
//   - valida con Meta (la app del token, el App Secret, el WABA) antes de
//     guardar: si algo falla, no queda nada;
//   - guarda el token y el App Secret cifrados, el verify token hasheado, y
//     devuelve el verify token en claro UNA vez;
//   - suscribe la app de la clínica con SU token y pasa las plantillas de sus
//     reglas a su WABA, con su token;
//   - cambiar el token valida igual y no toca el webhook;
//   - desconectar borra las credenciales; reconectar como socio también.
// Meta es un doble.
// ---------------------------------------------------------------------------

const WABA_GLOBAL = "111111111111111";
const APP_ID = "999000000000077";
const TOKEN = "token-de-la-clinica-no-real-0001";
const TOKEN_NUEVO = "token-de-la-clinica-no-real-0002";
const SECRETO = "0123456789abcdef0123456789abcdef";
const VERIFY = "verify-token-generado-de-prueba";

let altas: CreateWhatsappTemplateInput[] = [];
let bajas: DeleteWhatsappTemplateInput[] = [];
let suscripciones: { wabaId: string; accessToken: string }[] = [];
let appDelToken: (token: string, secreto: string) => Promise<string>;
let numerosFallan = false;

const plantillas: DepsDePlantillas = {
  wabaId: () => WABA_GLOBAL,
  accessToken: () => "token-de-la-plataforma",
  wabaPropio: (organizationId) => findWabaPropio(organizationId),
  credencialesPropias: credencialesPropiasDeWhatsappReal,
  rubroDe: (organizationId) => findEdicionYRubro(organizationId).then((o) => o.industry),
  appId: () => "app-de-la-plataforma",
  create: (input) => {
    altas.push(input);
    return Promise.resolve({ id: String(randomInt(1_000_000, 9_999_999)), status: "PENDING" });
  },
  delete: (input) => {
    bajas.push(input);
    return Promise.resolve();
  },
  getStatus: () => Promise.resolve({ status: "PENDING", rejectedReason: null }),
  uploadSample: () => Promise.resolve("4::handle-de-ejemplo"),
  nombreNuevo: () => `test_app_propia_${String(randomInt(100_000_000, 999_999_999))}`,
};

const deps: DepsDeAppPropia = {
  appDelToken: ({ accessToken, appSecret }) => appDelToken(accessToken, appSecret),
  numerosDelWaba: () =>
    numerosFallan
      ? Promise.reject(new WhatsappGraphError(403, '{"error":{"message":"Sin permiso"}}'))
      : Promise.resolve(["100000000000001"]),
  subscribeApp: (input) => {
    suscripciones.push(input);
    return Promise.resolve();
  },
  plantillas,
  baseDeLaApi: () => "https://api.example.com/",
  generarVerifyToken: () => VERIFY,
};

beforeEach(() => {
  altas = [];
  bajas = [];
  suscripciones = [];
  numerosFallan = false;
  appDelToken = (_token, secreto) => Promise.resolve(secreto === SECRETO ? APP_ID : "otra-app");
  if (registroDeAcciones.tiposRegistrados().length === 0) registrarAutomatizaciones();
});

const organizaciones: string[] = [];

async function crearOrganizacion(
  etiqueta: string,
  industry: OrganizationIndustry = "CLINICA",
  isDemo = false,
) {
  const org = await prisma.organization.create({
    data: {
      name: `App propia ${etiqueta}`,
      slug: `whatsapp-app-propia-${etiqueta}-${Date.now()}-${randomUUID().slice(0, 8)}`,
      industry,
      isDemo,
    },
  });
  organizaciones.push(org.id);
  return org.id;
}

after(async () => {
  const where = { organizationId: { in: organizaciones } };
  await prisma.whatsappTemplate.deleteMany({ where });
  await prisma.automation.deleteMany({ where });
  await prisma.whatsappBusinessConnection.deleteMany({ where });
  await prisma.clinicSettings.deleteMany({ where });
  await prisma.organization.deleteMany({ where: { id: { in: organizaciones } } });
});

function alta(organizationId: string, wabaId: string, extra: Partial<{ appSecret: string }> = {}) {
  return conectarAppPropiaDeLaClinica(
    {
      organizationId,
      wabaId,
      metaAppId: APP_ID,
      accessToken: TOKEN,
      appSecret: SECRETO,
      platformAdminUserId: "pa",
      ...extra,
    },
    deps,
  );
}

function esAppError(status: number, mensaje?: string) {
  return (err: unknown) =>
    err instanceof AppError &&
    err.statusCode === status &&
    (mensaje === undefined || err.message === mensaje);
}

async function fila(organizationId: string) {
  return prisma.whatsappBusinessConnection.findUnique({ where: { organizationId } });
}

test("alta: guarda cifrado, devuelve el verify token una vez, suscribe con el token de la clínica y pasa sus plantillas a su WABA", async () => {
  const org = await crearOrganizacion("alta");
  const regla = await prisma.automation.create({
    data: {
      organizationId: org,
      name: "Recordatorio antes del turno",
      triggerType: "booking.reminder_due",
      actionType: "booking.send_reminder",
      triggerConfig: {},
      actionConfig: { messageText: TEXTO_POR_DEFECTO_DEL_RECORDATORIO } as Prisma.InputJsonValue,
      isActive: false,
    },
  });
  const waba = wabaDePrueba();

  const resultado = await alta(org, waba);

  // La respuesta: el webhook con su URL y el verify token en claro; nada más
  // secreto.
  assert.equal(resultado.webhook.verifyToken, VERIFY);
  assert.equal(
    resultado.webhook.url,
    `https://api.example.com/webhooks/whatsapp/c/${resultado.conexion.id}`,
  );
  const json = JSON.stringify(resultado);
  assert.ok(!json.includes(TOKEN) && !json.includes(SECRETO), "sin token ni App Secret");
  assert.equal(resultado.conexion.kind, "OWN_APP");
  assert.equal(resultado.conexion.webhookVerifiedAt, null);

  // En la base: cifrados, y el verify token solo como hash.
  const guardada = await fila(org);
  assert.ok(guardada);
  assert.equal(guardada.metaAppId, APP_ID);
  assert.ok(guardada.accessToken?.startsWith("v1.") && !guardada.accessToken.includes(TOKEN));
  assert.ok(guardada.appSecret?.startsWith("v1.") && !guardada.appSecret.includes(SECRETO));
  assert.equal(guardada.webhookVerifyTokenHash, hashDelVerifyToken(VERIFY));
  assert.deepEqual(await credencialesPropiasDeWhatsappReal(org), {
    accessToken: TOKEN,
    appId: APP_ID,
  });
  const delWebhook = await conexionDelWebhookReal(guardada.id);
  assert.equal(delWebhook?.appSecret, SECRETO);
  assert.equal(delWebhook?.wabaId, waba);

  // Meta: suscripta con SU token; la plantilla, en su WABA y con su token.
  assert.deepEqual(suscripciones, [{ wabaId: waba, accessToken: TOKEN }]);
  assert.equal(resultado.reglasSincronizadas, 1);
  assert.deepEqual(resultado.erroresDeSincronizacion, []);
  assert.deepEqual(
    altas.map((a) => [a.wabaId, a.accessToken]),
    [[waba, TOKEN]],
  );
  const viva = await prisma.whatsappTemplate.findFirst({
    where: { automationId: regla.id, deletedAt: null },
  });
  assert.equal(viva?.wabaId, waba);

  // La pantalla la ve sin secretos y con la URL.
  const paraLaPantalla = await obtenerConexionDeWhatsapp(org);
  assert.ok(paraLaPantalla);
  assert.ok(!JSON.stringify(paraLaPantalla).includes("v1."));
  assert.match(paraLaPantalla.webhookUrl ?? "", /\/webhooks\/whatsapp\/c\//);
});

test("alta: si Meta dice que el token es de otra app, o falla la validación o la lectura del WABA, no se guarda nada", async () => {
  const org = await crearOrganizacion("falla");
  const waba = wabaDePrueba();

  await assert.rejects(
    alta(org, waba, { appSecret: "f".repeat(32) }),
    esAppError(400, TOKEN_DE_OTRA_APP),
  );

  appDelToken = () =>
    Promise.reject(new WhatsappGraphError(400, '{"error":{"message":"Invalid appsecret_proof"}}'));
  await assert.rejects(alta(org, waba), (err) => {
    assert.ok(err instanceof AppError && err.statusCode === 502);
    assert.match(err.message, /Invalid appsecret_proof/);
    assert.ok(!err.message.includes(TOKEN) && !err.message.includes(SECRETO));
    return true;
  });

  appDelToken = () => Promise.resolve(APP_ID);
  numerosFallan = true;
  await assert.rejects(alta(org, waba), esAppError(502));

  assert.equal(await fila(org), null);
  assert.deepEqual(suscripciones, []);
});

test("alta: solo una clínica, nunca una demo, y un WABA de una sola organización", async () => {
  const automotora = await crearOrganizacion("auto", "AUTOMOTORA");
  await assert.rejects(alta(automotora, wabaDePrueba()), esAppError(400));
  const demo = await crearOrganizacion("demo", "CLINICA", true);
  await assert.rejects(alta(demo, wabaDePrueba()), esAppError(409));

  const una = await crearOrganizacion("una");
  const otra = await crearOrganizacion("otra");
  const waba = wabaDePrueba();
  await alta(una, waba);
  await assert.rejects(alta(otra, waba), esAppError(409));
  assert.equal(await fila(otra), null);
});

test("cambiar el token: valida con el App Secret guardado, borra el rechazo y no toca el webhook", async () => {
  const org = await crearOrganizacion("rotar");
  await alta(org, wabaDePrueba());
  const antes = await fila(org);
  await prisma.whatsappBusinessConnection.update({
    where: { organizationId: org },
    data: { tokenRejectedAt: new Date() },
  });

  const vistos: [string, string][] = [];
  const conexion = await cambiarTokenDeLaAppPropia(
    { organizationId: org, accessToken: TOKEN_NUEVO, platformAdminUserId: "pa" },
    {
      ...deps,
      appDelToken: ({ accessToken, appSecret }) => {
        vistos.push([accessToken, appSecret]);
        return Promise.resolve(APP_ID);
      },
    },
  );
  assert.deepEqual(vistos, [[TOKEN_NUEVO, SECRETO]]);
  assert.equal(conexion.tokenRejectedAt, null);
  assert.ok(!JSON.stringify(conexion).includes(TOKEN_NUEVO));
  const despues = await fila(org);
  assert.equal(despues?.webhookVerifyTokenHash, antes?.webhookVerifyTokenHash);
  assert.equal(despues?.appSecret, antes?.appSecret, "sin App Secret nuevo, queda el mismo");
  assert.equal((await credencialesPropiasDeWhatsappReal(org))?.accessToken, TOKEN_NUEVO);

  // Un token de otra app: 400 y queda el anterior.
  await assert.rejects(
    cambiarTokenDeLaAppPropia(
      { organizationId: org, accessToken: TOKEN, platformAdminUserId: "pa" },
      { ...deps, appDelToken: () => Promise.resolve("otra-app") },
    ),
    esAppError(400, TOKEN_DE_OTRA_APP),
  );
  assert.equal((await credencialesPropiasDeWhatsappReal(org))?.accessToken, TOKEN_NUEVO);

  // Sin app propia no hay token que cambiar.
  const sinApp = await crearOrganizacion("sin-app");
  await assert.rejects(
    cambiarTokenDeLaAppPropia(
      { organizationId: sinApp, accessToken: TOKEN, platformAdminUserId: "pa" },
      deps,
    ),
    esAppError(409),
  );
});

test("desconectar borra las credenciales y apaga su webhook; reconectar como socio también las deja vacías", async () => {
  const org = await crearOrganizacion("baja");
  await alta(org, wabaDePrueba());
  const id = (await fila(org))!.id;

  const conexion = await desconectarWabaDeLaClinica({
    organizationId: org,
    platformAdminUserId: "pa",
  });
  assert.equal(conexion?.status, "REVOKED");
  assert.equal(conexion?.webhookUrl, null);
  const revocada = await fila(org);
  assert.equal(revocada?.accessToken, null);
  assert.equal(revocada?.appSecret, null);
  assert.equal(revocada?.webhookVerifyTokenHash, null);
  assert.equal(await conexionDelWebhookReal(id), null, "su webhook ya no acepta avisos");

  // De app propia vigente a socio: el mismo UPDATE borra las credenciales.
  const otra = await crearOrganizacion("a-socio");
  await alta(otra, wabaDePrueba());
  await conectarWabaDeLaClinica(
    { organizationId: otra, wabaId: wabaDePrueba(), platformAdminUserId: "pa" },
    {
      accessToken: () => "token-de-la-plataforma",
      subscribeApp: () => Promise.resolve(),
      plantillas,
    },
  );
  const socio = await fila(otra);
  assert.equal(socio?.kind, "PARTNER");
  assert.equal(socio?.accessToken, null);
  assert.equal(socio?.appSecret, null);
  assert.equal(await credencialesPropiasDeWhatsappReal(otra), null);
});
