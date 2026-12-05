import { randomBytes } from "node:crypto";
import { prisma } from "../lib/prisma";
import { baseDeLaApiPublica } from "../utils/qrImage";
import { exigirQueNoSeaDemo } from "./modoDemo.service";
import { logger } from "../lib/logger";
import {
  actualizarCredencialesDeAppPropia,
  findConexionDeWhatsapp,
  findOrganizacionDelWaba,
  guardarConexionDeAppPropia,
  guardarConexionDeWhatsapp,
  revocarConexionDeWhatsapp,
} from "../repositories/whatsappBusinessConnection.repository";
import {
  cifrarCredencialesDeAppPropia,
  cifrarSecreto,
  conexionDelWebhookReal,
  credencialesPropiasDeWhatsappReal,
} from "./whatsappConexion.service";
import { AppError } from "../utils/AppError";
import {
  WhatsappGraphError,
  appDelTokenReal,
  listWabaPhoneNumbersReal,
  mensajeDeMeta,
  subscribeAppToWabaReal,
  type AppDelToken,
  type ListWabaPhoneNumbers,
  type SubscribeAppToWaba,
} from "./whatsappGraph.service";
import {
  ACCIONES_CON_PLANTILLA,
  depsDePlantillasReales,
  sincronizarPlantillaDeLaRegla,
  type DepsDePlantillas,
} from "./whatsappTemplate.service";

// ---------------------------------------------------------------------------
// Alta del WABA propio de una clínica por el platform admin (v1 manual,
// docs/whatsapp-alta-clinica.md). La clínica ya nos agregó como socio de su
// WABA y el platform admin lo asignó al System User de la plataforma; acá se
// registra el WABA, se suscribe la app (para que lleguen sus mensajes y los
// estados de sus plantillas) y se vuelven a sincronizar las plantillas de sus
// reglas, que pasan a crearse en ese WABA.
//
// Solo CLINICA: una automotora sigue con el WABA global.
//
// Este primer bloque es el alta como SOCIO (cuando la plataforma sea Tech
// Provider). El alta con la APP PROPIA de la clínica, la de hoy, está más
// abajo (conectarAppPropiaDeLaClinica).
// ---------------------------------------------------------------------------

export interface DepsDeAlta {
  accessToken: () => string | undefined;
  subscribeApp: SubscribeAppToWaba;
  plantillas: DepsDePlantillas;
}

export const depsDeAltaReales: DepsDeAlta = {
  accessToken: depsDePlantillasReales.accessToken,
  subscribeApp: subscribeAppToWabaReal,
  plantillas: depsDePlantillasReales,
};

export const SOLO_CLINICAS = "Solo una clínica conecta su propio número de WhatsApp.";
export const WABA_DE_OTRA_ORGANIZACION =
  "Esa cuenta de WhatsApp (WABA) ya está conectada a otra organización.";
export const DESACTIVA_LAS_REGLAS_PRIMERO =
  "Desactivá primero las reglas de la clínica que mandan WhatsApp.";

async function organizacionClinica(organizationId: string) {
  const organizacion = await prisma.organization.findFirst({
    where: { id: organizationId, deletedAt: null },
    select: { id: true, industry: true },
  });
  if (!organizacion) throw new AppError("Organización no encontrada", 404);
  if (organizacion.industry !== "CLINICA") throw new AppError(SOLO_CLINICAS, 400);
  return organizacion;
}

type ConexionSinSecretos = NonNullable<Awaited<ReturnType<typeof findConexionDeWhatsapp>>>;

/** La conexión para la pantalla: sin secretos, y con app propia, la URL de
 *  su webhook (no es secreta: la firma la protege). */
export type ConexionParaLaPantalla = ConexionSinSecretos & { webhookUrl: string | null };

/** La URL del webhook de una conexión de app propia: la que se carga en la
 *  app de Meta de la clínica. Sin URL pública del backend, solo la ruta. */
export function urlDelWebhookDeLaConexion(
  connectionId: string,
  base: string | undefined = baseDeLaApiPublica(),
): string {
  const ruta = `/webhooks/whatsapp/c/${connectionId}`;
  return base ? `${base.replace(/\/+$/, "")}${ruta}` : ruta;
}

function paraLaPantalla(conexion: ConexionSinSecretos, base?: () => string | undefined) {
  const activaDeAppPropia = conexion.kind === "OWN_APP" && conexion.status === "ACTIVE";
  return {
    ...conexion,
    webhookUrl: activaDeAppPropia
      ? urlDelWebhookDeLaConexion(conexion.id, base ? base() : baseDeLaApiPublica())
      : null,
  };
}

/** GET del platform admin: la conexión de la organización, o null. */
export async function obtenerConexionDeWhatsapp(
  organizationId: string,
): Promise<ConexionParaLaPantalla | null> {
  await organizacionClinica(organizationId);
  const conexion = await findConexionDeWhatsapp(organizationId);
  return conexion ? paraLaPantalla(conexion) : null;
}

export interface ResultadoDelAlta {
  conexion: ConexionParaLaPantalla;
  // Las reglas con plantilla que se mandaron de nuevo a aprobación, y las que
  // no se pudieron mandar (con el motivo): el alta queda hecha igual.
  reglasSincronizadas: number;
  erroresDeSincronizacion: { automationId: string; error: string }[];
}

export async function conectarWabaDeLaClinica(
  input: { organizationId: string; wabaId: string; platformAdminUserId: string },
  deps: DepsDeAlta = depsDeAltaReales,
): Promise<ResultadoDelAlta> {
  await organizacionClinica(input.organizationId);
  await exigirQueNoSeaDemo(input.organizationId, "dar de alta un WABA propio");
  const otra = await findOrganizacionDelWaba(input.wabaId);
  if (otra && otra.organizationId !== input.organizationId) {
    throw new AppError(WABA_DE_OTRA_ORGANIZACION, 409);
  }
  const accessToken = deps.accessToken()?.trim();
  if (!accessToken) {
    logger.error({ faltan: ["WHATSAPP_ACCESS_TOKEN"] }, "Alta de WABA: falta el token");
    throw new AppError(
      "La conexión con WhatsApp no está configurada en la plataforma. Avisale al soporte.",
      503,
    );
  }

  // Antes de guardar: si Meta no deja suscribir la app (la clínica todavía no
  // nos agregó como socio, o el WABA no está asignado al System User), el alta
  // no queda a medias.
  try {
    await deps.subscribeApp({ wabaId: input.wabaId, accessToken });
  } catch (err) {
    const detalle = err instanceof WhatsappGraphError ? mensajeDeMeta(err) : null;
    throw new AppError(
      `Meta no dejó conectar esa cuenta de WhatsApp${detalle ? `: ${detalle}` : ""}. Revisá que la clínica nos haya agregado como socio y que la cuenta esté asignada a la plataforma.`,
      502,
    );
  }

  const conexion = await guardarConexionDeWhatsapp(input.organizationId, input.wabaId);
  logger.info(
    {
      platformAdminUserId: input.platformAdminUserId,
      organizationId: input.organizationId,
      wabaId: input.wabaId,
    },
    "WABA propio de una clínica conectado por platform admin",
  );

  // Sus reglas que mandan WhatsApp: la plantilla pasa a crearse en el WABA
  // propio (sincronizarPlantillaDeLaRegla descarta la del global).
  const reglas = await prisma.automation.findMany({
    where: {
      organizationId: input.organizationId,
      deletedAt: null,
      actionType: { in: [...ACCIONES_CON_PLANTILLA] },
    },
    select: { id: true, actionType: true, actionConfig: true },
  });
  const erroresDeSincronizacion: ResultadoDelAlta["erroresDeSincronizacion"] = [];
  for (const regla of reglas) {
    const { error } = await sincronizarPlantillaDeLaRegla(
      input.organizationId,
      regla,
      deps.plantillas,
    );
    if (error) erroresDeSincronizacion.push({ automationId: regla.id, error });
  }

  return {
    conexion: paraLaPantalla(conexion),
    reglasSincronizadas: reglas.length,
    erroresDeSincronizacion,
  };
}

export async function desconectarWabaDeLaClinica(input: {
  organizationId: string;
  platformAdminUserId: string;
}) {
  await organizacionClinica(input.organizationId);
  // Sin WABA propio, una clínica no tiene reglas con plantilla activas
  // (automationWhatsapp.service.ts): se desactivan antes.
  const activas = await prisma.automation.count({
    where: {
      organizationId: input.organizationId,
      deletedAt: null,
      isActive: true,
      actionType: { in: [...ACCIONES_CON_PLANTILLA] },
    },
  });
  if (activas > 0) throw new AppError(DESACTIVA_LAS_REGLAS_PRIMERO, 409);
  // Con app propia, revocar también BORRA el token, el App Secret y el verify
  // token (decisión del 2026-12-05): su webhook deja de aceptar avisos.
  await revocarConexionDeWhatsapp(input.organizationId);
  logger.info(
    { platformAdminUserId: input.platformAdminUserId, organizationId: input.organizationId },
    "WABA propio de una clínica desconectado por platform admin",
  );
  const conexion = await findConexionDeWhatsapp(input.organizationId);
  return conexion ? paraLaPantalla(conexion) : null;
}

// ---------------------------------------------------------------------------
// APP PROPIA (docs/whatsapp-alta-clinica.md): la clínica tiene su propia app
// de Meta, en su portfolio, y nos da el token de su usuario del sistema y el
// App Secret de su app. La plataforma los guarda cifrados, opera su WABA con
// ese token, y recibe sus avisos en una URL de webhook propia de la conexión,
// firmados con su App Secret.
//
// Antes de guardar nada se confirma con Meta que:
//   1. el token es de la app que dice y el App Secret es el de esa app
//      (GET /app con appsecret_proof);
//   2. el token ve el WABA (sus números);
//   3. la app de la clínica queda suscripta a su WABA.
// Si algo falla, no se guarda nada y la pantalla dice por qué.
//
// El verify token del webhook lo genera la plataforma, se guarda hasheado y
// se muestra UNA sola vez, en la respuesta del alta.
// ---------------------------------------------------------------------------

export interface DepsDeAppPropia {
  appDelToken: AppDelToken;
  numerosDelWaba: ListWabaPhoneNumbers;
  subscribeApp: SubscribeAppToWaba;
  plantillas: DepsDePlantillas;
  baseDeLaApi: () => string | undefined;
  generarVerifyToken: () => string;
}

export const depsDeAppPropiaReales: DepsDeAppPropia = {
  appDelToken: appDelTokenReal,
  numerosDelWaba: listWabaPhoneNumbersReal,
  subscribeApp: subscribeAppToWabaReal,
  plantillas: depsDePlantillasReales,
  baseDeLaApi: () => baseDeLaApiPublica(),
  generarVerifyToken: () => randomBytes(24).toString("base64url"),
};

export const TOKEN_DE_OTRA_APP =
  "El token no es de esa app de Meta. Revisá el ID de la app y que el token sea del usuario del sistema de esa misma app.";
export const SIN_APP_PROPIA = "La clínica no tiene una conexión con app propia activa.";

function errorDeMeta(err: unknown, queNoSePudo: string, revisar: string): AppError {
  const detalle = err instanceof WhatsappGraphError ? mensajeDeMeta(err) : null;
  return new AppError(
    `Meta no dejó ${queNoSePudo}${detalle ? `: ${detalle}` : ""}. ${revisar}`,
    502,
  );
}

// 1 y 2 de arriba. Devuelve nada: si algo no cierra, lanza.
async function validarConMeta(
  input: { wabaId: string; metaAppId: string; accessToken: string; appSecret: string },
  deps: Pick<DepsDeAppPropia, "appDelToken" | "numerosDelWaba">,
): Promise<void> {
  let appDelToken: string;
  try {
    appDelToken = await deps.appDelToken({
      accessToken: input.accessToken,
      appSecret: input.appSecret,
    });
  } catch (err) {
    throw errorDeMeta(
      err,
      "validar el token",
      "Revisá que el token y el App Secret sean de la misma app, y que el token no esté vencido.",
    );
  }
  if (appDelToken !== input.metaAppId) throw new AppError(TOKEN_DE_OTRA_APP, 400);
  try {
    await deps.numerosDelWaba({ wabaId: input.wabaId, accessToken: input.accessToken });
  } catch (err) {
    throw errorDeMeta(
      err,
      "leer esa cuenta de WhatsApp con el token",
      "Revisá el ID de la cuenta (WABA) y que el usuario del sistema tenga asignada esa cuenta con control total.",
    );
  }
}

export interface ResultadoDelAltaConAppPropia {
  conexion: ConexionParaLaPantalla;
  webhook: {
    url: string;
    // EN CLARO, SOLO ACÁ: se carga en la app de Meta y no se vuelve a mostrar.
    verifyToken: string;
  };
  reglasSincronizadas: number;
  erroresDeSincronizacion: { automationId: string; error: string }[];
}

export async function conectarAppPropiaDeLaClinica(
  input: {
    organizationId: string;
    wabaId: string;
    metaAppId: string;
    accessToken: string;
    appSecret: string;
    platformAdminUserId: string;
  },
  deps: DepsDeAppPropia = depsDeAppPropiaReales,
): Promise<ResultadoDelAltaConAppPropia> {
  await organizacionClinica(input.organizationId);
  await exigirQueNoSeaDemo(input.organizationId, "dar de alta un WABA propio");
  const otra = await findOrganizacionDelWaba(input.wabaId);
  if (otra && otra.organizationId !== input.organizationId) {
    throw new AppError(WABA_DE_OTRA_ORGANIZACION, 409);
  }

  await validarConMeta(input, deps);
  try {
    await deps.subscribeApp({ wabaId: input.wabaId, accessToken: input.accessToken });
  } catch (err) {
    throw errorDeMeta(
      err,
      "suscribir la app a esa cuenta de WhatsApp",
      "Revisá que el usuario del sistema tenga control total de la cuenta.",
    );
  }

  const verifyToken = deps.generarVerifyToken();
  const conexion = await guardarConexionDeAppPropia(
    input.organizationId,
    input.wabaId,
    cifrarCredencialesDeAppPropia({
      metaAppId: input.metaAppId,
      accessToken: input.accessToken,
      appSecret: input.appSecret,
      verifyToken,
    }),
  );
  logger.info(
    {
      platformAdminUserId: input.platformAdminUserId,
      organizationId: input.organizationId,
      wabaId: input.wabaId,
      metaAppId: input.metaAppId,
    },
    "WhatsApp de una clínica conectado con app propia por platform admin",
  );

  // Sus reglas que mandan WhatsApp: la plantilla pasa a crearse en su WABA,
  // con su token (las credenciales ya están guardadas).
  const plantillas: DepsDePlantillas = {
    ...deps.plantillas,
    credencialesPropias: deps.plantillas.credencialesPropias ?? credencialesPropiasDeWhatsappReal,
  };
  const reglas = await prisma.automation.findMany({
    where: {
      organizationId: input.organizationId,
      deletedAt: null,
      actionType: { in: [...ACCIONES_CON_PLANTILLA] },
    },
    select: { id: true, actionType: true, actionConfig: true },
  });
  const erroresDeSincronizacion: ResultadoDelAltaConAppPropia["erroresDeSincronizacion"] = [];
  for (const regla of reglas) {
    const { error } = await sincronizarPlantillaDeLaRegla(input.organizationId, regla, plantillas);
    if (error) erroresDeSincronizacion.push({ automationId: regla.id, error });
  }

  const paraMostrar = paraLaPantalla(conexion, deps.baseDeLaApi);
  return {
    conexion: paraMostrar,
    webhook: { url: paraMostrar.webhookUrl ?? urlDelWebhookDeLaConexion(conexion.id), verifyToken },
    reglasSincronizadas: reglas.length,
    erroresDeSincronizacion,
  };
}

/** Cambia el token de la app propia (y el App Secret, si viene), con la misma
 *  validación del alta. El webhook (URL y verify token) sigue igual. */
export async function cambiarTokenDeLaAppPropia(
  input: {
    organizationId: string;
    accessToken: string;
    appSecret?: string;
    platformAdminUserId: string;
  },
  deps: Pick<DepsDeAppPropia, "appDelToken" | "numerosDelWaba"> = depsDeAppPropiaReales,
): Promise<ConexionParaLaPantalla> {
  await organizacionClinica(input.organizationId);
  await exigirQueNoSeaDemo(input.organizationId, "cambiar el token de WhatsApp");
  const fila = await prisma.whatsappBusinessConnection.findFirst({
    where: { organizationId: input.organizationId, kind: "OWN_APP", status: "ACTIVE" },
    select: { id: true, wabaId: true, metaAppId: true },
  });
  if (!fila?.metaAppId) throw new AppError(SIN_APP_PROPIA, 409);
  const conexionDelWebhook = await conexionDelWebhookReal(fila.id);
  if (!conexionDelWebhook) throw new AppError(SIN_APP_PROPIA, 409);

  await validarConMeta(
    {
      wabaId: fila.wabaId,
      metaAppId: fila.metaAppId,
      accessToken: input.accessToken,
      appSecret: input.appSecret ?? conexionDelWebhook.appSecret,
    },
    deps,
  );
  await actualizarCredencialesDeAppPropia(input.organizationId, {
    accessToken: cifrarSecreto(input.accessToken),
    ...(input.appSecret !== undefined ? { appSecret: cifrarSecreto(input.appSecret) } : {}),
  });
  logger.info(
    {
      platformAdminUserId: input.platformAdminUserId,
      organizationId: input.organizationId,
      cambiaElAppSecret: input.appSecret !== undefined,
    },
    "Token de la app propia de WhatsApp de una clínica cambiado por platform admin",
  );
  const conexion = await findConexionDeWhatsapp(input.organizationId);
  if (!conexion) throw new AppError(SIN_APP_PROPIA, 409);
  return paraLaPantalla(conexion);
}
