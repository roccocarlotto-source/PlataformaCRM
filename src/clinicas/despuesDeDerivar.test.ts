import assert from "node:assert/strict";
import { test } from "node:test";
import { bloqueDeContacto } from "../services/agentOrchestration.service";
import {
  AUDITORIA_DE_REGLA_DEL_RUBRO,
  AUDITORIA_DESPUES_DE_DERIVAR,
  estadoDespuesDeDerivar,
  reglasDelRubro,
  reglasQueDerivaron,
} from "../services/reglasDelRubro";
import { MENSAJE_DESPUES_DE_UNA_URGENCIA } from "./config/mensajesDeSalud";
import { avisoDeTurnoFueraDePlazo, faltaMenosDelPlazo } from "./toolsDeTurnos";

// ---------------------------------------------------------------------------
// Después de derivar y el plazo de cambio, de entrada (prueba de la Clínica
// Demo, 2026-12-03; docs/rubros.md §5.3, "Después de derivar"). Sin base: lo
// que decide qué pasa después de una derivación por una regla y cómo se marca
// en el prompt un turno que ya no se puede cambiar. Lo que pasa en el loop,
// en despuesDeDerivar.integration-test.ts.
// ---------------------------------------------------------------------------

const DESPUES = reglasDelRubro("CLINICA").despuesDeDerivar!;

function marca(regla: string) {
  return { id: "x", name: AUDITORIA_DE_REGLA_DEL_RUBRO, arguments: { regla }, allowed: true };
}

test("reglasQueDerivaron lee solo las marcas de regla, de todos los salientes", () => {
  assert.deepEqual(
    reglasQueDerivaron([
      [marca("cambio_de_turno_fuera_de_plazo"), { name: "get_availability" }],
      [{ name: AUDITORIA_DESPUES_DE_DERIVAR }],
      null,
      "basura",
      [marca("consulta_clinica")],
    ]),
    ["cambio_de_turno_fuera_de_plazo", "consulta_clinica"],
  );
  assert.deepEqual(reglasQueDerivaron([]), []);
});

test("estadoDespuesDeDerivar: sin reglas nada, la urgencia gana con el texto fijo, el resto es modo derivado", () => {
  assert.equal(estadoDespuesDeDerivar(DESPUES, []), null);
  for (const regla of [
    "cambio_de_turno_fuera_de_plazo",
    "cambio_de_turno_sin_autor",
    "turno_del_mismo_servicio",
    "consulta_clinica",
    "indicacion_clinica_saliente",
  ]) {
    assert.equal(estadoDespuesDeDerivar(DESPUES, [regla]), "modo_derivado", regla);
  }
  assert.equal(estadoDespuesDeDerivar(DESPUES, ["urgencia_de_salud"]), "texto_fijo");
  assert.equal(
    estadoDespuesDeDerivar(DESPUES, ["consulta_clinica", "urgencia_de_salud"]),
    "texto_fijo",
  );
});

test("la clínica: texto fijo de después de la urgencia y modo derivado solo con get_service_types", () => {
  assert.equal(
    DESPUES.textoFijo({ nombreDeLaOrganizacion: "Clínica Demo" }),
    "Si es una urgencia, llamá al 911. El equipo de la clínica ya fue avisado.",
  );
  assert.equal(MENSAJE_DESPUES_DE_UNA_URGENCIA.includes("911"), true);
  assert.deepEqual([...DESPUES.toolsDelModoDerivado], ["get_service_types"]);
  assert.match(DESPUES.instruccionDelModoDerivado, /ya le pasaste su pedido al equipo/);
  assert.match(DESPUES.instruccionDelModoDerivado, /No agendes, cambies ni canceles turnos/);
  // Una automotora no cambia nada después de derivar.
  assert.equal(reglasDelRubro("AUTOMOTORA").despuesDeDerivar, null);
  assert.equal(reglasDelRubro("AUTOMOTORA").plazoParaCambiarTurnos, null);
});

test("faltaMenosDelPlazo: sin plazo nunca; con plazo, estrictamente menos", () => {
  const ahora = new Date("2026-12-03T14:00:00.000Z");
  const en = (horas: number) => new Date(ahora.getTime() + horas * 60 * 60 * 1000);
  assert.equal(faltaMenosDelPlazo(en(1), ahora, null), false);
  assert.equal(faltaMenosDelPlazo(en(22), ahora, 24), true);
  assert.equal(faltaMenosDelPlazo(en(24), ahora, 24), false);
  assert.equal(faltaMenosDelPlazo(en(30), ahora, 24), false);
  assert.equal(
    avisoDeTurnoFueraDePlazo(1),
    "falta menos de 1 hora: por este medio ya no se puede cambiar ni cancelar",
  );
});

test("bloqueDeContacto marca el turno fuera de plazo y suma la instrucción; sin marca, no", () => {
  const contacto = { firstName: "Sofía", lastName: "Ramos", email: null, phone: null };
  const turno = {
    servicio: "Limpieza facial",
    // 12:30Z = 09:30 en Montevideo.
    startsAt: new Date("2026-12-04T12:30:00.000Z"),
    endsAt: new Date("2026-12-04T13:30:00.000Z"),
  };
  const conPlazo = bloqueDeContacto(
    contacto,
    "WHATSAPP",
    { reservas: [{ ...turno, fueraDePlazo: 24 }], oportunidades: [] },
    "America/Montevideo",
  );
  assert.match(
    conPlazo,
    /- Limpieza facial: viernes 4 de diciembre, 09:30 a 10:30 \(falta menos de 24 horas: por este medio ya no se puede cambiar ni cancelar\)/,
  );
  assert.match(conPlazo, /decíselo en tu primera respuesta, sin consultar horarios libres/);
  assert.match(conPlazo, /request_human_handoff/);

  const sinPlazo = bloqueDeContacto(
    contacto,
    "WHATSAPP",
    { reservas: [turno], oportunidades: [] },
    "America/Montevideo",
  );
  assert.doesNotMatch(sinPlazo, /falta menos de|primera respuesta/);

  // Ya derivada: el turno conserva la marca, sin la instrucción de derivar.
  const yaDerivada = bloqueDeContacto(
    contacto,
    "WHATSAPP",
    { reservas: [{ ...turno, fueraDePlazo: 24 }], oportunidades: [], yaDerivada: true },
    "America/Montevideo",
  );
  assert.match(yaDerivada, /falta menos de 24 horas: por este medio ya no se puede cambiar/);
  assert.doesNotMatch(yaDerivada, /primera respuesta|request_human_handoff/);
});
