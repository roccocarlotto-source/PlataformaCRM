import { completar, type AccesoAOpenRouter, type MensajeDeChat } from "./openrouter";
import { FIN } from "./personajes";

// ---------------------------------------------------------------------------
// El cliente con personaje (docs/monitoreo-sintetico.md §5.1): un modelo
// barato, con la key propia del simulador, que escribe el próximo mensaje del
// cliente a partir de su personaje y de lo que contestó el agente.
// ---------------------------------------------------------------------------

export interface Intercambio {
  cliente: string;
  agente: string | null;
}

export interface ProximoMensaje {
  // null: el cliente terminó ([FIN] o nada que decir).
  texto: string | null;
  costoUsd: number | null;
}

export type ClienteSimulado = (historial: Intercambio[]) => Promise<ProximoMensaje>;

// Desde el lado del cliente: lo suyo es "assistant", lo del agente "user".
export function mensajesDelCliente(prompt: string, historial: Intercambio[]): MensajeDeChat[] {
  // Siempre arranca con un "user": algunos modelos no aceptan un "assistant"
  // primero.
  const mensajes: MensajeDeChat[] = [
    { role: "system", content: prompt },
    { role: "user", content: "(Empezá vos la conversación.)" },
  ];
  for (const { cliente, agente } of historial) {
    mensajes.push({ role: "assistant", content: cliente });
    mensajes.push({ role: "user", content: agente ?? "(El asistente no contestó.)" });
  }
  return mensajes;
}

// Lo que escribió el modelo, como mensaje del cliente: sin comillas alrededor
// ni un "Cliente:" adelante. [FIN] en cualquier parte termina la charla.
export function limpiarMensaje(texto: string): string | null {
  if (texto.includes(FIN)) return null;
  const limpio = texto
    .trim()
    .replace(/^(cliente|yo)\s*:\s*/i, "")
    .replace(/^["«“](.*)["»”]$/s, "$1")
    .trim();
  return limpio === "" ? null : limpio.slice(0, 1_000);
}

export function crearClienteSimulado(
  acceso: AccesoAOpenRouter,
  modelo: string,
  prompt: string,
): ClienteSimulado {
  return async (historial) => {
    const r = await completar(acceso, modelo, mensajesDelCliente(prompt, historial));
    return { texto: limpiarMensaje(r.texto), costoUsd: r.costoUsd };
  };
}
