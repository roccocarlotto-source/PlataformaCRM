import { createHash, randomInt } from "node:crypto";
import { prisma } from "../lib/prisma";
import { getCifrador } from "../utils/encryption";

// ---------------------------------------------------------------------------
// Una conexión de WhatsApp de APP PROPIA para los tests de integración
// (migración 20261207120000, whatsappConexion.service.ts): la fila OWN_APP
// ACTIVE con el token y el App Secret cifrados como los guarda la plataforma.
// Necesita SECRET_ENCRYPTION_KEY (está en .env.test y el CI la genera).
//
// Valores de prueba, nunca reales. El WABA lleva 15 dígitos al azar: el
// UNIQUE es global y varios archivos pueden conectar a la vez.
// ---------------------------------------------------------------------------

export const APP_ID_DE_PRUEBA = "999000000000001";
export const APP_SECRET_DE_PRUEBA = "app-secret-de-prueba-no-real";
export const VERIFY_TOKEN_DE_PRUEBA = "verify-token-de-prueba-no-real";

export function wabaDePrueba(): string {
  return `9${String(randomInt(0, 10 ** 9)).padStart(9, "0")}${String(randomInt(0, 10 ** 5)).padStart(5, "0")}`;
}

/** Conecta la organización con su app propia; devuelve el WABA. */
export async function conectarAppPropiaDePrueba(
  organizationId: string,
  accessToken: string,
  wabaId: string = wabaDePrueba(),
): Promise<string> {
  const cifrador = getCifrador();
  await prisma.whatsappBusinessConnection.create({
    data: {
      organizationId,
      wabaId,
      kind: "OWN_APP",
      status: "ACTIVE",
      metaAppId: APP_ID_DE_PRUEBA,
      accessToken: cifrador.encrypt(accessToken),
      appSecret: cifrador.encrypt(APP_SECRET_DE_PRUEBA),
      webhookVerifyTokenHash: createHash("sha256").update(VERIFY_TOKEN_DE_PRUEBA).digest("hex"),
    },
  });
  return wabaId;
}

export async function desconectarAppPropiaDePrueba(organizationId: string): Promise<void> {
  await prisma.whatsappBusinessConnection.deleteMany({ where: { organizationId } });
}
