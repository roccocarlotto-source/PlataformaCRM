import { ConnectionStatus, WhatsappConnectionKind } from "@prisma/client";
import { prisma, type Db } from "../lib/prisma";

// ---------------------------------------------------------------------------
// El WABA propio de una organización (migraciones 20261115120000 y
// 20261207120000, docs/whatsapp-alta-clinica.md). Una fila por organización;
// organizationId en cada WHERE, como el resto de los repositorios.
//
// LOS SECRETOS NO SALEN DE ACÁ SALVO POR findCredencialesPropiasCifradas. Cada select
// de este archivo nombra sus columnas: ninguno trae access_token, app_secret
// ni webhook_verify_token_hash, así que lo que devuelven se puede mandar a la
// pantalla del platform admin sin filtrar nada.
// ---------------------------------------------------------------------------

const SIN_SECRETOS = {
  wabaId: true,
  status: true,
  createdAt: true,
  updatedAt: true,
} as const;

/** El WABA propio ACTIVE de la organización, o null (usa el global). */
export async function findWabaPropio(
  organizationId: string,
  db: Db = prisma,
): Promise<string | null> {
  const fila = await db.whatsappBusinessConnection.findFirst({
    where: { organizationId, status: ConnectionStatus.ACTIVE },
    select: { wabaId: true },
  });
  return fila?.wabaId ?? null;
}

/** Las credenciales de la app propia ACTIVE de la organización (el token
 *  CIFRADO y el id de su app), o null (sin conexión, de socio o revocada: se
 *  usan las globales). Las descifra whatsappConexion.service.ts; nadie más
 *  las lee. */
export async function findCredencialesPropiasCifradas(
  organizationId: string,
  db: Db = prisma,
): Promise<{ accessToken: string; metaAppId: string } | null> {
  const fila = await db.whatsappBusinessConnection.findFirst({
    where: {
      organizationId,
      kind: WhatsappConnectionKind.OWN_APP,
      status: ConnectionStatus.ACTIVE,
    },
    select: { accessToken: true, metaAppId: true },
  });
  // El CHECK de la migración garantiza las dos en una OWN_APP vigente.
  if (!fila?.accessToken || !fila.metaAppId) return null;
  return { accessToken: fila.accessToken, metaAppId: fila.metaAppId };
}

export function findConexionDeWhatsapp(organizationId: string, db: Db = prisma) {
  return db.whatsappBusinessConnection.findFirst({
    where: { organizationId },
    select: SIN_SECRETOS,
  });
}

/** La organización que tiene ese WABA, de cualquier estado (el UNIQUE es
 *  global: un WABA es de una sola organización). */
export function findOrganizacionDelWaba(wabaId: string, db: Db = prisma) {
  return db.whatsappBusinessConnection.findFirst({
    where: { wabaId },
    select: { organizationId: true },
  });
}

/** Alta o reconexión como SOCIO: deja la fila ACTIVE y PARTNER con ese WABA.
 *  Una fila que fue de app propia ya está revocada y sin credenciales (el
 *  CHECK de la migración lo exige), así que puede pasar a PARTNER. */
export function guardarConexionDeWhatsapp(organizationId: string, wabaId: string, db: Db = prisma) {
  return db.whatsappBusinessConnection.upsert({
    where: { organizationId },
    create: { organizationId, wabaId, kind: WhatsappConnectionKind.PARTNER },
    update: { wabaId, kind: WhatsappConnectionKind.PARTNER, status: ConnectionStatus.ACTIVE },
    select: SIN_SECRETOS,
  });
}

/** Baja: la fila queda REVOKED y SIN credenciales (decisión de Rocco del
 *  2026-12-05; un CHECK lo exige). La organización vuelve al WABA y al token
 *  globales. */
export function revocarConexionDeWhatsapp(organizationId: string, db: Db = prisma) {
  return db.whatsappBusinessConnection.updateMany({
    where: { organizationId },
    data: {
      status: ConnectionStatus.REVOKED,
      metaAppId: null,
      accessToken: null,
      appSecret: null,
      webhookVerifyTokenHash: null,
      webhookVerifiedAt: null,
      tokenRejectedAt: null,
    },
  });
}
