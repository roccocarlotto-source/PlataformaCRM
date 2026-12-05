import { env } from "../config/env";
import { logger } from "../lib/logger";
import { createHash } from "node:crypto";
import {
  findConexionDelWebhookCifrada,
  findCredencialesPropiasCifradas,
  findWabaPropio,
  marcarWebhookVerificado,
  type CredencialesCifradasDeAppPropia,
} from "../repositories/whatsappBusinessConnection.repository";
import { registrarTokenPropio } from "./estadoDeLasAppsPropias";
import { AppError } from "../utils/AppError";
import { getCifrador } from "../utils/encryption";

// ---------------------------------------------------------------------------
// LA conexión de WhatsApp de una organización: el ÚNICO punto que decide en
// qué WABA se crean, consultan y borran sus plantillas, y con qué token se le
// habla a Meta en su nombre (docs/whatsapp-alta-clinica.md).
//
// WABA:
//   - Con un WABA propio ACTIVE (whatsapp_business_connections, de socio o de
//     app propia): ese WABA.
//   - Sin fila: el WABA global de la plataforma (WHATSAPP_BUSINESS_ACCOUNT_ID),
//     como hasta ahora. Una automotora (AutoMax incluida) no tiene fila.
//
// Token (migración 20261207120000):
//   - Con una conexión de APP PROPIA (OWN_APP) ACTIVE: el token de su usuario
//     del sistema, guardado cifrado en la fila y descifrado acá.
//   - En cualquier otro caso (sin fila, de socio, revocada): el de la
//     plataforma (WHATSAPP_ACCESS_TOKEN). Un socio nos agregó a su WABA y
//     nuestro usuario del sistema lo opera.
//
// Cada camino de envío trae su token global como siempre y le suma
// `credencialesPropias`: si la organización tiene uno, sale con ese. Sin conexión de
// app propia, el envío queda EXACTAMENTE como antes (whatsappConexion.test.ts).
// Los envíos salen del número de la sede (Agent.whatsappPhoneNumberId), y una
// plantilla se manda por su nombre desde cualquier número de su WABA.
//
// EL TOKEN DESCIFRADO NO SE LOGUEA NI SE DEVUELVE: solo viaja al header
// Authorization del pedido a Meta (whatsappGraph.service.ts).
// ---------------------------------------------------------------------------

/** Las credenciales de la app propia ACTIVE de la organización: el token en
 *  claro y el id de su app de Meta. */
export interface CredencialesPropias {
  accessToken: string;
  appId: string;
}

/** Las de la organización, o null (sin app propia: las globales). */
export type CredencialesPropiasDeWhatsapp = (
  organizationId: string,
) => Promise<CredencialesPropias | null>;

export const credencialesPropiasDeWhatsappReal: CredencialesPropiasDeWhatsapp = async (
  organizationId,
) => {
  const fila = await findCredencialesPropiasCifradas(organizationId);
  if (fila === null) return null;
  const accessToken = getCifrador().decrypt(fila.accessToken);
  // Para el aviso de token rechazado por conexión (estadoDeLasAppsPropias.ts).
  registrarTokenPropio(accessToken, organizationId, fila.tokenRejectedAt);
  return { accessToken, appId: fila.metaAppId };
};

/** El hash con el que se guarda el verify token del webhook de una conexión
 *  (el token en claro se muestra una sola vez, en el alta). */
export function hashDelVerifyToken(verifyToken: string): string {
  return createHash("sha256").update(verifyToken).digest("hex");
}

/** Las credenciales de la app propia, listas para guardar: el token y el App
 *  Secret cifrados, el verify token hasheado. */
export function cifrarCredencialesDeAppPropia(input: {
  metaAppId: string;
  accessToken: string;
  appSecret: string;
  verifyToken: string;
}): CredencialesCifradasDeAppPropia {
  const cifrador = getCifrador();
  return {
    metaAppId: input.metaAppId,
    accessToken: cifrador.encrypt(input.accessToken),
    appSecret: cifrador.encrypt(input.appSecret),
    webhookVerifyTokenHash: hashDelVerifyToken(input.verifyToken),
  };
}

export function cifrarSecreto(valor: string): string {
  return getCifrador().encrypt(valor);
}

/** Lo que el webhook de una conexión de app propia necesita: su organización,
 *  su WABA, el App Secret en claro (para la firma) y el hash del verify token.
 *  null si la conexión no existe, no es de app propia o está revocada. */
export interface ConexionDelWebhook {
  id: string;
  organizationId: string;
  wabaId: string;
  appSecret: string;
  webhookVerifyTokenHash: string;
  webhookVerifiedAt: Date | null;
}

/** Meta verificó el webhook de la conexión (el handshake GET pasó). */
export async function marcarWebhookVerificadoReal(connectionId: string, cuando: Date) {
  await marcarWebhookVerificado(connectionId, cuando);
}

export async function conexionDelWebhookReal(
  connectionId: string,
): Promise<ConexionDelWebhook | null> {
  const fila = await findConexionDelWebhookCifrada(connectionId);
  if (fila === null) return null;
  return { ...fila, appSecret: getCifrador().decrypt(fila.appSecret) };
}

/** El token con el que se le habla a Meta en nombre de la organización: el de
 *  su app propia si la tiene, y si no, el global que trae el camino de envío
 *  (que puede faltar: cada camino decide qué hace en ese caso, como antes).
 *  Sin `credencialesPropias` (los unitarios de siempre), el global. */
export async function tokenDeWhatsappDe<T extends string | undefined>(
  organizationId: string,
  tokenGlobal: T,
  credencialesPropias: CredencialesPropiasDeWhatsapp | undefined,
): Promise<string | T> {
  const propias = credencialesPropias ? await credencialesPropias(organizationId) : null;
  return propias?.accessToken ?? tokenGlobal;
}

export interface DepsDeConexion {
  // El WABA global del entorno.
  wabaId: () => string | undefined;
  accessToken: () => string | undefined;
  // El WABA propio ACTIVE de la organización, o null. Sin pasarlo, ninguna
  // organización tiene uno (los tests de siempre).
  wabaPropio?: (organizationId: string) => Promise<string | null>;
  // Las credenciales de su app propia, o null. Sin pasarlo, ninguna tiene una.
  credencialesPropias?: CredencialesPropiasDeWhatsapp;
}

export const depsDeConexionReales: Required<DepsDeConexion> = {
  wabaId: () => env.WHATSAPP_BUSINESS_ACCOUNT_ID,
  accessToken: () => env.WHATSAPP_ACCESS_TOKEN,
  wabaPropio: (organizationId) => findWabaPropio(organizationId),
  credencialesPropias: credencialesPropiasDeWhatsappReal,
};

export interface ConexionDeWhatsapp {
  wabaId: string;
  accessToken: string;
  // true = el WABA propio de la organización; false = el global.
  propio: boolean;
}

export const MENSAJE_SIN_CONEXION =
  "La conexión con WhatsApp no está configurada en la plataforma. Avisale al soporte.";

/** El WABA propio de la organización, o null. */
export async function wabaPropioDe(
  organizationId: string,
  deps: Pick<DepsDeConexion, "wabaPropio">,
): Promise<string | null> {
  return deps.wabaPropio ? deps.wabaPropio(organizationId) : null;
}

// Sin WABA o sin token, ninguna operación con Meta tiene sentido. 503
// operacional con un mensaje para el negocio (no es un error suyo y no lo
// puede arreglar), y el nombre de la variable que falta en el log. El string
// vacío cuenta como ausente. Con un WABA propio, el WABA global no hace falta;
// con una app propia, tampoco el token global.
export async function conexionDeWhatsapp(
  organizationId: string,
  deps: DepsDeConexion,
): Promise<ConexionDeWhatsapp> {
  const propio = await wabaPropioDe(organizationId, deps);
  const wabaId = propio ?? deps.wabaId()?.trim();
  const accessToken = (
    await tokenDeWhatsappDe(organizationId, deps.accessToken(), deps.credencialesPropias)
  )?.trim();
  if (!wabaId || !accessToken) {
    logger.error(
      {
        faltan: [
          ...(wabaId ? [] : ["WHATSAPP_BUSINESS_ACCOUNT_ID"]),
          ...(accessToken ? [] : ["WHATSAPP_ACCESS_TOKEN"]),
        ],
      },
      "Plantilla de WhatsApp: falta configuración de la conexión con Meta",
    );
    throw new AppError(MENSAJE_SIN_CONEXION, 503);
  }
  return { wabaId, accessToken, propio: propio !== null };
}

/** El token para operar (consultar, borrar) una plantilla YA CREADA: el de la
 *  app propia solo si la plantilla vive en el WABA de esa app. Una que vive en
 *  otro (el global, o el de un socio anterior) se opera con el token global,
 *  que es el que tiene acceso a ese WABA. undefined si hace falta el global y
 *  no está. */
export async function tokenDeLaPlantilla(
  organizationId: string,
  plantilla: { wabaId: string | null },
  deps: DepsDeConexion,
): Promise<string | undefined> {
  const global = deps.accessToken()?.trim() || undefined;
  if (!deps.credencialesPropias || plantilla.wabaId === null) return global;
  const propias = await deps.credencialesPropias(organizationId);
  if (!propias) return global;
  const wabaPropio = await wabaPropioDe(organizationId, deps);
  return plantilla.wabaId === wabaPropio ? propias.accessToken : global;
}

/** El WABA donde vive una plantilla ya creada: el suyo, o el global si es
 *  anterior al WABA propio (waba_id NULL). undefined si no hay global. */
export function wabaDeLaPlantilla(
  plantilla: { wabaId: string | null },
  deps: Pick<DepsDeConexion, "wabaId">,
): string | undefined {
  return plantilla.wabaId ?? (deps.wabaId()?.trim() || undefined);
}
