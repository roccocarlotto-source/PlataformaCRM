import { createHash } from "node:crypto";
import { logger } from "../lib/logger";
import { marcarTokenPropioRechazado } from "../repositories/whatsappBusinessConnection.repository";

// ---------------------------------------------------------------------------
// EL TOKEN DE LA APP PROPIA DE UNA CLÍNICA DEJÓ DE SERVIR (código 190 de Meta:
// vencido, revocado, o el usuario del sistema perdió el acceso).
//
// El mismo aviso que OPS-03 da para el token global
// (estadoDelTokenDeWhatsapp.ts), pero por conexión y guardado en la base
// (whatsapp_business_connections.token_rejected_at, migración 20261207120000),
// para que la pantalla del platform admin lo muestre aunque el proceso se
// reinicie.
//
// La Graph API solo ve el token (whatsappGraph.service.ts, llamarGraph): este
// módulo sabe de qué organización es cada token porque
// credencialesPropiasDeWhatsappReal lo registra al descifrarlo. La clave es el
// SHA-256 del token, no el token. Un token que no se registró (el que se está
// validando en el alta, por ejemplo) no cambia nada.
//
// La primera respuesta 190 marca la conexión y deja UNA línea de error; la
// primera respuesta buena la desmarca. Mientras tanto, las siguientes no
// escriben en la base.
// ---------------------------------------------------------------------------

export type PersistirRechazo = (organizationId: string, desde: Date | null) => Promise<unknown>;

const organizacionDelToken = new Map<string, string>();
const rechazadas = new Set<string>();
let persistir: PersistirRechazo = marcarTokenPropioRechazado;

function huella(accessToken: string): string {
  return createHash("sha256").update(accessToken.trim()).digest("hex");
}

/** Lo llama credencialesPropiasDeWhatsappReal al descifrar el token. */
export function registrarTokenPropio(
  accessToken: string,
  organizationId: string,
  rechazadoDesde: Date | null,
): void {
  organizacionDelToken.set(huella(accessToken), organizationId);
  if (rechazadoDesde) rechazadas.add(organizationId);
  else rechazadas.delete(organizationId);
}

function guardar(organizationId: string, desde: Date | null): void {
  void persistir(organizationId, desde).catch((err: unknown) => {
    logger.error(
      { err, organizationId },
      "No se pudo guardar el estado del token de la app propia de WhatsApp",
    );
  });
}

export function anotarTokenPropioRechazado(accessToken: string, ahora: Date = new Date()): void {
  const organizationId = organizacionDelToken.get(huella(accessToken));
  if (!organizationId || rechazadas.has(organizationId)) return;
  rechazadas.add(organizationId);
  logger.error(
    { organizationId },
    "Meta rechazó el token de la app propia de WhatsApp de una organización (código 190): no sale ningún WhatsApp suyo hasta cambiarlo en Plataforma → WhatsApp de una clínica",
  );
  guardar(organizationId, ahora);
}

export function anotarTokenPropioAceptado(accessToken: string): void {
  const organizationId = organizacionDelToken.get(huella(accessToken));
  if (!organizationId || !rechazadas.has(organizationId)) return;
  rechazadas.delete(organizationId);
  logger.info({ organizationId }, "Meta volvió a aceptar el token de la app propia de WhatsApp");
  guardar(organizationId, null);
}

/** Solo para tests: reemplaza la escritura en la base y vacía el estado. */
export function reiniciarEstadoDeLasAppsPropias(otraPersistencia?: PersistirRechazo): void {
  organizacionDelToken.clear();
  rechazadas.clear();
  persistir = otraPersistencia ?? marcarTokenPropioRechazado;
}
