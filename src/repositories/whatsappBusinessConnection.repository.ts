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
  id: true,
  wabaId: true,
  kind: true,
  status: true,
  // Solo con app propia: si Meta ya verificó su webhook, y desde cuándo
  // rechaza su token (null = anda).
  webhookVerifiedAt: true,
  tokenRejectedAt: true,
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
): Promise<{ accessToken: string; metaAppId: string; tokenRejectedAt: Date | null } | null> {
  const fila = await db.whatsappBusinessConnection.findFirst({
    where: {
      organizationId,
      kind: WhatsappConnectionKind.OWN_APP,
      status: ConnectionStatus.ACTIVE,
    },
    select: { accessToken: true, metaAppId: true, tokenRejectedAt: true },
  });
  // El CHECK de la migración garantiza las dos en una OWN_APP vigente.
  if (!fila?.accessToken || !fila.metaAppId) return null;
  return {
    accessToken: fila.accessToken,
    metaAppId: fila.metaAppId,
    tokenRejectedAt: fila.tokenRejectedAt,
  };
}

/** Lo que el webhook de UNA conexión de app propia necesita (el App Secret
 *  CIFRADO y el hash del verify token), o null si no existe, no es de app
 *  propia o está revocada. Lo descifra whatsappConexion.service.ts. */
export async function findConexionDelWebhookCifrada(connectionId: string, db: Db = prisma) {
  const fila = await db.whatsappBusinessConnection.findFirst({
    where: {
      id: connectionId,
      kind: WhatsappConnectionKind.OWN_APP,
      status: ConnectionStatus.ACTIVE,
    },
    select: {
      id: true,
      organizationId: true,
      wabaId: true,
      appSecret: true,
      webhookVerifyTokenHash: true,
      webhookVerifiedAt: true,
    },
  });
  if (!fila?.appSecret || !fila.webhookVerifyTokenHash) return null;
  return {
    id: fila.id,
    organizationId: fila.organizationId,
    wabaId: fila.wabaId,
    appSecret: fila.appSecret,
    webhookVerifyTokenHash: fila.webhookVerifyTokenHash,
    webhookVerifiedAt: fila.webhookVerifiedAt,
  };
}

/** Meta verificó el webhook de la conexión (el handshake GET pasó). */
export function marcarWebhookVerificado(connectionId: string, cuando: Date, db: Db = prisma) {
  return db.whatsappBusinessConnection.updateMany({
    where: {
      id: connectionId,
      kind: WhatsappConnectionKind.OWN_APP,
      status: ConnectionStatus.ACTIVE,
    },
    data: { webhookVerifiedAt: cuando },
  });
}

/** Desde cuándo Meta rechaza el token de la app propia (null = anda). */
export function marcarTokenPropioRechazado(
  organizationId: string,
  desde: Date | null,
  db: Db = prisma,
) {
  return db.whatsappBusinessConnection.updateMany({
    where: {
      organizationId,
      kind: WhatsappConnectionKind.OWN_APP,
      status: ConnectionStatus.ACTIVE,
    },
    data: { tokenRejectedAt: desde },
  });
}

export interface CredencialesCifradasDeAppPropia {
  metaAppId: string;
  // Cifrados con getCifrador() (whatsappConexion.service.ts).
  accessToken: string;
  appSecret: string;
  webhookVerifyTokenHash: string;
}

/** Alta o reconexión con APP PROPIA: la fila queda ACTIVE y OWN_APP con las
 *  credenciales (ya cifradas), el webhook sin verificar y el token sin
 *  rechazos. Reemplaza una conexión de socio o una revocada. */
export function guardarConexionDeAppPropia(
  organizationId: string,
  wabaId: string,
  credenciales: CredencialesCifradasDeAppPropia,
  db: Db = prisma,
) {
  const datos = {
    wabaId,
    kind: WhatsappConnectionKind.OWN_APP,
    status: ConnectionStatus.ACTIVE,
    ...credenciales,
    webhookVerifiedAt: null,
    tokenRejectedAt: null,
  };
  return db.whatsappBusinessConnection.upsert({
    where: { organizationId },
    create: { organizationId, ...datos },
    update: datos,
    select: SIN_SECRETOS,
  });
}

/** Cambia el token (y, si viene, el App Secret) de la app propia vigente, y
 *  borra el rechazo. El webhook (URL y verify token) no cambia. */
export function actualizarCredencialesDeAppPropia(
  organizationId: string,
  credenciales: { accessToken: string; appSecret?: string },
  db: Db = prisma,
) {
  return db.whatsappBusinessConnection.updateMany({
    where: {
      organizationId,
      kind: WhatsappConnectionKind.OWN_APP,
      status: ConnectionStatus.ACTIVE,
    },
    data: { ...credenciales, tokenRejectedAt: null },
  });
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
 *  Si era de app propia, sus credenciales se borran en el mismo UPDATE (una
 *  conexión de socio no tiene credenciales: CHECK de la migración). */
export function guardarConexionDeWhatsapp(organizationId: string, wabaId: string, db: Db = prisma) {
  return db.whatsappBusinessConnection.upsert({
    where: { organizationId },
    create: { organizationId, wabaId, kind: WhatsappConnectionKind.PARTNER },
    update: {
      wabaId,
      kind: WhatsappConnectionKind.PARTNER,
      status: ConnectionStatus.ACTIVE,
      metaAppId: null,
      accessToken: null,
      appSecret: null,
      webhookVerifyTokenHash: null,
      webhookVerifiedAt: null,
      tokenRejectedAt: null,
    },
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
