import type { OrganizationEdition, OrganizationIndustry } from "@prisma/client";
import type { RoleName } from "../types/auth";
import { PROCESO_DE_VENTA_FIJO } from "../config/ediciones";
import { DATOS_DE_ORGANIZACION_NUEVA } from "../config/organizacionNueva";
import { prisma, type Db } from "../lib/prisma";

export function findOrganizationBySlug(slug: string, db: Db = prisma) {
  return db.organization.findUnique({ where: { slug } });
}

/** Toda organización nace con país, moneda y zona (config/organizacionNueva.ts):
 *  lo que no venga, el valor por defecto. */
export function createOrganization(
  data: {
    name: string;
    slug: string;
    edition?: OrganizationEdition;
    industry?: OrganizationIndustry;
    defaultPhoneCountryCode?: string;
    preferredCurrency?: string;
    // Sin default: una organización nueva no tiene moneda local hasta que la
    // configura (utils/monedaLocal.ts). Las demos de automotora nacen con UYU.
    alternateCurrency?: string;
    timezone?: string;
    // Solo el alta de una demo (OpcionesDelAlta de organizationAdmin.service.ts).
    isDemo?: boolean;
    // Solo el alta de QA (docs/monitoreo-sintetico.md §4): después no cambia.
    isQa?: boolean;
  },
  db: Db = prisma,
) {
  return db.organization.create({
    data: {
      ...data,
      defaultPhoneCountryCode:
        data.defaultPhoneCountryCode ?? DATOS_DE_ORGANIZACION_NUEVA.defaultPhoneCountryCode,
      preferredCurrency: data.preferredCurrency ?? DATOS_DE_ORGANIZACION_NUEVA.preferredCurrency,
      timezone: data.timezone ?? DATOS_DE_ORGANIZACION_NUEVA.timezone,
    },
  });
}

// El proceso de venta fijo de ESENCIAL (docs/ediciones.md §2.1), dentro de la
// transacción del alta: el pipeline por defecto y sus tres etapas. Sin
// default para `db`: fuera de la transacción del alta no tiene sentido.
export async function createProcesoDeVentaFijo(organizationId: string, db: Db) {
  const pipeline = await db.pipeline.create({
    data: { organizationId, name: PROCESO_DE_VENTA_FIJO.name, isDefault: true },
  });
  await db.stage.createMany({
    data: PROCESO_DE_VENTA_FIJO.stages.map((stage) => ({
      ...stage,
      organizationId,
      pipelineId: pipeline.id,
    })),
  });
  return pipeline;
}

// Subir de edición (docs/ediciones.md §1.1): solo ESENCIAL → COMPLETA, y el
// WHERE lo exige en la misma escritura, así que dos pedidos simultáneos no
// pueden pisarse. Devuelve cuántas filas cambió (0 o 1).
export async function subirOrganizacionACompleta(organizationId: string, db: Db = prisma) {
  const { count } = await db.organization.updateMany({
    where: { id: organizationId, edition: "ESENCIAL", deletedAt: null },
    data: { edition: "COMPLETA" },
  });
  return count;
}

// El asistente "¿Cómo se hace?" (docs-privados/asistente-de-ayuda-diseno.md
// §4.2, local): prenderlo o apagarlo en una organización vigente. Devuelve
// cuántas cambió: 0 si no existe o está dada de baja.
export async function guardarAsistenteDeAyuda(
  organizationId: string,
  enabled: boolean,
  db: Db = prisma,
) {
  const { count } = await db.organization.updateMany({
    where: { id: organizationId, deletedAt: null },
    data: { helpAssistantEnabled: enabled },
  });
  return count;
}

// Cambio de rubro (docs/rubros.md §1.1, D1).
export function rubroDeLaOrganizacionVigente(organizationId: string, db: Db = prisma) {
  return db.organization.findFirst({
    where: { id: organizationId, deletedAt: null },
    select: { id: true, industry: true },
  });
}

/** Contactos, turnos, conversaciones y vehículos de la organización, incluidos
 *  los dados de baja. Para el cambio de rubro solo importa si hay alguno. */
export async function contarDatosDeNegocio(organizationId: string, db: Db = prisma) {
  const where = { organizationId };
  const [contactos, turnos, conversaciones, vehiculos] = await Promise.all([
    db.contact.count({ where }),
    db.booking.count({ where }),
    db.conversation.count({ where }),
    db.vehicle.count({ where }),
  ]);
  return contactos + turnos + conversaciones + vehiculos;
}

/** Usuarios vigentes (sin baja) de la organización con alguno de esos roles. */
export function contarUsuariosConRoles(
  organizationId: string,
  roles: readonly RoleName[],
  db: Db = prisma,
) {
  return db.user.count({
    where: { organizationId, deletedAt: null, role: { name: { in: [...roles] } } },
  });
}

// Las invitaciones pendientes con alguno de esos roles (R12): aceptarlas
// después del cambio de rubro crearía un usuario con un rol que el rubro no
// admite. Las vencidas por fecha no cuentan: ya no se pueden aceptar.
export function contarInvitacionesPendientesConRoles(
  organizationId: string,
  roles: readonly RoleName[],
  db: Db = prisma,
) {
  return db.invitation.count({
    where: {
      organizationId,
      status: "PENDING",
      expiresAt: { gt: new Date() },
      role: { name: { in: [...roles] } },
    },
  });
}

export function updateOrganizationIndustry(
  organizationId: string,
  industry: OrganizationIndustry,
  db: Db,
) {
  return db.organization.update({ where: { id: organizationId }, data: { industry } });
}

export function findActiveOrganizationEdition(organizationId: string, db: Db = prisma) {
  return db.organization.findFirst({
    where: { id: organizationId, deletedAt: null },
    select: { id: true, edition: true },
  });
}

// El listado de la plataforma (selector de organización de las pantallas de
// platform admin). Solo las vigentes, y solo lo que el selector muestra: el
// row tiene campos de billing que no salen por la API.
export function listActiveOrganizations(db: Db = prisma) {
  return db.organization.findMany({
    where: { deletedAt: null },
    select: {
      id: true,
      name: true,
      slug: true,
      edition: true,
      industry: true,
      isDemo: true,
      // Las de QA del monitoreo sintético no cuentan en el gasto de la
      // plataforma (gastoPorOrganizacion).
      isQa: true,
      // El asistente "¿Cómo se hace?": el switch de la pantalla de Plataforma.
      helpAssistantEnabled: true,
      // Los módulos activables vigentes (docs/servicios.md §1.5).
      organizationModules: {
        where: { disabledAt: null },
        select: { module: true },
        orderBy: { module: "asc" },
      },
    },
    orderBy: { name: "asc" },
  });
}

// Punto de serialización único por organización: lockea su fila con
// SELECT ... FOR UPDATE para volver atómica cualquier operación cuya
// decisión dependa de un conteo agregado sobre sus Users (ver
// countActiveAdmins en user.repository.ts / user.service.ts). Sin default
// para `db` a propósito — correr esto fuera de una transacción no
// tiene efecto real (el lock se libera al instante), mismo criterio que
// shiftUpFrom/shiftDownAfter en stage.repository.ts.
// Verifica que el SELECT ... FOR UPDATE bloqueó una fila (B-17 de
// docs-privados/auditoria-2026-08-29.md (local, no está en GitHub)). Un SELECT que no encuentra nada no es un
// error para Postgres: devuelve cero filas, no bloquea nada, y la función
// retornaba igual — el caller seguía como si hubiera serializado. Ese camino
// es inalcanzable en operación normal (todos los callers validan existencia
// antes, y ninguna de estas entidades tiene hard delete por la API, así que
// la fila existe físicamente aunque esté soft-deleted — el SQL no filtra
// deleted_at a propósito): si se llega acá con cero filas es un bug del
// caller, y por eso es un Error común y no un AppError. Mismo criterio que
// reindexStages/shiftUpFrom/shiftDownAfter (B-12) y hardDeleteInvitation
// (B-13): el resultado de la escritura —acá, del lock— no se ignora.
//
// DEVUELVE EL PAÍS POR DEFECTO de los teléfonos (F5-b de
// docs-privados/prueba-en-vivo-2026-09-29.md (local, no está en GitHub)): el alta por WhatsApp y la promoción de
// la ingesta toman este lock justo antes de normalizar un teléfono, y leerlo
// en la misma fila bloqueada les ahorra una ida a la base. Los demás callers
// lo ignoran.
export async function lockOrganizationForUpdate(
  organizationId: string,
  db: Db,
): Promise<{ defaultPhoneCountryCode: string | null }> {
  const filas = await db.$queryRaw<{ default_phone_country_code: string | null }[]>`
    SELECT default_phone_country_code FROM organizations
    WHERE id = ${organizationId}::uuid FOR UPDATE`;
  if (filas.length === 0) {
    throw new Error(
      `lockOrganizationForUpdate: no existe la organización ${organizationId} — no se tomó ningún lock`,
    );
  }
  return { defaultPhoneCountryCode: filas[0].default_phone_country_code };
}

// F5-b: el país por defecto de los teléfonos, para el camino que normaliza
// ANTES de tomar el lock (POST/PATCH /api/contacts, que responde 400 sin
// tocar nada si el teléfono no se puede normalizar). Solo la columna.
export async function findDefaultPhoneCountryCode(
  organizationId: string,
  db: Db = prisma,
): Promise<string | null> {
  const fila = await db.organization.findUnique({
    where: { id: organizationId },
    select: { defaultPhoneCountryCode: true },
  });
  return fila?.defaultPhoneCountryCode ?? null;
}

// ---------------------------------------------------------------------------
// La edición y el rubro de una organización, para lo que no pasa por HTTP y no
// tiene AuthContext: el turno del agente de clientes (docs/rubros.md §5.1 y
// §5.3; el nombre va en los mensajes fijos de los guardrails de salud).
// findUniqueOrThrow: el agente que la pide es de esa organización (FK), así
// que si no existe es un error, no un "sin rubro".
export function findEdicionYRubro(organizationId: string, db: Db = prisma) {
  return db.organization.findUniqueOrThrow({
    where: { id: organizationId },
    // Las monedas, en la misma ida: el agente da los precios en pesos con la
    // moneda local de la organización (utils/monedaLocal.ts).
    select: {
      name: true,
      edition: true,
      industry: true,
      preferredCurrency: true,
      alternateCurrency: true,
      // La hora fija del barrido de consultas sin avance (inquiryStalledWorker).
      timezone: true,
    },
  });
}

// ---------------------------------------------------------------------------
// Configuración de moneda del módulo de stock de vehículos (Fase 2c). Las
// lecturas devuelven el row completo de Organization para el service; es el
// SERVICE el que recorta a la forma pública (ver organization.service.ts —
// el row tiene campos de billing/QR que nunca salen por la API).
// ---------------------------------------------------------------------------

export function findOrganizationById(id: string, db: Db = prisma) {
  return db.organization.findUnique({ where: { id } });
}

export function updateOrganizationSettings(
  id: string,
  data: {
    preferredCurrency?: string | null;
    alternateCurrency?: string | null;
    defaultPhoneCountryCode?: string | null;
    timezone?: string;
  },
  db: Db = prisma,
) {
  return db.organization.update({ where: { id }, data });
}

// Las monedas configuradas de TODAS las organizaciones — lo que el worker de
// cotizaciones tiene que buscar. Sin deduplicar a propósito: eso es del
// caller (fetchAndStoreExchangeRates), que además excluye USD.
export function findOrganizationsWithConfiguredCurrency(db: Db = prisma) {
  return db.organization.findMany({
    where: {
      OR: [{ preferredCurrency: { not: null } }, { alternateCurrency: { not: null } }],
    },
    select: { preferredCurrency: true, alternateCurrency: true },
  });
}

// La cotización MÁS RECIENTE (mayor rateDate) por cada moneda destino, base
// USD. `distinct` + `orderBy` es el idiom de Prisma para "última fila por
// grupo": el orderBy tiene que empezar por el campo del distinct, y dentro de
// cada grupo la primera fila que ve es la de rateDate más alto. Devuelve []
// sin consultar si no hay monedas que buscar.
export function findLatestExchangeRates(targetCurrencies: string[], db: Db = prisma) {
  if (targetCurrencies.length === 0) {
    return Promise.resolve([]);
  }
  return db.exchangeRate.findMany({
    where: { baseCurrency: "USD", targetCurrency: { in: targetCurrencies } },
    distinct: ["targetCurrency"],
    orderBy: [{ targetCurrency: "asc" }, { rateDate: "desc" }],
  });
}

/** El rubro de la organización (AUTOMOTORA si no existe, el default de la
 *  columna). Lo usa el resumen de una conversación para hablar del equipo
 *  que corresponde. */
export async function findRubroDeLaOrganizacion(
  organizationId: string,
  db: Db = prisma,
): Promise<OrganizationIndustry> {
  const org = await db.organization.findUnique({
    where: { id: organizationId },
    select: { industry: true },
  });
  return org?.industry ?? "AUTOMOTORA";
}

/** La zona horaria de la organización (UTC si no existe). La usan las tareas
 *  que crean las reglas para vencer al final del día local. */
export async function findZonaDeLaOrganizacion(
  organizationId: string,
  db: Db = prisma,
): Promise<string> {
  const org = await db.organization.findUnique({
    where: { id: organizationId },
    select: { timezone: true },
  });
  return org?.timezone ?? "UTC";
}
