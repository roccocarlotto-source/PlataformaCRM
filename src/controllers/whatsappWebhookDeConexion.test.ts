import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import express from "express";
import { errorHandler } from "../middlewares/errorHandler";
import { notFound } from "../middlewares/notFound";
import { createWhatsappWebhookRouter } from "../routes/whatsappWebhook.routes";
import { hashDelVerifyToken, type ConexionDelWebhook } from "../services/whatsappConexion.service";
import type { ResumenDelLote, WhatsappWebhookPayload } from "../services/whatsappWebhook.service";
import { hmacSha256Hex } from "../utils/hmac";

// ---------------------------------------------------------------------------
// /webhooks/whatsapp/c/:connectionId — el webhook de UNA conexión con app
// propia (docs/whatsapp-alta-clinica.md), por HTTP real y con la misma cadena
// que producción (createWhatsappWebhookRouter), sin base: la conexión, el
// filtro por número y el procesamiento son dobles.
//
//   - GET: el verify token de la conexión (contra su hash); el primero que
//     pasa marca el webhook verificado; otro token, 403; conexión que no
//     existe, revocada o id mal formado, 404.
//   - POST: la firma con el App Secret DE LA CONEXIÓN (el global no sirve);
//     el lote se queda con lo de su WABA y sus números.
// ---------------------------------------------------------------------------

const ORG = "11111111-1111-1111-1111-111111111111";
const WABA = "900000000000001";
const APP_SECRET_DE_LA_CLINICA = "0123456789abcdef0123456789abcdef";
const APP_SECRET_GLOBAL = "fedcba9876543210fedcba9876543210";
const VERIFY_TOKEN = "verify-token-de-la-conexion";
const NUMERO_PROPIO = "100000000000001";
const NUMERO_AJENO = "100000000000002";

let conexion: ConexionDelWebhook;
let verificaciones: string[] = [];
let procesados: WhatsappWebhookPayload[] = [];
let baseUrl: string;
let cerrar: () => Promise<void>;

const RESUMEN_VACIO: ResumenDelLote = {
  encolado: 0,
  derivado: 0,
  duplicado: 0,
  ignorado: 0,
  fallido: 0,
  descartado: 0,
  plantillas: 0,
  estados: 0,
  estadosFallidos: 0,
};

beforeEach(() => {
  conexion = {
    id: randomUUID(),
    organizationId: ORG,
    wabaId: WABA,
    appSecret: APP_SECRET_DE_LA_CLINICA,
    webhookVerifyTokenHash: hashDelVerifyToken(VERIFY_TOKEN),
    webhookVerifiedAt: null,
  };
  verificaciones = [];
  procesados = [];
});

before(async () => {
  process.env.LOG_LEVEL = "fatal";
  const app = express();
  app.use(
    createWhatsappWebhookRouter(
      {
        verifyToken: () => "verify-global",
        appSecret: () => APP_SECRET_GLOBAL,
        accessToken: () => "token-global",
        procesar: () => Promise.reject(new Error("el webhook global no se usa en este archivo")),
      },
      {
        conexion: (id) => Promise.resolve(id === conexion.id ? conexion : null),
        marcarVerificado: (id) => {
          verificaciones.push(id);
          return Promise.resolve();
        },
        procesar: (payload) => {
          procesados.push(payload);
          return Promise.resolve(RESUMEN_VACIO);
        },
        filtro: {
          organizacionDelNumero: (numero) =>
            Promise.resolve(
              numero === NUMERO_PROPIO ? ORG : numero === NUMERO_AJENO ? "otra" : null,
            ),
          // 123: de la organización; 456: de otra; 789: de las dos (no
          // debería pasar, pero si pasa no se toca); cualquier otra: no existe.
          organizacionesDeLaPlantilla: (id) =>
            Promise.resolve(
              ({ "123": [ORG], "456": ["otra"], "789": [ORG, "otra"] } as Record<string, string[]>)[
                id
              ] ?? [],
            ),
        },
      },
    ),
  );
  app.use(notFound);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    const server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      cerrar = () => new Promise((r) => server.close(() => r()));
      resolve();
    });
  });
});

after(async () => {
  await cerrar();
});

function handshake(id: string, token: string) {
  const params = new URLSearchParams({
    "hub.mode": "subscribe",
    "hub.verify_token": token,
    "hub.challenge": "1234",
  });
  return fetch(`${baseUrl}/webhooks/whatsapp/c/${id}?${params.toString()}`);
}

function enviar(id: string, body: unknown, secreto = APP_SECRET_DE_LA_CLINICA) {
  const crudo = JSON.stringify(body);
  return fetch(`${baseUrl}/webhooks/whatsapp/c/${id}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": `sha256=${hmacSha256Hex(secreto, Buffer.from(crudo, "utf8"))}`,
    },
    body: crudo,
  });
}

function cambioDeMensajes(numero: string) {
  return {
    field: "messages",
    value: { metadata: { phone_number_id: numero }, messages: [] },
  };
}

function cambioDePlantillaCon(id: number) {
  return {
    field: "message_template_status_update",
    value: { event: "APPROVED", message_template_id: id },
  };
}

const cambioDePlantilla = cambioDePlantillaCon(123);

test("GET: con el verify token de la conexión responde el challenge y marca el webhook verificado, una sola vez", async () => {
  const res = await handshake(conexion.id, VERIFY_TOKEN);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "1234");
  assert.deepEqual(verificaciones, [conexion.id]);

  conexion.webhookVerifiedAt = new Date();
  assert.equal((await handshake(conexion.id, VERIFY_TOKEN)).status, 200);
  assert.deepEqual(verificaciones, [conexion.id], "ya verificado: no se vuelve a marcar");
});

test("GET: otro token (también el global) es 403 y no marca nada", async () => {
  for (const token of ["otro", "verify-global"]) {
    const res = await handshake(conexion.id, token);
    assert.equal(res.status, 403, token);
  }
  assert.deepEqual(verificaciones, []);
});

test("GET y POST: una conexión que no existe (o revocada) y un id mal formado son 404", async () => {
  assert.equal((await handshake(randomUUID(), VERIFY_TOKEN)).status, 404);
  assert.equal((await handshake("no-es-un-uuid", VERIFY_TOKEN)).status, 404);
  const lote = { object: "whatsapp_business_account", entry: [] };
  assert.equal((await enviar(randomUUID(), lote)).status, 404);
  assert.equal((await enviar("no-es-un-uuid", lote)).status, 404);
  assert.equal(procesados.length, 0);
});

test("POST: firmado con el App Secret global (o sin firma válida) es 401 y no se procesa", async () => {
  const lote = { object: "whatsapp_business_account", entry: [] };
  assert.equal((await enviar(conexion.id, lote, APP_SECRET_GLOBAL)).status, 401);
  assert.equal((await enviar(conexion.id, lote, "otro")).status, 401);
  assert.equal(procesados.length, 0);
});

test("POST: se procesa solo lo de su WABA, sus números y sus plantillas; lo de otra cuenta, de números ajenos o de plantillas ajenas se descarta", async () => {
  const res = await enviar(conexion.id, {
    object: "whatsapp_business_account",
    entry: [
      {
        id: WABA,
        changes: [
          cambioDeMensajes(NUMERO_PROPIO),
          cambioDeMensajes(NUMERO_AJENO),
          cambioDeMensajes("999"),
          cambioDePlantilla,
          cambioDePlantillaCon(456),
          cambioDePlantillaCon(789),
          cambioDePlantillaCon(1000),
        ],
      },
      { id: "900000000000999", changes: [cambioDeMensajes(NUMERO_PROPIO), cambioDePlantilla] },
      { changes: [cambioDeMensajes(NUMERO_PROPIO)] },
    ],
  });
  assert.equal(res.status, 200);
  assert.equal(procesados.length, 1);
  const [lote] = procesados;
  assert.equal(lote.entry.length, 1, "solo la entrada de su WABA");
  assert.deepEqual(
    lote.entry[0].changes.map((c) => [
      c.field,
      (c.value.metadata as { phone_number_id?: string } | undefined)?.phone_number_id ?? null,
    ]),
    [
      ["messages", NUMERO_PROPIO],
      ["message_template_status_update", null],
    ],
  );
});

test("el webhook global sigue igual: su verify token y su App Secret, no los de la conexión", async () => {
  const params = new URLSearchParams({
    "hub.mode": "subscribe",
    "hub.verify_token": VERIFY_TOKEN,
    "hub.challenge": "1",
  });
  assert.equal(
    (await fetch(`${baseUrl}/webhooks/whatsapp?${params.toString()}`)).status,
    403,
    "el verify token de una conexión no abre el global",
  );
});
