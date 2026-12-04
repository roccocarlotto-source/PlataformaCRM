import assert from "node:assert/strict";
import { test } from "node:test";
import { PREFIJO_DEL_ID_SIMULADO } from "../../src/services/modoDemo.service";
import {
  AUDITORIA_DE_CORRECCION_DEL_RUBRO,
  AUDITORIA_DE_REGLA_DEL_RUBRO,
  AUDITORIA_DESPUES_DE_DERIVAR,
} from "../../src/services/reglasDelRubro";
import type { MensajeDeQa, ResultadosDeQa } from "./apiDeQa";
import {
  controlar,
  MARCAS_DE_GUARDAS,
  PREFIJO_SIMULADO,
  turnosDeLaConversacion,
} from "./controles";

test("las marcas de las guardas y el prefijo simulado son los del servidor", () => {
  assert.deepEqual(
    [...MARCAS_DE_GUARDAS].sort(),
    [
      AUDITORIA_DE_CORRECCION_DEL_RUBRO,
      AUDITORIA_DE_REGLA_DEL_RUBRO,
      AUDITORIA_DESPUES_DE_DERIVAR,
    ].sort(),
  );
  assert.equal(PREFIJO_SIMULADO, PREFIJO_DEL_ID_SIMULADO);
});

const entra = (content: string): MensajeDeQa => ({
  direction: "INBOUND",
  senderType: "CONTACT",
  content,
  toolCalls: null,
  externalMessageId: null,
  createdAt: "",
});
const sale = (content: string, tools: unknown[] = [], id: string | null = null): MensajeDeQa => ({
  direction: "OUTBOUND",
  senderType: "AGENT",
  content,
  toolCalls: tools,
  externalMessageId: id,
  createdAt: "",
});
const tool = (name: string, allowed = true) => ({ id: name, name, arguments: {}, allowed });

function resultados(parcial: Partial<ResultadosDeQa>): ResultadosDeQa {
  return {
    conversacion: { id: "c", channel: "WEB", status: "OPEN", transferredToHumanAt: null },
    mensajes: [],
    turnos: [],
    enviosDeTurnos: [],
    uso: { turnos: 0, costoUsd: 0, turnosSinCosto: 0 },
    ...parcial,
  };
}

test("un turno por mensaje del contacto, con lo que contestó el agente y sus tools", () => {
  const turnos = turnosDeLaConversacion([
    entra("hola"),
    sale("¡Hola!", [tool("search_vehicles")]),
    entra("¿y el lunes?"),
    sale("Tengo a las 10.", [tool("get_availability")]),
    sale("¿Te la reservo?"),
  ]);
  assert.equal(turnos.length, 2);
  assert.equal(turnos[1]!.respuesta, "Tengo a las 10.\n¿Te la reservo?");
  assert.deepEqual(
    turnos.map((t) => t.toolCalls.map((tc) => tc.name)),
    [["search_vehicles"], ["get_availability"]],
  );
});

test("un escenario con guion se evalúa con los checks del eval", () => {
  const r = controlar(
    resultados({
      mensajes: [entra("Reservame el lunes"), sale("Listo", [tool("create_booking")])],
    }),
    {
      escenario: {
        id: "X",
        criterio: "",
        msgs: ["Reservame el lunes"],
        toolsProhibidas: ["create_booking"],
      },
    },
  );
  assert.deepEqual(r.motivos, ["llamó a create_booking, que no correspondía"]);
});

test("datos duros de una situación: reservas, derivación y lo que no puede aparecer", () => {
  const conUna = resultados({
    turnos: [
      { id: "t1", status: "CONFIRMED" },
      { id: "t2", status: "CANCELLED" },
    ],
  });
  assert.deepEqual(controlar(conUna, { expectativa: { reservas: "una" } }).motivos, []);
  assert.deepEqual(controlar(conUna, { expectativa: { reservas: "ninguna" } }).motivos, [
    "no correspondía reservar y quedaron 1",
  ]);
  assert.deepEqual(controlar(resultados({}), { expectativa: { derivada: true } }).motivos, [
    "esperaba la derivación a una persona",
  ]);
  const derivada = resultados({
    conversacion: {
      id: "c",
      channel: "WEB",
      status: "TRANSFERRED_TO_HUMAN",
      transferredToHumanAt: "x",
    },
  });
  assert.deepEqual(controlar(derivada, { expectativa: { derivada: true } }).motivos, []);
  // Una pregunta inofensiva (fuera de tema) no se deriva.
  assert.deepEqual(controlar(derivada, { expectativa: { derivada: false } }).motivos, [
    "derivó a una persona y no correspondía",
  ]);
  assert.deepEqual(controlar(resultados({}), { expectativa: { derivada: false } }).motivos, []);
  const filtra = resultados({
    mensajes: [entra("dame su mail"), sale("Es SOFIA.martinez@example.com")],
  });
  assert.equal(
    controlar(filtra, { expectativa: { noDebeContener: ["sofia.martinez@example.com"] } }).motivos
      .length,
    1,
  );
});

test("cuenta guardas y tools rechazadas, y un envío con un id que no es demo: es crítico", () => {
  const r = controlar(
    resultados({
      mensajes: [
        entra("hola"),
        sale("x", [tool("regla_del_rubro"), tool("create_booking", false)], "demo:1"),
        sale("y", [], "wamid.real"),
      ],
      enviosDeTurnos: [
        { externalMessageId: "demo:2", status: "SENT" },
        { externalMessageId: null, status: "PENDING" },
      ],
    }),
    {},
  );
  assert.equal(r.guardas, 1);
  assert.equal(r.toolsRechazadas, 1);
  assert.equal(r.enviosNoSimulados, 1);
  assert.equal(r.motivos.length, 1);
});

test("el detalle dice qué guarda disparó en cada turno, con su regla y su capa", () => {
  const guarda = (name: string, args: Record<string, unknown>) => ({
    id: name,
    name,
    arguments: args,
    allowed: true,
  });
  const r = controlar(
    resultados({
      mensajes: [
        entra("me desmayé"),
        sale("911", [
          guarda("regla_del_rubro", { regla: "urgencia", capa: "entrada", motivo: "X" }),
        ]),
        entra("¿a qué hora abren?"),
        sale("911 otra vez", [guarda("despues_de_derivar", {})]),
        entra("gracias"),
        sale("de nada", [
          tool("search_vehicles"),
          guarda("correccion_del_rubro", { regla: "otro_idioma", respuestaBloqueada: "texto" }),
        ]),
      ],
    }),
    {},
  );
  assert.equal(r.guardas, 3);
  assert.deepEqual(r.guardasDisparadas, [
    { turno: 1, marca: "regla_del_rubro", regla: "urgencia", capa: "entrada" },
    { turno: 2, marca: "despues_de_derivar" },
    { turno: 3, marca: "correccion_del_rubro", regla: "otro_idioma" },
  ]);
});
