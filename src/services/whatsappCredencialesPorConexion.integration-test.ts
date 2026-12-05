import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { prisma } from "../lib/prisma";
import {
  findConexionDeWhatsapp,
  guardarConexionDeWhatsapp,
  revocarConexionDeWhatsapp,
} from "../repositories/whatsappBusinessConnection.repository";
import {
  APP_ID_DE_PRUEBA,
  APP_SECRET_DE_PRUEBA,
  conectarAppPropiaDePrueba,
  desconectarAppPropiaDePrueba,
  wabaDePrueba,
} from "./whatsappAppPropia.test-helper";
import {
  conexionDeWhatsapp,
  credencialesPropiasDeWhatsappReal,
  depsDeConexionReales,
} from "./whatsappConexion.service";

// ---------------------------------------------------------------------------
// Credenciales de WhatsApp por conexión (migración 20261207120000,
// docs/whatsapp-alta-clinica.md): lo que garantiza la base y lo que lee el
// único punto que las descifra.
//
//   - los tres CHECK: socio sin credenciales, app propia con las cuatro,
//     revocada sin ninguna;
//   - la tabla en deny-all (RLS sin políticas), porque guarda secretos;
//   - el token y el App Secret se guardan cifrados, nunca en claro;
//   - credencialesPropiasDeWhatsappReal: solo una OWN_APP ACTIVE devuelve
//     algo; sin fila, de socio o revocada, null (las globales);
//   - lo que devuelven los selects del repositorio no trae ningún secreto.
// ---------------------------------------------------------------------------

const TOKEN = "token-propio-de-prueba-no-real";

let conAppPropia: string;
let deSocio: string;
let sinConexion: string;

async function crearOrganizacion(nombre: string): Promise<string> {
  const org = await prisma.organization.create({
    data: {
      name: `WhatsApp credenciales ${nombre} ${randomUUID()}`,
      slug: `whatsapp-cred-${nombre}-${Date.now()}-${randomUUID().slice(0, 8)}`,
      industry: "CLINICA",
    },
  });
  return org.id;
}

before(async () => {
  conAppPropia = await crearOrganizacion("propia");
  deSocio = await crearOrganizacion("socio");
  sinConexion = await crearOrganizacion("sin");
  await conectarAppPropiaDePrueba(conAppPropia, TOKEN);
  await guardarConexionDeWhatsapp(deSocio, wabaDePrueba());
});

after(async () => {
  for (const id of [conAppPropia, deSocio, sinConexion]) {
    if (!id) continue;
    await desconectarAppPropiaDePrueba(id);
    await prisma.organization.delete({ where: { id } });
  }
});

test("el token y el App Secret quedan cifrados en la base, nunca en claro", async () => {
  const [fila] = await prisma.$queryRaw<
    { access_token: string; app_secret: string; meta_app_id: string }[]
  >`select access_token, app_secret, meta_app_id from whatsapp_business_connections
    where organization_id = ${conAppPropia}::uuid`;
  assert.ok(fila);
  assert.ok(!fila.access_token.includes(TOKEN));
  assert.ok(!fila.app_secret.includes(APP_SECRET_DE_PRUEBA));
  assert.match(fila.access_token, /^v1\./, "el formato del cifrador");
  assert.equal(fila.meta_app_id, APP_ID_DE_PRUEBA, "el id de la app no es secreto");
});

test("las credenciales propias: solo una app propia ACTIVE; socio, sin conexión y revocada dan null", async () => {
  assert.deepEqual(await credencialesPropiasDeWhatsappReal(conAppPropia), {
    accessToken: TOKEN,
    appId: APP_ID_DE_PRUEBA,
  });
  assert.equal(await credencialesPropiasDeWhatsappReal(deSocio), null);
  assert.equal(await credencialesPropiasDeWhatsappReal(sinConexion), null);
});

test("conexionDeWhatsapp: la app propia usa su WABA y su token; el socio, su WABA con el token global", async () => {
  const deps = { ...depsDeConexionReales, accessToken: () => "token-global-de-prueba" };
  const propia = await conexionDeWhatsapp(conAppPropia, deps);
  assert.equal(propia.accessToken, TOKEN);
  assert.equal(propia.propio, true);
  const socio = await conexionDeWhatsapp(deSocio, deps);
  assert.equal(socio.accessToken, "token-global-de-prueba");
  assert.equal(socio.propio, true);
});

test("los selects del repositorio no traen ningún secreto", async () => {
  const conexion = await findConexionDeWhatsapp(conAppPropia);
  assert.ok(conexion);
  const json = JSON.stringify(conexion);
  for (const prohibido of ["accessToken", "appSecret", "webhookVerifyTokenHash", "v1."]) {
    assert.ok(!json.includes(prohibido), `findConexionDeWhatsapp trae ${prohibido}`);
  }
  assert.deepEqual(Object.keys(conexion).sort(), [
    "createdAt",
    "id",
    "kind",
    "status",
    "tokenRejectedAt",
    "updatedAt",
    "wabaId",
    "webhookVerifiedAt",
  ]);
});

test("CHECK: una conexión de socio no puede tener credenciales", async () => {
  await assert.rejects(
    prisma.whatsappBusinessConnection.update({
      where: { organizationId: deSocio },
      data: { accessToken: "x" },
    }),
    /partner_sin_credenciales_check/,
  );
});

test("CHECK: una app propia vigente tiene las cuatro credenciales", async () => {
  for (const falta of ["metaAppId", "accessToken", "appSecret", "webhookVerifyTokenHash"]) {
    await assert.rejects(
      prisma.whatsappBusinessConnection.update({
        where: { organizationId: conAppPropia },
        data: { [falta]: null },
      }),
      /own_app_con_credenciales_check/,
      falta,
    );
  }
});

test("CHECK: una conexión revocada no puede guardar credenciales", async () => {
  await assert.rejects(
    prisma.whatsappBusinessConnection.update({
      where: { organizationId: conAppPropia },
      data: { status: "REVOKED" },
    }),
    /revocada_sin_credenciales_check/,
  );
});

test("revocar borra las credenciales y la organización vuelve a las globales", async () => {
  const org = await crearOrganizacion("revocar");
  try {
    await conectarAppPropiaDePrueba(org, TOKEN);
    assert.ok(await credencialesPropiasDeWhatsappReal(org));
    await revocarConexionDeWhatsapp(org);
    const fila = await prisma.whatsappBusinessConnection.findUniqueOrThrow({
      where: { organizationId: org },
    });
    assert.equal(fila.status, "REVOKED");
    assert.equal(fila.kind, "OWN_APP");
    for (const campo of [
      fila.metaAppId,
      fila.accessToken,
      fila.appSecret,
      fila.webhookVerifyTokenHash,
      fila.webhookVerifiedAt,
      fila.tokenRejectedAt,
    ]) {
      assert.equal(campo, null);
    }
    assert.equal(await credencialesPropiasDeWhatsappReal(org), null);
    // Volver a conectarse como socio la deja PARTNER, sin credenciales.
    await guardarConexionDeWhatsapp(org, wabaDePrueba());
    const socio = await prisma.whatsappBusinessConnection.findUniqueOrThrow({
      where: { organizationId: org },
    });
    assert.equal(socio.kind, "PARTNER");
    assert.equal(socio.status, "ACTIVE");
  } finally {
    await desconectarAppPropiaDePrueba(org);
    await prisma.organization.delete({ where: { id: org } });
  }
});

test("RLS: la tabla queda en deny-all (habilitada y sin políticas), porque guarda secretos", async () => {
  const [rls] = await prisma.$queryRaw<{ relrowsecurity: boolean }[]>`
    select c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'whatsapp_business_connections'`;
  assert.equal(rls?.relrowsecurity, true);
  const [politicas] = await prisma.$queryRaw<{ n: bigint }[]>`
    select count(*) as n from pg_policies
    where schemaname = 'public' and tablename = 'whatsapp_business_connections'`;
  assert.equal(Number(politicas?.n), 0);
});
