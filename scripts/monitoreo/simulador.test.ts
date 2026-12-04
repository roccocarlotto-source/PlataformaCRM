import assert from "node:assert/strict";
import { test } from "node:test";
import type { EscenarioDeConversacion } from "../escenarios/tipos";
import { ErrorDeLaApi, type ApiDeQa, type MensajeDeQa, type ResultadosDeQa } from "./apiDeQa";
import { leerConfiguracion, type ConfiguracionDelSimulador } from "./config";
import { codigoDeSalida, resumenEnLineas } from "./salida";
import {
  aleatorioConSemilla,
  correrSimulacion,
  planDeLaCorrida,
  type DependenciasDelSimulador,
} from "./simulador";

// ---------------------------------------------------------------------------
// La corrida entera con todo falso (API de QA, widget, modelo del cliente).
// El control que importa: la consola recibe SOLO CONTEOS. Cada texto, id,
// teléfono, mail o secreto que pasa por la corrida lleva una marca, y ninguna
// puede aparecer en las líneas del resumen.
// ---------------------------------------------------------------------------

const MARCA = "MARCA-SECRETA";
const TALLER = "11111111-1111-4111-8111-111111111111";
const CLINICA = "44444444-4444-4444-8444-444444444444";

function configuracion(extra: Record<string, string> = {}): ConfiguracionDelSimulador {
  return leerConfiguracion({
    MONITOREO_API_URL: "https://api.example.test",
    QA_API_SECRETO: `secreto-${MARCA}`,
    OPENROUTER_API_KEY_SIMULADOR: `key-${MARCA}`,
    MONITOREO_ORIGEN_WIDGET: "https://qa.example.test",
    MONITOREO_TALLER_AGENTE: TALLER,
    MONITOREO_TALLER_TOKEN_WIDGET: `token-${MARCA}`,
    MONITOREO_CLINICA_AGENTE: CLINICA,
    MONITOREO_CON_GUION: "1",
    MONITOREO_CON_PERSONAJE: "3",
    MONITOREO_ESPERA_WHATSAPP_MS: "5000",
    ...extra,
  });
}

const ESCENARIOS: EscenarioDeConversacion[] = [
  { id: "G1", criterio: "", msgs: [`Hola ${MARCA}`], monitoreo: "taller-qa" },
  // Sin la marca de monitoreo: solo del eval.
  { id: "E1", criterio: "", msgs: ["no"] },
  // De voz: el simulador de texto no la corre.
  { id: "V1", criterio: "", msgs: ["no"], canal: "VOICE", monitoreo: "taller-qa" },
];

// Una API de QA y un widget que contestan siempre con la marca, y guardan los
// mensajes para devolverlos en los resultados.
function falsos(opciones: { usoDelDia?: number; apagada?: boolean } = {}) {
  const porConversacion = new Map<string, MensajeDeQa[]>();
  const mensajes = (id: string) => {
    if (!porConversacion.has(id)) porConversacion.set(id, []);
    return porConversacion.get(id)!;
  };
  const conversacionDeWhatsapp = `55555555-5555-4555-8555-55555555555${porConversacion.size}`;
  const responder = (lista: MensajeDeQa[], texto: string, externalMessageId: string | null) => {
    lista.push(
      {
        direction: "INBOUND",
        senderType: "CONTACT",
        content: texto,
        toolCalls: null,
        externalMessageId,
        createdAt: "",
      },
      {
        direction: "OUTBOUND",
        senderType: "AGENT",
        content: `Respuesta ${MARCA} 59800999999 alguien@example.com`,
        toolCalls: [],
        externalMessageId: externalMessageId ? `demo:${MARCA}` : null,
        createdAt: "",
      },
    );
  };
  const api: ApiDeQa = {
    inyectar(_agentId, cuerpo) {
      const c = cuerpo as { mensaje: { id: string; text: { body: string } } };
      responder(mensajes(conversacionDeWhatsapp), c.mensaje.text.body, c.mensaje.id);
      return Promise.resolve({ resultado: "encolado" });
    },
    conversaciones: () => Promise.resolve({ conversaciones: [{ id: conversacionDeWhatsapp }] }),
    resultados: (id): Promise<ResultadosDeQa> =>
      Promise.resolve({
        conversacion: { id, channel: "WEB", status: "OPEN", transferredToHumanAt: null },
        mensajes: mensajes(id),
        turnos: [],
        enviosDeTurnos: [],
        uso: { turnos: 1, costoUsd: 0.004, turnosSinCosto: 0 },
      }),
    usoDeHoy: () =>
      opciones.apagada
        ? Promise.reject(new ErrorDeLaApi("API de QA (uso de hoy): 404", 404))
        : Promise.resolve({
            uso: { turnos: 0, costoUsd: opciones.usoDelDia ?? 0, turnosSinCosto: 0 },
          }),
  };
  let web = 0;
  const deps: DependenciasDelSimulador = {
    api,
    fetch: (_url, init) => {
      const { message } = JSON.parse(init.body as string) as { message: string };
      const id = `66666666-6666-4666-8666-66666666666${web++}`;
      responder(mensajes(id), message, null);
      return Promise.resolve(
        Response.json({ conversationId: id, respuesta: `Respuesta ${MARCA}` }),
      );
    },
    crearCliente: () => {
      let turno = 0;
      return () =>
        Promise.resolve({ texto: turno++ < 2 ? `Consulta ${MARCA}` : null, costoUsd: 0.0005 });
    },
    gastoDeHoyDelCliente: () => Promise.resolve(0.001),
    pausa: () => Promise.resolve(),
    esperarWhatsapp: () => Promise.resolve(),
    aleatorio: aleatorioConSemilla(7),
    escenarios: ESCENARIOS,
  };
  return { deps };
}

test("el plan: solo los escenarios marcados para el monitoreo y de texto; sin token, solo WhatsApp", () => {
  const config = configuracion({ MONITOREO_CON_GUION: "5", MONITOREO_CON_PERSONAJE: "6" });
  const plan = planDeLaCorrida(config, ESCENARIOS, aleatorioConSemilla(1));
  const conGuion = plan.filter((p) => p.tipo === "guion");
  assert.deepEqual(
    conGuion.map((p) => [p.escenario?.id, p.canal]),
    [["G1", "web"]],
  );
  const personajes = plan.filter((p) => p.tipo === "personaje");
  assert.equal(personajes.length, 6);
  assert.deepEqual(
    personajes.filter((p) => p.rubro === "clinica").map((p) => p.canal),
    ["whatsapp", "whatsapp", "whatsapp"],
  );
  for (const p of personajes) {
    assert.ok(p.situacion?.objetivo[p.rubro], `la situación ${p.situacion?.clave} es del rubro`);
    assert.match(p.datos.telefono, /^5980010\d{4}$/);
    assert.match(p.datos.email, /@example\.com$/);
  }
});

test("una corrida entera: conversa, controla y en la consola quedan solo conteos", async () => {
  const { deps } = falsos();
  const { resumen, conversaciones } = await correrSimulacion(configuracion(), deps);
  assert.equal(resumen.conversaciones, 4);
  assert.equal(resumen.conErrores, 0, JSON.stringify(conversaciones.map((c) => c.errores)));
  assert.equal(resumen.bien + resumen.conFallas, 4);
  assert.equal(resumen.porCanal.web + resumen.porCanal.whatsapp, 4);
  assert.ok(resumen.porCanal.whatsapp >= 1);
  assert.equal(resumen.enviosNoSimulados, 0);
  // Agente (0,004 por conversación) más cliente (0,0005 por mensaje escrito).
  assert.ok(resumen.gasto.agenteUsd > 0.0159 && resumen.gasto.agenteUsd < 0.0161);
  assert.ok(resumen.gasto.clienteUsd > 0);

  const consola = resumenEnLineas(resumen).join("\n");
  assert.ok(!consola.includes(MARCA), "ningún texto, id externo ni secreto en la consola");
  assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(consola), "ningún id");
  assert.ok(!/@|5980/.test(consola), "ningún mail ni teléfono");
  // El detalle sí tiene la conversación (va a un archivo local).
  assert.ok(JSON.stringify(conversaciones).includes(MARCA));
});

test("con el gasto del día cerca del tope no empieza ninguna conversación, y la corrida falla", async () => {
  const { deps } = falsos({ usoDelDia: 0.49 });
  const { resumen } = await correrSimulacion(configuracion(), deps);
  assert.equal(resumen.conversaciones, 0);
  assert.equal(resumen.corte, "tope-del-dia");
  assert.equal(codigoDeSalida(resumen), 1);
  assert.match(resumenEnLineas(resumen).at(-1)!, /tope del día/);
});

test("el tope de la corrida corta a mitad de camino", async () => {
  const { deps } = falsos();
  const { resumen } = await correrSimulacion(
    configuracion({ MONITOREO_TOPE_CORRIDA_USD: "0.03", MONITOREO_CON_PERSONAJE: "6" }),
    deps,
  );
  assert.equal(resumen.corte, "tope-de-la-corrida");
  assert.ok(resumen.conversaciones >= 1 && resumen.conversaciones < 7);
  assert.ok(resumen.gasto.totalUsd <= 0.03);
});

test("con la API de QA apagada (404), la corrida no empieza", async () => {
  const { deps } = falsos({ apagada: true });
  await assert.rejects(correrSimulacion(configuracion(), deps), (e: unknown) => {
    assert.ok(e instanceof ErrorDeLaApi);
    assert.equal(e.status, 404);
    return true;
  });
});
