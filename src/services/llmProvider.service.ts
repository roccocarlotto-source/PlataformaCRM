import { env } from "../config/env";
import { logger } from "../lib/logger";
import { AppError } from "../utils/AppError";
import { anotarRespuestaDelLlm } from "./llmKeyBalance.service";

// ---------------------------------------------------------------------------
// Proveedor de LLM del módulo de Agentes de IA (docs/ai-agent-architecture.md,
// paso 2a de §9). Dos cosas en un solo archivo, a propósito:
//
//   1. La interfaz `LlmProvider`, que es lo ÚNICO que el loop de orquestación
//      del paso 2b va a importar. §10 del documento: Rocco pidió que el sistema
//      pueda funcionar con cualquier proveedor de IA, y esta interfaz es la
//      pieza que lo garantiza — el loop nunca sabe si detrás hay OpenRouter,
//      Anthropic u OpenAI directo.
//   2. El primer adaptador concreto, OpenRouter. Un segundo adaptador es un
//      archivo nuevo que implementa la misma interfaz, y nada más.
//
// AISLADO A PROPÓSITO, misma regla que googleCalendar.service.ts: este archivo
// habla HTTP con el proveedor y NADA MÁS — no toca Postgres, no conoce Prisma,
// no sabe qué es un Agent ni una Conversation. Todo lo que necesita entra por
// parámetro. El motivo es que sea probable de verdad: llmProvider.service.test.ts
// corre como test UNITARIO, sin base y sin red, inyectando un fetch falso.
//
// Quien SÍ va a cruzar los dos mundos es el loop del paso 2b: lee el Agent, arma
// el system prompt y la ventana de mensajes, llama acá, y persiste el resultado.
// ---------------------------------------------------------------------------

// El subconjunto de `fetch` que usa este archivo. Tiparlo así —y no como
// `typeof fetch`— es lo que permite que el test inyecte una función de dos
// líneas en vez de tener que satisfacer la firma completa del fetch del runtime.
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

// ---------------------------------------------------------------------------
// El contrato — independiente de proveedor
// ---------------------------------------------------------------------------

// Un pedido de ejecución de tool hecho por el modelo. El `id` lo asigna el
// proveedor y es lo que permite asociar después el resultado de esa tool con
// el pedido exacto que la originó (LlmToolResultMessage.toolCallId): un turno
// puede pedir varias tools a la vez y sin el id no habría forma de saber cuál
// resultado corresponde a cuál pedido.
export interface LlmToolCall {
  id: string;
  name: string;
  // Ya parseados. El formato de OpenAI los transporta como STRING JSON y el
  // adaptador los decodifica acá para que el loop nunca tenga que saberlo.
  arguments: Record<string, unknown>;
}

// Definición de una tool tal como se le describe al modelo. `parameters` es un
// JSON Schema (el mismo formato que usan OpenAI, Anthropic y Google, así que
// no ata la interfaz a ningún proveedor).
export interface LlmToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

// Una parte de un mensaje del usuario que trae un adjunto (ítem 162). Neutral
// de proveedor, igual que el resto del contrato: el audio y la imagen (ítem
// 163) viajan como bytes en base64 más su mime type, y es el ADAPTADOR el que
// los traduce al formato de su API (OpenRouter: `input_audio` e `image_url`,
// ver parteDeOpenAi).
export type LlmContentPart =
  | { type: "text"; text: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "image"; data: string; mimeType: string };

export interface LlmUserMessage {
  role: "user";
  // Un string para todo mensaje sin adjunto, que es casi todos: los turnos y
  // las llamadas que nunca reciben audio no cambian. Un array de partes solo
  // cuando el mensaje trae un adjunto.
  content: string | LlmContentPart[];
}

export interface LlmAssistantMessage {
  role: "assistant";
  // null cuando el turno solo pidió tools (sin texto para el usuario).
  content: string | null;
  toolCalls?: LlmToolCall[];
}

// El resultado de ejecutar una tool, que vuelve al modelo para que arme la
// respuesta final (paso 6 de §4). `content` es texto: si el resultado es un
// objeto, quien llama lo serializa — la interfaz no decide el formato.
export interface LlmToolResultMessage {
  role: "tool";
  toolCallId: string;
  content: string;
}

// El historial que se le pasa al modelo. El system prompt NO va acá: entra por
// separado en LlmCompletionRequest, porque cada proveedor lo transporta
// distinto (OpenAI lo mete como primer mensaje; Anthropic lo manda como campo
// aparte) y esa diferencia es del adaptador, no del loop.
export type LlmMessage = LlmUserMessage | LlmAssistantMessage | LlmToolResultMessage;

export interface LlmCompletionRequest {
  systemPrompt: string;
  // Un prefijo del system prompt que se repite IGUAL en muchas llamadas (la
  // guía del asistente "¿Cómo se hace?"): va antes de systemPrompt, marcado
  // para el caché del prompt del proveedor (cache_control, TTL de 5 minutos).
  // Lo que cambia en cada llamada va en systemPrompt y en messages, después
  // del corte. Sin esto, el system prompt viaja como siempre.
  systemPromptCacheable?: string;
  messages: LlmMessage[];
  // El catálogo YA FILTRADO por Agent.enabledTools (paso 2 de §4). Vacío es
  // válido: el modelo solo puede responder texto.
  tools: LlmToolDefinition[];
  // El modelo a usar (Agent.modelName). Si no viene, el adaptador usa su
  // default de configuración.
  model?: string;
  // Una cancelación de quien llama (ítem 166): hoy, la señal del outbox que
  // llega vía agent.draft_follow_up. El adaptador la combina con su propio
  // tope por intento, y cualquiera de las dos corta la llamada. Sin ella, todo
  // sigue exactamente como antes: solo el tope del adaptador.
  signal?: AbortSignal;
  // "none": el modelo ve las tools (y las llamadas que ya hizo en el
  // historial) pero en esta llamada solo puede contestar texto. Es el cierre
  // de un turno que agotó sus rondas: tiene que redactar con lo que ya pasó.
  // Sin esto, "auto".
  toolChoice?: "auto" | "none";
  // Cuánto razona el modelo antes de contestar (2026-11-30). Sin esto, el
  // cuerpo NO lleva `reasoning` y cada modelo hace lo suyo: Haiku 5.5 razona
  // con esfuerzo medio. "apagado" y "bajo" son para el canal de voz, donde el
  // razonamiento se come casi todo el tiempo de cada llamada (ver
  // CUERPO_DEL_RAZONAMIENTO).
  razonamiento?: NivelDeRazonamiento;
}

export type NivelDeRazonamiento = "apagado" | "bajo";

// El parámetro unificado de OpenRouter. Para Claude, `enabled: false` es
// `thinking: { type: "disabled" }` (OpenRouter no acepta `effort: "none"` para
// Claude); `effort: "low"` es el esfuerzo bajo de Anthropic.
export const CUERPO_DEL_RAZONAMIENTO: Record<NivelDeRazonamiento, Record<string, unknown>> = {
  apagado: { enabled: false },
  bajo: { effort: "low" },
};

// Lo que consumió una llamada, como lo informa el proveedor. costUsd es null
// si el proveedor no lo manda.
export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  costUsd: number | null;
  // Del caché del prompt, solo si el proveedor los informa
  // (usage.prompt_tokens_details): leídos del caché y escritos en él. Están
  // incluidos en promptTokens.
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  // Los de razonamiento, si el proveedor los informa
  // (usage.completion_tokens_details.reasoning_tokens). Están incluidos en
  // completionTokens. Es como se verifica en el log que el razonamiento
  // quedó apagado en voz: 0 ahí, más de 0 en los otros canales.
  reasoningTokens?: number;
}

export interface LlmCompletionResult {
  // null si el modelo solo pidió ejecutar tools y no dijo nada al usuario.
  text: string | null;
  // Vacía si el modelo respondió directo. Nunca undefined: el loop itera
  // sobre esto sin chequear.
  toolCalls: LlmToolCall[];
  // Ausente si el proveedor no informó el consumo (o es un doble de test).
  usage?: LlmUsage;
  // true si el modelo llegó al tope de salida (LLM_MAX_OUTPUT_TOKENS) antes de
  // terminar: `finish_reason: "length"`. El texto, si vino, está cortado, y
  // las tools no vienen (ver RESPUESTA CORTADA POR LARGO abajo). Ausente =
  // terminó normalmente.
  cortadaPorLargo?: boolean;
}

// ---------------------------------------------------------------------------
// STREAMING, OPCIONAL Y APAGADO POR DEFECTO
// ---------------------------------------------------------------------------
// Para el canal de voz: ahí importa el tiempo hasta la primera palabra, no el
// de la respuesta entera, así que el texto se va entregando a medida que el
// modelo lo escribe. Solo se activa si quien llama pasa `alEscribir`. Sin él
// (WhatsApp, web, resúmenes, asistente: hoy todos), la llamada sale y se
// interpreta EXACTAMENTE como siempre: el cuerpo no lleva `stream`.
//
// Con `alEscribir`, el resultado final es el mismo que sin streaming (texto
// completo, tool calls con sus argumentos ya parseados, consumo, corte por
// largo), armado por el mismo código. Lo que cambia es que el texto llega
// antes, por pedazos. Dos consecuencias para quien lo use:
//   - los reintentos (ítem 114) cubren hasta que se entrega el primer texto:
//     una vez entregado, una falla corta la llamada (no se puede "desdecir" lo
//     que ya se dijo). Hay UN reintento y un tope de 6 s hasta el primer
//     evento (ver TOPES DE TIEMPO);
//   - si la respuesta se corta por largo, el texto ya entregado queda dicho:
//     el resultado lo marca igual con cortadaPorLargo.
export interface OpcionesDeCompletado {
  alEscribir?: (fragmento: string) => void;
}

export interface LlmProvider {
  // Identificador estable del adaptador ("openrouter"). Es lo que
  // Agent.modelProvider guarda y lo que valida el CRUD de agentes.
  readonly name: string;
  complete(
    request: LlmCompletionRequest,
    opciones?: OpcionesDeCompletado,
  ): Promise<LlmCompletionResult>;
}

// Los adaptadores que existen. Agent.modelProvider es VarChar libre en la base
// (el catálogo cambia más rápido de lo que conviene versionar en un enum de
// Postgres — comentario del schema), así que el borde HTTP valida contra esta
// lista: un agente con un proveedor que ningún adaptador implementa no puede
// ejecutarse jamás, y es mejor un 400 al crearlo que un 500 en su primera
// conversación.
export const OPENROUTER_PROVIDER_NAME = "openrouter";
export const LLM_PROVIDER_NAMES = [OPENROUTER_PROVIDER_NAME] as const;
export type LlmProviderName = (typeof LLM_PROVIDER_NAMES)[number];

export function isLlmProviderName(value: string): value is LlmProviderName {
  return (LLM_PROVIDER_NAMES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Errores del proveedor
//
// 502, mismo criterio que GoogleAuthError: el que falló es un servicio externo,
// no este servidor ni el cliente. El loop del 2b decide qué hacer con él
// (reintentar, derivar a humano, responder un mensaje genérico) — acá solo se
// describe lo que pasó, y nunca con el cuerpo crudo de la respuesta, que puede
// traer HTML de un balanceador cuando el que falla no es el proveedor sino
// algo en el medio.
// ---------------------------------------------------------------------------
export class LlmProviderError extends AppError {
  constructor(message: string) {
    super(message, 502);
    Object.setPrototypeOf(this, LlmProviderError.prototype);
  }
}

// Una falla al LEER la respuesta, con su tipo: es lo que el log tiene que
// separar (ver TOPES DE TIEMPO). Las cuatro son transitorias —el pedido no
// tuvo efectos: las tools corren recién cuando complete() devuelve—, así que se
// reintentan una vez sin espera, salvo en streaming si ya se entregó texto.
export type TipoDeFallaDelCuerpo =
  "cuerpo_cortado_por_tiempo" | "json_roto" | "sin_primer_evento" | "conexion_cortada";

export class FallaDelCuerpoDeLaRespuesta extends LlmProviderError {
  constructor(
    readonly tipo: TipoDeFallaDelCuerpo,
    message: string,
  ) {
    super(message);
    Object.setPrototypeOf(this, FallaDelCuerpoDeLaRespuesta.prototype);
  }
}

// ---------------------------------------------------------------------------
// Adaptador OpenRouter — API compatible con OpenAI (chat completions +
// tool-calling). Referencia: openrouter.ai/docs/api-reference/chat-completion
// y openrouter.ai/docs/features/tool-calling. El formato del cuerpo es el de
// OpenAI, así que un proxy compatible (o un mock local) sirve igual cambiando
// OPENROUTER_BASE_URL.
// ---------------------------------------------------------------------------

export interface ConfiguracionOpenRouter {
  apiKey: string;
  // El modelo cuando el request no trae uno (OPENROUTER_MODEL).
  defaultModel: string;
  // Raíz de la API, SIN barra final ("https://openrouter.ai/api/v1").
  baseUrl: string;
  // Tope de tokens de SALIDA de cada llamada (LLM_MAX_OUTPUT_TOKENS). Ver
  // la nota en config/env.ts.
  maxOutputTokens: number;
  fetch?: FetchLike;
  // Recibe el status HTTP de cada respuesta del proveedor. Producción lo usa
  // para que /health diga "sin-saldo" desde el primer 402 (ver
  // llmKeyBalance.service.ts).
  alResponder?: (status: number) => void;
  // Los topes de abajo, para que los tests no esperen 20 s. Producción usa los
  // valores por defecto.
  topeDelIntentoMs?: number;
  topeHastaElPrimerEventoMs?: number;
}

// ---------------------------------------------------------------------------
// TOPES DE TIEMPO (2026-12-02)
// ---------------------------------------------------------------------------
// El caso que los motiva: OpenRouter contestó 200 y el cuerpo no terminó de
// llegar nunca. El tope era de 60 s por intento y la lectura del cuerpo quedaba
// fuera de los reintentos, así que el turno esperó 60 s y derivó con «un cuerpo
// que no es JSON» (el cuerpo cortado por tiempo y el JSON roto caían en el
// mismo error).
//
// TOPE POR INTENTO: 20 s, desde que sale el pedido hasta que termina de llegar
// el cuerpo. Una llamada de Haiku tarda ~1,5 s (p99 ~2,3 s en el eval de voz),
// así que 20 s es un margen de sobra. Con los dos reintentos el peor caso de
// una llamada queda en 3 × 20 s + 2 s de esperas = 62 s, dentro del
// presupuesto del turno (90 s, PRESUPUESTO_DEL_TURNO_MS); antes era
// 3 × 60 s + 2 s y lo cortaba el presupuesto.
export const TOPE_DEL_INTENTO_MS = 20_000;

// TOPE HASTA EL PRIMER EVENTO, solo en streaming (el canal de voz): 6 s desde
// que sale el pedido hasta el primer evento con contenido (texto o pedazo de
// tool call; los comentarios ": OPENROUTER PROCESSING" no cuentan). Por
// teléfono un silencio largo parece una llamada caída, y la plataforma de voz
// corta a los ~19 s de que habló el cliente (reenvía el pedido a los ~9,4 s).
// Con un reintento, lo más que se tarda en tener algo para decir es
// 2 × 6 s + 0,5 s de espera = 12,5 s.
export const TOPE_HASTA_EL_PRIMER_EVENTO_MS = 6_000;

// En streaming, UN reintento en total (también ante 429/5xx o falla de red):
// con los dos de siempre el peor caso hasta el primer evento sería
// 3 × 6 s + 2 s = 20 s, pasado el corte de la plataforma de voz.
export const REINTENTOS_EN_STREAMING = 1;

// ---------------------------------------------------------------------------
// REINTENTOS ANTE FALLAS TRANSITORIAS (ítem 114)
// ---------------------------------------------------------------------------
// El caso que lo motiva, visto dos veces en una sola corrida del banco contra
// producción:
//
//   429: "OpenRouter could not verify available credits for this request in
//        time. Retry shortly."
//
// El proveedor pide explícitamente que se reintente, y no lo hacíamos: el
// error subía hasta el webhook y el mensaje quedaba contado como fallido.
//
// POR QUÉ ESO ES GRAVE Y NO SOLO MOLESTO. Por WhatsApp, `runAgentTurn`
// persiste el Message ENTRANTE con su wamid ANTES de llamar al modelo. Cuando
// Meta reintenta la entrega, el dedup por wamid la reconoce como duplicada y
// corta. Resultado: el cliente escribió, quedó su mensaje guardado, y **nunca
// recibe respuesta**, ni en ese intento ni en ninguno. Un 429 de un segundo se
// convierte en una conversación perdida.
//
// POR QUÉ EL REINTENTO VA ACÁ Y NO MÁS ARRIBA. Reintentar el turno entero
// sería peligroso: si el 429 llega en una ronda posterior, las tools de las
// rondas anteriores YA se ejecutaron, y repetir el turno podría duplicar una
// reserva. Acá adentro se reintenta solo la llamada HTTP, dentro del mismo
// loop en memoria: ninguna tool se vuelve a ejecutar.
//
// QUÉ SE REINTENTA: lo transitorio y nada más. Un 429 (rate limit o créditos),
// un 5xx del proveedor, y las fallas de red o timeout, donde no llegó
// respuesta. Un 400 o un 401 son errores nuestros —el cuerpo está mal armado,
// la API key no sirve— y reintentarlos solo agrega demora al fracaso.
//
// EL TOPE ES BAJO A PROPÓSITO: del otro lado hay un webhook de Meta esperando.
// Dos reintentos con 500ms y 1500ms agregan 2 segundos en el peor caso, que es
// mucho menos que el timeout de la llamada misma.
export const REINTENTOS_LLM = 2;
export const ESPERAS_ENTRE_REINTENTOS_MS = [500, 1500];

export function esTransitorio(status: number): boolean {
  return status === 429 || status >= 500;
}

const dormir = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Ítem 166: una señal externa abortada NO es una falla transitoria. El loop de
// reintentos de abajo trata cualquier excepción del fetch como falla de red y
// la reintenta — con una cancelación, eso sería seguir gastando llamadas (y
// dinero) en algo que quien llamó ya dio por perdido. Se corta acá, con el
// motivo que dejó quien abortó (el outbox deja "el handler no respondió en N
// ms").
function lanzarSiSeCancelo(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const motivo: unknown = signal.reason;
    const detalle = motivo instanceof Error ? motivo.message : String(motivo);
    throw new LlmProviderError(`Se canceló la llamada a OpenRouter: ${detalle}`);
  }
}

// Formato de OpenAI para las tool calls de un mensaje del asistente.
interface ToolCallDeOpenAi {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

type ParteDeOpenAi =
  | { type: "text"; text: string; cache_control?: { type: "ephemeral" } }
  | { type: "input_audio"; input_audio: { data: string; format: string } }
  | { type: "image_url"; image_url: { url: string } };

interface MensajeDeOpenAi {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ParteDeOpenAi[] | null;
  tool_calls?: ToolCallDeOpenAi[];
  tool_call_id?: string;
}

// `input_audio` no lleva mime type sino un formato corto ("ogg", "mp3"...).
// Los mime types son los que WhatsApp acepta para audio; lo que no esté en la
// tabla va con el subtipo tal cual (audio/flac -> "flac"). Los parámetros del
// mime ("; codecs=opus") no cambian el formato del contenedor.
const FORMATO_DE_AUDIO_POR_MIME: Record<string, string> = {
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/amr": "amr",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
};

export function formatoDeAudio(mimeType: string): string {
  const base = mimeType.split(";")[0].trim().toLowerCase();
  return FORMATO_DE_AUDIO_POR_MIME[base] ?? base.split("/")[1] ?? base;
}

function parteDeOpenAi(parte: LlmContentPart): ParteDeOpenAi {
  switch (parte.type) {
    case "text":
      return parte;
    case "audio":
      return {
        type: "input_audio",
        input_audio: { data: parte.data, format: formatoDeAudio(parte.mimeType) },
      };
    // Al revés que `input_audio`: `image_url` no tiene un campo para el
    // formato, así que el mime va adentro de la URL, como data-URI completo.
    case "image":
      return {
        type: "image_url",
        image_url: { url: `data:${parte.mimeType};base64,${parte.data}` },
      };
  }
}

// Traduce el historial neutral al formato de OpenAI. Es la mitad del adaptador
// que existe para que el loop no sepa nada de `tool_calls`/`tool_call_id`.
function aMensajesDeOpenAi(
  systemPrompt: string,
  messages: LlmMessage[],
  systemPromptCacheable?: string,
): MensajeDeOpenAi[] {
  // Con prefijo cacheable, el system va en dos partes y el corte del caché
  // (cache_control) cierra la primera: es el formato que OpenRouter le pasa a
  // los proveedores que cachean por breakpoint (Anthropic, Gemini).
  const salida: MensajeDeOpenAi[] = [
    {
      role: "system",
      content:
        systemPromptCacheable === undefined
          ? systemPrompt
          : [
              {
                type: "text",
                text: systemPromptCacheable,
                cache_control: { type: "ephemeral" },
              },
              { type: "text", text: systemPrompt },
            ],
    },
  ];

  for (const mensaje of messages) {
    switch (mensaje.role) {
      case "user":
        // Un string pasa tal cual, como siempre; solo un mensaje con adjunto
        // viaja como array de partes.
        salida.push({
          role: "user",
          content:
            typeof mensaje.content === "string"
              ? mensaje.content
              : mensaje.content.map(parteDeOpenAi),
        });
        break;

      case "assistant": {
        const toolCalls = mensaje.toolCalls ?? [];
        salida.push({
          role: "assistant",
          content: mensaje.content,
          ...(toolCalls.length > 0
            ? {
                tool_calls: toolCalls.map((tc): ToolCallDeOpenAi => ({
                  id: tc.id,
                  type: "function",
                  // Vuelven al modelo como STRING JSON, que es como él los
                  // emitió — el formato de OpenAI no acepta el objeto.
                  function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                })),
              }
            : {}),
        });
        break;
      }

      case "tool":
        salida.push({ role: "tool", tool_call_id: mensaje.toolCallId, content: mensaje.content });
        break;
    }
  }

  return salida;
}

// OpenRouter devuelve sus errores como { error: { message, code } } (forma de
// OpenAI). Se contempla eso y se cae a un texto genérico: nunca el cuerpo crudo.
async function describirFallo(res: Response): Promise<string> {
  let cuerpo: unknown;

  try {
    cuerpo = await res.json();
  } catch {
    return `OpenRouter respondió ${res.status} sin un cuerpo interpretable`;
  }

  if (cuerpo && typeof cuerpo === "object") {
    const error = (cuerpo as { error?: unknown }).error;
    if (error && typeof error === "object") {
      const mensaje = (error as { message?: unknown }).message;
      if (typeof mensaje === "string") {
        return `OpenRouter rechazó la solicitud (${res.status}): ${mensaje}`;
      }
    }
    if (typeof error === "string") {
      return `OpenRouter rechazó la solicitud (${res.status}): ${error}`;
    }
  }

  return `OpenRouter respondió ${res.status}`;
}

// Los argumentos de una tool call llegan como string JSON escrito por el
// modelo, y un modelo puede escribir JSON inválido. Se falla con el motivo y
// el nombre de la tool: el loop del 2b decide si eso es un reintento o un
// handoff, pero nunca debe llegarle un `arguments` a medias.
function parsearArgumentos(nombre: string, crudo: unknown): Record<string, unknown> {
  // Algunos modelos emiten "" cuando la tool no tiene parámetros.
  if (crudo === undefined || crudo === null || crudo === "") {
    return {};
  }

  if (typeof crudo !== "string") {
    // Ya es un objeto: hay proveedores compatibles que no lo serializan.
    if (crudo && typeof crudo === "object" && !Array.isArray(crudo)) {
      return crudo as Record<string, unknown>;
    }
    throw new LlmProviderError(
      `El modelo devolvió argumentos ininteligibles para la tool "${nombre}"`,
    );
  }

  let parseado: unknown;
  try {
    parseado = JSON.parse(crudo);
  } catch {
    throw new LlmProviderError(
      `El modelo devolvió argumentos que no son JSON válido para la tool "${nombre}"`,
    );
  }

  if (!parseado || typeof parseado !== "object" || Array.isArray(parseado)) {
    throw new LlmProviderError(
      `El modelo devolvió argumentos que no son un objeto para la tool "${nombre}"`,
    );
  }

  return parseado as Record<string, unknown>;
}

// El consumo de la llamada, tolerante: cada proveedor detrás de OpenRouter
// manda lo que quiere, y un `usage` raro no puede tumbar un turno que ya
// tiene su respuesta. Sin tokens legibles, no hay usage.
export function leerUsage(crudo: unknown): LlmUsage | null {
  if (!crudo || typeof crudo !== "object") {
    return null;
  }
  const {
    prompt_tokens,
    completion_tokens,
    cost,
    prompt_tokens_details,
    completion_tokens_details,
  } = crudo as Record<string, unknown>;
  const entero = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const promptTokens = entero(prompt_tokens);
  const completionTokens = entero(completion_tokens);
  if (promptTokens === null || completionTokens === null) {
    return null;
  }
  const detalle =
    prompt_tokens_details && typeof prompt_tokens_details === "object"
      ? (prompt_tokens_details as Record<string, unknown>)
      : {};
  const cacheReadTokens = entero(detalle.cached_tokens);
  const cacheWriteTokens = entero(detalle.cache_write_tokens);
  const detalleDeSalida =
    completion_tokens_details && typeof completion_tokens_details === "object"
      ? (completion_tokens_details as Record<string, unknown>)
      : {};
  const reasoningTokens = entero(detalleDeSalida.reasoning_tokens);
  return {
    promptTokens,
    completionTokens,
    costUsd: entero(cost),
    ...(cacheReadTokens !== null ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== null ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== null ? { reasoningTokens } : {}),
  };
}

// Lo que se saca de una respuesta de OpenRouter antes de interpretarla: lo
// mismo venga entera (JSON) o en streaming (SSE). De acá para abajo, el código
// que arma el resultado es UNO solo.
interface RespuestaCruda {
  content: unknown;
  toolCallsCrudos: unknown;
  finishReason: unknown;
  usageCrudo: unknown;
}

// Espera `promesa`, pero rechaza en cuanto se aborte `senal`, con su motivo.
// El fetch real ya corta el cuerpo al abortarse su señal; esto lo garantiza
// también para cualquier `fetch` inyectado, y es lo que deja probar el cuerpo
// colgado sin red.
function hastaQueSeAborte<T>(promesa: Promise<T>, senal: AbortSignal): Promise<T> {
  if (senal.aborted) {
    promesa.catch(() => undefined);
    return Promise.reject(senal.reason as Error);
  }
  return new Promise<T>((resolve, reject) => {
    const alAbortar = () => reject(senal.reason as Error);
    senal.addEventListener("abort", alAbortar, { once: true });
    promesa.then(
      (valor) => {
        senal.removeEventListener("abort", alAbortar);
        resolve(valor);
      },
      (err: unknown) => {
        senal.removeEventListener("abort", alAbortar);
        reject(err as Error);
      },
    );
  });
}

// Los topes de un intento: la señal que corta el intento (la externa, el tope
// del intento y, en streaming, el del primer evento) y cuál de ellas cortó.
interface TopesDelIntento {
  senal: AbortSignal;
  externa: AbortSignal | undefined;
  delIntento: AbortSignal;
  topeDelIntentoMs: number;
  // Solo en streaming.
  primerEvento: AbortSignal | null;
  topeHastaElPrimerEventoMs: number;
}

// La falla al leer, según qué la cortó. Una cancelación de quien llamó no es
// una falla del cuerpo: sale como siempre (lanzarSiSeCancelo).
function fallaPorTiempo(topes: TopesDelIntento): FallaDelCuerpoDeLaRespuesta | null {
  lanzarSiSeCancelo(topes.externa);
  if (topes.primerEvento?.aborted) {
    return new FallaDelCuerpoDeLaRespuesta(
      "sin_primer_evento",
      `OpenRouter no empezó a responder en ${String(topes.topeHastaElPrimerEventoMs / 1000)} s`,
    );
  }
  if (topes.delIntento.aborted) {
    return new FallaDelCuerpoDeLaRespuesta(
      "cuerpo_cortado_por_tiempo",
      `La respuesta de OpenRouter no terminó de llegar en ${String(topes.topeDelIntentoMs / 1000)} s (cuerpo cortado por tiempo)`,
    );
  }
  return null;
}

// La respuesta entera, como siempre.
async function leerRespuestaCompleta(
  res: Response,
  topes: TopesDelIntento,
): Promise<RespuestaCruda> {
  let datos: {
    choices?: unknown;
    error?: unknown;
    usage?: unknown;
  };
  try {
    datos = (await hastaQueSeAborte(res.json(), topes.senal)) as typeof datos;
  } catch {
    throw (
      fallaPorTiempo(topes) ??
      new FallaDelCuerpoDeLaRespuesta(
        "json_roto",
        "OpenRouter respondió 200 con un cuerpo que no es JSON (JSON roto)",
      )
    );
  }

  // OpenRouter puede responder 200 con { error } cuando el fallo es del
  // proveedor de más abajo y no de su propio borde. Un 200 con error no
  // es un éxito.
  if (datos.error && typeof datos.error === "object") {
    const mensaje = (datos.error as { message?: unknown }).message;
    throw new LlmProviderError(
      `OpenRouter devolvió un error: ${typeof mensaje === "string" ? mensaje : "sin detalle"}`,
    );
  }

  // Un 200 sin choices no es un fallo del modelo: es el proveedor
  // devolviendo algo que no entendemos, o un intermediario respondiendo
  // por él.
  if (!Array.isArray(datos.choices) || datos.choices.length === 0) {
    throw new LlmProviderError("OpenRouter respondió sin choices");
  }

  const primera = datos.choices[0] as { message?: unknown; finish_reason?: unknown };
  const mensaje = primera?.message;
  if (!mensaje || typeof mensaje !== "object") {
    throw new LlmProviderError("OpenRouter respondió sin message en el primer choice");
  }

  const { content, tool_calls: toolCallsCrudos } = mensaje as {
    content?: unknown;
    tool_calls?: unknown;
  };
  return { content, toolCallsCrudos, finishReason: primera.finish_reason, usageCrudo: datos.usage };
}

// La respuesta en streaming (Server-Sent Events con el formato de OpenAI):
// líneas `data: {json}` separadas por líneas en blanco, comentarios que
// empiezan con ":" (OpenRouter manda ": OPENROUTER PROCESSING" mientras
// espera) y un `data: [DONE]` al final. Cada evento trae un pedazo:
//   - choices[0].delta.content: texto, que se entrega en el acto;
//   - choices[0].delta.tool_calls: pedazos de tool calls, por `index`; el id y
//     el nombre llegan una vez y los argumentos se van concatenando;
//   - choices[0].finish_reason: en el último con choices;
//   - usage: en un evento final (con usage.include), a veces sin choices;
//   - error: una falla del proveedor de más abajo, a mitad de la respuesta.
// Devuelve lo mismo que leerRespuestaCompleta, con los pedazos ya juntados.
//
// `alPrimerEvento` se llama con el primer evento con choices: ahí se apaga el
// tope hasta el primer evento.
async function leerRespuestaEnStreaming(
  res: Response,
  alEscribir: (fragmento: string) => void,
  topes: TopesDelIntento,
  alPrimerEvento: () => void,
): Promise<RespuestaCruda> {
  if (!res.body) {
    throw new LlmProviderError("OpenRouter respondió 200 sin cuerpo en streaming");
  }
  const lector = res.body.getReader();
  const decodificador = new TextDecoder();

  let texto = "";
  const tools = new Map<number, { id?: string; name?: string; args: string }>();
  let finishReason: unknown;
  let usageCrudo: unknown;
  let conChoices = false;
  let terminado = false;

  const procesarLinea = (crudo: string) => {
    const linea = crudo.endsWith("\r") ? crudo.slice(0, -1) : crudo;
    // Comentarios (":"), líneas en blanco y otros campos de SSE: nada que leer.
    if (!linea.startsWith("data:")) return;
    const dato = linea.slice("data:".length).trim();
    if (dato === "[DONE]") {
      terminado = true;
      return;
    }
    let evento: {
      choices?: unknown;
      error?: unknown;
      usage?: unknown;
    };
    try {
      evento = JSON.parse(dato) as typeof evento;
    } catch {
      throw new FallaDelCuerpoDeLaRespuesta(
        "json_roto",
        "OpenRouter mandó un evento de streaming que no es JSON (JSON roto)",
      );
    }
    if (evento.error && typeof evento.error === "object") {
      const mensaje = (evento.error as { message?: unknown }).message;
      throw new LlmProviderError(
        `OpenRouter devolvió un error: ${typeof mensaje === "string" ? mensaje : "sin detalle"}`,
      );
    }
    if (evento.usage) usageCrudo = evento.usage;
    if (!Array.isArray(evento.choices) || evento.choices.length === 0) return;
    if (!conChoices) alPrimerEvento();
    conChoices = true;

    const eleccion = evento.choices[0] as { delta?: unknown; finish_reason?: unknown };
    if (eleccion.finish_reason) finishReason = eleccion.finish_reason;
    if (!eleccion.delta || typeof eleccion.delta !== "object") return;
    const { content, tool_calls: pedazos } = eleccion.delta as {
      content?: unknown;
      tool_calls?: unknown;
    };

    if (typeof content === "string" && content.length > 0) {
      texto += content;
      alEscribir(content);
    }

    if (Array.isArray(pedazos)) {
      for (const pedazo of pedazos) {
        if (!pedazo || typeof pedazo !== "object") continue;
        const {
          index,
          id,
          function: fn,
        } = pedazo as {
          index?: unknown;
          id?: unknown;
          function?: unknown;
        };
        const posicion = typeof index === "number" ? index : 0;
        const acumulada = tools.get(posicion) ?? { args: "" };
        if (typeof id === "string" && id.length > 0) acumulada.id = id;
        if (fn && typeof fn === "object") {
          const { name, arguments: args } = fn as { name?: unknown; arguments?: unknown };
          if (typeof name === "string" && name.length > 0 && !acumulada.name) {
            acumulada.name = name;
          }
          if (typeof args === "string") acumulada.args += args;
        }
        tools.set(posicion, acumulada);
      }
    }
  };

  let pendiente = "";
  try {
    while (!terminado) {
      const { done, value } = await hastaQueSeAborte(lector.read(), topes.senal);
      if (done) break;
      pendiente += decodificador.decode(value, { stream: true });
      let corte: number;
      while (!terminado && (corte = pendiente.indexOf("\n")) >= 0) {
        procesarLinea(pendiente.slice(0, corte));
        pendiente = pendiente.slice(corte + 1);
      }
    }
    if (!terminado) {
      pendiente += decodificador.decode();
      if (pendiente.length > 0) procesarLinea(pendiente);
    }
  } catch (err) {
    if (err instanceof LlmProviderError) throw err;
    // Si fue la señal externa, con su motivo; si fue un tope, con el suyo; si
    // no, la conexión se cortó a mitad de la respuesta. Quien llama decide si
    // se reintenta: solo si todavía no se entregó texto.
    const porTiempo = fallaPorTiempo(topes);
    if (porTiempo) throw porTiempo;
    const detalle = err instanceof Error ? err.message : String(err);
    throw new FallaDelCuerpoDeLaRespuesta(
      "conexion_cortada",
      `Se cortó la respuesta en streaming de OpenRouter: ${detalle}`,
    );
  } finally {
    if (terminado || topes.senal.aborted) {
      // Después de [DONE], o con la lectura cortada por un tope, no se lee
      // más: se suelta la conexión.
      lector.cancel().catch(() => undefined);
    }
  }

  if (!conChoices) {
    throw new LlmProviderError("OpenRouter respondió sin choices");
  }

  const toolCallsCrudos = [...tools.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, t]) => ({ id: t.id, function: { name: t.name, arguments: t.args } }));
  return {
    content: texto,
    toolCallsCrudos: toolCallsCrudos.length > 0 ? toolCallsCrudos : undefined,
    finishReason,
    usageCrudo,
  };
}

// FACTORY, mismo patrón que crearClienteGoogleCalendar(): recibe su
// configuración y su fetch en vez de leerlos de un singleton. Es lo que hace
// que el test unitario exista.
export function crearProveedorOpenRouter(config: ConfiguracionOpenRouter): LlmProvider {
  const hacerFetch = config.fetch ?? ((url, init) => fetch(url, init));
  const urlChatCompletions = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;

  return {
    name: OPENROUTER_PROVIDER_NAME,

    async complete(
      {
        systemPrompt,
        systemPromptCacheable,
        messages,
        tools,
        model,
        signal,
        toolChoice,
        razonamiento,
      },
      opciones,
    ) {
      const alEscribir = opciones?.alEscribir;
      const cuerpo: Record<string, unknown> = {
        model: model ?? config.defaultModel,
        messages: aMensajesDeOpenAi(systemPrompt, messages, systemPromptCacheable),
        // FABLE-B-01 / OPUS-B-06 (docs-privados, local): un techo a lo que
        // puede generar CADA llamada. Sin él, un modelo que entra en un loop
        // de repetición genera hasta su máximo en cada ronda del turno.
        max_tokens: config.maxOutputTokens,
        // Que OpenRouter informe el consumo y el costo de la llamada en
        // `usage` (FABLE-G-04, docs-privados, local).
        usage: { include: true },
        // Ítem 131 (E-01): lo que viaja acá son conversaciones de los clientes
        // finales de cada negocio (nombres, teléfonos, presupuestos). Con
        // "deny", OpenRouter solo enruta a proveedores que no guardan ni
        // entrenan con los prompts. Va FIJO, no es opt-in: no hay ningún caso
        // en que la plataforma quiera ceder esos datos.
        //
        // Excepción real, documentada: si un modelo no tiene NINGÚN proveedor
        // que cumpla la política, OpenRouter no degrada a uno que sí la viole:
        // rechaza el request (sin endpoints que coincidan con la política de
        // datos). Es lo esperable con los modelos `:free`, cuyo único
        // proveedor suele ser un free tier que usa los datos para mejorar su
        // producto (el `google/gemma-4-31b-it:free` por defecto de env.ts
        // tiene uno solo: Google AI Studio). Ese rechazo es un 4xx, así que no
        // se reintenta y termina en LlmProviderError → handoff. Elegir un
        // modelo con proveedores que no retienen datos es la otra mitad de
        // E-01 y es decisión de costo, no de este adaptador.
        provider: { data_collection: "deny" },
      };

      // `tools` y `tool_choice` SOLO cuando hay tools. Un `tools: []` no es
      // neutro: varios modelos detrás de OpenRouter lo rechazan con 400, y
      // `tool_choice` sin tools es directamente inválido en el formato de
      // OpenAI. Sin tools, el modelo solo puede responder texto, que es
      // exactamente lo que se quiere.
      if (tools.length > 0) {
        cuerpo.tools = tools.map((tool) => ({
          type: "function",
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          },
        }));
        // "auto": el modelo decide si responde texto o pide una tool. Forzar
        // una tool ("required") sería decisión del loop, no del adaptador.
        // "none" lo pide el loop para el cierre de un turno sin rondas.
        cuerpo.tool_choice = toolChoice ?? "auto";
      }

      // STREAMING (ver arriba de LlmProvider): solo con alEscribir. Sin él, el
      // cuerpo es el de siempre, sin esta clave.
      if (alEscribir) {
        cuerpo.stream = true;
      }

      // RAZONAMIENTO: solo si quien llama lo pide (hoy, el canal de voz). Sin
      // él, el cuerpo es el de siempre, sin esta clave.
      if (razonamiento) {
        cuerpo.reasoning = CUERPO_DEL_RAZONAMIENTO[razonamiento];
      }

      // Ítem 114: hasta REINTENTOS_LLM reintentos ante fallas transitorias
      // (REINTENTOS_EN_STREAMING en streaming). Ver la nota larga arriba de
      // REINTENTOS_LLM y TOPES DE TIEMPO. Un intento abarca el pedido Y la
      // lectura del cuerpo: un cuerpo que se cuelga o llega roto también se
      // reintenta, una vez y sin espera. Reintentar acá no repite ninguna tool:
      // las tools las corre quien llama, cuando complete() ya devolvió.
      const topeDelIntentoMs = config.topeDelIntentoMs ?? TOPE_DEL_INTENTO_MS;
      const topeHastaElPrimerEventoMs =
        config.topeHastaElPrimerEventoMs ?? TOPE_HASTA_EL_PRIMER_EVENTO_MS;
      const reintentos = alEscribir ? REINTENTOS_EN_STREAMING : REINTENTOS_LLM;
      // En streaming, si ya se entregó texto no se reintenta: no se puede
      // desdecir lo que ya se dijo.
      let seEntregoTexto = false;
      const entregar = alEscribir
        ? (fragmento: string) => {
            seEntregoTexto = true;
            alEscribir(fragmento);
          }
        : undefined;
      let ultimoError = "";
      // La falla por tiempo del último intento, para lanzarla con su tipo.
      let ultimaFallaPorTiempo: FallaDelCuerpoDeLaRespuesta | null = null;
      // Una falla al leer el cuerpo se reintenta UNA vez, aunque queden
      // reintentos para los errores HTTP.
      let yaSeReintentoElCuerpo = false;
      let esperaAntes = 0;
      let cruda: RespuestaCruda | undefined;
      for (let intento = 0; intento <= reintentos; intento++) {
        if (intento > 0 && esperaAntes > 0) {
          await dormir(esperaAntes);
        }
        // Antes de cada intento, incluido el primero: una señal que llegó
        // abortada, o que se abortó durante la espera entre reintentos, no
        // arranca otra llamada.
        lanzarSiSeCancelo(signal);
        // La espera que va antes del siguiente intento, si este falla con un
        // error HTTP o de red (la de siempre). Una falla del cuerpo la pone en 0.
        esperaAntes = ESPERAS_ENTRE_REINTENTOS_MS[intento] ?? 0;

        // Los topes son POR INTENTO (nuevos en cada vuelta); la señal externa,
        // si viene, abarca la llamada entera. AbortSignal.any (nativo desde
        // Node 20.3; el repo corre Node 22) aborta en cuanto lo haga cualquiera.
        // Un reloj propio y no AbortSignal.timeout: el de AbortSignal.timeout no
        // mantiene vivo el proceso, y un cuerpo colgado sin nada más pendiente
        // dejaría la espera sin resolver en vez de cortarla. Se apaga al
        // terminar el intento, salga como salga.
        const controlDelIntento = new AbortController();
        const relojDelIntento = setTimeout(() => {
          controlDelIntento.abort(new DOMException("Tope del intento", "TimeoutError"));
        }, topeDelIntentoMs);
        const delIntento = controlDelIntento.signal;
        const primerEvento = alEscribir ? new AbortController() : null;
        const reloj = primerEvento
          ? setTimeout(() => primerEvento.abort(), topeHastaElPrimerEventoMs)
          : null;
        const apagarReloj = () => {
          if (reloj) clearTimeout(reloj);
        };
        const senales = [signal, delIntento, primerEvento?.signal].filter(
          (s): s is AbortSignal => s !== undefined,
        );
        const topes: TopesDelIntento = {
          senal: senales.length === 1 ? delIntento : AbortSignal.any(senales),
          externa: signal,
          delIntento,
          topeDelIntentoMs,
          primerEvento: primerEvento?.signal ?? null,
          topeHastaElPrimerEventoMs,
        };

        let res: Response;
        try {
          res = await hacerFetch(urlChatCompletions, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${config.apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(cuerpo),
            signal: topes.senal,
          });
        } catch (err) {
          apagarReloj();
          clearTimeout(relojDelIntento);
          // Si fue la señal externa, no es una falla de red: no se reintenta.
          lanzarSiSeCancelo(signal);
          // Falla de RED o un tope: no llegó respuesta. Transitoria.
          const porTiempo = fallaPorTiempo(topes);
          const detalle = err instanceof Error ? err.message : String(err);
          ultimoError = porTiempo?.message ?? `No se pudo contactar a OpenRouter: ${detalle}`;
          ultimaFallaPorTiempo = porTiempo;
          if (porTiempo) esperaAntes = 0;
          continue;
        }

        ultimaFallaPorTiempo = null;
        config.alResponder?.(res.status);
        if (!res.ok) {
          apagarReloj();
          clearTimeout(relojDelIntento);
          // Una respuesta con error: se describe SIEMPRE (consume el cuerpo una
          // sola vez) y recién después se decide si se reintenta.
          ultimoError = await describirFallo(res);
          if (!esTransitorio(res.status)) {
            throw new LlmProviderError(ultimoError);
          }
          continue;
        }

        try {
          cruda =
            alEscribir && entregar
              ? await leerRespuestaEnStreaming(res, entregar, topes, apagarReloj)
              : await leerRespuestaCompleta(res, topes);
          break;
        } catch (err) {
          if (
            !(err instanceof FallaDelCuerpoDeLaRespuesta) ||
            seEntregoTexto ||
            yaSeReintentoElCuerpo ||
            intento === reintentos
          ) {
            if (err instanceof FallaDelCuerpoDeLaRespuesta) {
              logger.warn(
                {
                  tipo: err.tipo,
                  streaming: Boolean(alEscribir),
                  intento,
                  seEntregoTexto,
                  modelo: cuerpo.model,
                },
                "Falló la lectura de la respuesta de OpenRouter: sin más reintentos",
              );
            }
            throw err;
          }
          logger.warn(
            { tipo: err.tipo, streaming: Boolean(alEscribir), intento, modelo: cuerpo.model },
            "Falló la lectura de la respuesta de OpenRouter: se reintenta",
          );
          ultimoError = err.message;
          yaSeReintentoElCuerpo = true;
          esperaAntes = 0;
        } finally {
          apagarReloj();
          clearTimeout(relojDelIntento);
        }
      }

      if (cruda === undefined) {
        throw ultimaFallaPorTiempo ?? new LlmProviderError(ultimoError);
      }
      const { content, toolCallsCrudos, finishReason, usageCrudo } = cruda;

      const usage = leerUsage(usageCrudo);
      if (finishReason === "length") {
        logger.warn(
          {
            modelo: cuerpo.model,
            maxOutputTokens: config.maxOutputTokens,
            completionTokens: usage?.completionTokens ?? null,
            conTexto: typeof content === "string" && content.length > 0,
            toolsDescartadas: Array.isArray(toolCallsCrudos) ? toolCallsCrudos.length : 0,
          },
          "La respuesta del modelo se cortó por el tope de tokens de salida (LLM_MAX_OUTPUT_TOKENS)",
        );
        return {
          text: typeof content === "string" && content.length > 0 ? content : null,
          toolCalls: [],
          ...(usage ? { usage } : {}),
          cortadaPorLargo: true,
        };
      }

      const toolCalls: LlmToolCall[] = [];
      if (Array.isArray(toolCallsCrudos)) {
        for (const crudo of toolCallsCrudos) {
          if (!crudo || typeof crudo !== "object") {
            continue;
          }
          const { id, function: fn } = crudo as { id?: unknown; function?: unknown };
          const nombre = fn && typeof fn === "object" ? (fn as { name?: unknown }).name : undefined;

          if (typeof id !== "string" || typeof nombre !== "string") {
            // Sin id no hay forma de devolverle el resultado al modelo; sin
            // nombre no hay qué ejecutar. Una tool call así no se puede
            // atender y tampoco se puede ignorar en silencio.
            throw new LlmProviderError("OpenRouter devolvió una tool call sin id o sin nombre");
          }

          toolCalls.push({
            id,
            name: nombre,
            arguments: parsearArgumentos(nombre, (fn as { arguments?: unknown }).arguments),
          });
        }
      }

      // `content` puede ser null (solo tools) o "" — se normaliza a null para
      // que el loop tenga UNA sola forma de "no dijo nada".
      const text = typeof content === "string" && content.length > 0 ? content : null;

      return { text, toolCalls, ...(usage ? { usage } : {}) };
    },
  };
}

// ---------------------------------------------------------------------------
// El proveedor que usa producción. PEREZOSO, mismo criterio que
// getClienteGoogleCalendar(): OPENROUTER_API_KEY es opcional en config/env.ts
// para que el servidor arranque sin ella, así que la validación de presencia
// tiene que ocurrir en el momento de uso y no al importar. Un CRM que no usa
// agentes de IA no tiene por qué configurar una clave de OpenRouter.
// ---------------------------------------------------------------------------
let proveedor: LlmProvider | undefined;

export function getLlmProvider(): LlmProvider {
  if (proveedor) {
    return proveedor;
  }

  if (!env.OPENROUTER_API_KEY) {
    // El nombre de la variable va solo al log (M-11 b). Al que llama —el
    // probador del agente, el asistente de ayuda— le llega un 503 con un
    // mensaje que sí puede leer, en vez de un "error interno" sin pista.
    logger.error(
      "El proveedor de LLM no está configurado en el servidor. Falta: OPENROUTER_API_KEY",
    );
    throw new AppError(
      "La inteligencia artificial no está disponible en este momento. Avisale al soporte de la plataforma.",
      503,
    );
  }

  proveedor = crearProveedorOpenRouter({
    apiKey: env.OPENROUTER_API_KEY,
    defaultModel: env.OPENROUTER_MODEL,
    baseUrl: env.OPENROUTER_BASE_URL,
    maxOutputTokens: env.LLM_MAX_OUTPUT_TOKENS,
    alResponder: anotarRespuestaDelLlm,
  });

  return proveedor;
}

// Solo para tests, mismo motivo que resetClienteParaTests().
export function resetLlmProviderParaTests(): void {
  proveedor = undefined;
}

// Seam para los tests de integración del endpoint de prueba del agente
// (POST /api/agents/:id/test-message): esos tests llaman por HTTP y no pueden
// inyectar nada en el request, así que instalan un proveedor falso acá antes de
// cada caso y lo sacan con resetLlmProviderParaTests() después. Reemplaza el
// singleton perezoso entero: mientras esté puesto, getLlmProvider() no mira el
// entorno. Solo para tests.
export function setLlmProviderForTests(fake: LlmProvider): void {
  proveedor = fake;
}
