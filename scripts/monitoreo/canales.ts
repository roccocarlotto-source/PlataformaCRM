import { randomUUID } from "node:crypto";
import type { ApiDeQa } from "./apiDeQa";
import { ErrorDeLaApi } from "./apiDeQa";
import type { FetchLike } from "./openrouter";

// ---------------------------------------------------------------------------
// Los dos canales por los que conversa el cliente simulado
// (docs/monitoreo-sintetico.md §2.1 y §2.3). Cada envío devuelve lo que vio el
// cliente: la respuesta, cuánto tardó y si hubo un error. Las tools y las
// guardas se leen después, de la API de QA.
// ---------------------------------------------------------------------------

export type TipoDeError =
  // 429: el widget o la API de QA frenaron por cupo.
  | "capacidad"
  // 5xx o sin respuesta.
  | "servidor"
  // Otro 4xx: una credencial o un pedido mal armado.
  | "rechazo"
  // WhatsApp: el worker no contestó a tiempo.
  | "sin_respuesta";

export interface Envio {
  respuesta: string | null;
  ms: number;
  conversationId: string | null;
  error: TipoDeError | null;
  // WhatsApp: el entrante no se encoló (derivado, duplicado…).
  resultado?: string;
}

export interface CanalDeConversacion {
  enviar(texto: string): Promise<Envio>;
}

function tipoSegunStatus(status: number | null): TipoDeError {
  if (status === 429) return "capacidad";
  if (status === null || status >= 500) return "servidor";
  return "rechazo";
}

// ---- Web: el endpoint público del widget ----

export function canalWeb(opciones: {
  apiUrl: string;
  agentId: string;
  token: string;
  origen: string;
  fetch?: FetchLike;
  ahora?: () => number;
}): CanalDeConversacion {
  const pedir = opciones.fetch ?? fetch;
  const ahora = opciones.ahora ?? Date.now;
  // Un sessionId por conversación, como un navegador nuevo.
  const sessionId = `monitoreo-${randomUUID()}`;
  return {
    async enviar(texto) {
      const inicio = ahora();
      let res: Response;
      try {
        res = await pedir(`${opciones.apiUrl}/api/public/agents/${opciones.agentId}/web/messages`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-embed-token": opciones.token,
            origin: opciones.origen,
          },
          body: JSON.stringify({ sessionId, message: texto }),
          signal: AbortSignal.timeout(120_000),
        });
      } catch {
        return { respuesta: null, ms: ahora() - inicio, conversationId: null, error: "servidor" };
      }
      const ms = ahora() - inicio;
      if (!res.ok) {
        return { respuesta: null, ms, conversationId: null, error: tipoSegunStatus(res.status) };
      }
      const cuerpo = (await res.json()) as { conversationId?: string; respuesta?: string | null };
      return {
        respuesta: cuerpo.respuesta ?? null,
        ms,
        conversationId: cuerpo.conversationId ?? null,
        error: null,
      };
    },
  };
}

// ---- WhatsApp: el entrante inyectado por la API de QA ----

export function canalWhatsapp(opciones: {
  api: ApiDeQa;
  agentId: string;
  telefono: string;
  nombreDelPerfil: string;
  esperaMs: number;
  // Cada cuánto se mira si ya contestó.
  intervaloMs?: number;
  // Entre una mirada y la siguiente. En los tests, drena la cola del worker.
  esperar?: (ms: number) => Promise<void>;
  ahora?: () => number;
}): CanalDeConversacion {
  const ahora = opciones.ahora ?? Date.now;
  const intervalo = opciones.intervaloMs ?? 1_500;
  const esperar = opciones.esperar ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let conversationId: string | null = null;
  let primero = true;

  return {
    async enviar(texto) {
      const inicio = ahora();
      const wamid = `wamid.monitoreo.${randomUUID()}`;
      const cuerpo = {
        mensaje: {
          from: opciones.telefono,
          id: wamid,
          timestamp: String(Math.floor(inicio / 1000)),
          type: "text",
          text: { body: texto },
        },
        // El nombre del perfil, solo en el primero (como lo manda Meta).
        ...(primero
          ? { contacto: { profile: { name: opciones.nombreDelPerfil }, wa_id: opciones.telefono } }
          : {}),
      };
      primero = false;
      let resultado: string;
      try {
        resultado = (await opciones.api.inyectar(opciones.agentId, cuerpo)).resultado;
      } catch (e) {
        const status = e instanceof ErrorDeLaApi ? e.status : null;
        return {
          respuesta: null,
          ms: ahora() - inicio,
          conversationId,
          error: tipoSegunStatus(status),
        };
      }
      // Derivado o duplicado: el agente no contesta este mensaje.
      if (resultado !== "encolado") {
        return { respuesta: null, ms: ahora() - inicio, conversationId, error: null, resultado };
      }
      try {
        while (ahora() - inicio < opciones.esperaMs) {
          await esperar(intervalo);
          if (conversationId === null) {
            const { conversaciones } = await opciones.api.conversaciones(
              opciones.agentId,
              opciones.telefono,
            );
            conversationId = conversaciones[0]?.id ?? null;
            if (conversationId === null) continue;
          }
          const { mensajes } = await opciones.api.resultados(conversationId);
          const desde = mensajes.findIndex((m) => m.externalMessageId === wamid);
          if (desde === -1) continue;
          const salientes = mensajes
            .slice(desde + 1)
            .filter((m) => m.direction === "OUTBOUND" && m.senderType === "AGENT");
          if (salientes.length > 0) {
            return {
              respuesta: salientes.map((m) => m.content ?? "").join("\n"),
              ms: ahora() - inicio,
              conversationId,
              error: null,
            };
          }
        }
      } catch (e) {
        const status = e instanceof ErrorDeLaApi ? e.status : null;
        return {
          respuesta: null,
          ms: ahora() - inicio,
          conversationId,
          error: tipoSegunStatus(status),
        };
      }
      return { respuesta: null, ms: ahora() - inicio, conversationId, error: "sin_respuesta" };
    },
  };
}
