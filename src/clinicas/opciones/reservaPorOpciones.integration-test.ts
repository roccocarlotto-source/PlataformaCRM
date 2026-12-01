import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { prisma } from "../../lib/prisma";
import type { ContextoDeEjecucionDeTool } from "../../services/agentTools.service";
import { TOOLS_DE_AGENDA_DE_CLINICA } from "../toolsDeAgenda";
import {
  entrante,
  estadoDe,
  montar,
  pedidosAlModelo,
  RESPUESTA_DE_LA_IA,
  turnosDe,
  type Envio,
} from "./escenarioDeOpciones.test-helper";
import { TEXTOS_DE_LA_RESERVA } from "./flujoDeReserva";

// ---------------------------------------------------------------------------
// PR3 de docs/mensajes-con-opciones.md: la reserva por opciones de una clínica,
// de punta a punta (entrante → worker → envío), contra la base.
// ---------------------------------------------------------------------------

test("reserva completa en 4 mensajes: prestaciones → horarios → resumen → confirmación; el turno queda con su booking.created", async () => {
  const e = await montar("completa");
  const envios: Envio[] = [];
  const conv = await entrante(e, envios, { texto: "Agendar", optionId: "op1.reserva.empezar" });
  assert.deepEqual(envios[0].ids, [
    `op1.reserva.prestacion.${e.consulta}`,
    `op1.reserva.prestacion.${e.control}`,
  ]);
  await entrante(e, envios, { texto: "Consulta", optionId: envios[0].ids[0] });
  assert.equal(envios[1].ids.at(-1), "op1.reserva.otrodia");
  await entrante(e, envios, { texto: "Horario", optionId: envios[1].ids[0] });
  assert.deepEqual(envios[2].ids, ["op1.reserva.confirmar", "op1.reserva.cambiar"]);
  assert.match(envios[2].cuerpo, /Nombre: Martina Pérez/);
  await entrante(e, envios, { texto: "Confirmar", optionId: "op1.reserva.confirmar" });
  assert.match(envios[3].cuerpo, /¡Listo, Martina Pérez! Tu turno quedó reservado/);
  assert.equal(envios.length, 4, "4 mensajes del negocio");
  assert.equal(pedidosAlModelo.length, 0, "ninguno pasó por el modelo");

  const [turno] = await turnosDe(e);
  assert.equal(turno.status, "CONFIRMED");
  assert.equal(turno.serviceTypeId, e.consulta);
  const eventos = await prisma.outboxEvent.count({
    where: { organizationId: e.organizationId, eventType: "booking.created" },
  });
  assert.equal(eventos, 1, "el recordatorio se programa como con cualquier turno");
  assert.equal(await estadoDe(conv), null);
});

test("D7: con dos profesionales se elige (5 mensajes), y se reserva con el elegido", async () => {
  const e = await montar("profesional", { dosProfesionales: true });
  const envios: Envio[] = [];
  await entrante(e, envios, { texto: "Agendar", optionId: "op1.reserva.empezar" });
  await entrante(e, envios, { texto: "Consulta", optionId: envios[0].ids[0] });
  // "Cualquiera" primero (D7); los profesionales, en el orden de la base.
  assert.equal(envios[1].ids[0], "op1.reserva.profesional.cualquiera");
  assert.deepEqual(
    envios[1].ids.slice(1).sort(),
    [`op1.reserva.profesional.${e.lucia}`, `op1.reserva.profesional.${e.juan}`].sort(),
  );
  await entrante(e, envios, { texto: "Juan", optionId: `op1.reserva.profesional.${e.juan}` });
  await entrante(e, envios, { texto: "Horario", optionId: envios[2].ids[0] });
  await entrante(e, envios, { texto: "Confirmar", optionId: "op1.reserva.confirmar" });
  assert.equal(envios.length, 5);
  const [turno] = await turnosDe(e);
  assert.equal(turno.resourceId, e.juan);
});

test("sin apellido: lo pide, acepta 'Pérez-García', lo guarda sin pisar el nombre y sigue al resumen", async () => {
  const e = await montar("apellido", { apellido: "" });
  const envios: Envio[] = [];
  await entrante(e, envios, { texto: "Agendar", optionId: "op1.reserva.empezar" });
  await entrante(e, envios, { texto: "Consulta", optionId: envios[0].ids[0] });
  await entrante(e, envios, { texto: "Horario", optionId: envios[1].ids[0] });
  assert.equal(envios[2].cuerpo, TEXTOS_DE_LA_RESERVA.pedirApellido);
  await entrante(e, envios, { texto: "Pérez-García" });
  assert.match(envios[3].cuerpo, /Nombre: Martina Pérez-García/);
  const contacto = await prisma.contact.findUniqueOrThrow({ where: { id: e.contactId } });
  assert.equal(contacto.firstName, "Martina");
  assert.equal(contacto.lastName, "Pérez-García");
});

test("§7.2: si el horario se ocupó antes de confirmar, 'se acaba de ocupar' y una lista nueva; no se crea el turno", async () => {
  const e = await montar("ocupado");
  const envios: Envio[] = [];
  const conv = await entrante(e, envios, { texto: "Agendar", optionId: "op1.reserva.empezar" });
  await entrante(e, envios, { texto: "Consulta", optionId: envios[0].ids[0] });
  await entrante(e, envios, { texto: "Horario", optionId: envios[1].ids[0] });
  // Otro paciente toma ese horario mientras tanto.
  const estado = (await prisma.conversation.findUniqueOrThrow({ where: { id: conv } }))
    .flowState as { datos: { inicio: string } };
  const otro = await prisma.contact.create({
    data: { organizationId: e.organizationId, firstName: "Otro", lastName: "Paciente" },
  });
  await TOOLS_DE_AGENDA_DE_CLINICA.create_booking.ejecutar(
    { serviceTypeId: e.consulta, startsAt: estado.datos.inicio },
    {
      organizationId: e.organizationId,
      conversation: {
        id: randomUUID(),
        contactId: otro.id,
        branchId: e.branchId,
        agentId: e.agentId,
        channel: "WHATSAPP",
      },
    } satisfies ContextoDeEjecucionDeTool,
  );
  await entrante(e, envios, { texto: "Confirmar", optionId: "op1.reserva.confirmar" });
  assert.match(envios.at(-1)?.cuerpo ?? "", /se acaba de ocupar/);
  assert.equal(envios.at(-1)?.tipo, "opciones");
  assert.equal((await turnosDe(e)).length, 0);
  assert.equal((await estadoDe(conv))?.paso, "horario");
});

test("§7.3: Confirmar dos veces crea un solo turno y la segunda contesta que ya quedó reservado", async () => {
  const e = await montar("doble");
  const envios: Envio[] = [];
  await entrante(e, envios, { texto: "Agendar", optionId: "op1.reserva.empezar" });
  await entrante(e, envios, { texto: "Consulta", optionId: envios[0].ids[0] });
  await entrante(e, envios, { texto: "Horario", optionId: envios[1].ids[0] });
  await entrante(e, envios, { texto: "Confirmar", optionId: "op1.reserva.confirmar" });
  await entrante(e, envios, { texto: "Confirmar", optionId: "op1.reserva.confirmar" });
  assert.equal((await turnosDe(e)).length, 1);
  assert.match(envios.at(-1)?.cuerpo ?? "", /Tu turno ya quedó reservado/);
});

test("texto libre a mitad del flujo: lo responde la IA con la línea de contexto, y el estado se conserva", async () => {
  const e = await montar("texto-libre");
  const envios: Envio[] = [];
  const conv = await entrante(e, envios, { texto: "Agendar", optionId: "op1.reserva.empezar" });
  await entrante(e, envios, { texto: "Consulta", optionId: envios[0].ids[0] });
  const antes = pedidosAlModelo.length;
  await entrante(e, envios, { texto: "¿cuánto sale la consulta?" });
  assert.equal(pedidosAlModelo.length, antes + 1);
  assert.match(
    pedidosAlModelo.at(-1)?.systemPrompt ?? "",
    /la persona estaba eligiendo un horario de Consulta dermatológica/,
  );
  assert.equal(envios.at(-1)?.cuerpo, RESPUESTA_DE_LA_IA);
  assert.equal((await estadoDe(conv))?.paso, "horario");
});

test("§7.1: si la IA reserva con create_booking, el estado del flujo se borra", async () => {
  const e = await montar("ia-reserva");
  const envios: Envio[] = [];
  const conv = await entrante(e, envios, { texto: "Agendar", optionId: "op1.reserva.empezar" });
  await entrante(e, envios, { texto: "Consulta", optionId: envios[0].ids[0] });
  const estado = (await prisma.conversation.findUniqueOrThrow({ where: { id: conv } }))
    .flowState as { paso: string };
  assert.equal(estado.paso, "horario");
  const manana = new Date(Date.now() + 26 * 60 * 60 * 1000);
  manana.setUTCMinutes(0, 0, 0);
  const r = await TOOLS_DE_AGENDA_DE_CLINICA.create_booking.ejecutar(
    { serviceTypeId: e.consulta, startsAt: manana.toISOString() },
    {
      organizationId: e.organizationId,
      conversation: {
        id: conv,
        contactId: e.contactId,
        branchId: e.branchId,
        agentId: e.agentId,
        channel: "WHATSAPP",
      },
    },
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(await estadoDe(conv), null);
});

// Review #1 del #671: por WhatsApp sin teléfono (solo BSUID) y sin email, lo
// que falta es un teléfono o un email. Antes el flujo pedía el apellido una y
// otra vez; ahora cierra y sigue la IA.
test("#1: un contacto con solo BSUID y sin email: al elegir el horario, el flujo pide un teléfono o un email y termina (sin bucle)", async () => {
  const e = await montar("solo-bsuid", { soloBsuid: true });
  const envios: Envio[] = [];
  const conv = await entrante(e, envios, { texto: "Agendar", optionId: "op1.reserva.empezar" });
  await entrante(e, envios, { texto: "Consulta", optionId: envios[0].ids[0] });
  await entrante(e, envios, { texto: "Horario", optionId: envios[1].ids[0] });
  assert.equal(envios.at(-1)?.cuerpo, TEXTOS_DE_LA_RESERVA.sinMedioDeContacto);
  assert.equal(await estadoDe(conv), null);
  assert.equal((await turnosDe(e)).length, 0);
});
