import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createClient } from "@supabase/supabase-js";
import express from "express";
import { env } from "../config/env";
import { prisma, type Db } from "../lib/prisma";
import { getSupabaseAdmin } from "../lib/supabaseAdmin";
import { errorHandler } from "../middlewares/errorHandler";
import { notFound } from "../middlewares/notFound";
import { MARCADOR_DE_DATO_BORRADO } from "../repositories/contact.repository";
import {
  anonymizeIngestionEventsOfContact,
  RAW_PAYLOAD_BORRADO,
} from "../repositories/ingestionEvent.repository";
import { findRoleByName } from "../repositories/role.repository";
import { contactRouter } from "../routes/contact.routes";
import { AppError } from "../utils/AppError";

// ---------------------------------------------------------------------------
// POST /api/contacts/:id/erase-personal-data — D2-4 de
// docs-privados/review-fase2-2026-08-28.md (local, no está en GitHub). HTTP real contra una app Express real, con
// el router real —su authenticate, su authorize y su rate limiter— contra
// Postgres y GoTrue reales. Mismo patrón que
// ingestionEvent.controller.integration-test.ts.
//
// LE PREGUNTA A LA BASE, NO AL ENDPOINT: que el contacto quedó anonimizado y
// que el rawPayload desapareció se lee de vuelta de `contacts` y de
// `ingestion_events`, nunca del JSON que devolvió la respuesta — que es
// justamente lo que un bug podría estar construyendo bien mientras escribe
// mal.
// ---------------------------------------------------------------------------

const PASSWORD = "ContactErase-test-password-123!";

interface FixtureUser {
  accessToken: string;
}

let orgA: string;
let orgB: string;
let adminA: FixtureUser;
let userA: FixtureUser;
let adminB: FixtureUser;
let sourceA: string;
let baseUrl: string;
let closeApp: () => Promise<void>;

function startTestApp(): Promise<{ url: string; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json());
  app.use("/api", contactRouter);
  app.use(notFound);
  app.use(errorHandler);

  return new Promise((resolve) => {
    const server = app.listen(0, () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function createOrganization(label: string) {
  const org = await prisma.organization.create({
    data: {
      name: `Erase test org ${label} ${randomUUID()}`,
      slug: `erase-test-${label}-${Date.now()}-${randomUUID().slice(0, 8)}`,
    },
  });
  return org.id;
}

async function createFixtureUser(
  label: string,
  organizationId: string,
  role: "ADMIN" | "USER",
): Promise<FixtureUser> {
  const email = `erase-${label}-${Date.now()}-${randomUUID().slice(0, 8)}@example.test`;

  const { data, error } = await getSupabaseAdmin().auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
  });
  if (error || !data.user) {
    throw new Error(`No se pudo crear usuario real de Supabase Auth (${label}): ${error?.message}`);
  }

  const roleRow = await findRoleByName(role);
  if (!roleRow) {
    throw new Error(`No está sembrado el rol ${role}. Abortando.`);
  }

  await prisma.user.create({
    data: {
      id: data.user.id,
      organizationId,
      roleId: roleRow.id,
      email,
      fullName: `Erase Test ${label}`,
    },
  });

  const anonClient = createClient(env.SUPABASE_URL!, env.SUPABASE_ANON_KEY!);
  const { data: signInData, error: signInError } = await anonClient.auth.signInWithPassword({
    email,
    password: PASSWORD,
  });
  if (signInError || !signInData.session) {
    throw new Error(`No se pudo iniciar sesión real (${label}): ${signInError?.message}`);
  }

  return { accessToken: signInData.session.access_token };
}

function call(method: string, path: string, token: string): Promise<Response> {
  return fetch(`${baseUrl}${path}`, { method, headers: { authorization: `Bearer ${token}` } });
}

// Un contacto con TODOS los campos de PII poblados, y un evento de ingesta que
// lo promovió con su fila cruda intacta. Es el estado del que parte cada test:
// si alguno se creara vacío, el borrado no probaría nada.
async function crearContactoConEvento(organizationId: string, sourceId: string) {
  // El email se arma acá y no se lee de vuelta del select: la columna es
  // nullable, y lo que los tests necesitan es el string que se escribió.
  const email = `ana-${randomUUID().slice(0, 8)}@ejemplo.test`;

  const contacto = await prisma.contact.create({
    data: {
      organizationId,
      firstName: "Ana",
      lastName: "Gómez",
      email,
      phone: "+54 11 5555-5555",
      jobTitle: "Directora de Compras",
    },
    select: { id: true },
  });

  const evento = await prisma.ingestionEvent.create({
    data: {
      organizationId,
      sourceId,
      externalId: `erase-${randomUUID()}`,
      rawPayload: {
        Nombre: "Ana",
        Apellido: "Gómez",
        Mail: email,
        Telefono: "+54 11 5555-5555",
      },
      status: "PROCESSED",
      promotedContactId: contacto.id,
    },
    select: { id: true },
  });

  return { contactId: contacto.id, email, eventoId: evento.id };
}

function leerContacto(id: string) {
  return prisma.contact.findUniqueOrThrow({
    where: { id },
    select: {
      firstName: true,
      lastName: true,
      email: true,
      phone: true,
      jobTitle: true,
      deletedAt: true,
    },
  });
}

function leerEvento(id: string) {
  return prisma.ingestionEvent.findUniqueOrThrow({
    where: { id },
    select: { rawPayload: true, promotedContactId: true, status: true, promotionNotes: true },
  });
}

before(async () => {
  orgA = await createOrganization("a");
  orgB = await createOrganization("b");

  adminA = await createFixtureUser("admin-a", orgA, "ADMIN");
  userA = await createFixtureUser("user-a", orgA, "USER");
  adminB = await createFixtureUser("admin-b", orgB, "ADMIN");

  const source = await prisma.source.create({
    data: { organizationId: orgA, name: "Landing de borrado", type: "WEBHOOK" },
    select: { id: true },
  });
  sourceA = source.id;

  const app = await startTestApp();
  baseUrl = app.url;
  closeApp = app.close;
});

after(async () => {
  if (closeApp) await closeApp();
  for (const org of [orgA, orgB]) {
    if (!org) continue;
    // ingestion_events antes que contacts: promoted_contact_id los referencia.
    await prisma.ingestionEvent.deleteMany({ where: { organizationId: org } });
    // Los vínculos de importación, antes que sus fuentes (erase-preview).
    await prisma.externalRecordLink.deleteMany({ where: { organizationId: org } });
    await prisma.contact.deleteMany({ where: { organizationId: org } });
    await prisma.source.deleteMany({ where: { organizationId: org } });
    await prisma.user.deleteMany({ where: { organizationId: org } });
    await prisma.organization.deleteMany({ where: { id: org } });
  }
});

// ---------------------------------------------------------------------------
// El caso central
// ---------------------------------------------------------------------------

test("anonimiza el contacto y borra el rawPayload de sus eventos de ingesta", async () => {
  const { contactId, email, eventoId } = await crearContactoConEvento(orgA, sourceA);

  const res = await call(
    "POST",
    `/api/contacts/${contactId}/erase-personal-data`,
    adminA.accessToken,
  );
  assert.equal(res.status, 200);

  const body = (await res.json()) as { contactId: string; ingestionEventsAnonimizados: number };
  assert.equal(body.contactId, contactId);
  assert.equal(body.ingestionEventsAnonimizados, 1);

  const contacto = await leerContacto(contactId);
  assert.equal(contacto.firstName, MARCADOR_DE_DATO_BORRADO);
  assert.equal(contacto.lastName, MARCADOR_DE_DATO_BORRADO);
  assert.equal(contacto.email, null, "email va a NULL, no a un marcador: hay un único parcial");
  assert.equal(contacto.phone, null);
  assert.equal(contacto.jobTitle, null);

  const evento = await leerEvento(eventoId);
  assert.deepEqual(evento.rawPayload, { erased: true });

  // El email original no puede sobrevivir en NINGUNA de las dos filas.
  assert.ok(!JSON.stringify(evento.rawPayload).includes(email));
});

// ---------------------------------------------------------------------------
// La diferencia con el soft delete es el punto entero del hallazgo: son dos
// operaciones distintas y esta no hace la otra.
// ---------------------------------------------------------------------------

test("NO toca deletedAt: borrar datos no es lo mismo que ocultar el registro", async () => {
  const { contactId } = await crearContactoConEvento(orgA, sourceA);

  const res = await call(
    "POST",
    `/api/contacts/${contactId}/erase-personal-data`,
    adminA.accessToken,
  );
  assert.equal(res.status, 200);

  const contacto = await leerContacto(contactId);
  assert.equal(contacto.deletedAt, null, "el borrado de datos no soft-deletea el contacto");
});

test("el vínculo del evento con el contacto sobrevive: se borró el dato, no el historial", async () => {
  const { contactId, eventoId } = await crearContactoConEvento(orgA, sourceA);

  await call("POST", `/api/contacts/${contactId}/erase-personal-data`, adminA.accessToken);

  const evento = await leerEvento(eventoId);
  assert.equal(evento.promotedContactId, contactId);
  assert.equal(evento.status, "PROCESSED");
});

// ---------------------------------------------------------------------------
// Repetible: un borrado a pedido que revienta cuando se repite obliga a quien
// lo opera a llevar la cuenta de qué ya pidió.
// ---------------------------------------------------------------------------

test("es idempotente — pedirlo dos veces no falla", async () => {
  const { contactId } = await crearContactoConEvento(orgA, sourceA);

  const primera = await call(
    "POST",
    `/api/contacts/${contactId}/erase-personal-data`,
    adminA.accessToken,
  );
  assert.equal(primera.status, 200);

  const segunda = await call(
    "POST",
    `/api/contacts/${contactId}/erase-personal-data`,
    adminA.accessToken,
  );
  assert.equal(segunda.status, 200);

  const contacto = await leerContacto(contactId);
  assert.equal(contacto.firstName, MARCADOR_DE_DATO_BORRADO);
});

// Dos borrados en la MISMA organización: el caso que rompería si el email se
// reemplazara por un marcador fijo en vez de NULL, por contacts_org_email_unique.
test("dos contactos distintos de la misma organización se pueden borrar los dos", async () => {
  const uno = await crearContactoConEvento(orgA, sourceA);
  const dos = await crearContactoConEvento(orgA, sourceA);

  const r1 = await call(
    "POST",
    `/api/contacts/${uno.contactId}/erase-personal-data`,
    adminA.accessToken,
  );
  const r2 = await call(
    "POST",
    `/api/contacts/${dos.contactId}/erase-personal-data`,
    adminA.accessToken,
  );

  assert.equal(r1.status, 200);
  assert.equal(
    r2.status,
    200,
    "el segundo borrado no puede chocar contra el único parcial de email",
  );

  assert.equal((await leerContacto(uno.contactId)).email, null);
  assert.equal((await leerContacto(dos.contactId)).email, null);
});

// ---------------------------------------------------------------------------
// Autorización y aislamiento, con el mismo criterio que el resto del módulo.
// ---------------------------------------------------------------------------

test("un USER no puede borrar datos personales: 403", async () => {
  const { contactId } = await crearContactoConEvento(orgA, sourceA);

  const res = await call(
    "POST",
    `/api/contacts/${contactId}/erase-personal-data`,
    userA.accessToken,
  );
  assert.equal(res.status, 403);

  const contacto = await leerContacto(contactId);
  assert.equal(contacto.firstName, "Ana", "el 403 no puede haber borrado nada");
});

test("sin token: 401", async () => {
  const { contactId } = await crearContactoConEvento(orgA, sourceA);

  const res = await fetch(`${baseUrl}/api/contacts/${contactId}/erase-personal-data`, {
    method: "POST",
  });
  assert.equal(res.status, 401);
});

test("el ADMIN de otra organización recibe 404, y no borra nada", async () => {
  const { contactId } = await crearContactoConEvento(orgA, sourceA);

  const res = await call(
    "POST",
    `/api/contacts/${contactId}/erase-personal-data`,
    adminB.accessToken,
  );
  // 404 y no 403: no se confirma la existencia de recursos ajenos, mismo
  // criterio que el resto de los endpoints de Contact.
  assert.equal(res.status, 404);

  const contacto = await leerContacto(contactId);
  assert.equal(contacto.firstName, "Ana", "un pedido cross-organización no puede tocar la fila");
  assert.notEqual(contacto.email, null);
});

// ---------------------------------------------------------------------------
// M-18 (docs-privados/auditoria-2026-08-29.md (local, no está en GitHub)) — el borrado de datos sobre un contacto
// YA soft-deleteado. Era el caso más común en la práctica —alguien pide que su
// ficha se oculte y después que sus datos se destruyan, o al revés— y respondía
// 404: el pre-chequeo reutilizaba findContactById (deletedAt: null) para algo
// que necesita lo contrario. Los datos seguían en la fila y en raw_payload.
// ---------------------------------------------------------------------------

test("M-18: un contacto soft-deleteado SÍ se puede borrar: 200, los datos se destruyen y deletedAt se conserva", async () => {
  const { contactId, eventoId } = await crearContactoConEvento(orgA, sourceA);

  const borrado = await call("DELETE", `/api/contacts/${contactId}`, adminA.accessToken);
  assert.equal(borrado.status, 204, "el soft delete real, por la ruta real");
  const ocultado = await leerContacto(contactId);
  assert.notEqual(ocultado.deletedAt, null, "premisa: quedó soft-deleteado");
  assert.equal(ocultado.firstName, "Ana", "y con sus datos intactos");

  const res = await call(
    "POST",
    `/api/contacts/${contactId}/erase-personal-data`,
    adminA.accessToken,
  );
  assert.equal(res.status, 200, "antes: 404, y los datos personales quedaban ahí");

  // Igual que en el camino sin soft delete: marcador en los NOT NULL, NULL en
  // el resto, y el rawPayload del evento anonimizado.
  const contacto = await leerContacto(contactId);
  assert.equal(contacto.firstName, MARCADOR_DE_DATO_BORRADO);
  assert.equal(contacto.lastName, MARCADOR_DE_DATO_BORRADO);
  assert.equal(contacto.email, null);
  assert.equal(contacto.phone, null);
  assert.equal(contacto.jobTitle, null);
  // Y sigue oculto: destruir el dato no revierte el soft delete. Son los dos
  // conceptos distintos que el repositorio ya documenta.
  assert.notEqual(contacto.deletedAt, null, "el borrado de datos no revierte el soft delete");

  const evento = await leerEvento(eventoId);
  assert.deepEqual(
    evento.rawPayload,
    { erased: true },
    "el marcador explícito, igual que sin soft delete",
  );
  assert.equal(evento.promotedContactId, contactId, "el vínculo con el historial sobrevive");
});

test("M-18: un contacto soft-deleteado de OTRA organización sigue dando 404 — el organizationId del WHERE es lo que protege, no el filtro de deletedAt", async () => {
  const { contactId } = await crearContactoConEvento(orgA, sourceA);
  await call("DELETE", `/api/contacts/${contactId}`, adminA.accessToken);

  const res = await call(
    "POST",
    `/api/contacts/${contactId}/erase-personal-data`,
    adminB.accessToken,
  );
  assert.equal(res.status, 404);

  const contacto = await leerContacto(contactId);
  assert.equal(contacto.firstName, "Ana", "un pedido cross-organización no puede tocar la fila");
  assert.notEqual(contacto.email, null);
  assert.notEqual(contacto.deletedAt, null);
});

test("M-18: sobre un contacto soft-deleteado también es idempotente — pedirlo dos veces no falla", async () => {
  const { contactId } = await crearContactoConEvento(orgA, sourceA);
  await call("DELETE", `/api/contacts/${contactId}`, adminA.accessToken);

  const primera = await call(
    "POST",
    `/api/contacts/${contactId}/erase-personal-data`,
    adminA.accessToken,
  );
  assert.equal(primera.status, 200);

  const segunda = await call(
    "POST",
    `/api/contacts/${contactId}/erase-personal-data`,
    adminA.accessToken,
  );
  assert.equal(segunda.status, 200);

  const contacto = await leerContacto(contactId);
  assert.equal(contacto.firstName, MARCADOR_DE_DATO_BORRADO);
  assert.notEqual(contacto.deletedAt, null);
});

test("un contacto inexistente da 404", async () => {
  const res = await call(
    "POST",
    `/api/contacts/${randomUUID()}/erase-personal-data`,
    adminA.accessToken,
  );
  assert.equal(res.status, 404);
});

// ---------------------------------------------------------------------------
// El borrado no puede desbordar la organización.
// ---------------------------------------------------------------------------

test("no toca eventos de ingesta de otra organización", async () => {
  const sourceDeB = await prisma.source.create({
    data: { organizationId: orgB, name: "Fuente de B", type: "WEBHOOK" },
    select: { id: true },
  });
  const ajeno = await crearContactoConEvento(orgB, sourceDeB.id);
  const propio = await crearContactoConEvento(orgA, sourceA);

  await call("POST", `/api/contacts/${propio.contactId}/erase-personal-data`, adminA.accessToken);

  const eventoAjeno = await leerEvento(ajeno.eventoId);
  assert.notDeepEqual(eventoAjeno.rawPayload, { erased: true });
  assert.equal((await leerContacto(ajeno.contactId)).firstName, "Ana");
});

// ---------------------------------------------------------------------------
// promotionNotes — se REDACTA, no se borra.
//
// La columna guarda dos cosas distintas: QUÉ PASÓ (tipo, campo, motivo) y CON
// QUÉ VALOR (crm, entrante). El borrado destruye lo segundo y conserva lo
// primero, que es lo que concilia el pedido de la persona con el "nunca
// sobrescribir en silencio" de §4 de docs/ingestion-architecture.md.
//
// SE LEE DE LA BASE, no de la respuesta del endpoint: lo que hay que verificar
// es qué quedó guardado, no qué dijo el JSON de salida.
// ---------------------------------------------------------------------------

// Valores reconocibles: si alguno sobrevive, el assert lo señala sin
// ambigüedad y el grep del final lo encuentra en cualquier parte del JSON.
const TELEFONO_QUE_GANO = "+54 11 4444-0001";
const TELEFONO_DESCARTADO = "+54 11 4444-0002";

async function crearEventoConNotas(
  organizationId: string,
  sourceId: string,
  contactId: string,
  promotionNotes: unknown,
): Promise<string> {
  const evento = await prisma.ingestionEvent.create({
    data: {
      organizationId,
      sourceId,
      externalId: `notas-${randomUUID()}`,
      rawPayload: { Telefono: TELEFONO_DESCARTADO },
      status: "PROCESSED",
      promotedContactId: contactId,
      promotionNotes: promotionNotes as never,
    },
    select: { id: true },
  });
  return evento.id;
}

test("redacta los valores de promotionNotes y conserva tipo, campo y motivo", async () => {
  const { contactId } = await crearContactoConEvento(orgA, sourceA);

  const eventoId = await crearEventoConNotas(orgA, sourceA, contactId, [
    {
      tipo: "conflicto",
      campo: "phone",
      crm: TELEFONO_QUE_GANO,
      entrante: TELEFONO_DESCARTADO,
    },
    {
      tipo: "ignorado",
      campo: "lifecycleStage",
      entrante: "CUSTOMER",
      motivo: "la ingesta nunca escribe lifecycleStage",
    },
  ]);

  const res = await call(
    "POST",
    `/api/contacts/${contactId}/erase-personal-data`,
    adminA.accessToken,
  );
  assert.equal(res.status, 200);

  const evento = await leerEvento(eventoId);
  const notas = evento.promotionNotes as unknown as Record<string, unknown>[];

  assert.equal(notas.length, 2, "no se pierde ninguna nota: se redactan, no se borran");

  // La estructura sobrevive entera; los dos valores, no.
  assert.deepEqual(notas[0], {
    tipo: "conflicto",
    campo: "phone",
    crm: MARCADOR_DE_DATO_BORRADO,
    entrante: MARCADOR_DE_DATO_BORRADO,
  });

  // motivo NO es un valor de dato: es una explicación escrita por el código.
  assert.deepEqual(notas[1], {
    tipo: "ignorado",
    campo: "lifecycleStage",
    entrante: MARCADOR_DE_DATO_BORRADO,
    motivo: "la ingesta nunca escribe lifecycleStage",
  });

  // Sigue siendo consultable QUE hubo un conflicto en phone — que es
  // exactamente lo que §4 pide que no se pierda.
  assert.equal(notas[0].campo, "phone");

  // Y ninguno de los dos teléfonos sobrevive en ninguna parte de la fila.
  const filaEntera = JSON.stringify(evento);
  assert.ok(!filaEntera.includes(TELEFONO_QUE_GANO), "el valor que ganó no puede sobrevivir");
  assert.ok(!filaEntera.includes(TELEFONO_DESCARTADO), "el valor descartado tampoco");
});

test("un evento sin conflictos (promotionNotes en NULL) no rompe el borrado", async () => {
  const { contactId } = await crearContactoConEvento(orgA, sourceA);
  const eventoId = await crearEventoConNotas(orgA, sourceA, contactId, null);

  const res = await call(
    "POST",
    `/api/contacts/${contactId}/erase-personal-data`,
    adminA.accessToken,
  );
  assert.equal(res.status, 200);

  const evento = await leerEvento(eventoId);
  assert.equal(evento.promotionNotes, null, "NULL se mantiene NULL");
  assert.deepEqual(evento.rawPayload, { erased: true }, "el crudo se limpia igual");
});

test("con varios eventos del mismo contacto se redactan todos, y el conteo los incluye", async () => {
  // El cambio pasó de un updateMany a un findMany + update por fila: que el
  // número devuelto siga siendo el total es justamente lo que podría romperse.
  const { contactId, eventoId: eventoDelFixture } = await crearContactoConEvento(orgA, sourceA);

  const uno = await crearEventoConNotas(orgA, sourceA, contactId, [
    { tipo: "conflicto", campo: "phone", crm: TELEFONO_QUE_GANO, entrante: TELEFONO_DESCARTADO },
  ]);
  const dos = await crearEventoConNotas(orgA, sourceA, contactId, [
    { tipo: "revision_manual", motivo: "contacto sin email" },
  ]);

  const res = await call(
    "POST",
    `/api/contacts/${contactId}/erase-personal-data`,
    adminA.accessToken,
  );
  const body = (await res.json()) as { ingestionEventsAnonimizados: number };
  assert.equal(body.ingestionEventsAnonimizados, 3, "los tres eventos del contacto");

  const primero = await leerEvento(uno);
  const notasPrimero = primero.promotionNotes as unknown as Record<string, unknown>[];
  assert.equal(notasPrimero[0].crm, MARCADOR_DE_DATO_BORRADO);

  // La nota que no tiene valores queda igual: redactar no es borrar.
  const segundo = await leerEvento(dos);
  assert.deepEqual(segundo.promotionNotes, [
    { tipo: "revision_manual", motivo: "contacto sin email" },
  ]);

  // Y el evento del fixture, que no tiene notas, se anonimizó igual.
  assert.deepEqual((await leerEvento(eventoDelFixture)).rawPayload, { erased: true });
});

// ---------------------------------------------------------------------------
// B-27 de docs-privados/auditoria-2026-08-29.md (local, no está en GitHub) — la escritura de cada evento lleva
// organizationId en su propio WHERE y verifica el count (sexto y último del
// bucket "escritura-es-garantía"). Estos tests van directo al repository, no
// al endpoint: la guarda vive ahí, y su camino de error no es alcanzable desde
// HTTP de forma determinística (ver la nota sobre la función).
//
// El camino feliz por el endpoint lo cubren los tests de arriba ("anonimiza el
// contacto...", "redacta los valores...", "con varios eventos..."), que siguen
// tal cual: la forma nueva de escribir no cambia lo que se escribe.
// ---------------------------------------------------------------------------

test("B-27 (repository): con el organizationId correcto anonimiza cada evento del contacto y devuelve cuántos", async () => {
  const { contactId, eventoId } = await crearContactoConEvento(orgA, sourceA);
  const conNotas = await crearEventoConNotas(orgA, sourceA, contactId, [
    { tipo: "conflicto", campo: "phone", crm: TELEFONO_QUE_GANO, entrante: TELEFONO_DESCARTADO },
  ]);

  const resultado = await anonymizeIngestionEventsOfContact(contactId, orgA);
  assert.equal(resultado.count, 2, "las dos filas del contacto, verificadas escritas");

  assert.deepEqual((await leerEvento(eventoId)).rawPayload, RAW_PAYLOAD_BORRADO);
  const redactado = await leerEvento(conNotas);
  assert.deepEqual(redactado.rawPayload, RAW_PAYLOAD_BORRADO);
  assert.deepEqual(redactado.promotionNotes, [
    {
      tipo: "conflicto",
      campo: "phone",
      crm: MARCADOR_DE_DATO_BORRADO,
      entrante: MARCADOR_DE_DATO_BORRADO,
    },
  ]);
  // El vínculo sobrevive: se borró el dato, no el historial.
  assert.equal(redactado.promotedContactId, contactId);
});

// CÓMO SE FUERZA count === 0 SIN UNA CARRERA REAL: no hay forma determinística
// de que la purga de retención confirme justo entre el findMany y una iteración
// del loop. En vez de correr contra el reloj, se le pasa a la función un `db`
// que delega en el prisma real pero, justo antes de la SEGUNDA escritura, borra
// la fila que esa escritura iba a tocar — exactamente el estado que dejaría una
// purga que confirmó en ese instante. El updateMany que sigue es el de verdad,
// contra Postgres real, y devuelve count 0 por su cuenta: lo único simulado es
// el momento del borrado. (mock.method de node:test no sirve sobre los
// delegates de Prisma, que son un Proxy — ver
// invitation.service.integration-test.ts; acá ni hace falta, porque la función
// recibe el `db` por parámetro.)
type FindManyArgs = Parameters<typeof prisma.ingestionEvent.findMany>[0];
type UpdateManyArgs = Parameters<typeof prisma.ingestionEvent.updateMany>[0];

function dbQuePurgaAntesDeLaSegundaEscritura(): { db: Db; purgados: string[] } {
  const purgados: string[] = [];
  let escrituras = 0;
  const db = {
    ingestionEvent: {
      findMany: (args: FindManyArgs) => prisma.ingestionEvent.findMany(args),
      updateMany: async (args: UpdateManyArgs) => {
        escrituras += 1;
        if (escrituras === 2) {
          const id = args.where?.id;
          assert.equal(typeof id, "string", "la escritura de B-27 filtra por id literal");
          await prisma.ingestionEvent.delete({ where: { id: id as string } });
          purgados.push(id as string);
        }
        return prisma.ingestionEvent.updateMany(args);
      },
    },
  } as unknown as Db;
  return { db, purgados };
}

test("B-27 (repository): si una fila desaparece entre el findMany y su escritura, lanza un Error pelado (no AppError) que la nombra", async () => {
  const { contactId } = await crearContactoConEvento(orgA, sourceA);
  await crearEventoConNotas(orgA, sourceA, contactId, [
    { tipo: "revision_manual", motivo: "contacto sin email" },
  ]);
  const { db, purgados } = dbQuePurgaAntesDeLaSegundaEscritura();

  let capturado: unknown;
  try {
    await anonymizeIngestionEventsOfContact(contactId, orgA, db);
  } catch (err) {
    capturado = err;
  }

  assert.equal(purgados.length, 1, "el fixture purgó exactamente una fila");
  assert.ok(capturado instanceof Error, String(capturado));
  assert.ok(!(capturado instanceof AppError), "corre dentro de la transacción: Error pelado");
  assert.match(capturado.message, /no afectó ninguna fila \(B-27\)/);
  assert.ok(capturado.message.includes(purgados[0]), "el mensaje nombra el evento");
  assert.ok(capturado.message.includes(orgA), "y la organización");

  // La PRIMERA fila sí se escribió (acá no hay transacción que la revierta —
  // en producción erasePersonalData la envuelve en su `tx` y el throw deshace
  // también esta escritura): es lo que prueba que el throw salió de la segunda
  // iteración del loop y no de la lectura.
  const restantes = await prisma.ingestionEvent.findMany({
    where: { promotedContactId: contactId },
    select: { id: true, rawPayload: true },
  });
  assert.equal(restantes.length, 1);
  assert.notEqual(restantes[0].id, purgados[0]);
  assert.deepEqual(restantes[0].rawPayload, RAW_PAYLOAD_BORRADO);
});

// ---------------------------------------------------------------------------
// GET /api/contacts/:id/erase-preview (revisión de #585): las fuentes de
// importación o sincronización de las que vino, para que la confirmación avise
// que hay que sacarlo también de ahí. Sin sus vínculos, la próxima
// sincronización lo crearía como contacto nuevo.
// ---------------------------------------------------------------------------

function vincular(sourceId: string, entityId: string, externalKey: string) {
  return prisma.externalRecordLink.create({
    data: { organizationId: orgA, sourceId, entityType: "CONTACT", externalKey, entityId },
  });
}

test("erase-preview: las fuentes de él y de sus unidos, sin repetir y sin las dadas de baja; después del borrado, ninguna", async () => {
  const { contactId } = await crearContactoConEvento(orgA, sourceA);
  const unido = await prisma.contact.create({
    data: {
      organizationId: orgA,
      firstName: "Ana",
      lastName: "Gómez",
      mergedIntoId: contactId,
      deletedAt: new Date(),
    },
  });
  const planilla = await prisma.source.create({
    data: { organizationId: orgA, name: "Planilla de ventas", type: "FILE_IMPORT" },
  });
  const deBaja = await prisma.source.create({
    data: { organizationId: orgA, name: "CRM viejo", type: "EXTERNAL_DB", deletedAt: new Date() },
  });
  const sufijo = randomUUID().slice(0, 8);
  await vincular(planilla.id, contactId, `email:ana-${sufijo}@ejemplo.test`);
  await vincular(planilla.id, contactId, `id:${sufijo}`);
  await vincular(sourceA, unido.id, `id:unido-${sufijo}`);
  await vincular(deBaja.id, contactId, `id:viejo-${sufijo}`);

  const antes = await call("GET", `/api/contacts/${contactId}/erase-preview`, adminA.accessToken);
  assert.equal(antes.status, 200);
  assert.deepEqual(await antes.json(), {
    fuentes: ["Landing de borrado", "Planilla de ventas"],
    turnosFuturos: 0,
  });

  const borrado = await call(
    "POST",
    `/api/contacts/${contactId}/erase-personal-data`,
    adminA.accessToken,
  );
  assert.equal(borrado.status, 200);

  const despues = await call("GET", `/api/contacts/${contactId}/erase-preview`, adminA.accessToken);
  assert.deepEqual(await despues.json(), { fuentes: [], turnosFuturos: 0 });
});

test("erase-preview: sin vínculos, ninguna fuente; un USER recibe 403 y el ADMIN de otra organización 404", async () => {
  const { contactId } = await crearContactoConEvento(orgA, sourceA);
  await vincular(sourceA, contactId, `id:${randomUUID().slice(0, 8)}`);
  const { contactId: sinVinculos } = await crearContactoConEvento(orgA, sourceA);

  const vacio = await call("GET", `/api/contacts/${sinVinculos}/erase-preview`, adminA.accessToken);
  assert.equal(vacio.status, 200);
  assert.deepEqual(await vacio.json(), { fuentes: [], turnosFuturos: 0 });

  const comoUser = await call("GET", `/api/contacts/${contactId}/erase-preview`, userA.accessToken);
  assert.equal(comoUser.status, 403);

  // 404 y no 403 ni la lista: no se confirma la existencia de recursos ajenos.
  const otraOrg = await call("GET", `/api/contacts/${contactId}/erase-preview`, adminB.accessToken);
  assert.equal(otraOrg.status, 404);
  assert.ok(!(await otraOrg.text()).includes("Landing de borrado"));
});
