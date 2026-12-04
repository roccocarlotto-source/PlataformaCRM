// ---------------------------------------------------------------------------
// Lo mínimo de OpenRouter para el cliente simulado: una respuesta de chat y lo
// que gastó la key hoy. Con la key PROPIA del simulador
// (OPENROUTER_API_KEY_SIMULADOR), nunca con la de los agentes.
// ---------------------------------------------------------------------------

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface MensajeDeChat {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface AccesoAOpenRouter {
  apiKey: string;
  baseUrl: string;
  fetch?: FetchLike;
}

export interface RespuestaDelModelo {
  texto: string;
  // null si OpenRouter no informó el costo: el tope lo cuenta aparte.
  costoUsd: number | null;
}

const TIMEOUT_MS = 60_000;

export class ErrorDeOpenRouter extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

function cabeceras(acceso: AccesoAOpenRouter) {
  return {
    authorization: `Bearer ${acceso.apiKey}`,
    "content-type": "application/json",
  };
}

export async function completar(
  acceso: AccesoAOpenRouter,
  modelo: string,
  mensajes: MensajeDeChat[],
): Promise<RespuestaDelModelo> {
  const pedir = acceso.fetch ?? fetch;
  const res = await pedir(`${acceso.baseUrl}/chat/completions`, {
    method: "POST",
    headers: cabeceras(acceso),
    body: JSON.stringify({
      model: modelo,
      messages: mensajes,
      max_tokens: 200,
      temperature: 0.9,
      // Que la respuesta traiga el costo (usage.cost).
      usage: { include: true },
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    // Sin el cuerpo: puede repetir parte del pedido.
    throw new ErrorDeOpenRouter(`OpenRouter contestó ${res.status}`, res.status);
  }
  const cuerpo = (await res.json()) as {
    choices?: { message?: { content?: unknown } }[];
    usage?: { cost?: unknown };
  };
  const contenido = cuerpo.choices?.[0]?.message?.content;
  if (typeof contenido !== "string") {
    throw new ErrorDeOpenRouter("OpenRouter contestó sin texto", res.status);
  }
  const costo = cuerpo.usage?.cost;
  return {
    texto: contenido.trim(),
    costoUsd: typeof costo === "number" && Number.isFinite(costo) ? costo : null,
  };
}

// Lo que gastó la key desde las 00:00 UTC (`usage_daily` de GET /key). null si
// OpenRouter no lo informa o no contesta: el tope diario sigue con lo que el
// simulador gastó en esta corrida.
export async function gastoDeHoyDeLaKey(acceso: AccesoAOpenRouter): Promise<number | null> {
  const pedir = acceso.fetch ?? fetch;
  try {
    const res = await pedir(`${acceso.baseUrl}/key`, {
      method: "GET",
      headers: cabeceras(acceso),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const cuerpo = (await res.json()) as { data?: { usage_daily?: unknown } };
    const n = cuerpo.data?.usage_daily;
    return typeof n === "number" && Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}
