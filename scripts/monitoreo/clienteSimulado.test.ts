import assert from "node:assert/strict";
import { test } from "node:test";
import { crearClienteSimulado, limpiarMensaje, mensajesDelCliente } from "./clienteSimulado";
import { responderAlPedido } from "./openrouterFalso";

test("desde el lado del cliente: lo suyo es assistant y lo del agente user, siempre empezando con un user", () => {
  const m = mensajesDelCliente("prompt", [
    { cliente: "Hola", agente: "¡Hola! ¿En qué te ayudo?" },
    { cliente: "¿Precio?", agente: null },
  ]);
  assert.deepEqual(
    m.map((x) => x.role),
    ["system", "user", "assistant", "user", "assistant", "user"],
  );
  assert.equal(m[5]!.content, "(El asistente no contestó.)");
});

test("lo que escribe el modelo se limpia; [FIN] termina la charla", () => {
  assert.equal(limpiarMensaje('Cliente: "Hola, ¿tienen turno?"'), "Hola, ¿tienen turno?");
  assert.equal(limpiarMensaje("Gracias, nada más. [FIN]"), null);
  assert.equal(limpiarMensaje("   "), null);
});

test("pide a OpenRouter con la key del simulador y el costo incluido, y devuelve el costo", async () => {
  const pedidos: { url: string; init: RequestInit }[] = [];
  const cliente = crearClienteSimulado(
    {
      apiKey: "key-del-simulador",
      baseUrl: "https://or.example.test/api/v1",
      fetch: (url, init) => {
        pedidos.push({ url, init });
        const cuerpo = JSON.parse(init.body as string) as { model: string };
        return Promise.resolve(Response.json(responderAlPedido({ ...cuerpo, messages: [] })));
      },
    },
    "falso/cliente",
    "prompt",
  );
  const r = await cliente([]);
  assert.equal(r.texto, "Hola, quería hacer una consulta");
  assert.equal(r.costoUsd, 0.0001);
  assert.equal(pedidos[0]!.url, "https://or.example.test/api/v1/chat/completions");
  assert.equal(
    (pedidos[0]!.init.headers as Record<string, string>).authorization,
    "Bearer key-del-simulador",
  );
  assert.deepEqual(JSON.parse(pedidos[0]!.init.body as string).usage, { include: true });
});
