import type { FetchLike } from "./openrouter";

// ---------------------------------------------------------------------------
// El cliente de la API de QA (src/qa/apiDeQa.routes.ts). Solo lo que usa el
// simulador. Un error de la API lleva el status y la ruta, sin los ids.
// ---------------------------------------------------------------------------

export interface MensajeDeQa {
  direction: "INBOUND" | "OUTBOUND";
  senderType: string;
  content: string | null;
  toolCalls: unknown;
  externalMessageId: string | null;
  createdAt: string;
}

export interface ResumenDeUso {
  turnos: number;
  costoUsd: number;
  turnosSinCosto: number;
}

export interface ResultadosDeQa {
  conversacion: {
    id: string;
    channel: string;
    status: string;
    transferredToHumanAt: string | null;
  };
  mensajes: MensajeDeQa[];
  turnos: { id: string; status: string }[];
  enviosDeTurnos: { externalMessageId: string | null; status: string }[];
  uso: ResumenDeUso;
}

export type ResultadoDeLaInyeccion =
  "encolado" | "derivado" | "duplicado" | "ignorado" | "fallido" | "descartado";

export class ErrorDeLaApi extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

export interface ApiDeQa {
  inyectar(agentId: string, cuerpo: unknown): Promise<{ resultado: ResultadoDeLaInyeccion }>;
  conversaciones(agentId: string, telefono: string): Promise<{ conversaciones: { id: string }[] }>;
  resultados(conversationId: string): Promise<ResultadosDeQa>;
  usoDeHoy(): Promise<{ uso: ResumenDeUso }>;
}

export function crearApiDeQa(apiUrl: string, secreto: string, pedir: FetchLike = fetch): ApiDeQa {
  async function llamar<T>(metodo: "GET" | "POST", ruta: string, nombre: string, cuerpo?: unknown) {
    let res: Response;
    try {
      res = await pedir(`${apiUrl}/api/qa${ruta}`, {
        method: metodo,
        headers: {
          authorization: `Bearer ${secreto}`,
          ...(cuerpo === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(cuerpo === undefined ? {} : { body: JSON.stringify(cuerpo) }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new ErrorDeLaApi(`API de QA (${nombre}): sin respuesta`, null);
    }
    if (!res.ok) {
      throw new ErrorDeLaApi(`API de QA (${nombre}): ${res.status}`, res.status);
    }
    return (await res.json()) as T;
  }
  return {
    inyectar: (agentId, cuerpo) =>
      llamar("POST", `/agentes/${agentId}/whatsapp`, "inyectar", cuerpo),
    conversaciones: (agentId, telefono) =>
      llamar(
        "GET",
        `/agentes/${agentId}/conversaciones?telefono=${encodeURIComponent(telefono)}`,
        "conversaciones",
      ),
    resultados: (conversationId) =>
      llamar("GET", `/conversaciones/${conversationId}`, "resultados"),
    usoDeHoy: () => llamar("GET", "/uso/hoy", "uso de hoy"),
  };
}
