import { describe, expect, it } from "vitest";
import {
  AGENT_TOOL_OPTIONS,
  AGENT_TOOL_OPTIONS_DE_TURNOS_DE_AUTOMOTORA,
  agentToolOptions,
  ACCIONES_POR_DEFECTO_DE_CLINICA,
  avisoDeAccionesSinGuardarElNombre,
  problemaParaDarTurnos,
  toolLabel,
  type AgenteParaTurnos,
} from "./tools";
import {
  VOCABULARIO_AUTOMOTORA_POR_DEFECTO,
  VOCABULARIO_DE_CLINICA_POR_DEFECTO,
} from "../../auth/vocabulario";

// Decisión de Rocco (08/10/2026): crear una oportunidad o reservar exige el
// nombre y el apellido del cliente, y el agente solo los puede guardar con
// create_lead o update_lead. Un agente con lo primero y sin lo segundo nunca
// va a poder actuar: la pantalla lo avisa.

describe("avisoDeAccionesSinGuardarElNombre", () => {
  it("avisa cuando hay una acción que exige el nombre y ninguna que lo guarde", () => {
    const aviso = avisoDeAccionesSinGuardarElNombre(["create_opportunity", "search_vehicles"]);
    expect(aviso).toMatch(/«Crear oportunidad» exige el nombre del cliente/);
    expect(aviso).toMatch(/«Guardar los datos del cliente» o «Calificar el lead»/);
    expect(aviso).toMatch(/para que pueda guardarlo/);
  });

  it("nombra todas las acciones que lo exigen, en el orden del catálogo", () => {
    expect(avisoDeAccionesSinGuardarElNombre(["reserve_vehicle", "create_booking"])).toMatch(
      /«Reservar turno», «Reservar unidad» exigen/,
    );
  });

  it("no avisa sin acciones que lo exijan, ni cuando create_lead o update_lead están habilitadas", () => {
    expect(avisoDeAccionesSinGuardarElNombre([])).toBeNull();
    expect(avisoDeAccionesSinGuardarElNombre(["search_vehicles", "get_contact_info"])).toBeNull();
    expect(avisoDeAccionesSinGuardarElNombre(["create_opportunity", "update_lead"])).toBeNull();
    expect(avisoDeAccionesSinGuardarElNombre(["create_booking", "create_lead"])).toBeNull();
  });
});

// R11: las tools de turnos solo se ofrecen en el formulario de una clínica.
describe("agentToolOptions por rubro", () => {
  const TURNOS = ["get_contact_bookings", "reschedule_booking", "cancel_booking"];

  // Las que una clínica no tiene (toolDelRubro del backend, R17b).
  const FUERA_DE_CLINICA = [
    "create_opportunity",
    "update_opportunity",
    "reserve_vehicle",
    "search_vehicles",
    "get_payment_info",
  ];

  it("una automotora ve el catálogo de siempre y, al final, las tres tools de turnos con sus textos", () => {
    expect(agentToolOptions([])).toEqual([
      ...AGENT_TOOL_OPTIONS,
      ...AGENT_TOOL_OPTIONS_DE_TURNOS_DE_AUTOMOTORA,
    ]);
    expect(AGENT_TOOL_OPTIONS_DE_TURNOS_DE_AUTOMOTORA.map((o) => o.value)).toEqual(TURNOS);
    for (const o of AGENT_TOOL_OPTIONS_DE_TURNOS_DE_AUTOMOTORA) {
      expect(`${o.label} ${o.subtitle ?? ""}`).not.toMatch(
        /\b(pacientes?|profesional(es)?|sede)\b/i,
      );
    }
  });

  it("una clínica ve las tres tools de turnos y no las de stock, oportunidades ni cobro (R17b)", () => {
    const valores = agentToolOptions([], true).map((o) => o.value);
    expect(valores).toEqual([
      ...AGENT_TOOL_OPTIONS.map((o) => o.value).filter((v) => !FUERA_DE_CLINICA.includes(v)),
      ...TURNOS,
    ]);
    expect(toolLabel("reschedule_booking")).toBe("Reprogramar turno");
  });

  it("una clínica ve los textos del rubro: nada de clientes ni vehículos", () => {
    const opciones = agentToolOptions([], true);
    for (const o of opciones) {
      expect(`${o.label} ${o.subtitle ?? ""}`).not.toMatch(/\b(clientes?|veh[ií]culos?|stock)\b/i);
    }
    const servicios = opciones.find((o) => o.value === "get_service_types");
    expect(servicios?.label).toBe("Ver prestaciones");
    expect(servicios?.subtitle).toBe("Lista las prestaciones de la sede.");
  });
});

// Decisión de Rocco (2026-12-08): un agente de clínica nace listo para dar
// turnos, y uno que atiende y no puede darlos se avisa (lista y al guardar).
describe("problemaParaDarTurnos", () => {
  const CLINICA = VOCABULARIO_DE_CLINICA_POR_DEFECTO;
  const AUTOMOTORA = VOCABULARIO_AUTOMOTORA_POR_DEFECTO;
  const agente = (cambios: Partial<AgenteParaTurnos> = {}): AgenteParaTurnos => ({
    enabledTools: [...ACCIONES_POR_DEFECTO_DE_CLINICA],
    channels: ["WHATSAPP"],
    isActive: true,
    participation: "AUTONOMA",
    ...cambios,
  });
  const sin = (tool: string) => ACCIONES_POR_DEFECTO_DE_CLINICA.filter((t) => t !== tool);

  it("con las acciones por defecto de una clínica, no hay problema", () => {
    expect(problemaParaDarTurnos(agente(), true, CLINICA)).toBeNull();
  });

  it("«Dar un turno» sin la acción que guarda el nombre: falta «Guardar los datos del paciente»", () => {
    const problema = problemaParaDarTurnos(
      agente({ enabledTools: sin("update_lead") }),
      true,
      CLINICA,
    );
    expect(problema?.corto).toBe("Le falta «Guardar los datos del paciente».");
    expect(problema?.largo).toBe(
      "Para dar un turno necesita guardar el nombre y el apellido del paciente, y no tiene habilitada «Guardar los datos del paciente». Habilitala en Acciones habilitadas.",
    );
  });

  it("create_lead también guarda el nombre", () => {
    expect(
      problemaParaDarTurnos(
        agente({ enabledTools: [...sin("update_lead"), "create_lead"] }),
        true,
        CLINICA,
      ),
    ).toBeNull();
  });

  it("una clínica sin «Dar un turno»: falta «Dar un turno», también sin ninguna acción", () => {
    const esperado = {
      corto: "Le falta «Dar un turno».",
      largo:
        "No tiene habilitada «Dar un turno». Si querés que agende, habilitala junto con «Consultar disponibilidad» y «Guardar los datos del paciente».",
    };
    expect(
      problemaParaDarTurnos(agente({ enabledTools: sin("create_booking") }), true, CLINICA),
    ).toEqual(esperado);
    expect(problemaParaDarTurnos(agente({ enabledTools: [] }), true, CLINICA)).toEqual(esperado);
  });

  it("solo avisa si el agente atiende: activo, con canales y en «Responde sola»", () => {
    const roto = { enabledTools: [] };
    expect(problemaParaDarTurnos(agente({ ...roto, isActive: false }), true, CLINICA)).toBeNull();
    expect(problemaParaDarTurnos(agente({ ...roto, channels: [] }), true, CLINICA)).toBeNull();
    for (const participation of ["PRIMER_CONTACTO", "SOLO_SEGUIMIENTO"]) {
      expect(problemaParaDarTurnos(agente({ ...roto, participation }), true, CLINICA)).toBeNull();
    }
    // Sin nivel (COMPLETA): responde sola.
    expect(
      problemaParaDarTurnos(agente({ ...roto, participation: null }), true, CLINICA),
    ).not.toBeNull();
  });

  it("una automotora: avisa solo «Reservar turno» sin guardar el nombre; sin turnos, nada", () => {
    expect(problemaParaDarTurnos(agente({ enabledTools: [] }), false, AUTOMOTORA)).toBeNull();
    expect(
      problemaParaDarTurnos(agente({ enabledTools: ["search_vehicles"] }), false, AUTOMOTORA),
    ).toBeNull();
    expect(
      problemaParaDarTurnos(agente({ enabledTools: ["create_booking"] }), false, AUTOMOTORA)?.corto,
    ).toBe("Le falta «Guardar los datos del cliente».");
  });

  it("usa el término del contacto de la organización", () => {
    const vocabulario = {
      ...CLINICA,
      contacto: {
        singular: "clienta",
        plural: "clientas",
        singularTitulo: "Clienta",
        pluralTitulo: "Clientas",
        genero: "femenino" as const,
      },
    };
    expect(
      problemaParaDarTurnos(agente({ enabledTools: sin("update_lead") }), true, vocabulario)?.corto,
    ).toBe("Le falta «Guardar los datos de la clienta».");
  });
});

describe("el rótulo de update_lead dice que guarda los datos", () => {
  it("en cada rubro, con su contacto; el nombre interno no cambia", () => {
    const enClinica = agentToolOptions([], true).find((o) => o.value === "update_lead");
    expect(enClinica?.label).toBe("Guardar los datos del paciente");
    expect(enClinica?.subtitle).toBe(
      "Guarda nombre y apellido del paciente y actualiza su calificación.",
    );
    const enAutomotora = agentToolOptions([]).find((o) => o.value === "update_lead");
    expect(enAutomotora?.label).toBe("Guardar los datos del cliente");
  });

  it("las acciones por defecto de una clínica están todas en su selector", () => {
    const valores = agentToolOptions([], true).map((o) => o.value);
    expect(ACCIONES_POR_DEFECTO_DE_CLINICA).toHaveLength(7);
    for (const tool of ACCIONES_POR_DEFECTO_DE_CLINICA) expect(valores).toContain(tool);
  });
});
