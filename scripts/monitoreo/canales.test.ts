import assert from "node:assert/strict";
import { test } from "node:test";
import { ErrorDeLaApi, type ApiDeQa, type MensajeDeQa } from "./apiDeQa";
import { canalWeb, canalWhatsapp } from "./canales";

const AGENTE = "22222222-2222-4222-8222-222222222222";
const CONVERSACION = "33333333-3333-4333-8333-333333333333";

test("web: manda el mensaje con el token y el origen de QA, y un sessionId fijo por conversación", async () => {
  const pedidos: { url: string; init: RequestInit }[] = [];
  const canal = canalWeb({
    apiUrl: "https://api.example.test",
    agentId: AGENTE,
    token: "token-del-widget",
    origen: "https://qa.example.test",
    fetch: (url, init) => {
      pedidos.push({ url, init });
      return Promise.resolve(
        Response.json({ conversationId: CONVERSACION, respuesta: "¡Hola!" }, { status: 200 }),
      );
    },
  });
  const r1 = await canal.enviar("Hola");
  await canal.enviar("¿Y el sábado?");
  assert.deepEqual(
    { respuesta: r1.respuesta, conversationId: r1.conversationId, error: r1.error },
    { respuesta: "¡Hola!", conversationId: CONVERSACION, error: null },
  );
  assert.equal(
    pedidos[0]!.url,
    `https://api.example.test/api/public/agents/${AGENTE}/web/messages`,
  );
  const cabeceras = pedidos[0]!.init.headers as Record<string, string>;
  assert.equal(cabeceras["x-embed-token"], "token-del-widget");
  assert.equal(cabeceras.origin, "https://qa.example.test");
  const [a, b] = pedidos.map((p) => JSON.parse(p.init.body as string) as { sessionId: string });
  assert.equal(a!.sessionId, b!.sessionId);
});

test("web: un 429 es de capacidad, un 5xx del servidor y un 401 un rechazo", async () => {
  for (const [status, error] of [
    [429, "capacidad"],
    [503, "servidor"],
    [401, "rechazo"],
  ] as const) {
    const canal = canalWeb({
      apiUrl: "https://api.example.test",
      agentId: AGENTE,
      token: "t",
      origen: "https://qa.example.test",
      fetch: () => Promise.resolve(new Response("{}", { status })),
    });
    assert.equal((await canal.enviar("hola")).error, error);
  }
});

function apiFalsa(opciones: {
  resultado?: "encolado" | "derivado";
  contestaEnLaMirada?: number;
  fallaAlInyectar?: number;
}) {
  const inyectados: { from: string; id: string; contacto: unknown }[] = [];
  let miradas = 0;
  const api: ApiDeQa = {
    inyectar(_agentId, cuerpo) {
      if (opciones.fallaAlInyectar) {
        return Promise.reject(
          new ErrorDeLaApi("API de QA (inyectar): x", opciones.fallaAlInyectar),
        );
      }
      const c = cuerpo as { mensaje: { from: string; id: string }; contacto?: unknown };
      inyectados.push({ from: c.mensaje.from, id: c.mensaje.id, contacto: c.contacto });
      return Promise.resolve({ resultado: opciones.resultado ?? "encolado" });
    },
    conversaciones: () => Promise.resolve({ conversaciones: [{ id: CONVERSACION }] }),
    resultados() {
      miradas += 1;
      const ultimo = inyectados[inyectados.length - 1]!;
      const mensajes: MensajeDeQa[] = [
        {
          direction: "INBOUND",
          senderType: "CONTACT",
          content: "hola",
          toolCalls: null,
          externalMessageId: ultimo.id,
          createdAt: "",
        },
      ];
      if (miradas >= (opciones.contestaEnLaMirada ?? 1)) {
        mensajes.push({
          direction: "OUTBOUND",
          senderType: "AGENT",
          content: "¡Hola! ¿En qué te ayudo?",
          toolCalls: [],
          externalMessageId: "demo:1",
          createdAt: "",
        });
      }
      return Promise.resolve({
        conversacion: {
          id: CONVERSACION,
          channel: "WHATSAPP",
          status: "OPEN",
          transferredToHumanAt: null,
        },
        mensajes,
        turnos: [],
        enviosDeTurnos: [],
        uso: { turnos: 0, costoUsd: 0, turnosSinCosto: 0 },
      });
    },
    usoDeHoy: () => Promise.resolve({ uso: { turnos: 0, costoUsd: 0, turnosSinCosto: 0 } }),
  };
  return { api, inyectados };
}

function relojFalso() {
  let t = 0;
  return { ahora: () => t, esperar: (ms: number) => ((t += ms), Promise.resolve()) };
}

test("whatsapp: inyecta con la forma de Meta, el perfil solo en el primero, y espera la respuesta del worker", async () => {
  const { api, inyectados } = apiFalsa({ contestaEnLaMirada: 3 });
  const reloj = relojFalso();
  const canal = canalWhatsapp({
    api,
    agentId: AGENTE,
    telefono: "59800100001",
    nombreDelPerfil: "Lucía Ferreyra",
    esperaMs: 60_000,
    ...reloj,
  });
  const r = await canal.enviar("hola");
  assert.equal(r.respuesta, "¡Hola! ¿En qué te ayudo?");
  assert.equal(r.conversationId, CONVERSACION);
  assert.equal(r.error, null);
  assert.equal(r.ms, 4_500, "tres miradas de 1,5 s");
  await canal.enviar("gracias");
  assert.equal(inyectados[0]!.from, "59800100001");
  assert.deepEqual(inyectados[0]!.contacto, {
    profile: { name: "Lucía Ferreyra" },
    wa_id: "59800100001",
  });
  assert.equal(inyectados[1]!.contacto, undefined);
  assert.notEqual(inyectados[0]!.id, inyectados[1]!.id);
});

test("whatsapp: sin respuesta a tiempo es un error; derivado no espera; un 429 de la API es de capacidad", async () => {
  const lento = canalWhatsapp({
    api: apiFalsa({ contestaEnLaMirada: 1_000 }).api,
    agentId: AGENTE,
    telefono: "59800100002",
    nombreDelPerfil: "x",
    esperaMs: 10_000,
    ...relojFalso(),
  });
  assert.equal((await lento.enviar("hola")).error, "sin_respuesta");

  const derivado = canalWhatsapp({
    api: apiFalsa({ resultado: "derivado" }).api,
    agentId: AGENTE,
    telefono: "59800100003",
    nombreDelPerfil: "x",
    esperaMs: 10_000,
    ...relojFalso(),
  });
  const r = await derivado.enviar("hola");
  assert.deepEqual([r.error, r.respuesta, r.resultado, r.ms], [null, null, "derivado", 0]);

  const conCupo = canalWhatsapp({
    api: apiFalsa({ fallaAlInyectar: 429 }).api,
    agentId: AGENTE,
    telefono: "59800100004",
    nombreDelPerfil: "x",
    esperaMs: 10_000,
    ...relojFalso(),
  });
  assert.equal((await conCupo.enviar("hola")).error, "capacidad");
});
