import assert from "node:assert/strict";
import { test } from "node:test";
import { env } from "../config/env";
import { AppError } from "../utils/AppError";
import {
  leerUsage,
  LLM_PROVIDER_NAMES,
  ESPERAS_ENTRE_REINTENTOS_MS,
  FallaDelCuerpoDeLaRespuesta,
  LlmProviderError,
  REINTENTOS_EN_STREAMING,
  REINTENTOS_LLM,
  TOPE_DEL_INTENTO_MS,
  TOPE_HASTA_EL_PRIMER_EVENTO_MS,
  resetLlmProviderParaTests,
  crearProveedorOpenRouter,
  esTransitorio,
  formatoDeAudio,
  getLlmProvider,
  isLlmProviderName,
  type FetchLike,
  type LlmCompletionRequest,
  type LlmToolDefinition,
} from "./llmProvider.service";

// Unitarios, SIN RED Y SIN CLAVE REAL: la API de OpenRouter se mockea
// inyectando un `fetch` falso en la factory. Ningún test de este archivo llega
// a internet ni necesita OPENROUTER_API_KEY configurada — que es justamente por
// lo que llmProvider.service.ts no toca Postgres ni lee el entorno en la
// factory. Mismo patrón que googleCalendar.service.test.ts.

const CONFIG = {
  apiKey: "sk-or-clave-de-prueba",
  defaultModel: "proveedor/modelo-por-defecto:free",
  baseUrl: "https://openrouter.ai/api/v1",
  maxOutputTokens: 1000,
};

interface LlamadaRegistrada {
  url: string;
  init: RequestInit;
}

// Arma un fetch falso que devuelve `respuesta` y registra con qué lo llamaron.
// El registro importa tanto como la respuesta: la mitad de lo que hay que
// verificar acá es QUÉ SE LE MANDA a OpenRouter, no solo cómo se interpreta lo
// que contesta.
function mockearFetch(respuesta: {
  ok?: boolean;
  status?: number;
  json?: unknown;
  jsonInvalido?: boolean;
}): { fetch: FetchLike; llamadas: LlamadaRegistrada[] } {
  const llamadas: LlamadaRegistrada[] = [];

  const fetchFalso: FetchLike = (url, init) => {
    llamadas.push({ url, init });

    return Promise.resolve({
      ok: respuesta.ok ?? true,
      status: respuesta.status ?? 200,
      json: () =>
        respuesta.jsonInvalido
          ? Promise.reject(new Error("no es JSON"))
          : Promise.resolve(respuesta.json),
    } as Response);
  };

  return { fetch: fetchFalso, llamadas };
}

function cuerpoDe(llamada: LlamadaRegistrada): Record<string, unknown> {
  return JSON.parse(String(llamada.init.body));
}

// Una respuesta de OpenRouter con la forma de OpenAI, para no repetir el
// envoltorio choices[0].message en cada test.
function respuestaConMensaje(message: Record<string, unknown>) {
  return {
    id: "gen-123",
    model: CONFIG.defaultModel,
    choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: "stop" }],
  };
}

const TOOL_CREAR_OPORTUNIDAD: LlmToolDefinition = {
  name: "create_opportunity",
  description: "Crea una oportunidad de venta para el contacto de la conversación.",
  parameters: {
    type: "object",
    properties: { title: { type: "string" }, amount: { type: "number" } },
    required: ["title"],
  },
};

const PEDIDO_BASICO = {
  systemPrompt: "Sos el agente comercial de la sucursal Centro.",
  messages: [{ role: "user" as const, content: "Hola, quiero cotizar un corte de pelo" }],
  tools: [],
};

// ---------------------------------------------------------------------------
// Cómo se arma el request
// ---------------------------------------------------------------------------

// FABLE-B-01 / OPUS-B-06 (docs-privados, local): antes ninguna llamada llevaba
// tope de salida.
test("toda llamada lleva max_tokens con el tope configurado, con y sin tools", async () => {
  for (const tools of [[], [TOOL_CREAR_OPORTUNIDAD]]) {
    const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "ok" }) });
    await crearProveedorOpenRouter({ ...CONFIG, maxOutputTokens: 750, fetch }).complete({
      ...PEDIDO_BASICO,
      tools,
    });
    assert.equal(cuerpoDe(llamadas[0]).max_tokens, 750);
  }
});

test("toolChoice none: las tools viajan igual, pero el modelo solo puede contestar texto", async () => {
  const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "ok" }) });
  await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({
    ...PEDIDO_BASICO,
    tools: [TOOL_CREAR_OPORTUNIDAD],
    toolChoice: "none",
  });
  const cuerpo = cuerpoDe(llamadas[0]);
  assert.equal(cuerpo.tool_choice, "none");
  assert.equal((cuerpo.tools as unknown[]).length, 1);
});

// FABLE-G-04 (docs-privados, local): el consumo de cada llamada.
test("pide el consumo a OpenRouter y lo devuelve en usage, con el costo si viene", async () => {
  const { fetch, llamadas } = mockearFetch({
    json: {
      ...respuestaConMensaje({ content: "Hola" }),
      usage: { prompt_tokens: 1200, completion_tokens: 85, total_tokens: 1285, cost: 0.00042 },
    },
  });
  const resultado = await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete(PEDIDO_BASICO);
  assert.deepEqual(cuerpoDe(llamadas[0]).usage, { include: true });
  assert.deepEqual(resultado.usage, {
    promptTokens: 1200,
    completionTokens: 85,
    costUsd: 0.00042,
  });
});

test("leerUsage: sin costo es null; sin tokens legibles no hay usage, y nunca lanza", () => {
  assert.deepEqual(leerUsage({ prompt_tokens: 10, completion_tokens: 2 }), {
    promptTokens: 10,
    completionTokens: 2,
    costUsd: null,
  });
  assert.equal(leerUsage(undefined), null);
  assert.equal(leerUsage("mucho"), null);
  assert.equal(leerUsage({ prompt_tokens: "10", completion_tokens: 2 }), null);
  assert.equal(leerUsage({ prompt_tokens: 10, completion_tokens: -1 }), null);
});

test("leerUsage: los tokens del caché del prompt, solo si vienen", () => {
  assert.deepEqual(
    leerUsage({
      prompt_tokens: 50_000,
      completion_tokens: 300,
      cost: 0.0009,
      prompt_tokens_details: { cached_tokens: 49_000, cache_write_tokens: 0 },
    }),
    {
      promptTokens: 50_000,
      completionTokens: 300,
      costUsd: 0.0009,
      cacheReadTokens: 49_000,
      cacheWriteTokens: 0,
    },
  );
  assert.deepEqual(
    leerUsage({ prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: "raro" }),
    { promptTokens: 10, completionTokens: 2, costUsd: null },
  );
});

test("leerUsage: los tokens de razonamiento, solo si vienen (incluidos en completionTokens)", () => {
  assert.deepEqual(
    leerUsage({
      prompt_tokens: 16_848,
      completion_tokens: 394,
      completion_tokens_details: { reasoning_tokens: 358 },
    }),
    { promptTokens: 16_848, completionTokens: 394, costUsd: null, reasoningTokens: 358 },
  );
  assert.deepEqual(
    leerUsage({
      prompt_tokens: 10,
      completion_tokens: 2,
      completion_tokens_details: { reasoning_tokens: 0 },
    }),
    { promptTokens: 10, completionTokens: 2, costUsd: null, reasoningTokens: 0 },
  );
  assert.deepEqual(
    leerUsage({ prompt_tokens: 10, completion_tokens: 2, completion_tokens_details: "raro" }),
    { promptTokens: 10, completionTokens: 2, costUsd: null },
  );
});

test("razonamiento: apagado y bajo van como el parámetro unificado de OpenRouter; sin pedirlo, el cuerpo no cambia", async () => {
  const cuerpoCon = async (pedido: Partial<LlmCompletionRequest>) => {
    const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "ok" }) });
    await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({ ...PEDIDO_BASICO, ...pedido });
    return cuerpoDe(llamadas[0]);
  };
  assert.deepEqual((await cuerpoCon({ razonamiento: "apagado" })).reasoning, { enabled: false });
  assert.deepEqual((await cuerpoCon({ razonamiento: "bajo" })).reasoning, { effort: "low" });
  // Sin la opción, el cuerpo es el de siempre, sin la clave: los otros canales
  // no cambian ni un byte.
  const deSiempre = await cuerpoCon({});
  assert.equal("reasoning" in deSiempre, false);
  const { reasoning, ...resto } = await cuerpoCon({ razonamiento: "apagado" });
  assert.ok(reasoning);
  assert.deepEqual(resto, deSiempre);
});

test("systemPromptCacheable: el system va en dos partes y el corte del caché cierra la primera", async () => {
  const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "hola" }) });
  await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({
    ...PEDIDO_BASICO,
    systemPrompt: "Contexto de esta pregunta.",
    systemPromptCacheable: "La guía entera.",
  });
  const sistema = (cuerpoDe(llamadas[0]).messages as { role: string; content: unknown }[])[0];
  assert.deepEqual(sistema, {
    role: "system",
    content: [
      { type: "text", text: "La guía entera.", cache_control: { type: "ephemeral" } },
      { type: "text", text: "Contexto de esta pregunta." },
    ],
  });
});

test("sin systemPromptCacheable el system es un string, como siempre", async () => {
  const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "hola" }) });
  await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({
    ...PEDIDO_BASICO,
    systemPrompt: "Sos un asistente.",
  });
  const sistema = (cuerpoDe(llamadas[0]).messages as { role: string; content: unknown }[])[0];
  assert.deepEqual(sistema, { role: "system", content: "Sos un asistente." });
});

// RESPUESTA CORTADA POR LARGO (Taller Demo, 2026-10-18): finish_reason "length".
test("una respuesta cortada en el texto vuelve marcada, con el texto y el consumo", async () => {
  const { fetch } = mockearFetch({
    json: {
      ...respuestaConMensaje({ content: "Sí, tenemos taller en Casa Central. Además, tengo que" }),
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "Sí, tenemos taller en Casa Central. Además, tengo que",
          },
          finish_reason: "length",
        },
      ],
      usage: { prompt_tokens: 14000, completion_tokens: 1000 },
    },
  });
  const resultado = await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete(PEDIDO_BASICO);
  assert.equal(resultado.cortadaPorLargo, true);
  assert.equal(resultado.text, "Sí, tenemos taller en Casa Central. Además, tengo que");
  assert.deepEqual(resultado.toolCalls, []);
  assert.equal(resultado.usage?.completionTokens, 1000);
});

test("una respuesta cortada en una tool no devuelve la tool ni lanza, aunque el JSON esté a medias", async () => {
  // Los dos casos reales: argumentos vacíos (se ejecutaba search_vehicles({}))
  // y argumentos cortados a mitad del JSON (LlmProviderError → "proveedor caído").
  for (const argumentos of ["", '{"title":"Prueba de manejo Ren']) {
    const { fetch } = mockearFetch({
      json: {
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "create_opportunity", arguments: argumentos },
                },
              ],
            },
            finish_reason: "length",
          },
        ],
      },
    });
    const resultado = await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({
      ...PEDIDO_BASICO,
      tools: [TOOL_CREAR_OPORTUNIDAD],
    });
    assert.equal(resultado.cortadaPorLargo, true, argumentos);
    assert.deepEqual(resultado.toolCalls, [], argumentos);
    assert.equal(resultado.text, null, argumentos);
  }
});

test("una respuesta que terminó normalmente no trae la marca de cortada", async () => {
  const { fetch } = mockearFetch({ json: respuestaConMensaje({ content: "Hola" }) });
  const resultado = await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete(PEDIDO_BASICO);
  assert.equal("cortadaPorLargo" in resultado, false);
});

test("una respuesta sin usage sigue siendo válida: el resultado no trae la clave", async () => {
  const { fetch } = mockearFetch({ json: respuestaConMensaje({ content: "Hola" }) });
  const resultado = await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete(PEDIDO_BASICO);
  assert.equal("usage" in resultado, false);
});

test("complete pega a POST {baseUrl}/chat/completions con la clave como Bearer", async () => {
  const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "Hola" }) });

  await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete(PEDIDO_BASICO);

  assert.equal(llamadas.length, 1);
  assert.equal(llamadas[0].url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(llamadas[0].init.method, "POST");

  const headers = llamadas[0].init.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer sk-or-clave-de-prueba");
  assert.equal(headers["Content-Type"], "application/json");
});

test("una barra final en OPENROUTER_BASE_URL no duplica la barra en la URL", async () => {
  // OPENROUTER_BASE_URL es configurable por entorno y una barra final es el
  // error de tipeo más probable. "//chat/completions" es un 404 silencioso.
  const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "ok" }) });

  await crearProveedorOpenRouter({
    ...CONFIG,
    baseUrl: "https://openrouter.ai/api/v1/",
    fetch,
  }).complete(PEDIDO_BASICO);

  assert.equal(llamadas[0].url, "https://openrouter.ai/api/v1/chat/completions");
});

test("el system prompt va como PRIMER mensaje con role system, seguido del historial", async () => {
  const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "ok" }) });

  await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete(PEDIDO_BASICO);

  const cuerpo = cuerpoDe(llamadas[0]);
  assert.deepEqual(cuerpo.messages, [
    { role: "system", content: "Sos el agente comercial de la sucursal Centro." },
    { role: "user", content: "Hola, quiero cotizar un corte de pelo" },
  ]);
});

test("un mensaje con audio (ítem 162) viaja como partes: el texto tal cual y el audio como input_audio; el resto sigue siendo string", async () => {
  const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "ok" }) });

  await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({
    ...PEDIDO_BASICO,
    messages: [
      { role: "user", content: "Hola" },
      {
        role: "user",
        content: [
          { type: "text", text: "[audio]" },
          { type: "audio", data: "QUJD", mimeType: "audio/ogg; codecs=opus" },
        ],
      },
    ],
  });

  const cuerpo = cuerpoDe(llamadas[0]);
  assert.deepEqual(cuerpo.messages, [
    { role: "system", content: "Sos el agente comercial de la sucursal Centro." },
    { role: "user", content: "Hola" },
    {
      role: "user",
      content: [
        { type: "text", text: "[audio]" },
        { type: "input_audio", input_audio: { data: "QUJD", format: "ogg" } },
      ],
    },
  ]);
});

test("un mensaje con imagen (ítem 163) viaja como partes: la imagen como image_url con data-URI completo", async () => {
  const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "ok" }) });

  await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({
    ...PEDIDO_BASICO,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "¿Tienen este modelo?" },
          { type: "image", data: "QUJD", mimeType: "image/jpeg" },
        ],
      },
    ],
  });

  const cuerpo = cuerpoDe(llamadas[0]);
  assert.deepEqual(cuerpo.messages, [
    { role: "system", content: "Sos el agente comercial de la sucursal Centro." },
    {
      role: "user",
      content: [
        { type: "text", text: "¿Tienen este modelo?" },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJD" } },
      ],
    },
  ]);
});

test("formatoDeAudio: los mime types de audio de WhatsApp al formato corto de input_audio", () => {
  assert.equal(formatoDeAudio("audio/ogg; codecs=opus"), "ogg");
  assert.equal(formatoDeAudio("audio/mpeg"), "mp3");
  assert.equal(formatoDeAudio("audio/mp4"), "m4a");
  assert.equal(formatoDeAudio("audio/aac"), "aac");
  assert.equal(formatoDeAudio("audio/amr"), "amr");
  assert.equal(formatoDeAudio("AUDIO/WAV"), "wav");
  // Lo que no está en la tabla va con su subtipo.
  assert.equal(formatoDeAudio("audio/flac"), "flac");
});

test("usa el modelo por defecto de la configuración cuando el request no trae uno", async () => {
  const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "ok" }) });

  await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete(PEDIDO_BASICO);

  assert.equal(cuerpoDe(llamadas[0]).model, CONFIG.defaultModel);
});

test("el modelo del request (Agent.modelName) pisa el default", async () => {
  const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "ok" }) });

  await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({
    ...PEDIDO_BASICO,
    model: "anthropic/claude-sonnet-4",
  });

  assert.equal(cuerpoDe(llamadas[0]).model, "anthropic/claude-sonnet-4");
});

// Ítem 131 (E-01): la política de datos va SIEMPRE, con o sin tools, con el
// modelo por defecto o con uno propio del Agent. Si alguna vez se condiciona a
// algo, este test tiene que romperse.
test("manda provider.data_collection=deny en todo request, sin condiciones", async () => {
  const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "ok" }) });
  const proveedor = crearProveedorOpenRouter({ ...CONFIG, fetch });

  await proveedor.complete(PEDIDO_BASICO);
  await proveedor.complete({
    ...PEDIDO_BASICO,
    model: "anthropic/claude-sonnet-4",
    tools: [TOOL_CREAR_OPORTUNIDAD],
  });

  assert.equal(llamadas.length, 2);
  for (const llamada of llamadas) {
    assert.deepEqual(cuerpoDe(llamada).provider, { data_collection: "deny" });
  }
});

test("SIN tools no manda `tools` ni `tool_choice` — un tools:[] rompe varios modelos", async () => {
  const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "ok" }) });

  await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete(PEDIDO_BASICO);

  const cuerpo = cuerpoDe(llamadas[0]);
  assert.ok(!("tools" in cuerpo), "no debe mandar tools");
  assert.ok(!("tool_choice" in cuerpo), "no debe mandar tool_choice");
});

test("CON tools las manda en el formato function de OpenAI y tool_choice=auto", async () => {
  const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "ok" }) });

  await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({
    ...PEDIDO_BASICO,
    tools: [TOOL_CREAR_OPORTUNIDAD],
  });

  const cuerpo = cuerpoDe(llamadas[0]);
  assert.deepEqual(cuerpo.tools, [
    {
      type: "function",
      function: {
        name: "create_opportunity",
        description: TOOL_CREAR_OPORTUNIDAD.description,
        parameters: TOOL_CREAR_OPORTUNIDAD.parameters,
      },
    },
  ]);
  assert.equal(cuerpo.tool_choice, "auto");
});

test("un turno previo del asistente con tool calls y su resultado se traducen a tool_calls / tool_call_id", async () => {
  // Es el ida y vuelta del paso 5-6 de §4: el modelo pidió una tool, el loop
  // la ejecutó y ahora le devuelve el resultado para que arme la respuesta
  // final. Los argumentos vuelven como STRING JSON, que es como el formato de
  // OpenAI los transporta — el loop nunca tiene que saberlo.
  const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "Listo" }) });

  await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({
    systemPrompt: "sys",
    tools: [TOOL_CREAR_OPORTUNIDAD],
    messages: [
      { role: "user", content: "Creame una oportunidad por 1000" },
      {
        role: "assistant",
        content: null,
        toolCalls: [
          { id: "call_1", name: "create_opportunity", arguments: { title: "Corte", amount: 1000 } },
        ],
      },
      { role: "tool", toolCallId: "call_1", content: JSON.stringify({ id: "opp-1" }) },
    ],
  });

  const mensajes = cuerpoDe(llamadas[0]).messages as Record<string, unknown>[];
  assert.deepEqual(mensajes[2], {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "call_1",
        type: "function",
        function: { name: "create_opportunity", arguments: '{"title":"Corte","amount":1000}' },
      },
    ],
  });
  assert.deepEqual(mensajes[3], {
    role: "tool",
    tool_call_id: "call_1",
    content: '{"id":"opp-1"}',
  });
});

test("un mensaje del asistente SIN tool calls no lleva la clave tool_calls", async () => {
  // Un `tool_calls: []` explícito es rechazado por algunos proveedores.
  const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "ok" }) });

  await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({
    ...PEDIDO_BASICO,
    messages: [
      { role: "user", content: "Hola" },
      { role: "assistant", content: "Buenas, ¿en qué te ayudo?" },
      { role: "user", content: "Quiero un turno" },
    ],
  });

  const mensajes = cuerpoDe(llamadas[0]).messages as Record<string, unknown>[];
  assert.deepEqual(mensajes[2], { role: "assistant", content: "Buenas, ¿en qué te ayudo?" });
});

// ---------------------------------------------------------------------------
// Cómo se interpreta la respuesta: texto final vs. tool calls
// ---------------------------------------------------------------------------

test("una respuesta de texto devuelve text y toolCalls vacío", async () => {
  const { fetch } = mockearFetch({
    json: respuestaConMensaje({ content: "Un corte de pelo cuesta $1500." }),
  });

  const resultado = await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete(PEDIDO_BASICO);

  assert.deepEqual(resultado, { text: "Un corte de pelo cuesta $1500.", toolCalls: [] });
});

test("una respuesta con tool calls devuelve text null y los argumentos YA PARSEADOS", async () => {
  const { fetch } = mockearFetch({
    json: respuestaConMensaje({
      content: null,
      tool_calls: [
        {
          id: "call_abc",
          type: "function",
          function: { name: "create_opportunity", arguments: '{"title":"Corte","amount":1500}' },
        },
      ],
    }),
  });

  const resultado = await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({
    ...PEDIDO_BASICO,
    tools: [TOOL_CREAR_OPORTUNIDAD],
  });

  assert.equal(resultado.text, null);
  assert.deepEqual(resultado.toolCalls, [
    { id: "call_abc", name: "create_opportunity", arguments: { title: "Corte", amount: 1500 } },
  ]);
});

test("texto Y tool calls en el mismo turno: se devuelven los dos", async () => {
  // Varios modelos explican lo que van a hacer antes de pedir la tool. El
  // loop decide qué hacer con el texto intermedio; acá no se descarta nada.
  const { fetch } = mockearFetch({
    json: respuestaConMensaje({
      content: "Dale, te la creo.",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "create_opportunity", arguments: "{}" },
        },
      ],
    }),
  });

  const resultado = await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({
    ...PEDIDO_BASICO,
    tools: [TOOL_CREAR_OPORTUNIDAD],
  });

  assert.equal(resultado.text, "Dale, te la creo.");
  assert.equal(resultado.toolCalls.length, 1);
});

test("varias tool calls en un turno conservan el orden y cada una su id", async () => {
  const { fetch } = mockearFetch({
    json: respuestaConMensaje({
      content: null,
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "get_availability", arguments: "{}" } },
        {
          id: "call_2",
          type: "function",
          function: { name: "create_opportunity", arguments: '{"title":"x"}' },
        },
      ],
    }),
  });

  const { toolCalls } = await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({
    ...PEDIDO_BASICO,
    tools: [TOOL_CREAR_OPORTUNIDAD],
  });

  assert.deepEqual(
    toolCalls.map((tc) => [tc.id, tc.name]),
    [
      ["call_1", "get_availability"],
      ["call_2", "create_opportunity"],
    ],
  );
});

test("content vacío ('') se normaliza a null — una sola forma de 'no dijo nada'", async () => {
  const { fetch } = mockearFetch({ json: respuestaConMensaje({ content: "" }) });

  const resultado = await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete(PEDIDO_BASICO);

  assert.equal(resultado.text, null);
});

test("arguments vacío ('') de una tool sin parámetros se lee como {}", async () => {
  const { fetch } = mockearFetch({
    json: respuestaConMensaje({
      content: null,
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "get_availability", arguments: "" } },
      ],
    }),
  });

  const { toolCalls } = await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({
    ...PEDIDO_BASICO,
    tools: [TOOL_CREAR_OPORTUNIDAD],
  });

  assert.deepEqual(toolCalls[0].arguments, {});
});

// ---------------------------------------------------------------------------
// Fallos — siempre LlmProviderError, nunca un cuerpo crudo
// ---------------------------------------------------------------------------

test("argumentos que no son JSON válido lanzan LlmProviderError con el nombre de la tool", async () => {
  // Un modelo puede escribir JSON roto. Al loop nunca le llega un
  // `arguments` a medias: falla acá, con el motivo.
  const { fetch } = mockearFetch({
    json: respuestaConMensaje({
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "create_opportunity", arguments: '{"title": "sin cerrar' },
        },
      ],
    }),
  });

  await assert.rejects(
    () =>
      crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({
        ...PEDIDO_BASICO,
        tools: [TOOL_CREAR_OPORTUNIDAD],
      }),
    (err: unknown) =>
      err instanceof LlmProviderError &&
      err.message.includes("create_opportunity") &&
      err.message.includes("JSON"),
  );
});

test("una tool call sin id lanza — sin id no hay forma de devolverle el resultado al modelo", async () => {
  const { fetch } = mockearFetch({
    json: respuestaConMensaje({
      content: null,
      tool_calls: [{ type: "function", function: { name: "create_opportunity", arguments: "{}" } }],
    }),
  });

  await assert.rejects(
    () =>
      crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({
        ...PEDIDO_BASICO,
        tools: [TOOL_CREAR_OPORTUNIDAD],
      }),
    (err: unknown) => err instanceof LlmProviderError && err.message.includes("sin id"),
  );
});

test("un error HTTP se describe con el message de OpenRouter, con status 502", async () => {
  const { fetch } = mockearFetch({
    ok: false,
    status: 402,
    json: { error: { message: "Insufficient credits", code: 402 } },
  });

  await assert.rejects(
    () => crearProveedorOpenRouter({ ...CONFIG, fetch }).complete(PEDIDO_BASICO),
    (err: unknown) =>
      err instanceof LlmProviderError &&
      err.statusCode === 502 &&
      err.message.includes("402") &&
      err.message.includes("Insufficient credits"),
  );
});

test("un 404 de modelo inexistente (el ':free' que salió del catálogo) llega con su motivo", async () => {
  // El caso que documenta OPENROUTER_MODEL en config/env.ts: el catálogo de
  // gratuitos cambia sin aviso. Que el mensaje diga qué pasó es lo que hace
  // que se arregle por configuración y no buscando en el log.
  const { fetch } = mockearFetch({
    ok: false,
    status: 404,
    json: { error: { message: "No endpoints found for google/gemma-4-31b-it:free." } },
  });

  await assert.rejects(
    () => crearProveedorOpenRouter({ ...CONFIG, fetch }).complete(PEDIDO_BASICO),
    (err: unknown) => err instanceof LlmProviderError && err.message.includes("No endpoints found"),
  );
});

test("un 200 con { error } en el cuerpo NO se toma como éxito", async () => {
  // OpenRouter responde así cuando el fallo es del proveedor de más abajo.
  const { fetch } = mockearFetch({
    json: { error: { message: "Provider returned error", code: 502 } },
  });

  await assert.rejects(
    () => crearProveedorOpenRouter({ ...CONFIG, fetch }).complete(PEDIDO_BASICO),
    (err: unknown) =>
      err instanceof LlmProviderError && err.message.includes("Provider returned error"),
  );
});

test("un 200 sin choices lanza en vez de devolver una respuesta vacía", async () => {
  const { fetch } = mockearFetch({ json: { id: "gen-1", choices: [] } });

  await assert.rejects(
    () => crearProveedorOpenRouter({ ...CONFIG, fetch }).complete(PEDIDO_BASICO),
    (err: unknown) => err instanceof LlmProviderError && err.message.includes("choices"),
  );
});

test("un error con cuerpo no interpretable no explota al describirlo", async () => {
  // Cuando el que responde no es OpenRouter sino un balanceador en el medio,
  // el cuerpo puede ser HTML. Describir el fallo no puede fallar a su vez.
  const { fetch } = mockearFetch({ ok: false, status: 502, jsonInvalido: true });

  await assert.rejects(
    () => crearProveedorOpenRouter({ ...CONFIG, fetch }).complete(PEDIDO_BASICO),
    (err: unknown) => err instanceof LlmProviderError && err.message.includes("502"),
  );
});

test("una falla de red se reporta como LlmProviderError con el detalle", async () => {
  const fetchQueFalla: FetchLike = () => Promise.reject(new Error("ECONNREFUSED"));

  await assert.rejects(
    () => crearProveedorOpenRouter({ ...CONFIG, fetch: fetchQueFalla }).complete(PEDIDO_BASICO),
    (err: unknown) => err instanceof LlmProviderError && err.message.includes("ECONNREFUSED"),
  );
});

// ---------------------------------------------------------------------------
// El catálogo de proveedores que valida el CRUD de agentes
// ---------------------------------------------------------------------------

test("el adaptador se identifica con el nombre del catálogo", () => {
  const proveedor = crearProveedorOpenRouter(CONFIG);
  assert.equal(proveedor.name, "openrouter");
  assert.ok(isLlmProviderName(proveedor.name));
  assert.deepEqual([...LLM_PROVIDER_NAMES], ["openrouter"]);
  assert.equal(isLlmProviderName("anthropic"), false, "todavía no hay adaptador de Anthropic");
});

// ---------------------------------------------------------------------------
// Ítem 114: reintentos ante fallas transitorias
// ---------------------------------------------------------------------------
// Lo que está en juego no es la prolijidad: por WhatsApp, un 429 de un segundo
// se convertía en una conversación perdida para siempre (el Message entrante
// ya quedó guardado con su wamid, así que el reintento de Meta se deduplica y
// el cliente nunca recibe respuesta).

// Un fetch falso que devuelve una secuencia de respuestas, una por llamada.
function mockearSecuencia(
  respuestas: Array<{ ok?: boolean; status?: number; json?: unknown } | Error>,
): { fetch: FetchLike; llamadas: LlamadaRegistrada[] } {
  const llamadas: LlamadaRegistrada[] = [];
  const fetchFalso: FetchLike = (url, init) => {
    llamadas.push({ url, init });
    const r = respuestas[llamadas.length - 1] ?? respuestas[respuestas.length - 1];
    if (r instanceof Error) {
      return Promise.reject(r);
    }
    return Promise.resolve({
      ok: r.ok ?? true,
      status: r.status ?? 200,
      json: () => Promise.resolve(r.json),
    } as Response);
  };
  return { fetch: fetchFalso, llamadas };
}

const ERROR_429 = {
  ok: false,
  status: 429,
  json: {
    error: {
      message:
        "OpenRouter could not verify available credits for this request in time. Retry shortly.",
    },
  },
};

test("esTransitorio: 429 y 5xx sí, los errores nuestros no", () => {
  for (const status of [429, 500, 502, 503]) {
    assert.equal(esTransitorio(status), true, String(status));
  }
  // Un 400 o un 401 son errores NUESTROS —el cuerpo mal armado, la clave que
  // no sirve— y reintentarlos solo agrega demora al fracaso.
  for (const status of [400, 401, 403, 404, 422]) {
    assert.equal(esTransitorio(status), false, String(status));
  }
});

test("un 429 se reintenta y el segundo intento resuelve el turno", async () => {
  // El caso textual de producción.
  const { fetch, llamadas } = mockearSecuencia([
    ERROR_429,
    { json: respuestaConMensaje({ content: "Tenemos 7 autos con menos de 50.000 km." }) },
  ]);
  const proveedor = crearProveedorOpenRouter({ ...CONFIG, fetch });

  const resultado = await proveedor.complete(PEDIDO_BASICO);

  assert.equal(resultado.text, "Tenemos 7 autos con menos de 50.000 km.");
  assert.equal(llamadas.length, 2);
});

test("una falla de red también se reintenta: no llegó respuesta", async () => {
  const { fetch, llamadas } = mockearSecuencia([
    new Error("fetch failed"),
    { json: respuestaConMensaje({ content: "Listo." }) },
  ]);
  const proveedor = crearProveedorOpenRouter({ ...CONFIG, fetch });

  assert.equal((await proveedor.complete(PEDIDO_BASICO)).text, "Listo.");
  assert.equal(llamadas.length, 2);
});

test("si todos los intentos fallan, lanza con el mensaje del último y no reintenta de más", async () => {
  const { fetch, llamadas } = mockearSecuencia([ERROR_429]);
  const proveedor = crearProveedorOpenRouter({ ...CONFIG, fetch });

  await assert.rejects(
    () => proveedor.complete(PEDIDO_BASICO),
    (err: unknown) => err instanceof LlmProviderError && err.message.includes("Retry shortly"),
  );
  assert.equal(llamadas.length, REINTENTOS_LLM + 1, "el intento original más los reintentos");
});

test("un 400 NO se reintenta: es un error nuestro y reintentarlo solo demora", async () => {
  const { fetch, llamadas } = mockearSecuencia([
    { ok: false, status: 400, json: { error: { message: "tools[0].function.name is required" } } },
  ]);
  const proveedor = crearProveedorOpenRouter({ ...CONFIG, fetch });

  await assert.rejects(
    () => proveedor.complete(PEDIDO_BASICO),
    (err: unknown) => err instanceof LlmProviderError && err.message.includes("400"),
  );
  assert.equal(llamadas.length, 1);
});

test("un 402 (sin saldo) no se reintenta y alResponder recibe el status: así /health dice sin-saldo", async () => {
  const { fetch, llamadas } = mockearSecuencia([
    { ok: false, status: 402, json: { error: { message: "Insufficient credits" } } },
  ]);
  const statuses: number[] = [];
  const proveedor = crearProveedorOpenRouter({
    ...CONFIG,
    fetch,
    alResponder: (status) => statuses.push(status),
  });

  await assert.rejects(() => proveedor.complete(PEDIDO_BASICO), LlmProviderError);
  assert.equal(llamadas.length, 1);
  assert.deepEqual(statuses, [402]);
});

test("el tope de espera es bajo: del otro lado hay un webhook de Meta esperando", () => {
  // Si alguien sube estos números, que sea a sabiendas: el peor caso se suma
  // entero al tiempo que Meta espera por el webhook de WhatsApp.
  assert.equal(ESPERAS_ENTRE_REINTENTOS_MS.length, REINTENTOS_LLM);
  const peorCaso = ESPERAS_ENTRE_REINTENTOS_MS.reduce((a, b) => a + b, 0);
  assert.ok(peorCaso <= 3000, `la espera acumulada no puede pasar de 3s (es ${peorCaso}ms)`);
});

// ---------------------------------------------------------------------------
// Ítem 166 (C-02): la señal de quien llama llega hasta el fetch
// ---------------------------------------------------------------------------
// El caso que lo motiva: el outbox aborta su señal cuando vence el tope del
// handler, y sin esto el borrador de seguimiento seguía llamando al modelo
// huérfano — si terminaba después de que el reintento ya había redactado el
// suyo, quedaban dos Activities.

// Un fetch falso que se comporta como el real ante la señal: no responde nunca
// por su cuenta, y rechaza en cuanto la señal que recibió se aborta.
function mockearFetchColgado(): { fetch: FetchLike; llamadas: LlamadaRegistrada[] } {
  const llamadas: LlamadaRegistrada[] = [];
  const fetchFalso: FetchLike = (url, init) => {
    llamadas.push({ url, init });
    return new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        reject(new DOMException("This operation was aborted", "AbortError"));
      });
    });
  };
  return { fetch: fetchFalso, llamadas };
}

test("sin señal externa el fetch recibe solo el tope propio, igual que antes", async () => {
  const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "ok" }) });

  const resultado = await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete(PEDIDO_BASICO);

  assert.equal(resultado.text, "ok");
  const senal = llamadas[0].init.signal;
  assert.ok(senal instanceof AbortSignal, "el tope por intento sigue viajando");
  assert.equal(senal.aborted, false);
});

test("con señal externa, el fetch recibe una señal COMBINADA: no la externa tal cual, y la llamada anda igual", async () => {
  const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "ok" }) });
  const controller = new AbortController();

  const resultado = await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({
    ...PEDIDO_BASICO,
    signal: controller.signal,
  });

  assert.equal(resultado.text, "ok");
  const senal = llamadas[0].init.signal;
  assert.ok(senal instanceof AbortSignal);
  // Si fuera la externa tal cual, el tope propio de 20 s se habría perdido.
  assert.notEqual(senal, controller.signal);
  assert.equal(senal.aborted, false);
});

test("abortar la señal externa corta el fetch en curso, con el motivo, y NO se reintenta", async () => {
  const { fetch, llamadas } = mockearFetchColgado();
  const controller = new AbortController();
  const proveedor = crearProveedorOpenRouter({ ...CONFIG, fetch });

  const llamada = proveedor.complete({ ...PEDIDO_BASICO, signal: controller.signal });
  // El motivo que deja el outbox al vencer su tope (ejecutarConTope).
  controller.abort(new Error("el handler no respondió en 200000 ms"));

  await assert.rejects(
    llamada,
    (err: unknown) =>
      err instanceof LlmProviderError &&
      err.message.includes("Se canceló") &&
      err.message.includes("el handler no respondió en 200000 ms"),
  );
  // Una cancelación no es una falla de red: reintentarla sería seguir
  // gastando llamadas en algo que quien llamó ya dio por perdido.
  assert.equal(llamadas.length, 1);
  assert.equal(llamadas[0].init.signal?.aborted, true, "la señal que vio el fetch quedó abortada");
});

test("una señal que ya llega abortada no hace ninguna llamada", async () => {
  const { fetch, llamadas } = mockearFetch({ json: respuestaConMensaje({ content: "ok" }) });
  const controller = new AbortController();
  controller.abort(new Error("ya vencido"));

  await assert.rejects(
    () =>
      crearProveedorOpenRouter({ ...CONFIG, fetch }).complete({
        ...PEDIDO_BASICO,
        signal: controller.signal,
      }),
    (err: unknown) => err instanceof LlmProviderError && err.message.includes("ya vencido"),
  );
  assert.equal(llamadas.length, 0);
});

test("si la señal se aborta durante la espera entre reintentos, no arranca el siguiente intento", async () => {
  const controller = new AbortController();
  const llamadas: LlamadaRegistrada[] = [];
  // Primer intento: un 429 (transitorio, se reintentaría), y en ese mismo
  // momento quien llamó aborta.
  const fetchFalso: FetchLike = (url, init) => {
    llamadas.push({ url, init });
    controller.abort(new Error("tope vencido"));
    return Promise.resolve({
      ok: false,
      status: 429,
      json: () => Promise.resolve(ERROR_429.json),
    } as Response);
  };

  await assert.rejects(
    () =>
      crearProveedorOpenRouter({ ...CONFIG, fetch: fetchFalso }).complete({
        ...PEDIDO_BASICO,
        signal: controller.signal,
      }),
    (err: unknown) => err instanceof LlmProviderError && err.message.includes("tope vencido"),
  );
  assert.equal(llamadas.length, 1);
});

test("sin señal externa, una falla de red se sigue reintentando como siempre (ítem 114 intacto)", async () => {
  const { fetch, llamadas } = mockearSecuencia([
    new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    { json: respuestaConMensaje({ content: "Listo." }) },
  ]);

  const resultado = await crearProveedorOpenRouter({ ...CONFIG, fetch }).complete(PEDIDO_BASICO);

  assert.equal(resultado.text, "Listo.");
  assert.equal(llamadas.length, 2);
});

// ---------------------------------------------------------------------------
// TOPES DE TIEMPO (2026-12-02): el cuerpo de la respuesta entra en los
// reintentos
// ---------------------------------------------------------------------------
// El caso que lo motiva: un 200 cuyo cuerpo no terminó de llegar nunca. El
// turno esperó el tope entero y derivó con «un cuerpo que no es JSON». Los
// topes van inyectados en milisegundos para no esperar 20 s.

// Un fetch falso que responde 200 en el acto con el cuerpo que diga cada
// intento: "colgado" (json() no resuelve nunca), "roto" (json() rechaza) o la
// respuesta buena.
function mockearCuerpos(cuerpos: Array<"colgado" | "roto" | unknown>): {
  fetch: FetchLike;
  llamadas: LlamadaRegistrada[];
} {
  const llamadas: LlamadaRegistrada[] = [];
  const fetchFalso: FetchLike = (url, init) => {
    llamadas.push({ url, init });
    const c = cuerpos[Math.min(llamadas.length - 1, cuerpos.length - 1)];
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () =>
        c === "colgado"
          ? new Promise(() => undefined)
          : c === "roto"
            ? Promise.reject(new SyntaxError("Unexpected token < in JSON"))
            : Promise.resolve(c),
    } as Response);
  };
  return { fetch: fetchFalso, llamadas };
}

const TOPES_CORTOS = { topeDelIntentoMs: 40 };

test("un cuerpo colgado se corta por el tope del intento y se reintenta una vez, sin espera", async () => {
  const { fetch, llamadas } = mockearCuerpos([
    "colgado",
    respuestaConMensaje({ content: "Listo." }),
  ]);
  const inicio = Date.now();

  const resultado = await crearProveedorOpenRouter({ ...CONFIG, ...TOPES_CORTOS, fetch }).complete(
    PEDIDO_BASICO,
  );

  assert.equal(resultado.text, "Listo.");
  assert.equal(llamadas.length, 2);
  // Sin la espera de 500 ms de los errores HTTP: el reintento es inmediato.
  assert.ok(Date.now() - inicio < 400, `tardó ${String(Date.now() - inicio)} ms`);
});

test("si el cuerpo vuelve a colgarse, el error dice «cortado por tiempo» y no reintenta más", async () => {
  const { fetch, llamadas } = mockearCuerpos(["colgado"]);

  await assert.rejects(
    crearProveedorOpenRouter({ ...CONFIG, ...TOPES_CORTOS, fetch }).complete(PEDIDO_BASICO),
    (err: unknown) =>
      err instanceof FallaDelCuerpoDeLaRespuesta &&
      err instanceof LlmProviderError &&
      err.tipo === "cuerpo_cortado_por_tiempo" &&
      /cortado por tiempo/.test(err.message) &&
      !/no es JSON/.test(err.message),
  );
  // Un reintento del cuerpo, aunque a los errores HTTP les queden dos.
  assert.equal(llamadas.length, 2);
});

test("un JSON roto se reintenta una vez; si vuelve a llegar roto, el error dice «JSON roto»", async () => {
  const { fetch, llamadas } = mockearCuerpos(["roto"]);

  await assert.rejects(
    crearProveedorOpenRouter({ ...CONFIG, ...TOPES_CORTOS, fetch }).complete(PEDIDO_BASICO),
    (err: unknown) =>
      err instanceof FallaDelCuerpoDeLaRespuesta &&
      err.tipo === "json_roto" &&
      /JSON roto/.test(err.message),
  );
  assert.equal(llamadas.length, 2);
});

test("un JSON roto seguido de una respuesta buena resuelve el turno", async () => {
  const { fetch, llamadas } = mockearCuerpos(["roto", respuestaConMensaje({ content: "Listo." })]);

  const resultado = await crearProveedorOpenRouter({ ...CONFIG, ...TOPES_CORTOS, fetch }).complete(
    PEDIDO_BASICO,
  );

  assert.equal(resultado.text, "Listo.");
  assert.equal(llamadas.length, 2);
});

test("el tope del intento también corta un pedido que no recibe encabezados, con su tipo", async () => {
  const { fetch, llamadas } = mockearFetchColgado();

  await assert.rejects(
    crearProveedorOpenRouter({ ...CONFIG, ...TOPES_CORTOS, fetch }).complete(PEDIDO_BASICO),
    (err: unknown) =>
      err instanceof FallaDelCuerpoDeLaRespuesta && err.tipo === "cuerpo_cortado_por_tiempo",
  );
  // Sin respuesta es una falla de red: los reintentos de siempre.
  assert.equal(llamadas.length, REINTENTOS_LLM + 1);
});

test("los topes por defecto: 20 s por intento, 6 s hasta el primer evento en streaming, un reintento en streaming", () => {
  assert.equal(TOPE_DEL_INTENTO_MS, 20_000);
  assert.equal(TOPE_HASTA_EL_PRIMER_EVENTO_MS, 6_000);
  assert.equal(REINTENTOS_EN_STREAMING, 1);
  // El peor caso de una llamada sin streaming entra en el presupuesto del
  // turno (90 s), con las esperas entre reintentos.
  const esperas = ESPERAS_ENTRE_REINTENTOS_MS.reduce((a, b) => a + b, 0);
  assert.ok((REINTENTOS_LLM + 1) * TOPE_DEL_INTENTO_MS + esperas < 90_000);
  // En voz, hasta el primer evento: antes del corte de la plataforma (~19 s).
  const vozPeorCaso =
    (REINTENTOS_EN_STREAMING + 1) * TOPE_HASTA_EL_PRIMER_EVENTO_MS +
    (ESPERAS_ENTRE_REINTENTOS_MS[0] ?? 0);
  assert.ok(vozPeorCaso < 19_000, `peor caso en voz: ${String(vozPeorCaso)} ms`);
});

// Sin la clave del proveedor, el que llama (el probador del agente, el
// asistente de ayuda) recibe un 503 con un mensaje que puede leer, no un 500
// "error interno". El nombre de la variable no sale: queda en el log.
test("sin OPENROUTER_API_KEY, getLlmProvider da un 503 operacional sin nombrar la variable", (t) => {
  if (env.OPENROUTER_API_KEY) {
    t.skip("este entorno tiene la clave configurada");
    return;
  }
  resetLlmProviderParaTests();

  assert.throws(
    () => getLlmProvider(),
    (err: unknown) =>
      err instanceof AppError &&
      err.statusCode === 503 &&
      err.isOperational &&
      /no está disponible/.test(err.message) &&
      !err.message.includes("OPENROUTER"),
  );
});
