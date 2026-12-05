import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import { env } from "../config/env";
import { logger } from "../lib/logger";
import { tokenDeWhatsappInvalidoDesde } from "./estadoDelTokenDeWhatsapp";
import { createHmac } from "node:crypto";
import { registrarTokenPropio, reiniciarEstadoDeLasAppsPropias } from "./estadoDeLasAppsPropias";
import {
  appDelTokenReal,
  buildAppDelTokenUrl,
  buildDeleteTemplateUrl,
  buildMediaUrl,
  buildMessageTemplatesUrl,
  buildSendMessageUrl,
  buildTemplateStatusUrl,
  createWhatsappTemplateReal,
  cuerpoDeAltaDePlantilla,
  cuerpoDePlantilla,
  cuerpoDeTexto,
  cuerpoInteractivo,
  EnvioDeQaDescartado,
  esCuentaDeQa,
  deleteWhatsappTemplateReal,
  downloadWhatsappMediaReal,
  getWhatsappTemplateStatusReal,
  mensajeDeMeta,
  normalizarParametroDePlantilla,
  sendWhatsappInteractiveReal,
  sendWhatsappTemplateReal,
  sendWhatsappTextReal,
  uploadTemplateSampleReal,
  WhatsappGraphError,
  wamidDeLaRespuesta,
} from "./whatsappGraph.service";

// ---------------------------------------------------------------------------
// El contrato con la Graph API de Meta, sin salir a la red: fetch se reemplaza
// por un doble que registra el request y contesta lo que el caso necesita.
// Lo que se afirma es lo que Meta recibe —URL, headers, cuerpo exacto— y cómo
// se clasifica una respuesta que no es 2xx, que es lo que el worker de
// seguimientos con QR (ítem 159) usa para decidir si reintenta.
// ---------------------------------------------------------------------------

const fetchOriginal = globalThis.fetch;

interface RequestRegistrado {
  url: string;
  init: RequestInit;
}

function doblarFetch(respuesta: Response): RequestRegistrado[] {
  const llamadas: RequestRegistrado[] = [];
  globalThis.fetch = ((url: string, init: RequestInit) => {
    llamadas.push({ url, init });
    return Promise.resolve(respuesta);
  }) as typeof fetch;
  return llamadas;
}

afterEach(() => {
  globalThis.fetch = fetchOriginal;
});

const PLANTILLA = {
  phoneNumberId: "1234567890",
  to: "5491155550000",
  templateName: "seguimiento_resena",
  languageCode: "es_AR",
  bodyParameters: ["Ana", "https://g.page/r/abc/review"],
  accessToken: "token-secreto",
};

test("sendWhatsappTemplateReal manda la plantilla con parámetros posicionales del cuerpo", async () => {
  const llamadas = doblarFetch(new Response("{}", { status: 200 }));

  await sendWhatsappTemplateReal(PLANTILLA);

  assert.equal(llamadas.length, 1);
  const [{ url, init }] = llamadas;
  assert.equal(url, buildSendMessageUrl("1234567890"));
  assert.equal(init.method, "POST");
  assert.deepEqual(init.headers, {
    Authorization: "Bearer token-secreto",
    "Content-Type": "application/json",
  });
  assert.deepEqual(JSON.parse(init.body as string), {
    messaging_product: "whatsapp",
    to: "5491155550000",
    type: "template",
    template: {
      name: "seguimiento_resena",
      language: { code: "es_AR" },
      components: [
        {
          type: "body",
          parameters: [
            { type: "text", text: "Ana" },
            { type: "text", text: "https://g.page/r/abc/review" },
          ],
        },
      ],
    },
  });
});

test("un 4xx de Meta es un WhatsappGraphError con el status y el motivo, sin el token", async () => {
  doblarFetch(
    new Response(
      JSON.stringify({ error: { message: "Template name does not exist", code: 132001 } }),
      {
        status: 404,
      },
    ),
  );

  await assert.rejects(sendWhatsappTemplateReal(PLANTILLA), (err: unknown) => {
    assert.ok(err instanceof WhatsappGraphError);
    assert.equal(err.status, 404);
    assert.match(err.message, /Template name does not exist/);
    assert.doesNotMatch(err.message, /token-secreto/);
    return true;
  });
});

test("un 5xx de Meta también llega como WhatsappGraphError, con su status para clasificarlo", async () => {
  doblarFetch(new Response("Service Unavailable", { status: 503 }));

  await assert.rejects(
    sendWhatsappTemplateReal(PLANTILLA),
    (err: unknown) => err instanceof WhatsappGraphError && err.status === 503,
  );
});

test("normalizarParametroDePlantilla deja una sola línea sin espacios de más (Meta rechaza saltos y tabs)", () => {
  assert.equal(normalizarParametroDePlantilla("  Ana\n María\t  López     "), "Ana María López");
  assert.equal(normalizarParametroDePlantilla("https://x.test/a"), "https://x.test/a");
});

test("cuerpoDePlantilla normaliza cada parámetro y respeta el orden ({{1}}, {{2}})", () => {
  const cuerpo = cuerpoDePlantilla({
    to: "549",
    templateName: "t",
    languageCode: "es",
    bodyParameters: ["Ana\nMaría", "https://x.test"],
  });
  assert.deepEqual(cuerpo.template.components?.[0].parameters, [
    { type: "text", text: "Ana María" },
    { type: "text", text: "https://x.test" },
  ]);
});

test("cuerpoDePlantilla sin parámetros no manda `components`: una plantilla sin variables (hello_world) va con nombre e idioma a secas", () => {
  const cuerpo = cuerpoDePlantilla({
    to: "549",
    templateName: "hello_world",
    languageCode: "en_US",
    bodyParameters: [],
  });
  assert.deepEqual(cuerpo, {
    to: "549",
    type: "template",
    template: { name: "hello_world", language: { code: "en_US" } },
  });
  assert.equal("components" in cuerpo.template, false);
});

test("sendWhatsappTextReal sigue mandando texto libre con la misma forma de siempre", async () => {
  const llamadas = doblarFetch(new Response("{}", { status: 200 }));

  await sendWhatsappTextReal({
    phoneNumberId: "1234567890",
    to: "5491155550000",
    body: "Hola",
    accessToken: "token-secreto",
  });

  assert.deepEqual(JSON.parse(llamadas[0].init.body as string), {
    messaging_product: "whatsapp",
    to: "5491155550000",
    type: "text",
    text: { body: "Hola" },
  });
});

// ---------------------------------------------------------------------------
// La plantilla de cada negocio (ítem 160): alta, estado y baja en el WABA
// ---------------------------------------------------------------------------

const ALTA = {
  wabaId: "waba-123",
  accessToken: "token-secreto",
  name: "seguimiento_postventa",
  language: "es_AR",
  category: "MARKETING" as const,
  bodyText: "Hola {{1}}, gracias. Tu opinión: {{2}} ¡Gracias!",
  bodyExamples: ["Ana", "https://g.page/r/ejemplo/review"],
};

test("createWhatsappTemplateReal: POST al WABA, con la categoría pedida, cuerpo con ejemplos; devuelve id y estado", async () => {
  const llamadas = doblarFetch(
    new Response(JSON.stringify({ id: 987654321, status: "PENDING", category: "MARKETING" }), {
      status: 200,
    }),
  );

  const creada = await createWhatsappTemplateReal(ALTA);

  assert.deepEqual(creada, { id: "987654321", status: "PENDING" });
  const [{ url, init }] = llamadas;
  assert.equal(url, buildMessageTemplatesUrl("waba-123"));
  assert.equal(url, "https://graph.facebook.com/v25.0/waba-123/message_templates");
  assert.equal(init.method, "POST");
  assert.deepEqual(JSON.parse(init.body as string), {
    name: "seguimiento_postventa",
    language: "es_AR",
    category: "MARKETING",
    components: [
      {
        type: "BODY",
        text: "Hola {{1}}, gracias. Tu opinión: {{2}} ¡Gracias!",
        example: { body_text: [["Ana", "https://g.page/r/ejemplo/review"]] },
      },
    ],
  });
});

test("createWhatsappTemplateReal: un 400 de Meta llega como WhatsappGraphError y mensajeDeMeta saca el motivo legible", async () => {
  const cuerpo = {
    error: {
      message: "Invalid parameter",
      error_user_msg: "Ya existe una plantilla con ese nombre en este idioma",
      code: 100,
    },
  };
  doblarFetch(new Response(JSON.stringify(cuerpo), { status: 400 }));

  await assert.rejects(createWhatsappTemplateReal(ALTA), (err: unknown) => {
    assert.ok(err instanceof WhatsappGraphError);
    assert.equal(err.status, 400);
    assert.equal(mensajeDeMeta(err), "Ya existe una plantilla con ese nombre en este idioma");
    return true;
  });
});

test("mensajeDeMeta: error.message si no hay error_user_msg, y null si el cuerpo no es el JSON de Meta", () => {
  assert.equal(
    mensajeDeMeta(new WhatsappGraphError(400, JSON.stringify({ error: { message: "Bad" } }))),
    "Bad",
  );
  assert.equal(mensajeDeMeta(new WhatsappGraphError(502, "<html>Bad Gateway</html>")), null);
});

test("createWhatsappTemplateReal: un 2xx sin id es una respuesta rota de Meta (502), no un rechazo", async () => {
  doblarFetch(new Response("{}", { status: 200 }));

  await assert.rejects(
    createWhatsappTemplateReal(ALTA),
    (err: unknown) => err instanceof WhatsappGraphError && err.status === 502,
  );
});

test("getWhatsappTemplateStatusReal: GET al id con los campos status y rejected_reason", async () => {
  const llamadas = doblarFetch(
    new Response(
      JSON.stringify({ status: "REJECTED", rejected_reason: "INVALID_FORMAT", id: "9" }),
      {
        status: 200,
      },
    ),
  );

  const estado = await getWhatsappTemplateStatusReal({
    metaTemplateId: "987654321",
    accessToken: "token-secreto",
  });

  assert.deepEqual(estado, { status: "REJECTED", rejectedReason: "INVALID_FORMAT" });
  const [{ url, init }] = llamadas;
  assert.equal(url, buildTemplateStatusUrl("987654321"));
  assert.equal(url, "https://graph.facebook.com/v25.0/987654321?fields=status,rejected_reason");
  assert.equal(init.method, "GET");
  assert.equal(init.body, undefined);
  assert.deepEqual(init.headers, { Authorization: "Bearer token-secreto" });
});

test("deleteWhatsappTemplateReal: DELETE por nombre, y con hsm_id cuando se conoce el id", async () => {
  const llamadas = doblarFetch(new Response(JSON.stringify({ success: true }), { status: 200 }));

  await deleteWhatsappTemplateReal({
    wabaId: "waba-123",
    accessToken: "token-secreto",
    name: "seguimiento_postventa",
    metaTemplateId: "987654321",
  });

  const [{ url, init }] = llamadas;
  assert.equal(init.method, "DELETE");
  assert.equal(
    url,
    "https://graph.facebook.com/v25.0/waba-123/message_templates?name=seguimiento_postventa&hsm_id=987654321",
  );
  // Sin id (una reserva cuyo alta no llegó a guardarlo): solo por nombre.
  assert.equal(
    buildDeleteTemplateUrl({
      wabaId: "waba-123",
      name: "seguimiento_postventa",
      metaTemplateId: null,
    }),
    "https://graph.facebook.com/v25.0/waba-123/message_templates?name=seguimiento_postventa",
  );
});

// ---------------------------------------------------------------------------
// Media entrante (ítem 162)
// ---------------------------------------------------------------------------

// Un fetch que contesta en orden: la descarga de un media son dos requests.
function doblarFetchEnOrden(respuestas: Response[]): RequestRegistrado[] {
  const llamadas: RequestRegistrado[] = [];
  globalThis.fetch = ((url: string, init: RequestInit) => {
    llamadas.push({ url, init });
    const respuesta = respuestas.shift();
    return respuesta ? Promise.resolve(respuesta) : Promise.reject(new Error("sin respuesta"));
  }) as typeof fetch;
  return llamadas;
}

const URL_TEMPORAL = "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1&ext=2";

test("downloadWhatsappMediaReal: GET al id para la url, GET a la url para los bytes, los dos con el Bearer", async () => {
  const llamadas = doblarFetchEnOrden([
    new Response(JSON.stringify({ url: URL_TEMPORAL, mime_type: "audio/ogg; codecs=opus" })),
    new Response(Buffer.from("bytes-del-audio"), { headers: { "content-type": "audio/ogg" } }),
  ]);

  const media = await downloadWhatsappMediaReal({
    mediaId: "123456",
    accessToken: "token-secreto",
  });

  assert.equal(media.data.toString(), "bytes-del-audio");
  assert.equal(media.mimeType, "audio/ogg; codecs=opus");
  assert.equal(llamadas.length, 2);
  assert.equal(llamadas[0].url, buildMediaUrl("123456"));
  assert.equal(llamadas[0].url, "https://graph.facebook.com/v25.0/123456");
  assert.equal(llamadas[1].url, URL_TEMPORAL);
  for (const llamada of llamadas) {
    assert.equal(llamada.init.method, "GET");
    const headers = llamada.init.headers as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer token-secreto");
  }
});

test("downloadWhatsappMediaReal: un 4xx de Meta al resolver el id es un WhatsappGraphError con su status", async () => {
  doblarFetchEnOrden([
    new Response(JSON.stringify({ error: { message: "Invalid media id" } }), { status: 400 }),
  ]);
  await assert.rejects(
    downloadWhatsappMediaReal({ mediaId: "x", accessToken: "t" }),
    (err: unknown) => err instanceof WhatsappGraphError && err.status === 400,
  );
});

test("downloadWhatsappMediaReal: un 5xx al bajar los bytes también es un WhatsappGraphError, para reintentarlo", async () => {
  doblarFetchEnOrden([
    new Response(JSON.stringify({ url: URL_TEMPORAL, mime_type: "audio/ogg" })),
    new Response("Service Unavailable", { status: 503 }),
  ]);
  await assert.rejects(
    downloadWhatsappMediaReal({ mediaId: "x", accessToken: "t" }),
    (err: unknown) => err instanceof WhatsappGraphError && err.status === 503,
  );
});

test("downloadWhatsappMediaReal: un 2xx sin url es una respuesta rota de Meta (502)", async () => {
  doblarFetchEnOrden([new Response(JSON.stringify({ id: "x" }))]);
  await assert.rejects(
    downloadWhatsappMediaReal({ mediaId: "x", accessToken: "t" }),
    (err: unknown) => err instanceof WhatsappGraphError && err.status === 502,
  );
});

// F1 de docs-privados/prueba-en-vivo-2026-09-29.md (local, no está en GitHub): el wamid del mensaje que Meta
// aceptó se guarda como Message.externalMessageId.
test("F1: wamidDeLaRespuesta toma messages[0].id de la respuesta de Meta", () => {
  assert.equal(
    wamidDeLaRespuesta({
      messaging_product: "whatsapp",
      contacts: [{ input: "59899123456", wa_id: "59899123456" }],
      messages: [{ id: "wamid.HBgLNTk4OTkxMjM0NTYVAgARGBI" }],
    }),
    "wamid.HBgLNTk4OTkxMjM0NTYVAgARGBI",
  );
});

test("F1: wamidDeLaRespuesta devuelve null si la respuesta no lo trae, sin lanzar", () => {
  for (const respuesta of [{}, null, undefined, { messages: [] }, { messages: [{ id: 3 }] }, "x"]) {
    assert.equal(wamidDeLaRespuesta(respuesta), null);
  }
});

// ---------------------------------------------------------------------------
// Encabezado IMAGE (formatos "solo imagen" y "link e imagen" de la regla).
// ---------------------------------------------------------------------------

const IMAGEN =
  "https://plataformacrm.onrender.com/qr-images/r/5b0f7a4e-2c1d-4f3a-9e8b-1a2b3c4d5e6f.png";

test("cuerpoDePlantilla con imagen: el header va primero, con la imagen por link, y el cuerpo después", () => {
  const cuerpo = cuerpoDePlantilla({ ...PLANTILLA, headerImageUrl: IMAGEN });
  assert.deepEqual(cuerpo.template.components, [
    { type: "header", parameters: [{ type: "image", image: { link: IMAGEN } }] },
    {
      type: "body",
      parameters: [
        { type: "text", text: "Ana" },
        { type: "text", text: "https://g.page/r/abc/review" },
      ],
    },
  ]);
});

test("cuerpoDePlantilla solo imagen: header con la imagen y el cuerpo solo con el nombre", () => {
  const cuerpo = cuerpoDePlantilla({
    ...PLANTILLA,
    bodyParameters: ["Ana"],
    headerImageUrl: IMAGEN,
  });
  assert.deepEqual(cuerpo.template.components, [
    { type: "header", parameters: [{ type: "image", image: { link: IMAGEN } }] },
    { type: "body", parameters: [{ type: "text", text: "Ana" }] },
  ]);
});

test("cuerpoDeAltaDePlantilla con imagen: HEADER IMAGE con el handle de ejemplo antes del BODY", () => {
  assert.deepEqual(
    cuerpoDeAltaDePlantilla({
      name: "seguimiento_qr_abc",
      language: "es_AR",
      category: "MARKETING",
      bodyText: "Hola {{1}}, tu QR: {{2}} ¡Gracias!",
      bodyExamples: ["Ana", "https://g.page/r/ejemplo/review"],
      headerImageHandle: "4::aW1hZ2Vu",
    }).components,
    [
      { type: "HEADER", format: "IMAGE", example: { header_handle: ["4::aW1hZ2Vu"] } },
      {
        type: "BODY",
        text: "Hola {{1}}, tu QR: {{2}} ¡Gracias!",
        example: { body_text: [["Ana", "https://g.page/r/ejemplo/review"]] },
      },
    ],
  );
});

test("cuerpoDeAltaDePlantilla sin imagen sigue siendo solo BODY (las plantillas de siempre)", () => {
  const { components } = cuerpoDeAltaDePlantilla({
    name: "x",
    language: "es_AR",
    category: "MARKETING",
    bodyText: "Hola {{1}}, tu QR.",
    bodyExamples: ["Ana"],
  });
  assert.deepEqual(components, [
    { type: "BODY", text: "Hola {{1}}, tu QR.", example: { body_text: [["Ana"]] } },
  ]);
});

test("cuerpoDeAltaDePlantilla: la categoría es la que pide el service, sin allow_category_change", () => {
  for (const category of ["UTILITY", "MARKETING"] as const) {
    const cuerpo = cuerpoDeAltaDePlantilla({
      name: "x",
      language: "es_AR",
      category,
      bodyText: "Hola {{1}}.",
      bodyExamples: ["Ana"],
    });
    assert.equal(cuerpo.category, category);
    assert.equal("allow_category_change" in cuerpo, false);
  }
});

test("uploadTemplateSampleReal: abre la sesión en /{app-id}/uploads y sube el binario con OAuth y file_offset 0", async () => {
  const llamadas: RequestRegistrado[] = [];
  const respuestas = [
    new Response(JSON.stringify({ id: "upload:MTphdHRhY2htZW50" }), { status: 200 }),
    new Response(JSON.stringify({ h: "4::aGFuZGxl" }), { status: 200 }),
  ];
  globalThis.fetch = ((url: string, init: RequestInit) => {
    llamadas.push({ url, init });
    return Promise.resolve(respuestas.shift()!);
  }) as typeof fetch;
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

  const handle = await uploadTemplateSampleReal({
    appId: "app-1",
    accessToken: "token-secreto",
    fileName: "ejemplo_r.png",
    png,
  });

  assert.equal(handle, "4::aGFuZGxl");
  assert.equal(
    llamadas[0].url,
    "https://graph.facebook.com/v25.0/app-1/uploads?file_name=ejemplo_r.png&file_length=4&file_type=image%2Fpng",
  );
  assert.equal(llamadas[0].init.method, "POST");
  assert.equal(llamadas[1].url, "https://graph.facebook.com/v25.0/upload:MTphdHRhY2htZW50");
  const headers = llamadas[1].init.headers as Record<string, string>;
  assert.equal(headers.Authorization, "OAuth token-secreto");
  assert.equal(headers.file_offset, "0");
  assert.deepEqual(Buffer.from(llamadas[1].init.body as Uint8Array), png);
});

test("uploadTemplateSampleReal: un 4xx al subir es un WhatsappGraphError; un 2xx sin handle, un 502", async () => {
  let respuestas = [
    new Response(JSON.stringify({ id: "upload:1" }), { status: 200 }),
    new Response('{"error":{"message":"bad"}}', { status: 400 }),
  ];
  globalThis.fetch = (() => Promise.resolve(respuestas.shift()!)) as typeof fetch;
  const entrada = { appId: "a", accessToken: "t", fileName: "f.png", png: Buffer.from([1]) };
  await assert.rejects(uploadTemplateSampleReal(entrada), (err) => {
    return err instanceof WhatsappGraphError && err.status === 400;
  });

  respuestas = [
    new Response(JSON.stringify({ id: "upload:1" }), { status: 200 }),
    new Response("{}", { status: 200 }),
  ];
  await assert.rejects(uploadTemplateSampleReal(entrada), (err) => {
    return err instanceof WhatsappGraphError && err.status === 502;
  });
});

// OPS-03: el estado del token GLOBAL. Un 190 lo marca inválido (una sola
// línea de error) y la próxima respuesta buena lo da por bueno. Solo cuentan
// los pedidos hechos con ese token: PLANTILLA lo usa ("token-secreto").
function conTokenGlobal(valor: string | undefined): () => void {
  const original = env.WHATSAPP_ACCESS_TOKEN;
  env.WHATSAPP_ACCESS_TOKEN = valor;
  return () => {
    env.WHATSAPP_ACCESS_TOKEN = original;
  };
}

test("OPS-03: un 190 de Meta marca el token global inválido, una sola vez; una respuesta buena lo limpia", async () => {
  const restaurar = conTokenGlobal(PLANTILLA.accessToken);
  const errores = mock.method(logger, "error", () => undefined);
  const infos = mock.method(logger, "info", () => undefined);
  try {
    const rechazo = () =>
      new Response(
        JSON.stringify({ error: { message: "Error validating access token", code: 190 } }),
        { status: 401 },
      );
    doblarFetch(rechazo());
    await assert.rejects(sendWhatsappTemplateReal(PLANTILLA));
    const desde = tokenDeWhatsappInvalidoDesde();
    assert.ok(desde, "queda marcado");

    doblarFetch(rechazo());
    await assert.rejects(sendWhatsappTemplateReal(PLANTILLA));
    assert.equal(tokenDeWhatsappInvalidoDesde(), desde, "el 'desde' es el del primer rechazo");
    assert.equal(errores.mock.callCount(), 1, "una línea por caída, no una por envío");

    doblarFetch(new Response("{}", { status: 200 }));
    await sendWhatsappTemplateReal(PLANTILLA);
    assert.equal(tokenDeWhatsappInvalidoDesde(), null);
    assert.equal(infos.mock.callCount(), 1);
  } finally {
    errores.mock.restore();
    infos.mock.restore();
    restaurar();
  }
});

// Con apps propias (migración 20261207120000), el token de una organización
// no es el global: que Meta lo rechace no dice nada del global, y que lo
// acepte tampoco tapa un global rechazado.
test("OPS-03: el 190 o el OK con el token de una app propia no tocan el estado del token global", async () => {
  const restaurar = conTokenGlobal("token-global");
  const errores = mock.method(logger, "error", () => undefined);
  try {
    doblarFetch(
      new Response(JSON.stringify({ error: { message: "Error validating", code: 190 } }), {
        status: 401,
      }),
    );
    await assert.rejects(sendWhatsappTemplateReal({ ...PLANTILLA, accessToken: "token-propio" }));
    assert.equal(tokenDeWhatsappInvalidoDesde(), null, "el global sigue bueno");

    // El global rechazado no se limpia con un OK de otro token.
    doblarFetch(
      new Response(JSON.stringify({ error: { message: "Error validating", code: 190 } }), {
        status: 401,
      }),
    );
    await assert.rejects(sendWhatsappTemplateReal({ ...PLANTILLA, accessToken: "token-global" }));
    assert.ok(tokenDeWhatsappInvalidoDesde());
    doblarFetch(new Response("{}", { status: 200 }));
    await sendWhatsappTemplateReal({ ...PLANTILLA, accessToken: "token-propio" });
    assert.ok(tokenDeWhatsappInvalidoDesde(), "sigue rechazado");

    // Y uno bueno con el global, sí.
    doblarFetch(new Response("{}", { status: 200 }));
    await sendWhatsappTemplateReal({ ...PLANTILLA, accessToken: "token-global" });
    assert.equal(tokenDeWhatsappInvalidoDesde(), null);
  } finally {
    errores.mock.restore();
    restaurar();
  }
});

test("OPS-03: otro 4xx de Meta (no 190) no toca el estado del token", async () => {
  doblarFetch(
    new Response(
      JSON.stringify({ error: { message: "Template name does not exist", code: 132001 } }),
      {
        status: 404,
      },
    ),
  );
  await assert.rejects(sendWhatsappTemplateReal(PLANTILLA));
  assert.equal(tokenDeWhatsappInvalidoDesde(), null);
});

// ---------------------------------------------------------------------------
// PR0 (docs/mensajes-con-opciones.md §10.1): a un contacto que llegó sin
// teléfono se le manda a su BSUID, con `recipient` en lugar de `to` (Meta lo
// admite desde julio de 2026; si vienen los dos, usa `to`). Valores ficticios.
// ---------------------------------------------------------------------------

test("cuerpoDeTexto: a un teléfono va con `to`; a un BSUID, con `recipient`", () => {
  assert.deepEqual(cuerpoDeTexto({ to: "59899000000", body: "Hola" }), {
    to: "59899000000",
    type: "text",
    text: { body: "Hola" },
  });
  assert.deepEqual(cuerpoDeTexto({ to: "UY.1234567890123456789", body: "Hola" }), {
    recipient: "UY.1234567890123456789",
    type: "text",
    text: { body: "Hola" },
  });
});

test("cuerpoDePlantilla: a un BSUID va con `recipient` y sin `to`", () => {
  const cuerpo = cuerpoDePlantilla({
    to: "UY.1234567890123456789",
    templateName: "recordatorio",
    languageCode: "es",
    bodyParameters: [],
  });
  assert.equal("to" in cuerpo, false);
  assert.equal((cuerpo as { recipient?: string }).recipient, "UY.1234567890123456789");
});

// ---------------------------------------------------------------------------
// PR1 (docs/mensajes-con-opciones.md): mensajes con opciones, botones y listas.
// La forma es la de la documentación de Meta (interactive.type button / list).
// ---------------------------------------------------------------------------

const BOTONES_DE_BIENVENIDA = {
  cuerpo: "¡Hola! ¿En qué te puedo ayudar?",
  opciones: {
    tipo: "botones" as const,
    botones: [
      { id: "op1.bienvenida.agendar", titulo: "Agendar un turno" },
      { id: "op1.bienvenida.persona", titulo: "Hablar con alguien" },
    ],
  },
};

test("cuerpoInteractivo: botones de respuesta, con `to` para un teléfono y `recipient` para un BSUID", () => {
  assert.deepEqual(cuerpoInteractivo({ to: "59899000000", mensaje: BOTONES_DE_BIENVENIDA }), {
    to: "59899000000",
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: "¡Hola! ¿En qué te puedo ayudar?" },
      action: {
        buttons: [
          { type: "reply", reply: { id: "op1.bienvenida.agendar", title: "Agendar un turno" } },
          { type: "reply", reply: { id: "op1.bienvenida.persona", title: "Hablar con alguien" } },
        ],
      },
    },
  });
  const aBsuid = cuerpoInteractivo({
    to: "UY.1234567890123456789",
    mensaje: BOTONES_DE_BIENVENIDA,
  });
  assert.equal("to" in aBsuid, false);
  assert.equal((aBsuid as { recipient?: string }).recipient, "UY.1234567890123456789");
});

test("cuerpoInteractivo: una lista con encabezado, pie, secciones y descripciones", () => {
  const cuerpo = cuerpoInteractivo({
    to: "59899000000",
    mensaje: {
      encabezado: "Turnos",
      cuerpo: "¿Qué prestación querés?",
      pie: "Clínica Ejemplo",
      opciones: {
        tipo: "lista",
        textoDelBoton: "Ver prestaciones",
        secciones: [
          {
            filas: [
              {
                id: "op1.reserva.prestacion.3f2c9a1e-7b4d-4c2a-9e8f-1a2b3c4d5e6f",
                titulo: "Consulta dermatológica",
                descripcion: "30 min · $ 2.000",
              },
            ],
          },
        ],
      },
    },
  });
  assert.deepEqual(cuerpo, {
    to: "59899000000",
    type: "interactive",
    interactive: {
      type: "list",
      header: { type: "text", text: "Turnos" },
      body: { text: "¿Qué prestación querés?" },
      footer: { text: "Clínica Ejemplo" },
      action: {
        button: "Ver prestaciones",
        sections: [
          {
            rows: [
              {
                id: "op1.reserva.prestacion.3f2c9a1e-7b4d-4c2a-9e8f-1a2b3c4d5e6f",
                title: "Consulta dermatológica",
                description: "30 min · $ 2.000",
              },
            ],
          },
        ],
      },
    },
  });
});

test("sendWhatsappInteractiveReal: POST a /messages con messaging_product, y devuelve el wamid", async () => {
  const llamadas = doblarFetch(
    new Response(JSON.stringify({ messages: [{ id: "wamid.MENU" }] }), { status: 200 }),
  );
  const r = await sendWhatsappInteractiveReal({
    phoneNumberId: "1234567890",
    to: "59899000000",
    accessToken: "token-secreto",
    mensaje: BOTONES_DE_BIENVENIDA,
  });
  assert.equal(r.wamid, "wamid.MENU");
  assert.equal(llamadas[0].url, buildSendMessageUrl("1234567890"));
  const enviado = JSON.parse(llamadas[0].init.body as string) as Record<string, unknown>;
  assert.equal(enviado.messaging_product, "whatsapp");
  assert.equal(enviado.type, "interactive");
});

test("sendWhatsappInteractiveReal: un mensaje que no cumple los topes falla ANTES de llamar a Meta", async () => {
  const llamadas = doblarFetch(new Response("{}", { status: 200 }));
  await assert.rejects(
    sendWhatsappInteractiveReal({
      phoneNumberId: "1234567890",
      to: "59899000000",
      accessToken: "token-secreto",
      mensaje: {
        cuerpo: "Elegí",
        opciones: {
          tipo: "botones",
          botones: [{ id: "op1.prueba.a", titulo: "Un título de más de veinte" }],
        },
      },
    }),
    /20 caracteres/,
  );
  assert.equal(llamadas.length, 0);
});

// La API de QA del monitoreo sintético usa `qa:<agentId>` como phoneNumberId.
// Ese destino no llega nunca a Meta, aunque la organización no fuera demo: los
// tres envíos lo descartan sin fetch, con un error definitivo y un log.
test("un destino que empieza con qa: se descarta sin llamar a Meta, en los tres envíos", async () => {
  const llamadas = doblarFetch(new Response('{"messages":[{"id":"wamid.X"}]}', { status: 200 }));
  const errores = mock.method(logger, "error", () => undefined);
  try {
    const comun = {
      phoneNumberId: "qa:11111111-1111-4111-8111-111111111111",
      to: "59899000000",
      accessToken: "token-secreto",
    };
    const envios: Array<[string, () => Promise<unknown>]> = [
      ["texto", () => sendWhatsappTextReal({ ...comun, body: "Hola" })],
      [
        "interactivo",
        () => sendWhatsappInteractiveReal({ ...comun, mensaje: BOTONES_DE_BIENVENIDA }),
      ],
      [
        "plantilla",
        () => sendWhatsappTemplateReal({ ...PLANTILLA, phoneNumberId: comun.phoneNumberId }),
      ],
    ];
    for (const [nombre, enviar] of envios) {
      await assert.rejects(
        enviar(),
        (err: unknown) =>
          err instanceof EnvioDeQaDescartado &&
          err instanceof WhatsappGraphError &&
          !err.transitorio &&
          mensajeDeMeta(err) === "Envío a una cuenta de QA descartado sin llamar a Meta",
        nombre,
      );
    }
    assert.equal(llamadas.length, 0);
    assert.equal(errores.mock.callCount(), 3);
  } finally {
    errores.mock.restore();
  }
});

test("esCuentaDeQa: solo el prefijo qa:, no un número ni un BSUID", () => {
  assert.equal(esCuentaDeQa("qa:abc"), true);
  assert.equal(esCuentaDeQa("1234567890"), false);
  assert.equal(esCuentaDeQa("UY.1234567890"), false);
  assert.equal(esCuentaDeQa("xqa:abc"), false);
});

// ---------------------------------------------------------------------------
// App propia (docs/whatsapp-alta-clinica.md): validar el token y el App Secret
// con appsecret_proof, y el aviso de token rechazado POR CONEXIÓN.
// ---------------------------------------------------------------------------

test("appDelTokenReal: GET /app con appsecret_proof = HMAC-SHA256 del token con el App Secret; devuelve el id de la app", async () => {
  const llamadas = doblarFetch(
    new Response(JSON.stringify({ id: "999000000000001" }), { status: 200 }),
  );
  const id = await appDelTokenReal({ accessToken: "token-propio", appSecret: "secreto-de-la-app" });
  assert.equal(id, "999000000000001");
  const url = new URL(llamadas[0].url);
  assert.equal(url.pathname.endsWith("/app"), true);
  assert.equal(
    url.searchParams.get("appsecret_proof"),
    createHmac("sha256", "secreto-de-la-app").update("token-propio").digest("hex"),
  );
  assert.equal(url.searchParams.get("fields"), "id");
  // El App Secret no viaja: solo la prueba.
  assert.ok(!llamadas[0].url.includes("secreto-de-la-app"));
  assert.equal(
    (llamadas[0].init.headers as Record<string, string>).Authorization,
    "Bearer token-propio",
  );
  assert.equal(llamadas[0].url, buildAppDelTokenUrl("token-propio", "secreto-de-la-app"));
});

test("appDelTokenReal: un App Secret que no es de la app del token es el error de Meta", async () => {
  doblarFetch(
    new Response(JSON.stringify({ error: { message: "Invalid appsecret_proof", code: 100 } }), {
      status: 400,
    }),
  );
  await assert.rejects(
    appDelTokenReal({ accessToken: "t", appSecret: "otro" }),
    (err) => err instanceof WhatsappGraphError && err.status === 400,
  );
});

test("token de una app propia: el primer 190 marca SU conexión una vez; el próximo OK la desmarca; un token no registrado no toca nada", async () => {
  const restaurar = conTokenGlobal("token-global");
  const errores = mock.method(logger, "error", () => undefined);
  const infos = mock.method(logger, "info", () => undefined);
  const marcas: [string, Date | null][] = [];
  reiniciarEstadoDeLasAppsPropias((organizationId, desde) => {
    marcas.push([organizationId, desde]);
    return Promise.resolve();
  });
  try {
    registrarTokenPropio("token-propio", "org-1", null);
    const rechazo = () =>
      new Response(JSON.stringify({ error: { message: "Error validating", code: 190 } }), {
        status: 401,
      });
    doblarFetch(rechazo());
    await assert.rejects(sendWhatsappTemplateReal({ ...PLANTILLA, accessToken: "token-propio" }));
    doblarFetch(rechazo());
    await assert.rejects(sendWhatsappTemplateReal({ ...PLANTILLA, accessToken: "token-propio" }));
    assert.equal(marcas.length, 1, "una marca por caída");
    assert.equal(marcas[0][0], "org-1");
    assert.ok(marcas[0][1] instanceof Date);
    assert.equal(tokenDeWhatsappInvalidoDesde(), null, "el global sigue bueno");
    // Ninguna línea de log lleva el token.
    for (const llamada of errores.mock.calls) {
      assert.ok(!JSON.stringify(llamada.arguments).includes("token-propio"));
    }

    doblarFetch(new Response("{}", { status: 200 }));
    await sendWhatsappTemplateReal({ ...PLANTILLA, accessToken: "token-propio" });
    assert.deepEqual(marcas[1], ["org-1", null]);

    // Un token que nadie registró (el que se valida en un alta) no marca nada.
    doblarFetch(rechazo());
    await assert.rejects(sendWhatsappTemplateReal({ ...PLANTILLA, accessToken: "token-nuevo" }));
    assert.equal(marcas.length, 2);

    // Ya marcado en la base (al registrarlo después de un reinicio): un OK lo desmarca.
    registrarTokenPropio("token-otro", "org-2", new Date());
    doblarFetch(new Response("{}", { status: 200 }));
    await sendWhatsappTemplateReal({ ...PLANTILLA, accessToken: "token-otro" });
    assert.deepEqual(marcas[2], ["org-2", null]);
  } finally {
    reiniciarEstadoDeLasAppsPropias();
    errores.mock.restore();
    infos.mock.restore();
    restaurar();
  }
});
