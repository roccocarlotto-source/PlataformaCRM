import assert from "node:assert/strict";
import { test } from "node:test";
import { prisma } from "../../lib/prisma";
import {
  CUERPO_DE_LA_TAREA_FUERA_DE_PLAZO,
  INSTRUCCION_DEL_MODO_DERIVADO,
} from "../config/textosDelAgente";
import { crearTurnoDeClinica } from "../services/agendaClinica.service";
import {
  entrante,
  estadoDe,
  montar,
  pedidosAlModelo,
  RESPUESTA_DE_LA_IA,
  type Envio,
  type Escenario,
} from "./escenarioDeOpciones.test-helper";
import { TEXTOS_DE_LA_BIENVENIDA } from "./flujoDeBienvenida";

// ---------------------------------------------------------------------------
// PR4 de docs/mensajes-con-opciones.md: la bienvenida (§4.1) y "Mis turnos"
// (§4.2) de una clínica, de punta a punta (entrante → worker → envío), contra
// la base. Confirmo / Cambiar horario / Cancelar con las reglas de las tools de
// turnos (plazo, dueño del turno) y los eventos de siempre.
// ---------------------------------------------------------------------------

const HORA = 60 * 60 * 1000;

/** Un turno confirmado del contacto, en `horas` desde ahora (en punto). */
async function turnoEn(e: Escenario, horas: number, contactId = e.contactId) {
  const inicio = new Date(Math.ceil((Date.now() + horas * HORA) / HORA) * HORA);
  return crearTurnoDeClinica(e.organizationId, {
    serviceTypeId: e.consulta,
    contactId,
    startsAt: inicio,
    resourceId: e.lucia,
  });
}

function eventos(e: Escenario, eventType: string) {
  return prisma.outboxEvent.count({ where: { organizationId: e.organizationId, eventType } });
}

test("primer saludo: la bienvenida con sus 3 botones, sin modelo; un mensaje concreto va a la IA", async () => {
  const e = await montar("bienvenida-saludo");
  const envios: Envio[] = [];
  const antes = pedidosAlModelo.length;
  await entrante(e, envios, { texto: "Hola!" });
  const bienvenida = envios.at(-1);
  assert.equal(bienvenida?.tipo, "opciones");
  assert.match(bienvenida?.cuerpo ?? "", /Soy la asistente virtual de Clínica Ejemplo/);
  assert.deepEqual(bienvenida?.ids, [
    "op1.reserva.empezar",
    "op1.bienvenida.informacion",
    "op1.bienvenida.humano",
  ]);
  assert.equal(pedidosAlModelo.length, antes, "sin modelo");

  const otro = await montar("bienvenida-concreto");
  const envios2: Envio[] = [];
  await entrante(otro, envios2, { texto: "Quiero un turno para el viernes a la tarde" });
  assert.equal(envios2.at(-1)?.cuerpo, RESPUESTA_DE_LA_IA);
});

test("D3: no se repite si escribió hace poco; sí si su último mensaje es de hace más de 7 días", async () => {
  const e = await montar("bienvenida-d3");
  const envios: Envio[] = [];
  const conv = await entrante(e, envios, { texto: "hola" });
  assert.equal(envios.at(-1)?.tipo, "opciones");
  await entrante(e, envios, { texto: "buenas" });
  assert.equal(envios.at(-1)?.cuerpo, RESPUESTA_DE_LA_IA, "escribió hace segundos: la IA");

  // Todo lo anterior, de hace 8 días.
  await prisma.message.updateMany({
    where: { conversationId: conv },
    data: { createdAt: new Date(Date.now() - 8 * 24 * HORA) },
  });
  await entrante(e, envios, { texto: "hola" });
  assert.equal(envios.at(-1)?.tipo, "opciones", "volvió después de 7 días: la bienvenida");
});

test("'Agendar un turno' entra a la reserva; 'Más información' pregunta y la IA responde lo siguiente con su línea de contexto", async () => {
  const e = await montar("bienvenida-botones");
  const envios: Envio[] = [];
  await entrante(e, envios, { texto: "hola" });
  await entrante(e, envios, { texto: "Agendar un turno", optionId: "op1.reserva.empezar" });
  assert.deepEqual(envios.at(-1)?.ids, [
    `op1.reserva.prestacion.${e.consulta}`,
    `op1.reserva.prestacion.${e.control}`,
  ]);

  await entrante(e, envios, { texto: "Más información", optionId: "op1.bienvenida.informacion" });
  assert.equal(envios.at(-1)?.cuerpo, TEXTOS_DE_LA_BIENVENIDA.informacion);
  const antes = pedidosAlModelo.length;
  await entrante(e, envios, { texto: "¿Hacen limpieza facial?" });
  assert.equal(pedidosAlModelo.length, antes + 1);
  assert.match(pedidosAlModelo.at(-1)?.systemPrompt ?? "", /tocó «Más información»/);
  assert.equal(envios.at(-1)?.cuerpo, RESPUESTA_DE_LA_IA);
});

test("'Hablar con alguien': la derivación de siempre (tarea y conversación derivada) con su texto, y después el modo derivado", async () => {
  const e = await montar("bienvenida-humano");
  const envios: Envio[] = [];
  const conv = await entrante(e, envios, { texto: "hola" });
  const pedidosAntes = pedidosAlModelo.length;
  await entrante(e, envios, { texto: "Hablar con alguien", optionId: "op1.bienvenida.humano" });
  assert.match(envios.at(-1)?.cuerpo ?? "", /Le aviso al equipo/);
  // Review #1 del PR4: con aviso fijo, sin brief: no se llama al modelo.
  assert.equal(pedidosAlModelo.length, pedidosAntes, "sin brief ni modelo");
  const c = await prisma.conversation.findUniqueOrThrow({ where: { id: conv } });
  assert.equal(c.status, "TRANSFERRED_TO_HUMAN");
  const tareas = await prisma.activity.count({
    where: { organizationId: e.organizationId, contactId: e.contactId, type: "TASK" },
  });
  assert.equal(tareas, 1);

  // Como la consulta clínica: modo derivado hasta que una persona devuelva
  // la conversación (docs/rubros.md §5.3, 2026-12-03; antes callaba). La IA
  // contesta, con la instrucción y sin otra tarea.
  const enviados = envios.length;
  const pedidos = pedidosAlModelo.length;
  await entrante(e, envios, { texto: "¿Hola? ¿Siguen ahí?" });
  assert.equal(envios.length, enviados + 1, "el agente contesta");
  assert.equal(envios.at(-1)?.cuerpo, RESPUESTA_DE_LA_IA);
  assert.equal(pedidosAlModelo.length, pedidos + 1);
  assert.ok(pedidosAlModelo.at(-1)!.systemPrompt.includes(INSTRUCCION_DEL_MODO_DERIVADO));
  assert.equal(
    await prisma.activity.count({
      where: { organizationId: e.organizationId, contactId: e.contactId, type: "TASK" },
    }),
    1,
  );
});

test("con un turno futuro: 'Mis turnos' en la bienvenida, y Confirmo marca la asistencia", async () => {
  const e = await montar("bienvenida-confirmo");
  const turno = await turnoEn(e, 72);
  const envios: Envio[] = [];
  await entrante(e, envios, { texto: "hola" });
  assert.equal(envios.at(-1)?.ids[0], "op1.bienvenida.misturnos");
  await entrante(e, envios, { texto: "Mis turnos", optionId: "op1.bienvenida.misturnos" });
  assert.deepEqual(envios.at(-1)?.ids, [
    `op1.bienvenida.confirmo.${turno.id}`,
    `op1.bienvenida.cambiar.${turno.id}`,
    `op1.bienvenida.cancelar.${turno.id}`,
  ]);
  await entrante(e, envios, { texto: "Confirmo", optionId: `op1.bienvenida.confirmo.${turno.id}` });
  assert.match(envios.at(-1)?.cuerpo ?? "", /¡Gracias por confirmar!/);
  const despues = await prisma.booking.findUniqueOrThrow({ where: { id: turno.id } });
  assert.ok(despues.patientConfirmedAt, "patient_confirmed_at, como el botón del recordatorio");
});

test("Cambiar horario fuera del plazo: reprograma EL MISMO turno (booking.rescheduled), sin crear otro", async () => {
  const e = await montar("bienvenida-cambiar");
  const turno = await turnoEn(e, 72);
  const envios: Envio[] = [];
  await entrante(e, envios, { texto: "Mis turnos", optionId: "op1.bienvenida.misturnos" });
  await entrante(e, envios, {
    texto: "Cambiar horario",
    optionId: `op1.bienvenida.cambiar.${turno.id}`,
  });
  assert.match(envios.at(-1)?.cuerpo ?? "", /Elegí el nuevo horario para tu turno/);
  await entrante(e, envios, { texto: "Horario", optionId: envios.at(-1)?.ids[0] });
  assert.match(envios.at(-1)?.cuerpo ?? "", /Revisá el cambio de tu turno/);
  await entrante(e, envios, { texto: "Confirmar", optionId: "op1.reserva.confirmar" });
  assert.match(envios.at(-1)?.cuerpo ?? "", /Tu turno quedó cambiado/);

  const turnos = await prisma.booking.findMany({
    where: { organizationId: e.organizationId, contactId: e.contactId },
  });
  assert.equal(turnos.length, 1, "no se creó otro turno");
  assert.equal(turnos[0].id, turno.id);
  assert.notEqual(turnos[0].startsAt.getTime(), turno.startsAt.getTime());
  assert.equal(await eventos(e, "booking.rescheduled"), 1);
});

test("Cambiar horario o Cancelar dentro del plazo: no cambia nada, deriva con el texto y la tarea de siempre, y después el modo derivado", async () => {
  for (const paso of ["cambiar", "cancelar"]) {
    const e = await montar(`bienvenida-plazo-${paso}`);
    await prisma.clinicBranchSettings.upsert({
      where: { branchId: e.branchId },
      create: {
        branchId: e.branchId,
        organizationId: e.organizationId,
        minHoursToChangeBooking: 48,
      },
      update: { minHoursToChangeBooking: 48 },
    });
    const turno = await turnoEn(e, 24);
    const envios: Envio[] = [];
    const pedidosAntes = pedidosAlModelo.length;
    const conv = await entrante(e, envios, {
      texto: paso,
      optionId: `op1.bienvenida.${paso}.${turno.id}`,
    });
    assert.equal(envios.length, 1, paso);
    // Review #1 del PR4: el texto y la tarea de siempre, sin brief.
    assert.match(envios[0].cuerpo, /Para ese turno ya falta poco/, paso);
    assert.equal(pedidosAlModelo.length, pedidosAntes, `${paso}: sin brief ni modelo`);
    const tarea = await prisma.activity.findFirst({
      where: { organizationId: e.organizationId, contactId: e.contactId, type: "TASK" },
    });
    assert.equal(tarea?.body, CUERPO_DE_LA_TAREA_FUERA_DE_PLAZO, paso);

    const despues = await prisma.booking.findUniqueOrThrow({ where: { id: turno.id } });
    assert.equal(despues.status, "CONFIRMED", paso);
    assert.equal(despues.startsAt.getTime(), turno.startsAt.getTime(), paso);
    const c = await prisma.conversation.findUniqueOrThrow({ where: { id: conv } });
    assert.equal(c.status, "TRANSFERRED_TO_HUMAN", paso);

    // Derivada: hasta que una persona la devuelva, los botones no corren (no
    // tocan el turno) y contesta la IA en modo derivado (2026-12-03).
    await entrante(e, envios, {
      texto: "Cancelar",
      optionId: `op1.bienvenida.cancelar.${turno.id}`,
    });
    assert.equal(envios.length, 2, `${paso}: contesta la IA`);
    assert.equal(envios[1].cuerpo, RESPUESTA_DE_LA_IA, paso);
    assert.ok(pedidosAlModelo.at(-1)!.systemPrompt.includes(INSTRUCCION_DEL_MODO_DERIVADO));
    assert.ok(!pedidosAlModelo.at(-1)!.tools.some((t) => t.name === "cancel_booking"), paso);
    const igual = await prisma.booking.findUniqueOrThrow({ where: { id: turno.id } });
    assert.equal(igual.status, "CONFIRMED", paso);
  }
});

test("Cancelar en dos pasos: la pregunta no cancela; 'Sí, cancelar' cancela (booking.cancelled)", async () => {
  const e = await montar("bienvenida-cancelar");
  const turno = await turnoEn(e, 72);
  const envios: Envio[] = [];
  const conv = await entrante(e, envios, {
    texto: "Cancelar",
    optionId: `op1.bienvenida.cancelar.${turno.id}`,
  });
  assert.match(envios.at(-1)?.cuerpo ?? "", /¿Confirmás que querés cancelar/);
  assert.equal(
    (await prisma.booking.findUniqueOrThrow({ where: { id: turno.id } })).status,
    "CONFIRMED",
  );
  await entrante(e, envios, {
    texto: "Sí, cancelar",
    optionId: `op1.bienvenida.cancelarsi.${turno.id}`,
  });
  assert.match(envios.at(-1)?.cuerpo ?? "", /Listo, cancelé tu turno/);
  assert.equal(
    (await prisma.booking.findUniqueOrThrow({ where: { id: turno.id } })).status,
    "CANCELLED",
  );
  assert.equal(await eventos(e, "booking.cancelled"), 1);
  assert.equal(await estadoDe(conv), null);
});

test("un turno de OTRO contacto (id armado a mano) no se confirma, cambia ni cancela", async () => {
  const e = await montar("bienvenida-ajeno");
  const otro = await prisma.contact.create({
    data: { organizationId: e.organizationId, firstName: "Otra", lastName: "Persona" },
  });
  const ajeno = await turnoEn(e, 72, otro.id);
  const envios: Envio[] = [];
  for (const paso of ["confirmo", "cambiar", "cancelar", "cancelarsi"]) {
    await entrante(e, envios, { texto: paso, optionId: `op1.bienvenida.${paso}.${ajeno.id}` });
    assert.match(envios.at(-1)?.cuerpo ?? "", /ya no está disponible/, paso);
  }
  const despues = await prisma.booking.findUniqueOrThrow({ where: { id: ajeno.id } });
  assert.equal(despues.status, "CONFIRMED");
  assert.equal(despues.patientConfirmedAt, null);
  assert.equal(despues.startsAt.getTime(), ajeno.startsAt.getTime());
});

test("D13: con el aviso de privacidad configurado, sale aparte y ANTES de la bienvenida (una sola vez)", async () => {
  const e = await montar("bienvenida-aviso");
  await prisma.clinicSettings.upsert({
    where: { organizationId: e.organizationId },
    create: {
      organizationId: e.organizationId,
      privacyNoticeText: "Aviso de privacidad de prueba.",
      privacyPolicyUrl: "https://example.test/privacidad",
    },
    update: {
      privacyNoticeText: "Aviso de privacidad de prueba.",
      privacyPolicyUrl: "https://example.test/privacidad",
    },
  });
  const envios: Envio[] = [];
  await entrante(e, envios, { texto: "hola" });
  assert.equal(envios.length, 2);
  assert.match(envios[0].cuerpo, /Aviso de privacidad de prueba/);
  assert.equal(envios[1].tipo, "opciones");
  await entrante(e, envios, { texto: "Más información", optionId: "op1.bienvenida.informacion" });
  assert.equal(envios.length, 3, "el aviso no se repite");
});
