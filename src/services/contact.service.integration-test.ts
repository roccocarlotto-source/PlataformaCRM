import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { esperarBloqueadoPor, sostenerTransaccion } from "../lib/carreras.test-helper";
import { prisma } from "../lib/prisma";
import { getSupabaseAdmin } from "../lib/supabaseAdmin";
import { lockOrganizationForUpdate } from "../repositories/organization.repository";
import { findRoleByName } from "../repositories/role.repository";
import { AppError } from "../utils/AppError";
import { TELEFONO_NO_NORMALIZABLE } from "../lib/telefono";
import {
  createContact,
  listContacts,
  qualifyLead,
  TELEFONO_DUPLICADO,
  updateContact,
} from "./contact.service";
import { resolveWhatsappContact } from "./whatsappContact.service";

// Desde el ítem 116 qualifyLead devuelve { contacto, identidadIgnorada }: los
// tests de este archivo solo miran el contacto, así que lo desenvuelven acá y
// siguen leyéndose igual. Lo que hace identidadIgnorada tiene sus propios
// tests, más abajo.
const calificar = async (
  ...args: Parameters<typeof qualifyLead>
): Promise<Awaited<ReturnType<typeof qualifyLead>>["contacto"]> =>
  (await qualifyLead(...args)).contacto;

// M-10 (docs-privados/auditoria-2026-08-29.md (local, no está en GitHub)) — PATCH no podía vaciar los campos
// opcionales de Contact. Para phone/jobTitle/source el bug vivía solo en el
// schema del controller (contact.controller.test.ts). Para `email` y
// `companyId` el schema era la mitad: updateContact colapsaba el `null` a
// `undefined` (`input.email ?? undefined`, M-29 del 21/08) o lo trataba como
// "no vino" (`if (input.companyId)`), y Prisma ignora `undefined` en un
// update — 200 sin cambiar nada. Este archivo prueba que un `null` explícito
// llega HASTA POSTGRES y queda como NULL.
//
// Mismo estilo que pipeline.service.integration-test.ts: service + repositorio
// + Prisma reales contra la base, sin Express. Contact tiene owner_id hacia
// users, y users.email lo completa un trigger que lee auth.users, así que hace
// falta una identidad real de Supabase Auth — mismo motivo que en
// soft-delete-restrict.integration-test.ts.

interface Escenario {
  orgId: string;
  userId: string;
  authId: string;
  companyId: string;
  // Una segunda organización con su propia empresa, para el caso de
  // aislamiento de companyId. Sin usuario: no se opera "como" ella.
  otraOrgId: string;
  companyDeOtraOrgId: string;
}

async function montar(): Promise<Escenario> {
  const adminRole = await findRoleByName("ADMIN");
  if (!adminRole) {
    throw new Error("No está sembrado el rol ADMIN. Abortando.");
  }

  const org = await prisma.organization.create({
    data: { name: `M-10 contact ${randomUUID()}`, slug: `m10-contact-${randomUUID()}` },
  });

  const email = `m10-contact-${Date.now()}-${randomUUID().slice(0, 8)}@example.test`;
  const { data, error } = await getSupabaseAdmin().auth.admin.createUser({
    email,
    email_confirm: true,
  });
  if (error || !data.user) {
    throw new Error(`No se pudo crear usuario real de Supabase Auth: ${error?.message}`);
  }
  const user = await prisma.user.create({
    data: {
      id: data.user.id,
      organizationId: org.id,
      roleId: adminRole.id,
      email: `placeholder-${data.user.id}@example.test`,
      fullName: "M-10 contact",
    },
  });

  const company = await prisma.company.create({
    data: { organizationId: org.id, name: `M-10 company ${randomUUID()}` },
  });

  const otraOrg = await prisma.organization.create({
    data: { name: `M-10 otra org ${randomUUID()}`, slug: `m10-otra-org-${randomUUID()}` },
  });
  const companyDeOtraOrg = await prisma.company.create({
    data: { organizationId: otraOrg.id, name: `M-10 company ajena ${randomUUID()}` },
  });

  return {
    orgId: org.id,
    userId: user.id,
    authId: data.user.id,
    companyId: company.id,
    otraOrgId: otraOrg.id,
    companyDeOtraOrgId: companyDeOtraOrg.id,
  };
}

async function desmontar(escenario: Escenario) {
  for (const orgId of [escenario.orgId, escenario.otraOrgId]) {
    await prisma.contact.deleteMany({ where: { organizationId: orgId } });
    await prisma.company.deleteMany({ where: { organizationId: orgId } });
    await prisma.user.deleteMany({ where: { organizationId: orgId } });
    await prisma.organization.delete({ where: { id: orgId } });
  }
  await getSupabaseAdmin().auth.admin.deleteUser(escenario.authId);
}

function assertAppError(err: unknown, statusCode: number) {
  assert.ok(err instanceof AppError, `debe ser AppError, no un error crudo. Fue: ${String(err)}`);
  assert.equal(err.statusCode, statusCode);
  return true;
}

// ---------------------------------------------------------------------------
// email — M-29 del 21/08, la mitad backend
// ---------------------------------------------------------------------------

test("M-10/M-29: updateContact con email: null deja el email NULL en la base, no el valor anterior", async () => {
  const escenario = await montar();
  try {
    const creado = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Ana",
      lastName: "Pérez",
      email: "ana@example.test",
    });
    assert.equal(creado.email, "ana@example.test", "setup");

    const devuelto = await updateContact(escenario.orgId, escenario.userId, creado.id, {
      email: null,
    });
    assert.equal(devuelto.email, null);

    const fila = await prisma.contact.findUnique({ where: { id: creado.id } });
    assert.equal(fila?.email, null, "antes: 200 y el email seguía siendo ana@example.test");
    assert.equal(fila?.firstName, "Ana", "el resto no se tocó");
  } finally {
    await desmontar(escenario);
  }
});

test("M-10: updateContact con un email con valor sigue pasando por normalizeEmail (trim) — sin cambios", async () => {
  const escenario = await montar();
  try {
    const creado = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Ana",
      lastName: "Pérez",
    });

    await updateContact(escenario.orgId, escenario.userId, creado.id, {
      email: "  ana@example.test  ",
    });

    const fila = await prisma.contact.findUnique({ where: { id: creado.id } });
    assert.equal(fila?.email, "ana@example.test");
  } finally {
    await desmontar(escenario);
  }
});

// ---------------------------------------------------------------------------
// phone / jobTitle / source — solo schema, el service ya los pasaba tal cual
// ---------------------------------------------------------------------------

test("M-10: updateContact con phone/jobTitle/source en null los deja NULL en la base", async () => {
  const escenario = await montar();
  try {
    const creado = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Ana",
      lastName: "Pérez",
      phone: "+54 341 555-0000",
      jobTitle: "CTO",
      source: "landing",
    });
    const antes = await prisma.contact.findUnique({ where: { id: creado.id } });
    assert.deepEqual(
      { phone: antes?.phone, jobTitle: antes?.jobTitle, source: antes?.source },
      // F5: el teléfono se guarda normalizado (+ y solo dígitos).
      { phone: "+543415550000", jobTitle: "CTO", source: "landing" },
      "setup: los tres campos tienen valor antes del PATCH",
    );

    const devuelto = await updateContact(escenario.orgId, escenario.userId, creado.id, {
      phone: null,
      jobTitle: null,
      source: null,
    });
    assert.equal(devuelto.phone, null);
    assert.equal(devuelto.jobTitle, null);
    assert.equal(devuelto.source, null);

    const despues = await prisma.contact.findUnique({ where: { id: creado.id } });
    assert.ok(despues);
    assert.equal(despues.phone, null);
    assert.equal(despues.jobTitle, null);
    assert.equal(despues.source, null);
    assert.equal(despues.lastName, "Pérez", "el resto no se tocó");
  } finally {
    await desmontar(escenario);
  }
});

// ---------------------------------------------------------------------------
// companyId — antes no admitía null en ningún lado: un contacto no se podía
// desvincular de su empresa
// ---------------------------------------------------------------------------

test("M-10: updateContact con companyId: null desvincula al contacto (companyId NULL en la base)", async () => {
  const escenario = await montar();
  try {
    const creado = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Ana",
      lastName: "Pérez",
      companyId: escenario.companyId,
    });
    assert.equal(creado.companyId, escenario.companyId, "setup: vinculado a una Company real");

    const devuelto = await updateContact(escenario.orgId, escenario.userId, creado.id, {
      companyId: null,
    });
    assert.equal(devuelto.companyId, null);

    const fila = await prisma.contact.findUnique({ where: { id: creado.id } });
    assert.equal(
      fila?.companyId,
      null,
      "antes: `if (input.companyId)` trataba null como 'no vino'",
    );
  } finally {
    await desmontar(escenario);
  }
});

test("M-10: updateContact con companyId de una Company real de la organización sigue vinculando — sin cambios", async () => {
  const escenario = await montar();
  try {
    const creado = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Ana",
      lastName: "Pérez",
    });
    assert.equal(creado.companyId, null, "setup: sin empresa");

    const devuelto = await updateContact(escenario.orgId, escenario.userId, creado.id, {
      companyId: escenario.companyId,
    });
    assert.equal(devuelto.companyId, escenario.companyId);

    const fila = await prisma.contact.findUnique({ where: { id: creado.id } });
    assert.equal(fila?.companyId, escenario.companyId);
  } finally {
    await desmontar(escenario);
  }
});

test("M-10: updateContact con companyId inexistente o de OTRA organización sigue dando 400 y no toca el vínculo — sin cambios", async () => {
  const escenario = await montar();
  try {
    const creado = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Ana",
      lastName: "Pérez",
      companyId: escenario.companyId,
    });

    await assert.rejects(
      () =>
        updateContact(escenario.orgId, escenario.userId, creado.id, {
          companyId: randomUUID(),
        }),
      (err: unknown) => assertAppError(err, 400),
    );

    await assert.rejects(
      () =>
        updateContact(escenario.orgId, escenario.userId, creado.id, {
          companyId: escenario.companyDeOtraOrgId,
        }),
      (err: unknown) => assertAppError(err, 400),
    );

    const fila = await prisma.contact.findUnique({ where: { id: creado.id } });
    assert.equal(fila?.companyId, escenario.companyId, "el vínculo original sigue intacto");
  } finally {
    await desmontar(escenario);
  }
});

test("M-10: updateContact SIN companyId en el input no toca el vínculo (undefined ≠ null)", async () => {
  const escenario = await montar();
  try {
    const creado = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Ana",
      lastName: "Pérez",
      companyId: escenario.companyId,
    });

    await updateContact(escenario.orgId, escenario.userId, creado.id, { jobTitle: "CEO" });

    const fila = await prisma.contact.findUnique({ where: { id: creado.id } });
    assert.equal(fila?.companyId, escenario.companyId, "no venir no es lo mismo que venir en null");
    assert.equal(fila?.jobTitle, "CEO");
  } finally {
    await desmontar(escenario);
  }
});

// ---------------------------------------------------------------------------
// qualifyLead — paso 3 del módulo de Agentes de IA. Contra Postgres real
// porque lo que importa es lo que QUEDA en la fila: que notes se agregue,
// que aiData se mergee, y que lifecycleStage/customFields no se muevan.
// ---------------------------------------------------------------------------

const HOY = new Date().toISOString().slice(0, 10);

test("qualifyLead: escribe solo los campos que vienen y devuelve el contacto actualizado", async () => {
  const escenario = await montar();
  try {
    const creado = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Ana",
      lastName: "Pérez",
    });

    const calificado = await calificar(escenario.orgId, creado.id, {
      score: 70,
      intent: "comprar un auto usado",
      urgency: "HIGH",
      budgetAmount: 15000,
      budgetCurrency: "USD",
    });

    assert.equal(calificado.leadScore, 70);
    assert.equal(calificado.leadIntent, "comprar un auto usado");
    assert.equal(calificado.leadUrgency, "HIGH");
    assert.equal(Number(calificado.leadBudgetAmount), 15000);
    assert.equal(calificado.leadBudgetCurrency, "USD");
    // Lo que no vino sigue en NULL.
    assert.equal(calificado.leadServiceOfInterest, null);
    assert.equal(calificado.leadLocation, null);
    assert.equal(calificado.leadNotes, null);
    assert.equal(calificado.leadAiData, null);

    // Una segunda calificación pisa lo que trae y conserva lo demás:
    // idempotente, sin distinción create/update.
    const otraVez = await calificar(escenario.orgId, creado.id, {
      score: 85,
      location: "Pocitos",
    });
    assert.equal(otraVez.leadScore, 85);
    assert.equal(otraVez.leadLocation, "Pocitos");
    assert.equal(otraVez.leadIntent, "comprar un auto usado", "no se toca lo que no vino");
  } finally {
    await desmontar(escenario);
  }
});

test("qualifyLead: leadNotes se AGREGA con marcador de fecha — sobre null y sobre notas existentes", async () => {
  const escenario = await montar();
  try {
    const creado = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Ana",
      lastName: "Pérez",
    });

    const primera = await calificar(escenario.orgId, creado.id, {
      notes: "  Prefiere automático  ",
    });
    assert.equal(primera.leadNotes, `[${HOY}] Prefiere automático`);

    const segunda = await calificar(escenario.orgId, creado.id, {
      notes: "Duda entre dos modelos",
    });
    assert.equal(
      segunda.leadNotes,
      `[${HOY}] Prefiere automático\n[${HOY}] Duda entre dos modelos`,
      "la nota anterior se conserva íntegra",
    );

    // Una nota vacía no agrega una línea vacía ni pisa nada.
    const vacia = await calificar(escenario.orgId, creado.id, { notes: "   ", score: 10 });
    assert.equal(vacia.leadNotes, segunda.leadNotes);
    assert.equal(vacia.leadScore, 10);
  } finally {
    await desmontar(escenario);
  }
});

test("qualifyLead: leadAiData se mergea superficialmente — claves nuevas pisan, el resto se conserva", async () => {
  const escenario = await montar();
  try {
    const creado = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Ana",
      lastName: "Pérez",
    });

    const primera = await calificar(escenario.orgId, creado.id, {
      aiData: { color: "rojo", puertas: 4, extras: { techo: true } },
    });
    assert.deepEqual(primera.leadAiData, { color: "rojo", puertas: 4, extras: { techo: true } });

    const segunda = await calificar(escenario.orgId, creado.id, {
      aiData: { color: "negro", extras: { gps: true } },
    });
    // Superficial: `extras` se reemplaza entero (no se mergea adentro), `puertas` sobrevive.
    assert.deepEqual(segunda.leadAiData, { color: "negro", puertas: 4, extras: { gps: true } });

    // Si lo guardado no es un objeto (escrito por otra vía), el nuevo va tal cual.
    await prisma.contact.update({ where: { id: creado.id }, data: { leadAiData: "texto suelto" } });
    const tercera = await calificar(escenario.orgId, creado.id, { aiData: { color: "gris" } });
    assert.deepEqual(tercera.leadAiData, { color: "gris" });
  } finally {
    await desmontar(escenario);
  }
});

test("qualifyLead: NUNCA toca lifecycleStage ni customFields ni el resto de Contact", async () => {
  const escenario = await montar();
  try {
    const creado = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Ana",
      lastName: "Pérez",
      email: "ana@example.test",
      companyId: escenario.companyId,
    });
    await prisma.contact.update({
      where: { id: creado.id },
      data: { lifecycleStage: "CUSTOMER", customFields: { tratamiento: "ortodoncia" } },
    });

    await calificar(escenario.orgId, creado.id, {
      score: 99,
      intent: "x",
      serviceOfInterest: "y",
      urgency: "LOW",
      budgetAmount: 1,
      budgetCurrency: "UYU",
      location: "z",
      notes: "n",
      aiData: { k: "v" },
    });

    const fila = await prisma.contact.findUniqueOrThrow({ where: { id: creado.id } });
    assert.equal(fila.lifecycleStage, "CUSTOMER", "decisión humana, no del agente");
    assert.deepEqual(fila.customFields, { tratamiento: "ortodoncia" });
    assert.equal(fila.email, "ana@example.test");
    assert.equal(fila.companyId, escenario.companyId);
    assert.equal(fila.ownerId, escenario.userId);
    assert.equal(fila.firstName, "Ana");
  } finally {
    await desmontar(escenario);
  }
});

test("qualifyLead: 404 sobre un contacto de OTRA organización, uno inexistente y uno borrado — y nada cambia", async () => {
  const escenario = await montar();
  try {
    const creado = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Ana",
      lastName: "Pérez",
    });

    // Otra organización intenta calificarlo.
    const ajeno = await calificar(escenario.otraOrgId, creado.id, { score: 1 }).catch(
      (err: unknown) => err,
    );
    assertAppError(ajeno, 404);

    const inexistente = await calificar(escenario.orgId, randomUUID(), { score: 1 }).catch(
      (err: unknown) => err,
    );
    assertAppError(inexistente, 404);

    await prisma.contact.update({ where: { id: creado.id }, data: { deletedAt: new Date() } });
    const borrado = await calificar(escenario.orgId, creado.id, { score: 1 }).catch(
      (err: unknown) => err,
    );
    assertAppError(borrado, 404);

    const fila = await prisma.contact.findUniqueOrThrow({ where: { id: creado.id } });
    assert.equal(fila.leadScore, null);
  } finally {
    await desmontar(escenario);
  }
});

// ---------------------------------------------------------------------------
// F5 de docs-privados/prueba-en-vivo-2026-09-29.md (local, no está en GitHub) — teléfono normalizado y único por
// organización. La prueba en vivo creó un número sin "+" con 201 teniendo ya
// el mismo con "+"; desde F5 los dos son el mismo número y el segundo es un
// 409, igual que el email duplicado.
// ---------------------------------------------------------------------------

function assertTelefonoDuplicado(err: unknown) {
  assertAppError(err, 409);
  assert.equal((err as AppError).message, TELEFONO_DUPLICADO);
  return true;
}

test("F5: createContact guarda el teléfono normalizado y rechaza con 409 el mismo número escrito distinto", async () => {
  const escenario = await montar();
  try {
    const primero = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Uno",
      lastName: "Pérez",
      phone: "+598 94 000 111",
    });
    assert.equal(primero.phone, "+59894000111");

    for (const phone of ["59894000111", "+59894000111", "+598-94-000-111"]) {
      await assert.rejects(
        createContact(escenario.orgId, escenario.userId, {
          firstName: "Dos",
          lastName: "P",
          phone,
        }),
        assertTelefonoDuplicado,
      );
    }
    assert.equal(await prisma.contact.count({ where: { organizationId: escenario.orgId } }), 1);

    // Otra organización puede tener el mismo número: la unicidad es por organización.
    const ajeno = await prisma.contact.create({
      data: {
        organizationId: escenario.otraOrgId,
        firstName: "Ajeno",
        lastName: "X",
        phone: "+59899000111",
      },
    });
    const propio = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Tres",
      lastName: "P",
      phone: "59899000111",
    });
    assert.notEqual(propio.id, ajeno.id);
  } finally {
    await desmontar(escenario);
  }
});

test("F5: un duplicado VIEJO guardado con otro formato también frena el alta; uno eliminado no", async () => {
  const escenario = await montar();
  try {
    // Como los que dejó la época anterior a F5: escritos directo, con separadores.
    await prisma.contact.create({
      data: {
        organizationId: escenario.orgId,
        firstName: "Viejo",
        lastName: "X",
        phone: "598 94 000 111",
      },
    });
    await assert.rejects(
      createContact(escenario.orgId, escenario.userId, {
        firstName: "Nuevo",
        lastName: "X",
        phone: "+59894000111",
      }),
      assertTelefonoDuplicado,
    );

    await prisma.contact.create({
      data: {
        organizationId: escenario.orgId,
        firstName: "Borrado",
        lastName: "X",
        phone: "+59899555444",
        deletedAt: new Date(),
      },
    });
    const creado = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Nuevo",
      lastName: "X",
      phone: "+59899555444",
    });
    assert.equal(creado.phone, "+59899555444");
  } finally {
    await desmontar(escenario);
  }
});

test("F5: updateContact normaliza, deja guardar el propio número y da 409 con el de otro contacto sin tocar nada", async () => {
  const escenario = await montar();
  try {
    const ana = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Ana",
      lastName: "P",
      phone: "+59899111222",
    });
    const beto = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Beto",
      lastName: "P",
      phone: "+59899333444",
    });

    // El propio número, escrito distinto: no es un duplicado.
    const mismo = await updateContact(escenario.orgId, escenario.userId, ana.id, {
      phone: "598 99 111 222",
    });
    assert.equal(mismo.phone, "+59899111222");

    await assert.rejects(
      updateContact(escenario.orgId, escenario.userId, beto.id, {
        phone: "59899111222",
        jobTitle: "no se tiene que guardar",
      }),
      assertTelefonoDuplicado,
    );
    const betoDespues = await prisma.contact.findUniqueOrThrow({ where: { id: beto.id } });
    assert.equal(betoDespues.phone, "+59899333444");
    assert.equal(betoDespues.jobTitle, null);
  } finally {
    await desmontar(escenario);
  }
});

// 2026-10-14 (decisión de Rocco): una organización SIN país configurado (así
// quedaban las creadas desde Plataforma) usa Uruguay, y en Uruguay un número
// de 8 dígitos sin "+" es local. Antes, "099 123 456" era un 400.
test("sin país configurado: Uruguay; fijo y celular en formato local se convierten, con + se respeta", async () => {
  const escenario = await montar();
  try {
    const casos: [string, string][] = [
      ["099777777", "+59899777777"],
      ["2400 1234", "+59824001234"],
      ["+54 9 11 4444 5555", "+5491144445555"],
    ];
    for (const [i, [escrito, guardado]] of casos.entries()) {
      const c = await createContact(escenario.orgId, escenario.userId, {
        firstName: `Local ${i}`,
        lastName: "Uy",
        phone: escrito,
      });
      assert.equal(c.phone, guardado, escrito);
    }
    // Lo que no es un teléfono: 400, en español, y no crea nada.
    const antes = await prisma.contact.count({ where: { organizationId: escenario.orgId } });
    await assert.rejects(
      createContact(escenario.orgId, escenario.userId, {
        firstName: "Mal",
        lastName: "Escrito",
        phone: "llamar a la tarde",
      }),
      (err: unknown) =>
        assertAppError(err, 400) && (err as AppError).message === TELEFONO_NO_NORMALIZABLE,
    );
    assert.equal(await prisma.contact.count({ where: { organizationId: escenario.orgId } }), antes);
  } finally {
    await desmontar(escenario);
  }
});

test("los teléfonos ya guardados no cambian: editar otro campo no los reescribe", async () => {
  const escenario = await montar();
  try {
    // Uno normalizado y uno VIEJO (anterior a F5, con separadores): la regla
    // nueva se aplica al escribir el teléfono, no a lo que ya está.
    const [normal, viejo] = await Promise.all(
      ["+59899000111", "099 000 222"].map((phone, i) =>
        prisma.contact.create({
          data: {
            organizationId: escenario.orgId,
            firstName: `Guardado ${i}`,
            lastName: "X",
            phone,
          },
        }),
      ),
    );
    for (const c of [normal, viejo]) {
      const editado = await updateContact(escenario.orgId, escenario.userId, c.id, {
        firstName: "Editado",
      });
      assert.equal(editado.phone, c.phone);
    }
  } finally {
    await desmontar(escenario);
  }
});

test("buscar contactos por teléfono como lo escribe una persona", async () => {
  const escenario = await montar();
  try {
    await createContact(escenario.orgId, escenario.userId, {
      firstName: "Celular",
      lastName: "Uy",
      phone: "+598 99 777 777",
    });
    await createContact(escenario.orgId, escenario.userId, {
      firstName: "Fijo",
      lastName: "Uy",
      phone: "24001234",
    });
    const buscar = async (search: string) =>
      (
        await listContacts(escenario.orgId, {
          page: 1,
          pageSize: 20,
          search,
          sortBy: "createdAt",
          sortOrder: "desc",
        })
      ).data.map((c) => c.firstName);
    assert.deepEqual(await buscar("099 777 777"), ["Celular"]);
    assert.deepEqual(await buscar("+59899777777"), ["Celular"]);
    assert.deepEqual(await buscar("777 777"), ["Celular"]);
    assert.deepEqual(await buscar("2400 1234"), ["Fijo"]);
    // Por nombre, como siempre.
    assert.deepEqual(await buscar("fijo"), ["Fijo"]);
    assert.deepEqual(await buscar("0000"), []);
  } finally {
    await desmontar(escenario);
  }
});

// CB-8 (prueba general, 08/12/2026): la recepción busca por nombre y apellido
// juntos, y el nombre puede estar partido distinto de como se escribe.
test("buscar contactos por nombre y apellido juntos: cada palabra en algún campo", async () => {
  const escenario = await montar();
  try {
    await createContact(escenario.orgId, escenario.userId, {
      firstName: "Cliente",
      lastName: "Prueba 01",
    });
    await createContact(escenario.orgId, escenario.userId, {
      firstName: "Ana María",
      lastName: "Pérez",
      email: "anamaria@example.com",
    });
    const buscar = async (search: string) =>
      (
        await listContacts(escenario.orgId, {
          page: 1,
          pageSize: 20,
          search,
          sortBy: "createdAt",
          sortOrder: "desc",
        })
      ).data
        .map((c) => `${c.firstName} ${c.lastName}`)
        .sort();
    assert.deepEqual(await buscar("Cliente Prueba 01"), ["Cliente Prueba 01"]);
    assert.deepEqual(await buscar("  prueba   cliente "), ["Cliente Prueba 01"]);
    assert.deepEqual(await buscar("Ana Pérez"), ["Ana María Pérez"]);
    assert.deepEqual(await buscar("María anamaria@example.com"), ["Ana María Pérez"]);
    // Todas las palabras tienen que aparecer: una que no está deja afuera.
    assert.deepEqual(await buscar("Cliente Pérez"), []);
    // Una sola palabra, como antes.
    assert.deepEqual(await buscar("prueba"), ["Cliente Prueba 01"]);
  } finally {
    await desmontar(escenario);
  }
});
// F5-b (pendientes post F1–F5): con país por defecto, el local se completa y
// el 409 compara la forma ya normalizada.
test("F5-b: con país por defecto 598, 099 123 456 se guarda +59899123456 y choca con el mismo número escrito en internacional", async () => {
  const escenario = await montar();
  try {
    await prisma.organization.update({
      where: { id: escenario.orgId },
      data: { defaultPhoneCountryCode: "598" },
    });
    const local = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Local",
      lastName: "Uy",
      phone: "099 123 456",
    });
    assert.equal(local.phone, "+59899123456");

    await assert.rejects(
      createContact(escenario.orgId, escenario.userId, {
        firstName: "Otro",
        lastName: "Uy",
        phone: "+598 99 123 456",
      }),
      assertTelefonoDuplicado,
    );

    // Y al revés, por el PATCH: un contacto sin teléfono no puede tomar el
    // mismo número escrito en local.
    const sinTelefono = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Sin",
      lastName: "Tel",
    });
    await assert.rejects(
      updateContact(escenario.orgId, escenario.userId, sinTelefono.id, { phone: "(099) 123-456" }),
      assertTelefonoDuplicado,
    );
    const nuevo = await updateContact(escenario.orgId, escenario.userId, sinTelefono.id, {
      phone: "098 765 432",
    });
    assert.equal(nuevo.phone, "+59898765432");
  } finally {
    await desmontar(escenario);
  }
});

// La carrera de dos altas simultáneas con el mismo número: A toma el lock de la
// organización y crea el contacto sin commitear; B (la llamada real) tiene que
// quedar bloqueada en ese lock y, cuando A commitea, ver el contacto y
// responder 409. Sin el lock, B no se bloquearía y crearía el segundo.
test("F5: dos altas simultáneas con el mismo teléfono — la segunda espera el lock de la organización y recibe 409", async () => {
  const escenario = await montar();
  try {
    const a = await sostenerTransaccion(async (tx) => {
      await lockOrganizationForUpdate(escenario.orgId, tx);
      await tx.contact.create({
        data: {
          organizationId: escenario.orgId,
          firstName: "A",
          lastName: "X",
          phone: "+59899777888",
        },
      });
    });

    const b = createContact(escenario.orgId, escenario.userId, {
      firstName: "B",
      lastName: "X",
      phone: "59899777888",
    });
    b.catch(() => undefined);
    await esperarBloqueadoPor(a, b, "F5 alta simultánea");

    a.liberar();
    await a.terminada;

    await assert.rejects(b, assertTelefonoDuplicado);
    assert.equal(await prisma.contact.count({ where: { organizationId: escenario.orgId } }), 1);
  } finally {
    await desmontar(escenario);
  }
});

// ISSUE-010 de la QA de la primera clínica (2026-11-21): la clienta dijo "Me
// llamo Pablo Gómez" y el contacto siguió con el nombre del perfil de WhatsApp.
test("ISSUE-010: en una clínica, el nombre que puso WhatsApp se reemplaza una vez; en una automotora o editado por una persona, no", async () => {
  const escenario = await montar();
  try {
    const delPerfil = await resolveWhatsappContact(escenario.orgId, "59899000101", "Cliente QA");
    const fila = await prisma.contact.findUniqueOrThrow({ where: { id: delPerfil } });
    assert.equal(fila.nameSetByChannel, true, "el alta desde WhatsApp marca el nombre");

    // Automotora: como siempre, el perfil completo no se pisa.
    const enAutomotora = await qualifyLead(escenario.orgId, delPerfil, {
      firstName: "Pablo",
      lastName: "Gómez",
    });
    assert.deepEqual(enAutomotora.identidadIgnorada, ["firstName", "lastName"]);
    assert.equal(enAutomotora.contacto.firstName, "Cliente");

    // Clínica: se reemplaza entero, y la marca se apaga.
    await prisma.organization.update({
      where: { id: escenario.orgId },
      data: { industry: "CLINICA" },
    });
    const enClinica = await qualifyLead(escenario.orgId, delPerfil, {
      firstName: "Pablo",
      lastName: "Gómez",
    });
    assert.deepEqual(enClinica.identidadIgnorada, []);
    assert.equal(`${enClinica.contacto.firstName} ${enClinica.contacto.lastName}`, "Pablo Gómez");
    assert.equal(enClinica.contacto.nameSetByChannel, false);

    // Una sola vez: después, el chat ya no lo cambia.
    const otraVez = await qualifyLead(escenario.orgId, delPerfil, {
      firstName: "Pedro",
      lastName: "Ruiz",
    });
    assert.deepEqual(otraVez.identidadIgnorada, ["firstName", "lastName"]);
    assert.equal(otraVez.contacto.firstName, "Pablo");

    // Si una persona editó el nombre en el panel, tampoco.
    const editado = await resolveWhatsappContact(escenario.orgId, "59899000102", "Flor Perfil");
    await updateContact(escenario.orgId, escenario.userId, editado, { firstName: "Florencia" });
    assert.equal(
      (await prisma.contact.findUniqueOrThrow({ where: { id: editado } })).nameSetByChannel,
      false,
    );
    const trasEditar = await qualifyLead(escenario.orgId, editado, {
      firstName: "Flor",
      lastName: "Otra",
    });
    assert.deepEqual(trasEditar.identidadIgnorada, ["firstName", "lastName"]);

    // Un contacto cargado en el panel nace sin la marca.
    const delPanel = await createContact(escenario.orgId, escenario.userId, {
      firstName: "Ana",
      lastName: "Pérez",
    });
    assert.equal(delPanel.nameSetByChannel, false);
  } finally {
    await desmontar(escenario);
  }
});
