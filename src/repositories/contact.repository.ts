import {
  Prisma,
  type LeadUrgency,
  type LifecycleStage,
  type VehicleInterestSource,
} from "@prisma/client";
import { prisma, type Db } from "../lib/prisma";

export interface ContactFilters {
  search?: string;
  // Si `search` parece un teléfono: lo que se busca dentro de Contact.phone
  // (variantesDeBusquedaDeTelefono, lib/telefono.ts). Lo arma el service, que
  // sabe el país de la organización.
  telefonosABuscar?: string[];
  firstName?: string;
  lastName?: string;
  email?: string;
  companyId?: string;
  ownerId?: string;
  lifecycleStage?: LifecycleStage;
  source?: string;
  // La vista "Clientes" (ítem 184): deja afuera estos ids, los de las
  // consultas sin identificar (consultasSinIdentificar.repository.ts).
  excludeIds?: string[];
}

export type ContactSortBy = "firstName" | "lastName" | "createdAt" | "lifecycleStage";
export type SortOrder = "asc" | "desc";

// organizationId siempre obligatorio y deletedAt: null siempre presente en
// lecturas — el único lugar donde se arma el filtro multi-tenant + soft
// delete para esta entidad, para que findMany/count nunca puedan divergir.
//
// `search` (OR entre firstName/lastName/email, y el teléfono si el texto
// parece uno) y los filtros específicos
// conviven en el mismo objeto: Prisma combina con AND implícito los campos
// de un mismo nivel, así que "search AND filtros adicionales" sale gratis
// sin necesitar un `AND: [...]` explícito.
// Las palabras de una búsqueda, sin vacías. Un texto de solo espacios queda
// como una sola "palabra" igual al texto, como antes.
function palabrasDeBusqueda(search: string): string[] {
  const palabras = search.split(/\s+/).filter((p) => p !== "");
  return palabras.length > 0 ? palabras : [search];
}

function enAlgunCampoDelNombre(palabra: string): Prisma.ContactWhereInput {
  return {
    OR: [
      { firstName: { contains: palabra, mode: "insensitive" } },
      { lastName: { contains: palabra, mode: "insensitive" } },
      { email: { contains: palabra, mode: "insensitive" } },
    ],
  };
}

function buildWhere(organizationId: string, filters: ContactFilters): Prisma.ContactWhereInput {
  return {
    organizationId,
    deletedAt: null,
    ...(filters.search
      ? {
          OR: [
            // Palabra por palabra (CB-8 de la prueba general, 08/12/2026): cada
            // una tiene que estar en el nombre, el apellido o el email, así
            // "Ana María Pérez" encuentra a quien tiene "Ana María" de nombre y
            // "Pérez" de apellido. Con una sola palabra es lo mismo que antes.
            { AND: palabrasDeBusqueda(filters.search).map(enAlgunCampoDelNombre) },
            ...(filters.telefonosABuscar ?? []).map((t) => ({ phone: { contains: t } })),
          ],
        }
      : {}),
    ...(filters.firstName
      ? { firstName: { contains: filters.firstName, mode: "insensitive" } }
      : {}),
    ...(filters.lastName ? { lastName: { contains: filters.lastName, mode: "insensitive" } } : {}),
    ...(filters.email ? { email: { contains: filters.email, mode: "insensitive" } } : {}),
    ...(filters.companyId ? { companyId: filters.companyId } : {}),
    ...(filters.ownerId ? { ownerId: filters.ownerId } : {}),
    ...(filters.lifecycleStage ? { lifecycleStage: filters.lifecycleStage } : {}),
    ...(filters.source ? { source: filters.source } : {}),
    ...(filters.excludeIds && filters.excludeIds.length > 0
      ? { id: { notIn: filters.excludeIds } }
      : {}),
  };
}

function buildOrderBy(
  sortBy: ContactSortBy,
  sortOrder: SortOrder,
): Prisma.ContactOrderByWithRelationInput {
  switch (sortBy) {
    case "firstName":
      return { firstName: sortOrder };
    case "lastName":
      return { lastName: sortOrder };
    case "lifecycleStage":
      return { lifecycleStage: sortOrder };
    case "createdAt":
    default:
      return { createdAt: sortOrder };
  }
}

// Lo que la ficha muestra del vehículo de interés: la unidad aunque se haya
// vendido o dado de baja (sin filtro de deletedAt), con su estado.
export const vehicleOfInterestSelect = {
  id: true,
  internalCode: true,
  make: true,
  model: true,
  trim: true,
  year: true,
  status: true,
  deletedAt: true,
} as const;

// El listado trae el resumen del vehículo de interés: lo muestra el detalle
// del contacto (ContactListPage), que es lo que ve un USER.
export function findManyContacts(
  organizationId: string,
  filters: ContactFilters,
  pagination: { skip: number; take: number },
  sort: { sortBy: ContactSortBy; sortOrder: SortOrder },
  db: Db = prisma,
) {
  return db.contact.findMany({
    where: buildWhere(organizationId, filters),
    orderBy: buildOrderBy(sort.sortBy, sort.sortOrder),
    skip: pagination.skip,
    take: pagination.take,
    include: { vehicleOfInterest: { select: vehicleOfInterestSelect } },
  });
}

// Las filas de una página de "Consultas sin identificar" (ítem 184), con el
// mismo include que el listado. El orden lo da quien llama (viene de la
// consulta cruda que eligió los ids).
export function findContactsByIds(organizationId: string, ids: string[], db: Db = prisma) {
  if (ids.length === 0) {
    return Promise.resolve([]);
  }
  return db.contact.findMany({
    where: { organizationId, deletedAt: null, id: { in: ids } },
    include: { vehicleOfInterest: { select: vehicleOfInterestSelect } },
  });
}

export function countContacts(organizationId: string, filters: ContactFilters, db: Db = prisma) {
  return db.contact.count({ where: buildWhere(organizationId, filters) });
}

export function findContactById(id: string, organizationId: string, db: Db = prisma) {
  return db.contact.findFirst({
    where: { id, organizationId, deletedAt: null },
  });
}

// findContactById más el resumen del vehículo de interés: el GET de la ficha.
export function findContactWithVehicleOfInterest(
  id: string,
  organizationId: string,
  db: Db = prisma,
) {
  return db.contact.findFirst({
    where: { id, organizationId, deletedAt: null },
    include: {
      vehicleOfInterest: { select: vehicleOfInterestSelect },
      // Borrado de datos personales: quién lo hizo, para la ficha.
      personalDataErasedBy: { select: { id: true, fullName: true } },
    },
  });
}

// El agente carga el vehículo de interés SOLO si está vacío o si lo había
// cargado él: la condición va en el WHERE, así que una persona que lo carga
// a la vez gana sin carrera. count 0 = lo tiene cargado una persona (o el
// contacto no existe: quien llama ya lo leyó).
export function setVehicleOfInterestFromAgent(
  id: string,
  organizationId: string,
  vehicleId: string,
  db: Db = prisma,
) {
  return db.contact.updateMany({
    where: {
      id,
      organizationId,
      deletedAt: null,
      OR: [{ vehicleOfInterestSetBy: null }, { vehicleOfInterestSetBy: "AGENT" }],
    },
    data: { vehicleOfInterestId: vehicleId, vehicleOfInterestSetBy: "AGENT" },
  });
}

// Mismo shape que findContactById, SIN el filtro de deletedAt — M-18 de
// docs-privados/auditoria-2026-08-29.md (local, no está en GitHub). Existe para UN solo consumidor: el pre-chequeo
// de erasePersonalData. El borrado de datos personales (D2-4) y el soft delete
// son dos conceptos distintos —existencia del dato contra visibilidad del
// registro, ver erasePersonalDataFromContact más abajo— y el caso más común en
// la práctica es justamente que se pidan los dos: alguien pide que su ficha se
// oculte y DESPUÉS que sus datos se destruyan, o al revés. Con el filtro de
// deletedAt, el segundo pedido respondía 404 y los datos seguían ahí.
//
// list/get/update/delete siguen usando findContactById y tienen que seguir
// tratando un contacto soft-deleteado como "no encontrado": eso no cambia. El
// aislamiento sigue siendo organizationId en el WHERE, igual que arriba.
export function findContactByIdIncludingDeleted(
  id: string,
  organizationId: string,
  db: Db = prisma,
) {
  return db.contact.findFirst({
    where: { id, organizationId },
  });
}

// A qué contacto se unió este, si se unió (contactMerge.service.ts): solo el
// puntero. null si el contacto sigue vivo, no existe, o se dio de baja sin
// unirse a nadie.
export async function findContactoAlQueSeUnio(
  id: string,
  organizationId: string,
  db: Db = prisma,
): Promise<string | null> {
  const contacto = await db.contact.findFirst({
    where: { id, organizationId },
    select: { deletedAt: true, mergedIntoId: true },
  });
  return contacto?.deletedAt ? contacto.mergedIntoId : null;
}

// El contacto de un número de WhatsApp (ítem 81): el de la organización cuyo
// teléfono, SIN nada que no sea dígito, coincide con `digits`. Se comparan
// dígitos en los dos lados porque Contact.phone tiene filas anteriores a F5
// cargadas por una persona o una importación (`+598 99 123 456`,
// `59899123456`...) y el wa_id de Meta llega pelado (`59899123456`). NO se
// reconcilian prefijos locales (un `099...` sin código de país no matchea),
// porque adivinar el país sería peor que crear un contacto nuevo — la misma
// regla que lib/telefono.ts.
//
// CUÁL, SI HAY MÁS DE UNO — F5 de docs-privados/prueba-en-vivo-2026-09-29.md (local, no está en GitHub). Desde F5
// no se puede crear un teléfono duplicado, pero quedan los de antes, y la
// prueba en vivo mostró un entrante asociado a un contacto viejo en vez de al
// que esperaba quien probaba. El criterio es explícito y determinístico:
//   1. el que tenga la conversación de WhatsApp más reciente (por
//      last_message_at, o created_at si todavía no tiene mensajes): es con
//      quien se está hablando, y el hilo sigue donde quedó;
//   2. si ninguno tiene conversación de WhatsApp, el creado primero;
//   3. el id desempata, para que dos llamadas den siempre el mismo.
// La ingesta usa la misma función para elegir con qué contacto fusionar un
// teléfono repetido, así que los dos caminos eligen el mismo.
//
// Recorre los contactos de la organización sin índice: es un webhook por
// mensaje entrante sobre las filas de UNA organización, y un índice funcional
// sobre regexp_replace(phone) se agrega cuando haga falta, no antes.
// Excluye los soft-deleteados, igual que findContactById.
export async function findContactIdByNormalizedPhone(
  organizationId: string,
  digits: string,
  db: Db = prisma,
): Promise<string | null> {
  const filas = await db.$queryRaw<{ id: string }[]>`
    SELECT c.id FROM contacts c
    LEFT JOIN LATERAL (
      SELECT MAX(COALESCE(cv.last_message_at, cv.created_at)) AS ultima
      FROM conversations cv
      WHERE cv.organization_id = c.organization_id
        AND cv.contact_id = c.id
        AND cv.channel = 'WHATSAPP'
    ) wa ON true
    WHERE c.organization_id = ${organizationId}::uuid
      AND c.deleted_at IS NULL
      AND c.phone IS NOT NULL
      AND regexp_replace(c.phone, '[^0-9]', '', 'g') = ${digits}
    ORDER BY wa.ultima DESC NULLS LAST, c.created_at ASC, c.id ASC
    LIMIT 1
  `;
  return filas[0]?.id ?? null;
}

// ¿Hay OTRO contacto no eliminado de la organización con ese teléfono? — el
// chequeo de duplicado de F5 para el POST y el PATCH de /api/contacts. Compara
// por dígitos, igual que findContactIdByNormalizedPhone: un `59894000111`
// viejo choca contra un `+59894000111` nuevo. `excludeId` es el propio
// contacto en un PATCH (guardar su mismo número no es un duplicado).
//
// Solo es correcto bajo lockOrganizationForUpdate: no hay índice único que lo
// respalde (sería sobre una expresión, y hoy hay duplicados que lo impedirían
// crear), así que la serialización la da el lock, no la base.
export async function existsOtherContactWithPhone(
  organizationId: string,
  digits: string,
  excludeId: string | null,
  db: Db,
): Promise<boolean> {
  const filas = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM contacts
    WHERE organization_id = ${organizationId}::uuid
      AND deleted_at IS NULL
      AND phone IS NOT NULL
      AND regexp_replace(phone, '[^0-9]', '', 'g') = ${digits}
      AND (${excludeId}::uuid IS NULL OR id <> ${excludeId}::uuid)
    LIMIT 1
  `;
  return filas.length > 0;
}

// El contacto no eliminado con ese email, con la misma comparación que el
// índice contacts_org_email_unique (lower(email)). Lo usa la promoción (F5)
// para decidir, ANTES del upsert, si el email ya identifica a alguien o si el
// teléfono es la única pista.
export async function findContactIdByEmail(
  organizationId: string,
  email: string,
  db: Db = prisma,
): Promise<string | null> {
  const filas = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM contacts
    WHERE organization_id = ${organizationId}::uuid
      AND deleted_at IS NULL
      AND email IS NOT NULL
      AND lower(email) = lower(${email})
    LIMIT 1
  `;
  return filas[0]?.id ?? null;
}

export interface CreateContactData {
  organizationId: string;
  companyId: string | null;
  ownerId: string | null;
  firstName: string;
  lastName: string;
  email?: string | null;
  phone?: string | null;
  jobTitle?: string | null;
  lifecycleStage?: LifecycleStage;
  source?: string | null;
  // B6: los valores de los campos personalizados, ya validados (service).
  customFields?: Prisma.InputJsonValue;
  // ISSUE-010: el nombre lo puso el canal (el perfil de WhatsApp).
  nameSetByChannel?: boolean;
}

export function createContact(data: CreateContactData, db: Db = prisma) {
  return db.contact.create({ data });
}

export interface UpdateContactData {
  // Vehículo de interés: los dos juntos (CHECK). Ver setVehicleOfInterestFromAgent.
  vehicleOfInterestId?: string | null;
  vehicleOfInterestSetBy?: VehicleInterestSource | null;
  companyId?: string | null;
  ownerId?: string;
  firstName?: string;
  lastName?: string;
  email?: string | null;
  phone?: string | null;
  jobTitle?: string | null;
  lifecycleStage?: LifecycleStage;
  source?: string | null;
  // B6: el JSON entero que queda (el service ya mezcló y validó).
  customFields?: Prisma.InputJsonValue;
  // ISSUE-010: una persona editó el nombre: deja de ser el del canal.
  nameSetByChannel?: boolean;
}

// B6: la escritura del agente sobre los campos personalizados, y NADA más
// del contacto (mismo criterio que updateLeadQualification: una puerta propia
// para que la tool no pueda tocar el resto). El JSON ya viene validado y
// mezclado por el service.
export function updateContactCustomFields(
  id: string,
  organizationId: string,
  customFields: Prisma.InputJsonValue,
  db: Db = prisma,
) {
  return db.contact.updateMany({
    where: { id, organizationId, deletedAt: null },
    data: { customFields },
  });
}

// ---------------------------------------------------------------------------
// Las OPCIONES de un campo personalizado de lista en los contactos. El valor
// de un SELECT es un string y el de un MULTI_SELECT un arreglo de strings
// (utils/camposPersonalizados.ts); las cuatro funciones de abajo tratan los
// dos. Recorren los contactos de UNA organización sin índice, como
// findContactIdByNormalizedPhone: son operaciones de un ADMIN al guardar un
// campo, no un camino caliente. Ninguna toca updated_at a propósito: cambiar
// el catálogo no es una edición del contacto, y reordenaría los listados.
// ---------------------------------------------------------------------------

// Cuántos contactos vigentes tienen cada opción: { opción: cantidad }. En un
// MULTI_SELECT, un contacto cuenta para cada opción que tiene elegida.
export async function countContactsByCustomFieldValue(
  organizationId: string,
  key: string,
  db: Db = prisma,
): Promise<Record<string, number>> {
  const filas = await db.$queryRaw<{ valor: string; total: number }[]>`
    SELECT v.valor, count(DISTINCT c.id)::int AS total
    FROM contacts c
    CROSS JOIN LATERAL (
      SELECT c.custom_fields->>${key}::text AS valor
      WHERE jsonb_typeof(c.custom_fields->${key}::text) = 'string'
      UNION ALL
      SELECT e.valor
      FROM jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(c.custom_fields->${key}::text) = 'array'
             THEN c.custom_fields->${key}::text ELSE '[]'::jsonb END
      ) AS e(valor)
    ) v
    WHERE c.organization_id = ${organizationId}::uuid
      AND c.deleted_at IS NULL
    GROUP BY v.valor
  `;
  return Object.fromEntries(filas.map((fila) => [fila.valor, fila.total]));
}

// Aplica un MAPEO { opciónVieja: [opcionesNuevas] } a los valores de los
// contactos (renombres y decisiones sobre opciones eliminadas, ver
// mapeoDeCambiosDeOpciones): [] saca la opción (en un SELECT, borra el
// valor), una la reemplaza, varias (MULTI_SELECT) la reemplazan por todas.
// UN solo UPDATE por tipo de valor, para que un intercambio (A → B y B → A a
// la vez) no se pise a sí mismo. Incluye los contactos dados de baja: si
// alguno se restaura, tiene que volver con opciones que existan. Lo que no
// está en el mapeo no se toca; en un arreglo, las repetidas que pudiera
// producir el reemplazo se funden.
export async function applyCustomFieldOptionMapping(
  organizationId: string,
  key: string,
  mapeo: Record<string, string[]>,
  db: Db,
): Promise<void> {
  if (Object.keys(mapeo).length === 0) return;
  const mapa = JSON.stringify(mapeo);

  // Valores string (SELECT): el destino es el único elemento, o nada.
  await db.$executeRaw`
    UPDATE contacts c
    SET custom_fields = CASE
      WHEN jsonb_array_length(m.hacia) = 0 THEN c.custom_fields - ${key}::text
      ELSE jsonb_set(c.custom_fields, ARRAY[${key}::text], m.hacia -> 0)
    END
    FROM jsonb_each(${mapa}::jsonb) AS m(desde, hacia)
    WHERE c.organization_id = ${organizationId}::uuid
      AND jsonb_typeof(c.custom_fields->${key}::text) = 'string'
      AND c.custom_fields->>${key}::text = m.desde
  `;

  // Valores arreglo (MULTI_SELECT): cada elemento mapeado se reemplaza por
  // sus destinos (ninguno = se saca); el resto queda. Sin elementos, se borra
  // el valor entero.
  await db.$executeRaw`
    UPDATE contacts c
    SET custom_fields = CASE
      WHEN n.nuevo = '[]'::jsonb THEN c.custom_fields - ${key}::text
      ELSE jsonb_set(c.custom_fields, ARRAY[${key}::text], n.nuevo)
    END
    FROM (
      SELECT c2.id,
        COALESCE((
          SELECT jsonb_agg(DISTINCT s.v ORDER BY s.v)
          FROM (
            SELECT CASE WHEN m.hacia IS NULL THEN e.valor ELSE t.destino END AS v
            FROM jsonb_array_elements_text(c2.custom_fields->${key}::text) AS e(valor)
            LEFT JOIN LATERAL (SELECT ${mapa}::jsonb -> e.valor AS hacia) m ON true
            LEFT JOIN LATERAL jsonb_array_elements_text(m.hacia) AS t(destino)
              ON m.hacia IS NOT NULL
          ) s
          WHERE s.v IS NOT NULL
        ), '[]'::jsonb) AS nuevo
      FROM contacts c2
      WHERE c2.organization_id = ${organizationId}::uuid
        AND jsonb_typeof(c2.custom_fields->${key}::text) = 'array'
        AND c2.custom_fields->${key}::text ?| ARRAY(SELECT jsonb_object_keys(${mapa}::jsonb))
    ) n
    WHERE c.id = n.id AND c.organization_id = ${organizationId}::uuid
  `;
}

// SELECT → MULTI_SELECT: cada valor string pasa a un arreglo de uno.
export function convertCustomFieldValuesToArray(organizationId: string, key: string, db: Db) {
  return db.$executeRaw`
    UPDATE contacts
    SET custom_fields = jsonb_set(
      custom_fields, ARRAY[${key}::text], jsonb_build_array(custom_fields->${key}::text)
    )
    WHERE organization_id = ${organizationId}::uuid
      AND jsonb_typeof(custom_fields->${key}::text) = 'string'
  `;
}

// Cuántos contactos vigentes tienen MÁS de una opción elegida en un
// MULTI_SELECT: los que impiden volver a SELECT.
export async function countContactsWithSeveralOptions(
  organizationId: string,
  key: string,
  db: Db,
): Promise<number> {
  const filas = await db.$queryRaw<{ total: number }[]>`
    SELECT count(*)::int AS total
    FROM contacts
    WHERE organization_id = ${organizationId}::uuid
      AND deleted_at IS NULL
      AND jsonb_typeof(custom_fields->${key}::text) = 'array'
      AND jsonb_array_length(custom_fields->${key}::text) > 1
  `;
  return filas[0]?.total ?? 0;
}

// MULTI_SELECT → SELECT: un arreglo de uno pasa a ese valor; uno vacío se
// borra. Solo se llama con ningún contacto vigente con más de una (ver
// countContactsWithSeveralOptions); uno dado de baja que tuviera varias se
// queda con la primera.
export function convertCustomFieldValuesToScalar(organizationId: string, key: string, db: Db) {
  return db.$executeRaw`
    UPDATE contacts
    SET custom_fields = CASE
      WHEN jsonb_array_length(custom_fields->${key}::text) = 0 THEN custom_fields - ${key}::text
      ELSE jsonb_set(custom_fields, ARRAY[${key}::text], custom_fields->${key}::text -> 0)
    END
    WHERE organization_id = ${organizationId}::uuid
      AND jsonb_typeof(custom_fields->${key}::text) = 'array'
  `;
}

// Reemplaza el nombre de un contacto SOLO si sigue siendo `esperado`: el
// nombre provisorio que le puso el canal. La condición va en el WHERE y no en
// una lectura previa, para que un nombre que una persona o el agente cargaron
// mientras tanto no se pise nunca (count === 0 = ya tenía otro nombre).
export function replaceContactNameIfUnchanged(
  id: string,
  organizationId: string,
  esperado: { firstName: string; lastName: string },
  nuevo: { firstName: string; lastName: string },
  db: Db = prisma,
) {
  return db.contact.updateMany({
    where: {
      id,
      organizationId,
      deletedAt: null,
      firstName: esperado.firstName,
      lastName: esperado.lastName,
    },
    data: nuevo,
  });
}

// updateMany en vez de update: el WHERE efectivo tiene que exigir
// organizationId además de id (M4) — la escritura en sí es la garantía de
// aislamiento, no solo el pre-check del service. count === 0 se traduce a
// 404 en el service.
// soloConDatos: la escritura misma exige que el contacto no tenga los datos
// personales borrados (utils/contactoBorrado.ts). Lo usa el PATCH de una
// persona; un borrado que confirma justo antes deja count 0 en vez de pisarse.
export function updateContact(
  id: string,
  organizationId: string,
  data: UpdateContactData,
  db: Db = prisma,
  soloConDatos = false,
) {
  return db.contact.updateMany({
    where: { id, organizationId, ...(soloConDatos ? { personalDataErasedAt: null } : {}) },
    data,
  });
}

// Dentro de una transacción que le agrega algo al contacto (un turno): toma
// su fila en modo compartido y dice si tiene los datos personales borrados.
// FOR SHARE ordena contra el borrado, que actualiza esa fila primero: o el
// borrado espera a que esta transacción termine, o esta ve el borrado ya
// confirmado. Sin fila (no existe en la organización) devuelve false: ese caso
// lo resuelve quien llama.
export async function tieneLosDatosBorradosConLaFilaTomada(
  id: string,
  organizationId: string,
  db: Db,
): Promise<boolean> {
  const filas = await db.$queryRaw<{ borrado: boolean }[]>`
    SELECT personal_data_erased_at IS NOT NULL AS borrado
    FROM contacts
    WHERE id = ${id}::uuid AND organization_id = ${organizationId}::uuid
    FOR SHARE`;
  return filas[0]?.borrado ?? false;
}

// Ítem 157 de docs/matriz-de-datos-crm.md: el contacto de una oportunidad que
// se gana pasa a CUSTOMER. Condicionado en la escritura: uno que ya es
// CUSTOMER no se reescribe (no mueve updatedAt), y uno dado de baja no se toca.
export function markContactAsCustomer(id: string, organizationId: string, db: Db) {
  return db.contact.updateMany({
    where: { id, organizationId, deletedAt: null, lifecycleStage: { not: "CUSTOMER" } },
    data: { lifecycleStage: "CUSTOMER" },
  });
}

export function softDeleteContact(id: string, organizationId: string, db: Db = prisma) {
  return db.contact.updateMany({
    where: { id, organizationId },
    data: { deletedAt: new Date() },
  });
}

// ---------------------------------------------------------------------------
// Calificación del lead (columnas lead* de Contact, migración 20260912120000).
// Escritura APARTE de updateContact, a propósito: UpdateContactData es el
// contrato del PATCH de un humano y no expone estos campos; el único que los
// escribe es qualifyLead (contact.service.ts), desde las tools create_lead /
// update_lead del agente de IA. Que sean dos funciones es lo que garantiza
// que el agente no pueda tocar, por esta vía, nada que no sea calificación —
// ni lifecycleStage, ni customFields, ni el resto de Contact.
// ---------------------------------------------------------------------------
export interface UpdateLeadQualificationData {
  // Ítem 116: los tres datos de identidad que el contacto dice por el canal.
  // No son calificación, pero entran por el mismo camino porque llegan en la
  // misma frase ("soy Diego Ramírez, mi mail es..."). Quién puede pisarlos y
  // cuándo lo decide qualifyLead, no este repositorio.
  firstName?: string;
  lastName?: string;
  // ISSUE-010: el agente reemplazó el nombre del canal (una sola vez).
  nameSetByChannel?: boolean;
  email?: string;
  // Ya normalizado por el service.
  phone?: string;
  leadScore?: number;
  leadIntent?: string;
  leadServiceOfInterest?: string;
  leadUrgency?: LeadUrgency;
  leadBudgetAmount?: number;
  leadBudgetCurrency?: string;
  leadLocation?: string;
  // Ya concatenado / ya mergeado por el service: acá se escribe tal cual.
  leadNotes?: string;
  leadAiData?: Prisma.InputJsonValue;
}

// updateMany: el WHERE exige organizationId además de id (M4), y deletedAt
// null — un contacto borrado no se califica.
export function updateLeadQualification(
  id: string,
  organizationId: string,
  data: UpdateLeadQualificationData,
  db: Db = prisma,
) {
  return db.contact.updateMany({ where: { id, organizationId, deletedAt: null }, data });
}

// La intención que el backend anota solo, a partir de una búsqueda del agente
// (ver guardarIntencionDeBusqueda en agentTools.service.ts). La condición
// "todavía no tiene intención" va en el WHERE y no en un chequeo previo: si el
// modelo, un vendedor o una importación la escribió en el medio, el UPDATE no
// encuentra la fila y no pisa nada. count 0 = no se escribió.
export function setLeadIntentIfEmpty(
  id: string,
  organizationId: string,
  leadIntent: string,
  db: Db = prisma,
) {
  return db.contact.updateMany({
    where: {
      id,
      organizationId,
      deletedAt: null,
      OR: [{ leadIntent: null }, { leadIntent: "" }],
    },
    data: { leadIntent },
  });
}

// ---------------------------------------------------------------------------
// PROMOCIÓN DESDE STAGING (ítem 4 de docs/ingestion-architecture.md).
//
// Es la única escritura de `contacts` que no viene de un usuario autenticado, y
// la única que usa SQL crudo. Las dos cosas están relacionadas.
//
// POR QUÉ NO PUEDE SER prisma.contact.upsert(). La nota 9.5 lo anticipó y es
// literal: `upsert` exige que el criterio de conflicto sea un único DECLARADO
// EN EL DSL, y `contacts_org_email_unique` es un índice PARCIAL (vive en la
// migración, invisible para Prisma) y desde M-13 además SOBRE EXPRESIÓN
// (lower(email)). Ninguna de las dos formas es expresable en schema.prisma, así
// que para Prisma ese índice no existe.
//
// Y §4 es tajante en que tiene que ser upsert y no insert: "un insert ciego
// revienta contra esa restricción en cuanto llegue el segundo formulario del
// mismo lead, que es el caso normal, no el borde".
//
// LA VENTAJA QUE 9.5 SEÑALA Y QUE ACÁ SE COBRA: la búsqueda ocurre DENTRO de la
// misma sentencia, así que no hay un `lower()` que alguien pueda olvidar en un
// camino de lectura separado, y no hay ventana entre "busqué" y "escribí" en la
// que otra promoción del mismo email pueda colarse.
//
// LA POLÍTICA DE MERGE DE §4 ESTÁ EN EL `DO UPDATE SET`, NO EN TYPESCRIPT:
//
//   - "Un campo entrante nulo o vacío NUNCA pisa un valor existente en el CRM"
//     y "un campo entrante con valor sí actualiza si el existente es nulo" son
//     LA MISMA REGLA vista desde los dos lados, y las dos las expresa
//     exactamente COALESCE(contacts.campo, excluded.campo): si el CRM tiene
//     algo, gana; si no, entra lo que llegó. El vacío ya se convirtió en
//     ausente en ingestContact.schema.ts, antes de llegar acá.
//   - "Si ambos tienen valor y difieren, se conserva el del CRM" es el mismo
//     COALESCE. El "y se deja registro" no puede vivir en SQL: lo arma el
//     service comparando la fila devuelta contra el candidato (ver abajo).
//   - lifecycleStage NO APARECE en el SET, ni en la lista de columnas del
//     INSERT: la ingesta no lo escribe nunca. Al crear queda el default LEAD de
//     la columna.
//
// `email` TAMPOCO SE ACTUALIZA, y es deliberado: el conflicto se resolvió por
// lower(email), así que el entrante puede diferir solo en mayúsculas. §9.6 dice
// que se guarda lo que la persona escribió, así que la fila del CRM conserva su
// grafía.
// ---------------------------------------------------------------------------

export interface PromoteContactData {
  organizationId: string;
  firstName: string;
  lastName: string;
  email?: string;
  phone?: string;
  jobTitle?: string;
  // Qué se escribe en Contact.source — ver la decisión en promotion.service.ts.
  source: string;
}

export interface PromotedContact {
  id: string;
  firstName: string;
  lastName: string;
  email: string | null;
  phone: string | null;
  jobTitle: string | null;
  source: string | null;
  // true = la fila ya existía y se actualizó; false = se creó.
  actualizado: boolean;
}

// `xmax <> 0` es la forma estándar de distinguir INSERT de UPDATE en un
// ON CONFLICT: en una fila recién insertada xmax es 0, y en una actualizada
// lleva el id de la transacción que la tocó. Es información del sistema, no una
// columna nuestra, y solo se usa para reportar e informar las notas — ninguna
// decisión de datos depende de ella, así que el caso raro (una fila bloqueada
// por una transacción abortada) no puede corromper nada.
interface FilaPromovida {
  id: string;
  first_name: string;
  last_name: string;
  email: string | null;
  phone: string | null;
  job_title: string | null;
  source: string | null;
  actualizado: boolean;
}

function aPromotedContact(fila: FilaPromovida): PromotedContact {
  return {
    id: fila.id,
    firstName: fila.first_name,
    lastName: fila.last_name,
    email: fila.email,
    phone: fila.phone,
    jobTitle: fila.job_title,
    source: fila.source,
    actualizado: fila.actualizado,
  };
}

export async function promoteContact(
  data: PromoteContactData,
  db: Db = prisma,
): Promise<PromotedContact> {
  // SIN EMAIL NO HAY DEDUPLICACIÓN POSIBLE, y §4 lo decide explícitamente:
  // "Contactos sin email no se deduplican automáticamente. Se promueven como
  // nuevos y se marcan para revisión manual."
  //
  // El índice es parcial —WHERE email IS NOT NULL— así que un ON CONFLICT acá
  // no tendría contra qué arbitrar: Postgres rechazaría la sentencia. Es un
  // INSERT liso, a propósito y por construcción. La marca de revisión manual la
  // agrega el service.
  if (data.email === undefined) {
    const filas = await db.$queryRaw<FilaPromovida[]>`
      INSERT INTO contacts (
        organization_id, first_name, last_name, phone, job_title, source,
        created_at, updated_at
      )
      VALUES (
        ${data.organizationId}::uuid,
        ${data.firstName},
        ${data.lastName},
        ${data.phone ?? null},
        ${data.jobTitle ?? null},
        ${data.source},
        now(), now()
      )
      RETURNING
        id, first_name, last_name, email, phone, job_title, source,
        (xmax <> 0) AS actualizado
    `;
    return aPromotedContact(filas[0]);
  }

  // El predicado del ON CONFLICT repite el del índice palabra por palabra
  // porque Postgres infiere el índice a partir de él. Si dejara de coincidir
  // —por ejemplo si alguien cambiara el índice y no esto— Postgres respondería
  // "no unique or exclusion constraint matching the ON CONFLICT specification"
  // en vez de elegir otro índice en silencio. Falla ruidoso, que es lo que se
  // quiere.
  //
  // `deleted_at IS NULL` en el predicado tiene una consecuencia real: un
  // contacto con ese email pero borrado (soft delete) NO entra en conflicto, así
  // que la promoción crea uno nuevo en vez de resucitar el borrado. Es el
  // comportamiento que el índice ya definía para el camino HTTP; la promoción
  // no lo cambia.
  const filas = await db.$queryRaw<FilaPromovida[]>`
    INSERT INTO contacts (
      organization_id, first_name, last_name, email, phone, job_title, source,
      created_at, updated_at
    )
    VALUES (
      ${data.organizationId}::uuid,
      ${data.firstName},
      ${data.lastName},
      ${data.email},
      ${data.phone ?? null},
      ${data.jobTitle ?? null},
      ${data.source},
      now(), now()
    )
    ON CONFLICT (organization_id, lower(email))
      WHERE email IS NOT NULL AND deleted_at IS NULL
    DO UPDATE SET
      first_name = COALESCE(contacts.first_name, excluded.first_name),
      last_name  = COALESCE(contacts.last_name,  excluded.last_name),
      phone      = COALESCE(contacts.phone,      excluded.phone),
      job_title  = COALESCE(contacts.job_title,  excluded.job_title),
      source     = COALESCE(contacts.source,     excluded.source),
      updated_at = now()
    RETURNING
      id, first_name, last_name, email, phone, job_title, source,
      (xmax <> 0) AS actualizado
  `;

  return aPromotedContact(filas[0]);
}

// La otra mitad de la deduplicación de la ingesta (F5): el candidato no trae un
// email que ya exista, pero su TELÉFONO ya es de un contacto. Se trata igual
// que el email repetido de promoteContact: es la misma persona, y se fusiona
// con las mismas reglas del ON CONFLICT de arriba —COALESCE campo por campo,
// "un campo del CRM nunca se pisa"— incluido el email, que acá sí puede
// completarse si el contacto no tenía uno.
//
// Mismo RETURNING que promoteContact para que el service compare el candidato
// contra la fila real (detectarConflictos). `actualizado` es true por
// construcción: esto nunca inserta. Si la fila se borró entre la búsqueda y
// esta escritura, no devuelve nada y el caller decide (bajo el lock de la
// organización, que es como se llama, no puede pasar).
export async function mergeIntoContact(
  id: string,
  data: PromoteContactData,
  db: Db,
): Promise<PromotedContact | null> {
  const filas = await db.$queryRaw<FilaPromovida[]>`
    UPDATE contacts SET
      email      = COALESCE(email,     ${data.email ?? null}),
      phone      = COALESCE(phone,     ${data.phone ?? null}),
      job_title  = COALESCE(job_title, ${data.jobTitle ?? null}),
      source     = COALESCE(source,    ${data.source}),
      updated_at = now()
    WHERE id = ${id}::uuid
      AND organization_id = ${data.organizationId}::uuid
      AND deleted_at IS NULL
    RETURNING
      id, first_name, last_name, email, phone, job_title, source,
      true AS actualizado
  `;
  return filas[0] ? aPromotedContact(filas[0]) : null;
}

// ---------------------------------------------------------------------------
// BORRADO DE DATOS PERSONALES A PEDIDO — hallazgo D2-4 de
// docs-privados/review-fase2-2026-08-28.md (local, no está en GitHub).
//
// NO ES EL SOFT DELETE, y la diferencia es el punto entero:
//
//   softDeleteContact   -> escribe deletedAt. Saca la fila de la vista. Los
//                          datos siguen ahí. REVERSIBLE.
//   erasePersonalData   -> destruye los datos personales. La fila queda.
//                          IRREVERSIBLE.
//
// Son dos conceptos distintos —visibilidad del registro contra existencia del
// dato— y esta función deliberadamente NO toca deletedAt: un contacto puede
// pedir el borrado de sus datos sin que la organización pierda el registro de
// que la oportunidad existió.
//
// POR QUÉ ANONIMIZA Y NO BORRA LA FILA: `Opportunity` y `Activity` referencian
// `contacts` por FK. Borrar la fila rompería historial de negocio de la
// organización, que no es dato de la persona.
//
// POR QUÉ email VA A NULL Y NO A UN MARCADOR, que es la decisión con filo acá:
// existe el único parcial `contacts_org_email_unique` sobre
// (organization_id, lower(email)) WHERE email IS NOT NULL. Con un marcador
// fijo, el SEGUNDO borrado de la misma organización chocaría contra ese índice
// y fallaría. NULL queda fuera del índice parcial por definición, así que la
// operación es repetible. phone y jobTitle van a NULL simplemente porque son
// nullable y no hay nada que preservar.
//
// firstName y lastName SÍ llevan marcador: son NOT NULL en el esquema, así que
// no hay opción de vaciarlos. El marcador es el MISMO para todos a propósito —
// STD-LEG-002 es explícito en que "la seudonimización no es anonimización": un
// valor único por contacto sería un identificador nuevo, no un borrado.
export const MARCADOR_DE_DATO_BORRADO = "[dato borrado]";

// Idempotente: correrla dos veces deja el mismo resultado y no falla. Un
// borrado a pedido que revienta cuando se repite obliga a quien lo opera a
// llevar la cuenta de qué ya pidió, y no gana nada a cambio.
export function erasePersonalDataFromContact(id: string, organizationId: string, db: Db = prisma) {
  return db.contact.updateMany({
    where: { id, organizationId },
    data: DATOS_BORRADOS,
  });
}

// Borrado completo (2026-10-12): además de la identidad, todo lo que se
// sabe de la persona como lead —lo que escribió el agente o una persona—, sus
// campos personalizados y el vehículo de interés (los dos campos juntos: CHECK
// contacts_vehicle_of_interest_set_by_check). Se queda lo que no la describe:
// etapa, fuente, fechas, dueño.
const DATOS_BORRADOS = {
  firstName: MARCADOR_DE_DATO_BORRADO,
  lastName: MARCADOR_DE_DATO_BORRADO,
  email: null,
  phone: null,
  jobTitle: null,
  leadScore: null,
  leadIntent: null,
  leadServiceOfInterest: null,
  leadUrgency: null,
  leadBudgetAmount: null,
  leadBudgetCurrency: null,
  leadLocation: null,
  leadNotes: null,
  leadAiData: Prisma.DbNull,
  customFields: Prisma.DbNull,
  noInterestNote: null,
  vehicleOfInterestId: null,
  vehicleOfInterestSetBy: null,
};

// ---------------------------------------------------------------------------
// BORRADO COMPLETO A PEDIDO DEL TITULAR (data-classification.md §5.2,
// 2026-10-12): lo que el contacto dejó fuera de su fila. Corre en la misma
// transacción que el resto del borrado (la recibe en `db`).
//
//   - mensajes de sus conversaciones: se BORRAN, con los turnos del agente que
//     los referencian (DAT-03 de docs-privados/auditoria-2026-10-21/informe.md,
//     local; decisión de Rocco del 23/10: la conversación queda vacía). Cada
//     conversación queda con un único mensaje AUTOMATION, la nota del sistema
//     (sin datos de la persona: fecha y quién borró). El costo de IA de esos
//     turnos NO se pierde: vive en llm_turn_usages, sin FK a la conversación
//     ni a los mensajes, sin contenido;
//   - conversaciones: sin brief ni hilo externo (en WhatsApp es su número), y
//     CERRADAS: una persona no puede responder a un hilo sin destino;
//   - sus tareas y notas: asunto al marcador, cuerpo a NULL;
//   - sus identidades de canal, de TODOS los canales (Instagram y Messenger
//     también: son ids de la persona);
//   - los seguimientos que todavía no salieron se cancelan (saldrían a un
//     contacto sin datos), y ninguno conserva su último error.
//
// Los turnos de la agenda (bookings; no los del agente, que se borran arriba)
// quedan como registro: no tienen texto propio y apuntan a un contacto ya
// anonimizado. Idempotente, como el resto del borrado.
// ---------------------------------------------------------------------------

export const MOTIVO_SEGUIMIENTO_CANCELADO_POR_BORRADO =
  "Cancelado: se borraron los datos personales del contacto";

export interface RastroBorrado {
  mensajes: number;
  conversaciones: number;
  trabajosDeEntrada: number;
  actividades: number;
  identidades: number;
  seguimientosCancelados: number;
}

// Cómo empieza la nota del sistema que queda en cada conversación: así la
// reconoce un borrado repetido. La arma notaDelBorrado (contact.service.ts).
export const PREFIJO_DE_LA_NOTA_DEL_BORRADO = "Datos borrados a pedido del titular";

export async function borrarRastroDelContacto(
  id: string,
  organizationId: string,
  // "Datos borrados a pedido del titular el <fecha> por <usuario>": el único
  // mensaje que queda en cada conversación. Lo arma el service.
  notaDelSistema: string,
  db: Db,
): Promise<RastroBorrado> {
  const deSusConversaciones = { organizationId, conversation: { contactId: id } };
  // Primero los turnos: es la única FK a messages (el entrante y la
  // respuesta). Un entrante todavía sin turno tampoco se procesa: su job se
  // va con él.
  const trabajos = await db.agentInboundJob.deleteMany({
    where: {
      organizationId,
      OR: [
        { message: { conversation: { contactId: id } } },
        { responseMessage: { conversation: { contactId: id } } },
      ],
    },
  });
  // Al repetir el borrado, la nota que ya está se conserva tal cual y solo se
  // agrega donde falte. Se la reconoce por quién la escribió y cómo empieza,
  // NO por el texto entero (revisión de #585): si entre un borrado y otro
  // cambia el nombre de quien lo hizo, o la zona de la organización, el texto
  // rearmado sería otro y la nota original se perdería.
  const unaNota = {
    senderType: "AUTOMATION" as const,
    content: { startsWith: PREFIJO_DE_LA_NOTA_DEL_BORRADO },
  };
  const mensajes = await db.message.deleteMany({
    where: { ...deSusConversaciones, NOT: unaNota },
  });
  // lastMessageAt NO cambia (revisión de #585): con la fecha del borrado, la
  // conversación subía al principio de la bandeja sin que nadie escribiera.
  const conversaciones = await db.conversation.updateMany({
    where: { organizationId, contactId: id },
    data: {
      brief: null,
      briefEditedByUserId: null,
      externalThreadId: null,
      status: "CLOSED",
    },
  });
  const sinNota = await db.conversation.findMany({
    where: { organizationId, contactId: id, messages: { none: unaNota } },
    select: { id: true },
  });
  if (sinNota.length > 0) {
    await db.message.createMany({
      data: sinNota.map((c) => ({
        organizationId,
        conversationId: c.id,
        direction: "OUTBOUND" as const,
        senderType: "AUTOMATION" as const,
        content: notaDelSistema,
      })),
    });
  }
  const actividades = await db.activity.updateMany({
    where: { organizationId, contactId: id },
    data: { subject: MARCADOR_DE_DATO_BORRADO, body: null },
  });
  const identidades = await db.contactChannelIdentity.deleteMany({
    where: { organizationId, contactId: id },
  });

  const pendientes = { organizationId, contactId: id, status: "PENDING" as const };
  const cancelado = {
    status: "CANCELLED" as const,
    lastError: MOTIVO_SEGUIMIENTO_CANCELADO_POR_BORRADO,
  };
  const qr = await db.qrFollowUp.updateMany({ where: pendientes, data: cancelado });
  const consultas = await db.inquiryFollowUp.updateMany({ where: pendientes, data: cancelado });
  const cupones = await db.discountVoucherFollowUp.updateMany({
    where: pendientes,
    data: cancelado,
  });
  const yaSalidos = {
    organizationId,
    contactId: id,
    lastError: { not: MOTIVO_SEGUIMIENTO_CANCELADO_POR_BORRADO },
  };
  await db.qrFollowUp.updateMany({ where: yaSalidos, data: { lastError: null } });
  await db.inquiryFollowUp.updateMany({ where: yaSalidos, data: { lastError: null } });
  await db.discountVoucherFollowUp.updateMany({ where: yaSalidos, data: { lastError: null } });

  return {
    mensajes: mensajes.count,
    conversaciones: conversaciones.count,
    trabajosDeEntrada: trabajos.count,
    actividades: actividades.count,
    identidades: identidades.count,
    seguimientosCancelados: qr.count + consultas.count + cupones.count,
  };
}

// ---------------------------------------------------------------------------
// DAT-03 (docs-privados/auditoria-2026-10-21/informe.md, local): lo que se
// escribió sobre la persona en la VENTA. Las filas quedan (son historial del
// negocio y alimentan reportes); el texto libre se va:
//
//   - sus oportunidades: título al marcador, motivo de pérdida y financiera a
//     NULL. Monto, moneda, estado, etapa y fechas quedan;
//   - las cotizaciones de esas oportunidades: la descripción de cada línea al
//     marcador, los montos quedan (decisión de Rocco, 26/10: los totales no
//     cambian);
//   - las entregas: el texto de cada ítem del checklist al marcador, la tilde
//     queda;
//   - sus cupones: la etiqueta al marcador;
//   - las actividades colgadas SOLO de esas oportunidades (sin contactId: las
//     del contacto ya las limpia borrarRastroDelContacto).
// ---------------------------------------------------------------------------

export async function anonimizarVentaDelContacto(
  id: string,
  organizationId: string,
  db: Db,
): Promise<{ oportunidades: number }> {
  const oportunidades = await db.opportunity.updateMany({
    where: { organizationId, contactId: id },
    data: { title: MARCADOR_DE_DATO_BORRADO, lostReason: null, financingLender: null },
  });

  // UNA sentencia por tabla, sin importar cuántas cotizaciones o entregas
  // tenga (revisión de #585: antes era un UPDATE por fila, y cada sentencia es
  // una ida y vuelta a la base dentro de la transacción).
  const deSusOportunidades = Prisma.sql`organization_id = ${organizationId}::uuid
    AND opportunity_id IN (
      SELECT id FROM opportunities
      WHERE organization_id = ${organizationId}::uuid AND contact_id = ${id}::uuid)`;
  await db.$executeRaw`
    UPDATE quotes SET lines = ${sqlSinTexto("lines", "description")}, updated_at = now()
    WHERE ${deSusOportunidades}`;
  await db.$executeRaw`
    UPDATE deliveries SET checklist = ${sqlSinTexto("checklist", "label")}, updated_at = now()
    WHERE ${deSusOportunidades}`;
  await db.$executeRaw`
    UPDATE activities SET subject = ${MARCADOR_DE_DATO_BORRADO}, body = NULL, updated_at = now()
    WHERE ${deSusOportunidades} AND contact_id IS NULL`;

  await db.discountVoucher.updateMany({
    where: { organizationId, contactId: id },
    data: { label: MARCADOR_DE_DATO_BORRADO },
  });

  return { oportunidades: oportunidades.count };
}

// Un arreglo JSON de objetos con un campo de texto libre: ese campo al
// marcador, el resto (montos, tildes) igual y en el mismo orden. Fail-closed,
// como la redacción de promotionNotes: lo que no tiene la forma esperada se
// descarta. `columna` es siempre un nombre fijo del código.
function sqlSinTexto(columna: string, campo: string): Prisma.Sql {
  const col = Prisma.raw(columna);
  return Prisma.sql`CASE WHEN jsonb_typeof(${col}) = 'array' THEN coalesce((
      SELECT jsonb_agg(item.valor || jsonb_build_object(${campo}::text, ${MARCADOR_DE_DATO_BORRADO}::text) ORDER BY item.n)
      FROM jsonb_array_elements(${col}) WITH ORDINALITY AS item(valor, n)
      WHERE jsonb_typeof(item.valor) = 'object'), '[]'::jsonb)
    ELSE '[]'::jsonb END`;
}

/** Quién y cuándo (CHECK: los dos juntos). Lo pendiente fuera de la base lo
 *  escribe después marcarPendienteDelBorrado. Solo la primera vez: repetir el
 *  borrado (por ejemplo, para reintentar Google) no pisa quién lo hizo ni
 *  cuándo (revisión de #585); ese caso limpia lo pendiente con
 *  marcarPendienteDelBorrado. */
export function marcarBorradoDeDatosPersonales(
  id: string,
  organizationId: string,
  erasedById: string,
  db: Db,
) {
  return db.contact.updateMany({
    where: { id, organizationId, personalDataErasedAt: null },
    data: {
      personalDataErasedAt: new Date(),
      personalDataErasedById: erasedById,
      personalDataErasePending: Prisma.DbNull,
    },
  });
}

export interface PendienteDelBorrado {
  bookingId: string;
  motivo: string;
}

/** Lo que el borrado no pudo limpiar fuera de la base (sin datos
 *  personales). Lista vacía = nada pendiente (NULL). */
export function marcarPendienteDelBorrado(
  id: string,
  organizationId: string,
  pendientes: readonly PendienteDelBorrado[],
  db: Db = prisma,
) {
  return db.contact.updateMany({
    where: { id, organizationId },
    data: {
      personalDataErasePending:
        pendientes.length === 0
          ? Prisma.DbNull
          : (pendientes.map((p) => ({ ...p })) as Prisma.InputJsonArray),
    },
  });
}

// ---------------------------------------------------------------------------
// EL BORRADO ALCANZA A LOS CONTACTOS QUE SE UNIERON EN ESTE (OPUS-C-02 de
// docs-privados/auditoria-2026-10-04-OPUS.md y FABLE-C-03 de
// docs-privados/auditoria-2026-10-05-FABLE.md, locales).
//
// Unir deja la fila del contacto unido dada de baja, con su nombre, su email y
// su teléfono intactos, y además copia datos suyos a otros lugares. Antes el
// borrado anonimizaba solo la fila pedida: la del unido seguía con todo,
// invisible en la pantalla. El sistema afirmaba un borrado que era parcial.
//
// Lo que deja una unión y se limpia acá:
//   - las filas de los contactos unidos (merged_into_id = este);
//   - las identidades de WhatsApp del contacto: son teléfonos (los que
//     "perdió" la unión, para seguir encontrándolo por ese número). Desde el
//     borrado completo las borra borrarRastroDelContacto, con las de los demás
//     canales;
//   - el nombre del unido en las notas del lead ("(del contacto unido …)") y
//     en la nota que deja la unión ("Se unió el contacto …").
// Un nivel alcanza: al unir, los que ya estaban unidos al absorbido se
// reapuntan al que queda.
// ---------------------------------------------------------------------------

// Mismos textos que escribe contactMerge.service.ts.
const NOTA_DEL_UNIDO = /\(del contacto unido [^)]*\)/g;
const ASUNTO_DE_LA_UNION = "Se unió el contacto ";
const CUERPO_DE_LA_UNION = /^Contacto unido: .*? \(/;

export async function erasePersonalDataDeLosUnidos(
  id: string,
  organizationId: string,
  db: Db = prisma,
): Promise<{ contactosUnidos: number }> {
  const unidos = await db.contact.updateMany({
    where: { organizationId, mergedIntoId: id },
    data: DATOS_BORRADOS,
  });

  // Las identidades de canal (las de WhatsApp son los teléfonos que "perdió"
  // la unión) las borra borrarRastroDelContacto, de todos los canales.

  const contacto = await db.contact.findFirst({
    where: { id, organizationId },
    select: { leadNotes: true },
  });
  const notasLimpias = contacto?.leadNotes?.replace(
    NOTA_DEL_UNIDO,
    `(del contacto unido ${MARCADOR_DE_DATO_BORRADO})`,
  );
  if (notasLimpias !== undefined && notasLimpias !== contacto?.leadNotes) {
    await db.contact.updateMany({
      where: { id, organizationId },
      data: { leadNotes: notasLimpias },
    });
  }

  const notas = await db.activity.findMany({
    where: {
      organizationId,
      contactId: id,
      type: "NOTE",
      subject: { startsWith: ASUNTO_DE_LA_UNION },
    },
    select: { id: true, body: true },
  });
  for (const nota of notas) {
    await db.activity.updateMany({
      where: { id: nota.id, organizationId },
      data: {
        subject: `${ASUNTO_DE_LA_UNION}${MARCADOR_DE_DATO_BORRADO}`,
        body:
          nota.body?.replace(CUERPO_DE_LA_UNION, `Contacto unido: ${MARCADOR_DE_DATO_BORRADO} (`) ??
          null,
      },
    });
  }

  return { contactosUnidos: unidos.count };
}

// Resolver un contacto por lo que escribió una PERSONA ("Juan Pérez",
// "juan@acme.com") — ítem 179, la tool create_internal_task del agente
// interno. Distinto de `search` a propósito: `search` busca la frase entera en
// un solo campo, así que "Juan Pérez" no encuentra a nadie (ningún campo
// contiene las dos palabras). Acá CADA palabra tiene que aparecer en alguno de
// los campos. Sin normalizar acentos: `contains` de Postgres los distingue.
export function findContactsMatchingAllWords(
  organizationId: string,
  palabras: string[],
  take: number,
  db: Db = prisma,
) {
  return db.contact.findMany({
    where: {
      organizationId,
      deletedAt: null,
      AND: palabras.map((palabra) => ({
        OR: [
          { firstName: { contains: palabra, mode: "insensitive" as const } },
          { lastName: { contains: palabra, mode: "insensitive" as const } },
          { email: { contains: palabra, mode: "insensitive" as const } },
          { phone: { contains: palabra } },
        ],
      })),
    },
    orderBy: { updatedAt: "desc" },
    take,
  });
}

// AGE-04 (asistente de ayuda): los contactos de la organización cuyo primer
// nombre Y primer apellido están entre las palabras de un texto. Son
// candidatos; quien llama confirma con nombre y apellido juntos
// (enmascararNombres). Tope de 50: una pregunta tiene pocas palabras.
export function contactosConNombreEntre(
  organizationId: string,
  palabras: string[],
  db: Db = prisma,
): Promise<{ firstName: string; lastName: string }[]> {
  if (palabras.length === 0) return Promise.resolve([]);
  return db.$queryRaw<{ firstName: string; lastName: string }[]>`
    SELECT DISTINCT first_name AS "firstName", last_name AS "lastName"
    FROM contacts
    WHERE organization_id = ${organizationId}::uuid
      AND deleted_at IS NULL
      AND lower(split_part(btrim(first_name), ' ', 1)) = ANY(${palabras})
      AND lower(split_part(btrim(last_name), ' ', 1)) = ANY(${palabras})
    LIMIT 50
  `;
}
