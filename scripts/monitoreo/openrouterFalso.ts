/**
 * Un OpenRouter DE MENTIRA, para probar el simulador de punta a punta en local
 * sin gastar (scripts/monitoreo/README.md). No llama a ningún modelo:
 *
 *   - al agente (la API local, con OPENROUTER_BASE_URL apuntando acá) le
 *     contesta siempre lo mismo, sin tools;
 *   - al cliente simulado (el modelo que contiene "cliente") le contesta un
 *     guion corto que termina en [FIN];
 *   - GET /key informa un gasto del día de US$ 0.
 *
 * Cada respuesta informa un costo chico, para ver los topes andando.
 *
 *   npx tsx scripts/monitoreo/openrouterFalso.ts            # puerto 4599
 *   PUERTO=4600 npx tsx scripts/monitoreo/openrouterFalso.ts
 */
import { createServer, type Server } from "node:http";
import { FIN } from "./personajes";

export const RESPUESTA_DEL_AGENTE_FALSO =
  "¡Hola! Gracias por escribirnos. ¿En qué te puedo ayudar?";
export const GUION_DEL_CLIENTE_FALSO = [
  "Hola, quería hacer una consulta",
  "Buenísimo, gracias",
  FIN,
];
export const COSTO_FALSO_USD = 0.0001;

interface Pedido {
  model?: unknown;
  messages?: { role?: unknown }[];
}

function respuesta(texto: string) {
  return {
    id: "falso",
    choices: [{ message: { role: "assistant", content: texto }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, cost: COSTO_FALSO_USD },
  };
}

export function responderAlPedido(pedido: Pedido) {
  const modelo = typeof pedido.model === "string" ? pedido.model : "";
  if (!modelo.includes("cliente")) return respuesta(RESPUESTA_DEL_AGENTE_FALSO);
  const yaEscribio = (pedido.messages ?? []).filter((m) => m.role === "assistant").length;
  return respuesta(
    GUION_DEL_CLIENTE_FALSO[Math.min(yaEscribio, GUION_DEL_CLIENTE_FALSO.length - 1)]!,
  );
}

export function crearOpenRouterFalso(): Server {
  return createServer((req, res) => {
    const enviar = (status: number, cuerpo: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(cuerpo));
    };
    if (req.method === "GET" && req.url?.endsWith("/key")) {
      enviar(200, { data: { usage_daily: 0, limit_remaining: null } });
      return;
    }
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      enviar(404, { error: { message: "no existe" } });
      return;
    }
    let crudo = "";
    req.on("data", (c: Buffer) => (crudo += c.toString("utf8")));
    req.on("end", () => {
      try {
        enviar(200, responderAlPedido(JSON.parse(crudo) as Pedido));
      } catch {
        enviar(400, { error: { message: "cuerpo inválido" } });
      }
    });
  });
}

if (require.main === module) {
  const puerto = Number(process.env.PUERTO ?? 4599);
  crearOpenRouterFalso().listen(puerto, "127.0.0.1", () => {
    console.log(`OpenRouter falso en http://127.0.0.1:${puerto}/api/v1`);
  });
}
