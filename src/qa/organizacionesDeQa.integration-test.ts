import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { prisma } from "../lib/prisma";
import {
  crearOrgDePrueba,
  crearPedir,
  levantarApp,
  type OrgDePrueba,
} from "../routes/gateDeModulos.test-helper";
import { registroDeAcciones } from "../services/automationActions";
import { ACCIONES_INCORPORADAS } from "../services/automationRegistrations";
import { gastoPorOrganizacion } from "../services/llmUsage.service";
import { ejecutarPurga } from "../services/testOrganizationsPurge.service";
import { emailDeQa } from "./config";

// ---------------------------------------------------------------------------
// Las organizaciones de QA del monitoreo sintético (docs/monitoreo-sintetico.md
// §4.1, P7), contra la app real, Postgres y GoTrue locales. Qué se afirma:
//   - solo un platform admin crea una, y el body solo elige el sufijo;
//   - Taller QA y Clínica QA nacen demo y con is_qa, con los datos de ejemplo
//     de las demos y sin ningún mail (usuarios @example.com sin invitación);
//   - LA BASE garantiza la marca (migración 20261202120000), también ante un
//     UPDATE a mano: is_qa no cambia después del INSERT (trigger), una de QA
//     no sale del modo demo y nada nace de QA sin ser demo (CHECK);
//   - el gasto de la plataforma no las cuenta.
//
// LIMPIEZA. Como las demos: el slug de QA (`taller-qa-…`, `clinica-qa-…`) no
// está en PATRONES_DE_SLUG_DE_PRUEBA. El after() las renombra a `qa-orgs-…`
// (registrado para este archivo) y corre la purga acotada a este archivo.
// ---------------------------------------------------------------------------

let baseUrl: string;
let cerrar: () => Promise<void>;
const pedir = crearPedir(() => baseUrl);
const rutaDelTaller = "/api/admin/organizations/taller-qa";
const rutaDeLaClinica = "/api/admin/organizations/clinica-qa";

let plataforma: OrgDePrueba;
let comun: OrgDePrueba;
const orgsDeTest: string[] = [];
const orgsDeQa: string[] = [];

function sufijoUnico(): string {
  return `t${Date.now()}${randomUUID().slice(0, 8)}`;
}

before(async () => {
  ({ baseUrl, cerrar } = await levantarApp());
  // server.ts registra las acciones del motor al arrancar; la app de test no.
  for (const accion of ACCIONES_INCORPORADAS) registroDeAcciones.registrar(accion);
  plataforma = await crearOrgDePrueba("qa-orgs", "COMPLETA", "AUTOMOTORA", 1);
  comun = await crearOrgDePrueba("qa-orgs", "COMPLETA", "AUTOMOTORA", 1);
  orgsDeTest.push(plataforma.id, comun.id);
  await prisma.platformAdmin.create({ data: { userId: plataforma.authIds[0] } });
});

after(async () => {
  if (cerrar) await cerrar();
  if (plataforma) {
    await prisma.platformAdmin.deleteMany({ where: { userId: plataforma.authIds[0] } });
  }
  for (const id of orgsDeQa) {
    await prisma.organization.update({
      where: { id },
      data: { slug: `qa-orgs-limpieza-${Date.now()}-${randomUUID().slice(0, 8)}` },
    });
    orgsDeTest.push(id);
  }
  const { resultados } = await ejecutarPurga(prisma, {
    protegidas: [],
    alcance: { organizaciones: orgsDeTest, identidades: [] },
  });
  const fallidas = resultados.filter((r) => !r.ok);
  assert.deepEqual(fallidas, [], "la limpieza de las organizaciones de test falló");
});

async function rechaza(sql: string, ...params: unknown[]): Promise<string> {
  try {
    await prisma.$executeRawUnsafe(sql, ...params);
  } catch (err) {
    return (err as Error).message;
  }
  assert.fail(`esperaba que la base rechazara: ${sql}`);
}

test("sin sesión 401, un ADMIN que no es platform admin 403, y el body solo elige el sufijo", async () => {
  const sufijo = sufijoUnico();
  for (const ruta of [rutaDelTaller, rutaDeLaClinica]) {
    assert.equal((await pedir(comun, "POST", ruta, { sufijo }, null)).status, 401);
    assert.equal((await pedir(comun, "POST", ruta, { sufijo })).status, 403);
    for (const extra of [{ adminEmail: "alguien@example.test" }, { industry: "CLINICA" }]) {
      assert.equal(
        (await pedir(plataforma, "POST", ruta, { sufijo, ...extra })).status,
        400,
        `${ruta} no acepta ${Object.keys(extra)[0]}`,
      );
    }
  }
  assert.equal(
    await prisma.organization.findFirst({ where: { slug: { endsWith: sufijo.toLowerCase() } } }),
    null,
  );
});

test("Taller QA: 201, demo y de QA, módulo Servicios, tres usuarios sin mail y los datos de ejemplo", async () => {
  const sufijo = sufijoUnico();
  const res = await pedir(plataforma, "POST", rutaDelTaller, { sufijo });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const creada = res.json as {
    organization: { id: string; slug: string };
    usuarios: Record<string, { email: string; invitacionEnviada: boolean }>;
    datosDeEjemplo: Record<string, number>;
  };
  orgsDeQa.push(creada.organization.id);

  const slug = `taller-qa-${sufijo.toLowerCase()}`;
  assert.equal(creada.organization.slug, slug);
  const org = await prisma.organization.findUniqueOrThrow({
    where: { id: creada.organization.id },
    include: { organizationModules: { where: { disabledAt: null } } },
  });
  assert.equal(org.isQa, true);
  assert.equal(org.isDemo, true);
  assert.equal(org.industry, "AUTOMOTORA");
  assert.ok(org.organizationModules.some((m) => m.module === "servicios"));

  for (const clave of ["admin", "vendedor", "taller"]) {
    assert.equal(creada.usuarios[clave].email, emailDeQa(clave, slug));
    assert.equal(creada.usuarios[clave].invitacionEnviada, false, `${clave}: sin mail`);
  }
  assert.equal(await prisma.user.count({ where: { organizationId: org.id } }), 3);
  assert.ok(
    Object.values(creada.datosDeEjemplo).some((n) => n > 0),
    "cargó los datos de ejemplo",
  );
});

test("Clínica QA: 201, CLINICA, demo y de QA, sin mail", async () => {
  const sufijo = sufijoUnico();
  const res = await pedir(plataforma, "POST", rutaDeLaClinica, { sufijo });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const creada = res.json as {
    organization: { id: string; slug: string };
    admin: { email: string };
  };
  orgsDeQa.push(creada.organization.id);

  const slug = `clinica-qa-${sufijo.toLowerCase()}`;
  assert.equal(creada.organization.slug, slug);
  assert.equal(creada.admin.email, emailDeQa("admin", slug));
  const org = await prisma.organization.findUniqueOrThrow({
    where: { id: creada.organization.id },
  });
  assert.equal(org.isQa, true);
  assert.equal(org.isDemo, true);
  assert.equal(org.industry, "CLINICA");
});

test("la base guarda la marca: is_qa no cambia después del INSERT, y una de QA es siempre demo", async () => {
  assert.ok(orgsDeQa.length > 0, "corre después de crear una organización de QA");
  const deQa = orgsDeQa[0];

  // Una de QA no deja de serlo, ni sale del modo demo, con un UPDATE a mano.
  assert.match(
    await rechaza(`update organizations set is_qa = false where id = $1::uuid`, deQa),
    /is_qa no se puede cambiar/,
  );
  assert.match(
    await rechaza(`update organizations set is_demo = false where id = $1::uuid`, deQa),
    /organizations_qa_es_demo_check/,
  );
  // Una organización de cliente no puede volverse de QA, ni siendo demo.
  assert.match(
    await rechaza(`update organizations set is_qa = true where id = $1::uuid`, comun.id),
    /is_qa no se puede cambiar/,
  );
  await prisma.organization.update({ where: { id: comun.id }, data: { isDemo: true } });
  assert.match(
    await rechaza(`update organizations set is_qa = true where id = $1::uuid`, comun.id),
    /is_qa no se puede cambiar/,
  );
  await prisma.organization.update({ where: { id: comun.id }, data: { isDemo: false } });
  // Y nada nace de QA sin ser demo.
  assert.match(
    await rechaza(
      `insert into organizations (id, name, slug, is_qa, is_demo, updated_at)
       values (gen_random_uuid(), 'QA sin demo', $1, true, false, now())`,
      `qa-orgs-sin-demo-${Date.now()}-${randomUUID().slice(0, 8)}`,
    ),
    /organizations_qa_es_demo_check/,
  );

  // Cambiar cualquier otra cosa de la organización de QA sigue andando.
  await prisma.organization.update({ where: { id: deQa }, data: { name: "Taller QA renombrado" } });
  const despues = await prisma.organization.findUniqueOrThrow({ where: { id: deQa } });
  assert.equal(despues.isQa, true);
  assert.equal(despues.isDemo, true);
});

test("el gasto de toda la plataforma no cuenta las organizaciones de QA", async () => {
  assert.ok(orgsDeQa.length > 0);
  const ids = new Set((await gastoPorOrganizacion()).map((g) => g.organizationId));
  for (const id of orgsDeQa) assert.equal(ids.has(id), false, "una de QA no aparece");
  assert.equal(ids.has(comun.id), true, "una común sí");
});
