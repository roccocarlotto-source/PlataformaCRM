import {
  Prisma,
  type ConversationChannel,
  type LeadUrgency,
  type LifecycleStage,
} from "@prisma/client";
import { prisma, type Db } from "../lib/prisma";
import {
  normalizarTelefono,
  soloDigitos,
  TELEFONO_NO_NORMALIZABLE,
  variantesDeBusquedaDeTelefono,
} from "../lib/telefono";
import { cancelPendingInboundJobsOfConversation } from "../repositories/agentInboundJob.repository";
import { countConfirmedBookingsOf } from "../repositories/booking.repository";
import { findCompanyById } from "../repositories/company.repository";
import {
  closeConversation as closeConversationRepo,
  countOpenConversationsOf,
} from "../repositories/conversation.repository";
import { cancelPendingInquiryFollowUpsOfContact } from "../repositories/inquiryFollowUp.repository";
import {
  countUnidentifiedInquiries,
  findOpenConversationIdsOf,
  findUnidentifiedContactIds,
  findUnidentifiedInquiries,
  isUnidentifiedContact,
} from "../repositories/consultasSinIdentificar.repository";
import {
  countContacts,
  createContact as createContactRepo,
  anonimizarVentaDelContacto,
  borrarRastroDelContacto,
  erasePersonalDataDeLosUnidos,
  erasePersonalDataFromContact,
  MARCADOR_DE_DATO_BORRADO,
  marcarBorradoDeDatosPersonales,
  marcarPendienteDelBorrado,
  PREFIJO_DE_LA_NOTA_DEL_BORRADO,
  type PendienteDelBorrado,
  existsOtherContactWithPhone,
  findContactById,
  findContactByIdIncludingDeleted,
  findContactsByIds,
  findContactWithVehicleOfInterest,
  setVehicleOfInterestFromAgent,
  findManyContacts,
  softDeleteContact,
  updateContact as updateContactRepo,
  type UpdateContactData,
  updateLeadQualification,
  type ContactSortBy,
  type SortOrder,
  type UpdateLeadQualificationData,
} from "../repositories/contact.repository";
import {
  anonimizarEventosNoPromovidosQueMencionan,
  anonymizeIngestionEventsOfContact,
} from "../repositories/ingestionEvent.repository";
import { anonimizarPreguntasQueMencionan } from "../repositories/helpAssistantQuestion.repository";
import {
  borrarVinculosDelContacto,
  fuentesDeImportacionDelContacto,
} from "../repositories/importacion.repository";
import { borrarMensajesQueMencionan } from "../repositories/internalAgent.repository";
import { findUserByIdInOrganization } from "../repositories/user.repository";
import { criteriosDeMencion, hayCriterios } from "../utils/mencionDeLaPersona";
import { countOpenOpportunitiesOf } from "../repositories/opportunity.repository";
import { findVehicleById } from "../repositories/vehicle.repository";
import { anonimizarVehiculosDelContacto } from "../servicios/repositories/customerVehicle.repository";
import { anonimizarOrdenesDelContacto } from "../servicios/repositories/serviceOrder.repository";
import {
  findDefaultPhoneCountryCode,
  findEdicionYRubro,
  findOrganizationById,
  findZonaDeLaOrganizacion,
  lockOrganizationForUpdate,
} from "../repositories/organization.repository";
import { AppError } from "../utils/AppError";
import { diaEnLaZona } from "../utils/timezone";
import { exigirContactoConDatos } from "../utils/contactoBorrado";
import {
  aplicarCambiosDeCampos,
  soloLosQueCambian,
  validarValoresDeCampos,
} from "../utils/camposPersonalizados";
import { definicionesParaValidar } from "./contactCustomFieldDefinition.service";
import { resolveOwnerId } from "./ownership.service";
import {
  esNombreProvisorio,
  tieneLetras,
  tieneNombreCompleto,
  vieneDeUnPerfilDeCanal,
} from "../utils/nombreProvisorio";
import { limpiarRecordatoriosDelContacto } from "../clinicas/recordatorios/repository";
import { limpiarMensajesDelTallerDelContacto } from "../servicios/recordatorio/repository";
import {
  borrarReservaDeGoogle,
  quitarNombreDeLosEventos,
} from "./googleCalendarConnection.service";
import type { ClienteGoogleCalendar } from "./googleCalendar.service";
import { logger } from "../lib/logger";

// Las dos pestañas de Contactos (ítem 184). Sin `vista`, el listado es el de
// siempre, con todos los contactos: el selector de contacto de oportunidades
// y la unión siguen encontrando a cualquiera.
export type VistaDeContactos = "clientes" | "consultas";

export interface ListContactsParams {
  page: number;
  pageSize: number;
  search?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  companyId?: string;
  ownerId?: string;
  lifecycleStage?: LifecycleStage;
  source?: string;
  vista?: VistaDeContactos;
  // Solo con vista=consultas: el canal de la última conversación.
  channel?: ConversationChannel;
  sortBy: ContactSortBy;
  sortOrder: SortOrder;
}

function paginacion(page: number, pageSize: number, total: number) {
  return { page, pageSize, total, totalPages: total === 0 ? 0 : Math.ceil(total / pageSize) };
}

export async function listContacts(organizationId: string, params: ListContactsParams) {
  const { page, pageSize, sortBy, sortOrder, vista, channel, ...filters } = params;
  const skip = (page - 1) * pageSize;

  if (vista === "consultas") {
    return listarConsultasSinIdentificar(organizationId, {
      page,
      pageSize,
      search: filters.search,
      ownerId: filters.ownerId,
      channel,
    });
  }

  // "Clientes" = todos menos las consultas sin identificar. Una consulta
  // previa (dos viajes) y no un predicado en el where: Prisma no puede
  // expresar la regla, y la lista excluida es chica (findUnidentifiedContactIds).
  // Buscar por teléfono como lo escribe una persona (`099 777 777` encuentra
  // `+59899777777`): con el país de la organización, que solo se pide si el
  // texto parece un teléfono.
  const pareceTelefono =
    filters.search !== undefined && variantesDeBusquedaDeTelefono(filters.search, null).length > 0;
  const [excludeIds, codigoDePais] = await Promise.all([
    vista === "clientes" ? findUnidentifiedContactIds(organizationId) : undefined,
    pareceTelefono ? findDefaultPhoneCountryCode(organizationId) : null,
  ]);
  const filtros = {
    ...filters,
    ...(excludeIds ? { excludeIds } : {}),
    ...(pareceTelefono && filters.search
      ? { telefonosABuscar: variantesDeBusquedaDeTelefono(filters.search, codigoDePais) }
      : {}),
  };

  const [data, total] = await Promise.all([
    findManyContacts(organizationId, filtros, { skip, take: pageSize }, { sortBy, sortOrder }),
    countContacts(organizationId, filtros),
  ]);

  return { data, pagination: paginacion(page, pageSize, total) };
}

export interface ListarConsultasParams {
  page: number;
  pageSize: number;
  search?: string;
  ownerId?: string;
  channel?: ConversationChannel;
}

// La pestaña "Consultas sin identificar": cada fila es el contacto de siempre
// (con el resumen del vehículo de interés, como en Clientes) más su última
// conversación. El orden —de quien escribió más recientemente a quien escribió
// hace más— lo decide la consulta cruda; acá solo se vuelve a armar.
export async function listarConsultasSinIdentificar(
  organizationId: string,
  params: ListarConsultasParams,
) {
  const { page, pageSize, ...filters } = params;
  const skip = (page - 1) * pageSize;

  const [filas, total] = await Promise.all([
    findUnidentifiedInquiries(organizationId, filters, { skip, take: pageSize }),
    countUnidentifiedInquiries(organizationId, filters),
  ]);

  const contactos = await findContactsByIds(
    organizationId,
    filas.map((fila) => fila.contactId),
  );
  const porId = new Map(contactos.map((contacto) => [contacto.id, contacto]));

  const data = filas.flatMap((fila) => {
    const contacto = porId.get(fila.contactId);
    // Se borró entre las dos consultas: ya no está en la pestaña.
    return contacto ? [{ ...contacto, ultimaConsulta: fila.ultimaConsulta }] : [];
  });

  return { data, pagination: paginacion(page, pageSize, total) };
}

export const CONTACTO_NO_ES_CONSULTA =
  "Este contacto no es una consulta sin identificar: dalo de baja desde su ficha";

// Descartar una consulta (ítem 184): la baja de siempre (soft delete,
// reversible) pero cerrando antes sus conversaciones abiertas, que es lo que
// el RESTRICT de deleteContact exigiría hacer a mano desde la bandeja, una
// por una. Solo para lo que se ve en la pestaña: un contacto identificado
// sigue el camino de deleteContact, con sus chequeos. Si la persona vuelve a
// escribir, entra como un contacto nuevo, igual que después de cualquier
// baja. Las reservas confirmadas frenan igual que en deleteContact; una
// oportunidad abierta no puede haber (no sería una consulta).
export async function descartarConsulta(organizationId: string, id: string) {
  await getContactById(organizationId, id);
  if (!(await isUnidentifiedContact(id, organizationId))) {
    throw new AppError(CONTACTO_NO_ES_CONSULTA, 409);
  }
  if ((await countConfirmedBookingsOf({ contactId: id }, organizationId)) > 0) {
    throw new AppError(CONTACTO_CON_RESERVAS_CONFIRMADAS, 409);
  }

  await prisma.$transaction(async (tx) => {
    const abiertas = await findOpenConversationIdsOf(id, organizationId, tx);
    for (const conversacion of abiertas) {
      // El mismo par que closeConversation (conversation.service.ts): la
      // conversación cerrada y sus turnos pendientes cancelados, para que el
      // agente no le conteste a un contacto dado de baja.
      await closeConversationRepo(conversacion.id, organizationId, tx);
      await cancelPendingInboundJobsOfConversation(organizationId, conversacion.id, tx);
    }
    const result = await softDeleteContact(id, organizationId, tx);
    if (result.count === 0) {
      throw new AppError("Contacto no encontrado", 404);
    }
  });
}

// La ficha: el contacto con el resumen de su vehículo de interés (la unidad
// aunque se haya vendido o dado de baja, con su estado).
export async function getContactById(organizationId: string, id: string) {
  const contact = await findContactWithVehicleOfInterest(id, organizationId);
  if (!contact) {
    throw new AppError("Contacto no encontrado", 404);
  }
  return contact;
}

// Si no se especifica companyId, el contacto queda sin empresa asociada. Si
// se especifica, tiene que existir, ser de la misma organización, y no
// estar eliminada — findCompanyById (de company.repository) ya filtra las
// tres condiciones en una sola consulta, se reutiliza tal cual.
async function resolveCompanyId(
  organizationId: string,
  requestedCompanyId: string | undefined,
): Promise<string | null> {
  if (!requestedCompanyId) {
    return null;
  }

  const company = await findCompanyById(requestedCompanyId, organizationId);

  if (!company) {
    throw new AppError(
      "El companyId indicado no existe, no pertenece a tu organización, o está eliminada",
      400,
    );
  }

  return company.id;
}

// Único índice de unicidad real que Contact tiene y Company no
// (contacts_org_email_unique, ver manual_constraints.sql): traduce la
// violación de esa constraint a un 409 legible en vez de un 500 crudo.
//
// DEPENDE DEL NOMBRE DEL ÍNDICE, y por eso M-13 lo conservó al redefinirlo.
// El índice es parcial y sobre expresión, dos formas que el DSL de Prisma no
// expresa, así que Prisma no puede mapearlo a nombres de campo y reporta el
// nombre crudo en err.meta.target. Mientras contenga "email", la traducción al
// 409 específico funciona con cualquiera de las dos formas que Prisma pueda
// devolver (array de columnas o nombre del índice). Si alguien renombrara el
// índice a algo sin "email" adentro, esto degradaría en silencio al 409
// genérico y ningún test unitario lo vería — los unitarios le pasan el target
// a mano. Por eso hay un test de integración que captura el error real de
// Postgres y lo pasa por acá.
//
// Exportada para poder testear la traducción sin base (contact.service.test.ts).
// El mismo P2002 sobre el índice de email que mira rethrowAsConflict, pero
// como predicado: qualifyLead no quiere convertirlo en 409, quiere seguir sin
// el mail (ítem 116).
export function esConflictoDeEmail(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== "P2002") {
    return false;
  }
  const target = Array.isArray(err.meta?.target)
    ? err.meta.target.join(",")
    : String(err.meta?.target ?? "");
  return target.includes("email");
}

export function rethrowAsConflict(err: unknown): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
    const target = Array.isArray(err.meta?.target)
      ? err.meta.target.join(",")
      : String(err.meta?.target ?? "");

    if (target.includes("email")) {
      throw new AppError("Ya existe un contacto con ese email en esta organización", 409);
    }
    throw new AppError("El registro ya existe", 409);
  }

  throw err;
}

// Recorta los espacios al borde del email antes de escribir. YA NO BAJA A
// MINÚSCULAS, y la ausencia es deliberada (M-13):
//
// El case lo garantiza la base. contacts_org_email_unique es un índice sobre
// lower(email), así que "John@Acme.com" y "john@acme.com" no pueden coexistir
// sin que ningún código tenga que acordarse de nada. Bajar a minúsculas acá
// sería conservar una línea cuya razón de existir se borró — y peor: la
// promoción desde staging (ítem 4 de docs/ingestion-architecture.md) no la va a
// ejecutar, así que el mismo contacto quedaría escrito distinto según por qué
// puerta entró, que es exactamente el problema que M-13 vino a cerrar. Se
// guarda lo que la persona escribió.
//
// El .trim() SÍ sigue siendo load-bearing, y no es simétrico con el case:
// lower(' x ') no es igual a lower('x'), así que un espacio al borde sí crearía
// un duplicado falso. El CHECK contacts_email_trimmed_check es el RESPALDO que
// hace imposible saltearlo, no el mecanismo — la promoción tiene que normalizar
// los espacios igual (ver §9.6 del documento de ingesta).
//
// Exportada para poder testearla sin base (contact.service.test.ts).
export function normalizeEmail(email: string | undefined): string | undefined {
  return email?.trim();
}

// ---------------------------------------------------------------------------
// TELÉFONO — F5 de docs-privados/prueba-en-vivo-2026-09-29.md (local, no está en GitHub).
//
// Se normaliza con el helper único (lib/telefono.ts, ahí está la regla) y no
// puede repetirse dentro de la organización, igual que el email. La diferencia
// con el email es DÓNDE vive la garantía: el email tiene un índice único
// (contacts_org_email_unique) y el teléfono no puede tenerlo sin migración —y
// hoy hay duplicados viejos que impedirían crearlo— así que la unicidad la da
// el chequeo bajo lockOrganizationForUpdate, el mismo lock que toma el alta
// por WhatsApp y la promoción de la ingesta. Dos altas simultáneas con el
// mismo número se serializan: la segunda ve la primera y recibe el 409.
//
// El lock solo se toma cuando la escritura trae un teléfono: un contacto sin
// teléfono no puede duplicar ninguno, y no tiene por qué esperar a nadie.
// ---------------------------------------------------------------------------
export const TELEFONO_DUPLICADO = "Ya existe un contacto con ese teléfono en esta organización";

// undefined = no vino (PATCH no lo toca), null = sin teléfono. Una cadena
// vacía —o solo espacios— es ausencia de teléfono, no un teléfono: se guarda
// NULL, mismo criterio que la ingesta (`opcional` en ingestContact.schema.ts).
// `codigoDePais` es el país por defecto de la organización (F5-b): con él, un
// local con 0 inicial se completa en vez de dar 400. Y como el 409 de abajo
// compara la forma YA normalizada, `099 123 456` choca con un `+59899123456`
// existente si la organización tiene 598.
// Exportada para testearla sin base (contact.service.test.ts).
export function telefonoParaGuardar(
  phone: string | null | undefined,
  codigoDePais: string | null = null,
): string | null | undefined {
  if (phone === undefined || phone === null) {
    return phone;
  }
  if (phone.trim().length === 0) {
    return null;
  }
  const normalizado = normalizarTelefono(phone, codigoDePais);
  if (normalizado === null) {
    throw new AppError(TELEFONO_NO_NORMALIZABLE, 400);
  }
  return normalizado;
}

// Si la escritura trae un teléfono que haya que normalizar: solo entonces hace
// falta el país por defecto de la organización (F5-b).
function tieneTelefono(phone: string | null | undefined): phone is string {
  return typeof phone === "string" && phone.trim().length > 0;
}

// Corre `escribir` bajo el lock de la organización después de confirmar que
// ningún OTRO contacto tiene ese teléfono. Sin teléfono, escribe directo.
async function conTelefonoUnico<T>(
  organizationId: string,
  phone: string | null | undefined,
  excludeId: string | null,
  escribir: (db: Db) => Promise<T>,
): Promise<T> {
  if (phone === undefined || phone === null) {
    return escribir(prisma);
  }
  return prisma.$transaction(async (tx) => {
    await lockOrganizationForUpdate(organizationId, tx);
    if (await existsOtherContactWithPhone(organizationId, soloDigitos(phone), excludeId, tx)) {
      throw new AppError(TELEFONO_DUPLICADO, 409);
    }
    return escribir(tx);
  });
}

export interface CreateContactInput {
  firstName: string;
  lastName: string;
  email?: string;
  phone?: string;
  jobTitle?: string;
  lifecycleStage?: LifecycleStage;
  source?: string;
  companyId?: string;
  ownerId?: string;
  // B6: { key: valor }, validados contra las definiciones de la organización.
  customFields?: Record<string, unknown>;
}

export async function createContact(
  organizationId: string,
  actorUserId: string,
  input: CreateContactInput,
) {
  // F5-b: el país por defecto se lee junto con las otras validaciones (en
  // paralelo, no una ida más a la base en serie) y solo si vino un teléfono.
  const [codigoDePais, ownerId, companyId] = await Promise.all([
    tieneTelefono(input.phone) ? findDefaultPhoneCountryCode(organizationId) : null,
    resolveOwnerId(organizationId, actorUserId, input.ownerId),
    resolveCompanyId(organizationId, input.companyId),
  ]);
  // Un teléfono que ni con el país se normaliza es un 400, antes de escribir.
  const phone = telefonoParaGuardar(input.phone, codigoDePais) ?? null;
  // B6: los campos personalizados, validados contra las definiciones.
  const customFields =
    input.customFields === undefined
      ? undefined
      : await camposPersonalizadosParaGuardar(organizationId, null, input.customFields);

  try {
    return await conTelefonoUnico(organizationId, phone, null, (db) =>
      createContactRepo(
        {
          organizationId,
          companyId,
          ownerId,
          firstName: input.firstName,
          lastName: input.lastName,
          email: normalizeEmail(input.email),
          phone,
          jobTitle: input.jobTitle ?? null,
          lifecycleStage: input.lifecycleStage,
          source: input.source ?? null,
          ...(customFields === undefined ? {} : { customFields }),
        },
        db,
      ),
    );
  } catch (err) {
    rethrowAsConflict(err);
  }
}

export interface UpdateContactInput {
  firstName?: string;
  lastName?: string;
  email?: string | null;
  phone?: string | null;
  jobTitle?: string | null;
  lifecycleStage?: LifecycleStage;
  source?: string | null;
  // `null` desvincula al contacto de su empresa (M-10).
  companyId?: string | null;
  ownerId?: string;
  // El vehículo de interés, cargado por una persona. `null` lo quita.
  vehicleOfInterestId?: string | null;
  // B6: los campos personalizados que cambian, { key: valor }; null borra uno.
  // Se validan contra las definiciones de la organización y se MEZCLAN con
  // los que el contacto ya tiene (los que no vienen quedan como están).
  customFields?: Record<string, unknown>;
  // La marca "sin interés" (ítem 185), a mano desde la ficha: true la pone
  // (con la nota, si viene), false la quita. Ausente, no se toca.
  noInterest?: boolean;
  noInterestNote?: string | null;
}

// B6: los valores de los campos personalizados que quedan después de aplicar
// `cambios` sobre los `actuales` del contacto, validados contra las
// definiciones vigentes. Un valor inválido o una key sin definición es 400
// con el nombre del campo. Lo usan crear, editar y la tool del agente.
// Solo se valida lo que CAMBIA: un valor guardado que ya no valida (la opción
// eliminada de una lista) no impide guardar el resto (ver soloLosQueCambian).
export async function camposPersonalizadosParaGuardar(
  organizationId: string,
  actuales: unknown,
  cambios: Record<string, unknown>,
  opciones: { soloEditablesPorElAgente?: boolean } = {},
): Promise<Prisma.InputJsonValue> {
  const definiciones = await definicionesParaValidar(organizationId);
  const validacion = validarValoresDeCampos(
    definiciones,
    soloLosQueCambian(actuales, cambios),
    opciones,
  );
  if (!validacion.ok) {
    throw new AppError(validacion.errores.join(". "), 400);
  }
  return aplicarCambiosDeCampos(definiciones, actuales, validacion.valores);
}

export async function updateContact(
  organizationId: string,
  actorUserId: string,
  id: string,
  input: UpdateContactInput,
) {
  // 404 si no existe, no es de esta organización, o ya está borrado. El país
  // por defecto (F5-b) se lee en paralelo, y solo si vino un teléfono.
  const [actual, codigoDePais] = await Promise.all([
    getContactById(organizationId, id),
    tieneTelefono(input.phone) ? findDefaultPhoneCountryCode(organizationId) : null,
  ]);
  exigirContactoConDatos(actual);

  const { vehicleOfInterestId, customFields, noInterest, noInterestNote, ...resto } = input;
  const data: UpdateContactData = { ...resto };
  // ISSUE-010: una persona escribió el nombre: el agente ya no lo reemplaza.
  if (input.firstName !== undefined || input.lastName !== undefined) {
    data.nameSetByChannel = false;
  }
  Object.assign(
    data,
    await vehiculoDeInteresDeUnaPersona(organizationId, actual, vehicleOfInterestId),
  );
  if (customFields !== undefined) {
    data.customFields = await camposPersonalizadosParaGuardar(
      organizationId,
      actual.customFields,
      customFields,
    );
  }

  // F5: normalizado y único (ver telefonoParaGuardar / conTelefonoUnico).
  // `"phone" in input` por lo mismo que companyId abajo: null limpia.
  if ("phone" in input) {
    data.phone = telefonoParaGuardar(input.phone, codigoDePais);
  }

  if (input.ownerId) {
    data.ownerId = await resolveOwnerId(organizationId, actorUserId, input.ownerId);
  }

  // M-10 (auditoría 2026-08-29): `"companyId" in input`, no `if (input.companyId)`
  // — un truthy check trata `null` igual que "no vino", y `null` acá significa
  // "desvinculá al contacto de su empresa". resolveCompanyId ya devuelve
  // `null` cuando no recibe id (es lo que usa createContact para "sin
  // empresa"); lo que faltaba era no pisar ese resultado con `?? undefined`,
  // que Prisma ignora en un update. Misma idiom que activity.service.ts.
  if ("companyId" in input) {
    data.companyId = await resolveCompanyId(organizationId, input.companyId ?? undefined);
  }

  // M-29 del 21/08 (mitad backend), reabierto como M-10: `input.email ??
  // undefined` convertía un `null` explícito en `undefined` antes de que
  // normalizeEmail lo viera, y Prisma ignora `undefined` en un update — la
  // operación respondía 200 sin cambiar nada. El `null` se preserva; el
  // contrato de normalizeEmail (string | undefined, trim y nada más) no cambia.
  if (input.email !== undefined) {
    data.email = input.email === null ? null : normalizeEmail(input.email);
  }

  // Un PATCH que trae solo la marca no tiene nada más que escribir.
  if (Object.keys(data).length > 0) {
    try {
      const result = await conTelefonoUnico(organizationId, data.phone, id, (db) =>
        updateContactRepo(id, organizationId, data, db, true),
      );
      if (result.count === 0) {
        throw await noSeEscribioElContacto(organizationId, id);
      }
    } catch (err) {
      rethrowAsConflict(err);
    }
  }

  if (noInterest === true) {
    await marcarSinInteres(organizationId, id, noInterestNote ?? null);
  } else if (noInterest === false) {
    await quitarSinInteres(organizationId, id);
  }

  return getContactById(organizationId, id);
}

// ---------------------------------------------------------------------------
// "SIN INTERÉS" (ítem 185). El cliente dijo claramente que no quiere seguir
// ("no gracias", "ya compré", "no me escribas más"). La pone el agente con la
// tool mark_no_interest o una persona desde la ficha; se quita a mano. Mientras
// está, el barrido de consultas sin avance no lo toma y el worker cancela lo
// que ya estaba agendado — y por las dudas se cancela acá también, en la
// misma transacción, para no depender de la relectura del worker.
// ---------------------------------------------------------------------------
export const NOTA_SIN_INTERES_MAX = 200;
export const MOTIVO_SEGUIMIENTO_CANCELADO_SIN_INTERES = "El contacto se marcó sin interés";

export async function marcarSinInteres(
  organizationId: string,
  id: string,
  nota: string | null,
  ahora: Date = new Date(),
): Promise<void> {
  const notaRecortada = nota?.trim().slice(0, NOTA_SIN_INTERES_MAX) || null;
  const result = await prisma.$transaction(async (tx) => {
    const marcado = await tx.contact.updateMany({
      where: { id, organizationId, deletedAt: null, personalDataErasedAt: null },
      data: { noInterestAt: ahora, noInterestNote: notaRecortada },
    });
    if (marcado.count === 1) {
      await cancelPendingInquiryFollowUpsOfContact(
        organizationId,
        id,
        MOTIVO_SEGUIMIENTO_CANCELADO_SIN_INTERES,
        tx,
      );
    }
    return marcado;
  });
  if (result.count === 0) {
    throw await noSeEscribioElContacto(organizationId, id);
  }
}

export async function quitarSinInteres(organizationId: string, id: string): Promise<void> {
  const result = await prisma.contact.updateMany({
    where: { id, organizationId, deletedAt: null, personalDataErasedAt: null },
    data: { noInterestAt: null, noInterestNote: null },
  });
  if (result.count === 0) {
    throw await noSeEscribioElContacto(organizationId, id);
  }
}

// Una escritura condicionada al contacto vivo y con datos no tocó ninguna
// fila: 409 si es porque tiene los datos borrados (utils/contactoBorrado.ts),
// 404 si no existe o está dado de baja.
async function noSeEscribioElContacto(organizationId: string, id: string): Promise<AppError> {
  const contacto = await findContactById(id, organizationId);
  if (contacto) {
    exigirContactoConDatos(contacto);
  }
  return new AppError("Contacto no encontrado", 404);
}

// ---------------------------------------------------------------------------
// Vehículo de interés (F2): la unidad del stock que le interesa al contacto,
// separada de una oportunidad y de una reserva — anotarla no la reserva.
//
// LA REGLA ENTRE PERSONAS Y AGENTE:
//   - Una persona (PATCH del contacto) puede cargarla, cambiarla o quitarla
//     siempre. Queda marcada HUMAN. Quitarla (null) la deja libre.
//   - El agente (create_lead/update_lead) la carga solo si está VACÍA o si la
//     había cargado ÉL (AGENT): el interés del cliente puede moverse de una
//     unidad a otra mientras chatea. La que cargó una persona no la pisa
//     nunca; para cambiarla, la persona la quita o elige otra.
//   - Guardar el contacto sin tocar el campo no cambia quién la cargó: si el
//     valor que llega es el mismo que ya tenía, no se escribe.
// ---------------------------------------------------------------------------

export const VEHICULO_DE_INTERES_INVALIDO =
  "El vehículo de interés no existe, no pertenece a tu organización, o está dado de baja";

// Lo que hay que escribir para lo que pidió una persona, o nada.
async function vehiculoDeInteresDeUnaPersona(
  organizationId: string,
  actual: { vehicleOfInterestId: string | null },
  pedido: string | null | undefined,
): Promise<Pick<UpdateContactData, "vehicleOfInterestId" | "vehicleOfInterestSetBy">> {
  if (pedido === undefined || pedido === actual.vehicleOfInterestId) {
    return {};
  }
  if (pedido === null) {
    return { vehicleOfInterestId: null, vehicleOfInterestSetBy: null };
  }
  // Uno nuevo tiene que existir y estar en el stock (no dado de baja); el que
  // ya estaba puede seguir aunque después se haya dado de baja.
  if (!(await findVehicleById(pedido, organizationId))) {
    throw new AppError(VEHICULO_DE_INTERES_INVALIDO, 400);
  }
  return { vehicleOfInterestId: pedido, vehicleOfInterestSetBy: "HUMAN" };
}

// El agente anota el vehículo de interés. "guardado", o "de-una-persona" si
// ya había uno cargado por una persona (no se pisa). La unidad ya la resolvió
// quien llama, entre las publicadas y disponibles.
export async function asignarVehiculoDeInteresDesdeElAgente(
  organizationId: string,
  contactId: string,
  vehicleId: string,
): Promise<"guardado" | "de-una-persona"> {
  const { count } = await setVehicleOfInterestFromAgent(contactId, organizationId, vehicleId);
  return count === 1 ? "guardado" : "de-una-persona";
}

export const CONTACTO_CON_OPORTUNIDADES_ABIERTAS =
  "Este contacto tiene oportunidades abiertas: cerralas o pasalas a otro contacto antes de darlo de baja";

export const CONTACTO_CON_CONVERSACIONES_ABIERTAS =
  "Este contacto tiene conversaciones abiertas: cerralas desde la bandeja antes de darlo de baja";

export const CONTACTO_CON_RESERVAS_CONFIRMADAS =
  "Este contacto tiene reservas confirmadas: cancelalas antes de darlo de baja";

export async function deleteContact(organizationId: string, id: string) {
  await getContactById(organizationId, id);
  // Ítem 155 de docs/matriz-de-datos-crm.md: darlo de baja dejaba sus
  // oportunidades abiertas sin cliente (O7 del ítem 150). Mismo RESTRICT
  // lógico que deleteStage. Las cerradas no frenan: son historia. El borrado
  // de datos personales a pedido (erasePersonalData) no pasa por acá.
  if ((await countOpenOpportunitiesOf({ contactId: id }, organizationId)) > 0) {
    throw new AppError(CONTACTO_CON_OPORTUNIDADES_ABIERTAS, 409);
  }
  // Ítem 168 (el chequeo que el ítem 167 difirió hasta que existiera cómo
  // cerrarlas): no se da de baja a alguien con quien se está hablando. Solo
  // ACTIVE y TRANSFERRED_TO_HUMAN; las CLOSED son historia. Se destraba
  // cerrándolas desde la bandeja.
  if ((await countOpenConversationsOf({ contactId: id }, organizationId)) > 0) {
    throw new AppError(CONTACTO_CON_CONVERSACIONES_ABIERTAS, 409);
  }
  // Ítem 167 de docs/frontend-cambios-pendientes.md (C-04 de la auditoría):
  // mismo RESTRICT para sus reservas CONFIRMADAS — un cliente que va a venir
  // no se da de baja con el turno colgando. Mismo criterio que el RESTRICT de
  // deleteServiceType: las COMPLETED, NO_SHOW y CANCELLED son historia.
  if ((await countConfirmedBookingsOf({ contactId: id }, organizationId)) > 0) {
    throw new AppError(CONTACTO_CON_RESERVAS_CONFIRMADAS, 409);
  }
  const result = await softDeleteContact(id, organizationId);
  if (result.count === 0) {
    throw new AppError("Contacto no encontrado", 404);
  }
}

// ---------------------------------------------------------------------------
// Borrado de datos personales a pedido — D2-4 de
// docs-privados/review-fase2-2026-08-28.md (local, no está en GitHub). La política está en
// docs/data-classification.md §5.2.
//
// NO ES deleteContact. Ese sigue existiendo, sigue siendo soft delete y sigue
// siendo reversible. Esto destruye datos y no se deshace.
//
// EN UNA TRANSACCIÓN, y no por prolijidad: si el contacto quedara anonimizado
// y la limpieza de los eventos fallara, el sistema afirmaría haber borrado
// datos personales que siguen enteros en `raw_payload`. Un borrado a medias es
// peor que uno que falló, porque nadie lo vuelve a pedir.
//
// El pre-chequeo con getContactById existe por el 404 (mismo criterio que el
// resto del módulo: no se confirma la existencia de recursos ajenos), pero la
// garantía de aislamiento es el `organizationId` dentro de cada WHERE, nunca
// este SELECT.
// ---------------------------------------------------------------------------

export interface ResultadoDeBorrado {
  contactId: string;
  // Borrado completo (2026-10-12): lo que se limpió fuera de la fila, y lo
  // que quedó pendiente fuera de la base (Google Calendar), sin datos
  // personales.
  // Desde el 2026-10-26 los mensajes y los turnos del agente se BORRAN (DAT-03);
  // cada conversación queda con la nota del sistema.
  mensajesBorrados: number;
  conversacionesCerradas: number;
  trabajosDeEntradaBorrados: number;
  actividadesBorradas: number;
  identidadesBorradas: number;
  seguimientosCancelados: number;
  eventosDeGoogleLimpiados: number;
  pendientes: PendienteDelBorrado[];
  // DAT-03 y DAT-04 (docs-privados/auditoria-2026-10-21/informe.md, local).
  oportunidadesAnonimizadas: number;
  eventosNoPromovidosAnonimizados: number;
  preguntasDeAyudaAnonimizadas: number;
  mensajesDelAgenteInternoBorrados: number;
  // Revisión de #585: los vínculos de importación (claves email:, telefono:,
  // id: del contacto y de sus unidos, y los de sus actividades).
  vinculosDeImportacionBorrados: number;
  // Cuántos eventos de ingesta perdieron su rawPayload. Se devuelve porque el
  // estándar pide que el borrado sea verificable, y porque quien lo pide tiene
  // que poder decir cuánto se borró sin ir a mirar la base.
  ingestionEventsAnonimizados: number;
  // Cuántos contactos que se habían unido en este quedaron anonimizados
  // también (OPUS-C-02 / FABLE-C-03, docs-privados, local).
  contactosUnidosAnonimizados: number;
  // CB-1 (prueba general, 08/12/2026): sus turnos futuros confirmados se
  // cancelan, sin avisarle a nadie (ni WhatsApp ni automatizaciones), y sus
  // eventos de Google se borran. Los pasados quedan como registro anonimizado.
  turnosFuturosCancelados: number;
}

// Los turnos que el borrado cancela: confirmados y que todavía no empezaron.
function whereTurnosFuturos(organizationId: string, contactId: string, ahora: Date) {
  return {
    organizationId,
    contactId,
    status: "CONFIRMED" as const,
    startsAt: { gt: ahora },
  };
}

// "Datos borrados a pedido del titular el <fecha> por <usuario>" (regla de
// Rocco del 23/10): el único mensaje que queda en cada conversación. Sin datos
// de la persona borrada; el usuario es quien hizo el borrado. La fecha, en la
// zona de la organización.
export function notaDelBorrado(cuando: Date, zona: string, quien: string | null): string {
  const fecha = new Intl.DateTimeFormat("es-UY", {
    timeZone: zona,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(cuando);
  return `${PREFIJO_DE_LA_NOTA_DEL_BORRADO} el ${fecha} por ${quien ?? "un administrador"}`;
}

// Lo que la confirmación del borrado muestra antes de hacerlo (revisión de
// #585): de qué fuentes de importación o sincronización vino. El borrado se
// lleva sus vínculos, así que la próxima sincronización la crearía como
// contacto nuevo; quien borra tiene que saber que la tiene que sacar también
// de ahí. Mismo alcance que erasePersonalData: incluye los soft-deleteados.
export async function vistaPreviaDelBorrado(
  organizationId: string,
  id: string,
): Promise<{ fuentes: string[]; turnosFuturos: number }> {
  const contacto = await findContactByIdIncludingDeleted(id, organizationId);
  if (!contacto) {
    throw new AppError("Contacto no encontrado", 404);
  }
  const [fuentes, turnosFuturos] = await Promise.all([
    fuentesDeImportacionDelContacto(organizationId, id),
    // CB-1: cuántos turnos va a cancelar, para que la confirmación lo diga.
    prisma.booking.count({ where: whereTurnosFuturos(organizationId, id, new Date()) }),
  ]);
  return { fuentes, turnosFuturos };
}

// Ver la nota del timeout dentro de erasePersonalData.
export const OPCIONES_DE_TRANSACCION_DEL_BORRADO = { maxWait: 10_000, timeout: 45_000 } as const;

export async function erasePersonalData(
  organizationId: string,
  id: string,
  // Quién lo pide: queda en el contacto (cuándo y quién).
  erasedById: string,
  // Inyectable para los tests: ninguna llamada real a Google.
  clienteDeGoogle?: ClienteGoogleCalendar,
): Promise<ResultadoDeBorrado> {
  // M-18 (auditoría 2026-08-29): INCLUYENDO los soft-deleteados, y no
  // getContactById. Ese helper filtra deletedAt: null —correcto para
  // list/get/update/delete— y acá estaba reutilizado sin querer para lo
  // contrario: un contacto que ya recibió DELETE /api/contacts/:id (soft
  // delete) respondía 404 al pedir el borrado de sus datos, que seguían en la
  // fila y en ingestion_events.raw_payload, sin ningún camino para destruirlos.
  // El repositorio ya estaba preparado (erasePersonalDataFromContact ignora
  // deletedAt a propósito); lo que faltaba era que el service lo dejara llegar.
  // El aislamiento no cambia: organizationId sigue en el WHERE.
  const contacto = await findContactByIdIncludingDeleted(id, organizationId);
  if (!contacto) {
    throw new AppError("Contacto no encontrado", 404);
  }

  // DAT-03 (docs-privados/auditoria-2026-10-21/informe.md, local). La nota que
  // queda en cada conversación, y con qué se busca a la persona en lo que
  // otros escribieron. Los datos se leen ANTES de anonimizar la fila. Si el
  // contacto ya estaba borrado (se repite el borrado, por ejemplo para
  // reintentar Google), su nombre ya es el marcador: no hay nada que buscar.
  // Y repetirlo no pisa la nota, la fecha ni quién lo hizo (revisión de
  // #585): la nota que ya está se conserva tal cual (borrarRastroDelContacto
  // la reconoce por su prefijo), y donde falte se arma con la fecha y el autor
  // del primer borrado.
  const yaBorrado = contacto.personalDataErasedAt;
  const [organizacion, quienBorra] = await Promise.all([
    findOrganizationById(organizationId),
    findUserByIdInOrganization(contacto.personalDataErasedById ?? erasedById, organizationId),
  ]);
  const nota = notaDelBorrado(
    yaBorrado ?? new Date(),
    organizacion?.timezone ?? "UTC",
    quienBorra?.fullName ?? null,
  );
  const criterios = yaBorrado ? null : criteriosDeMencion(contacto);

  // TIMEOUT EXPLÍCITO (2026-10-12). Con el pooler de Supabase (pgbouncer=true)
  // las ~22 sentencias de entonces midieron ~52 idas y vueltas, y con la
  // latencia de producción hasta la base (São Paulo) pasaba los 5 s por
  // defecto de Prisma: vencía con P2028, el usuario veía "conflicto temporal"
  // y el borrado se revertía entero. Lo fija borradoCompleto.integration-test.ts.
  //
  // TIMEOUT PROPIO, más largo que OPCIONES_DE_TRANSACCION_LARGA (revisión de
  // #585). Con DAT-03/DAT-04 la transacción hace 43 idas y vueltas en serie
  // (BEGIN y COMMIT incluidos), medidas en el peor caso razonable —20
  // conversaciones, 10 oportunidades con cotización y entrega, 3 eventos de
  // ingesta— por borradoCompleto.consultas.integration-test.ts. La cantidad no
  // crece con las filas (una sentencia por tabla), salvo los eventos de
  // ingesta promovidos: uno más por evento. A ~350 ms por consulta en
  // producción son ~15 s, demasiado cerca de los 20 s de la opción larga; 45 s
  // alcanzan para ~125 consultas (≈80 eventos de ingesta más). Ni el frontend
  // ni el servidor cortan antes: el pedido no tiene timeout propio y el
  // requestTimeout de Node es de 300 s.
  const { resultado, turnosEnGoogle, turnosCancelados } = await prisma.$transaction(async (tx) => {
    const contacto = await erasePersonalDataFromContact(id, organizationId, tx);

    if (contacto.count === 0) {
      // Se borró entre el pre-chequeo y la escritura. Mismo 404.
      throw new AppError("Contacto no encontrado", 404);
    }

    // CB-1: los turnos futuros se cancelan acá, en silencio: sin
    // booking.cancelled (no dispara automatizaciones ni mensajes) y sin aviso
    // a nadie. Sus eventos de Google se borran después del commit.
    const filtroDeFuturos = whereTurnosFuturos(organizationId, id, new Date());
    const turnosCancelados = await tx.booking.findMany({
      where: filtroDeFuturos,
      select: { id: true, branchId: true, googleEventId: true, googleCalendarId: true },
    });
    if (turnosCancelados.length > 0) {
      await tx.booking.updateMany({
        where: { ...filtroDeFuturos, id: { in: turnosCancelados.map((b) => b.id) } },
        data: { status: "CANCELLED" },
      });
    }

    const eventos = await anonymizeIngestionEventsOfContact(id, organizationId, tx);
    // Lo que dejó una unión: las filas de los unidos, los teléfonos guardados
    // como identidad y su nombre en las notas. Sus eventos de ingesta ya
    // pasaron a este contacto al unir, así que los cubre la línea de arriba.
    const unidos = await erasePersonalDataDeLosUnidos(id, organizationId, tx);
    // R13: sus recordatorios de turno pendientes no salen y el historial queda
    // sin last_error (podía tener un dato del envío). Una automotora no tiene.
    await limpiarRecordatoriosDelContacto(organizationId, id, tx);
    // S7: lo mismo con sus recordatorios del próximo service.
    await limpiarMensajesDelTallerDelContacto(organizationId, id, tx);
    // Servicios (docs/servicios.md §2.8, D14): matrícula, chasis y notas de sus
    // vehículos, y la nota de sus cambios de dueño. Los vehículos quedan, sin
    // datos personales. Un contacto sin vehículos no cambia nada.
    await anonimizarVehiculosDelContacto(organizationId, id, tx);
    // Y las órdenes: daños, notas, cancelación, cambios de estado y
    // aprobaciones. Las órdenes quedan (D14).
    await anonimizarOrdenesDelContacto(organizationId, id, tx);
    // DAT-03: el texto de la venta (oportunidades, cotizaciones, entregas,
    // cupones). Las filas y los montos quedan.
    const venta = await anonimizarVentaDelContacto(id, organizationId, tx);
    // DAT-03 y DAT-04: lo que la menciona sin estar vinculado a ella, buscado
    // por nombre completo, email o teléfono, solo en esta organización.
    let noPromovidos = 0;
    let preguntasDeAyuda = 0;
    let mensajesDelAgenteInterno = 0;
    if (criterios && hayCriterios(criterios)) {
      noPromovidos = await anonimizarEventosNoPromovidosQueMencionan(organizationId, criterios, tx);
      preguntasDeAyuda = await anonimizarPreguntasQueMencionan(
        organizationId,
        criterios,
        MARCADOR_DE_DATO_BORRADO,
        tx,
      );
      mensajesDelAgenteInterno = await borrarMensajesQueMencionan(organizationId, criterios, tx);
    }
    // Borrado completo: mensajes (se borran; queda la nota), conversaciones,
    // cola, tareas, identidades y seguimientos; y quién y cuándo.
    const rastro = await borrarRastroDelContacto(id, organizationId, nota, tx);
    // DAT-04 (revisión de #585): sin sus vínculos de importación, reimportar
    // la misma fila o sincronizar crea un contacto nuevo en vez de revivir este.
    const vinculos = await borrarVinculosDelContacto(organizationId, id, tx);
    if (yaBorrado) {
      // Quién y cuándo quedan los del primer borrado; lo pendiente se vuelve a
      // calcular después del commit.
      await marcarPendienteDelBorrado(id, organizationId, [], tx);
    } else {
      await marcarBorradoDeDatosPersonales(id, organizationId, erasedById, tx);
    }
    // También los que se acaban de cancelar: primero se les saca el nombre
    // (si falla, queda como pendiente) y después se borra el evento entero.
    const turnosEnGoogle = await tx.booking.findMany({
      where: { organizationId, contactId: id, googleEventId: { not: null } },
      select: {
        id: true,
        branchId: true,
        googleEventId: true,
        googleCalendarId: true,
        serviceType: { select: { name: true } },
      },
    });

    return {
      resultado: {
        contactId: id,
        ingestionEventsAnonimizados: eventos.count,
        contactosUnidosAnonimizados: unidos.contactosUnidos,
        mensajesBorrados: rastro.mensajes,
        conversacionesCerradas: rastro.conversaciones,
        trabajosDeEntradaBorrados: rastro.trabajosDeEntrada,
        actividadesBorradas: rastro.actividades,
        identidadesBorradas: rastro.identidades,
        seguimientosCancelados: rastro.seguimientosCancelados,
        oportunidadesAnonimizadas: venta.oportunidades,
        eventosNoPromovidosAnonimizados: noPromovidos,
        preguntasDeAyudaAnonimizadas: preguntasDeAyuda,
        mensajesDelAgenteInternoBorrados: mensajesDelAgenteInterno,
        vinculosDeImportacionBorrados: vinculos,
        turnosFuturosCancelados: turnosCancelados.length,
      },
      turnosEnGoogle,
      turnosCancelados,
    };
  }, OPCIONES_DE_TRANSACCION_DEL_BORRADO);

  // DESPUÉS DEL COMMIT: el nombre en los eventos de Google de sus turnos. Una
  // falla de Google no deshace ni frena el borrado; queda como pendiente, en
  // la respuesta y en el contacto.
  const google = await quitarNombreDeLosEventos(
    organizationId,
    turnosEnGoogle.map((turno) => ({
      bookingId: turno.id,
      branchId: turno.branchId,
      googleEventId: turno.googleEventId as string,
      googleCalendarId: turno.googleCalendarId,
      titulo: `${turno.serviceType.name} — ${MARCADOR_DE_DATO_BORRADO}`,
    })),
    clienteDeGoogle,
  );
  if (google.pendientes.length > 0) {
    try {
      await marcarPendienteDelBorrado(id, organizationId, google.pendientes);
    } catch (err) {
      // El borrado ya está hecho: lo pendiente igual vuelve en la respuesta.
      logger.error(
        { err, organizationId, contactId: id },
        "Borrado de datos personales: no se pudo anotar lo pendiente de Google",
      );
    }
  }
  // CB-1, después de sacarles el nombre: el evento de Google de cada turno
  // cancelado se borra. borrarReservaDeGoogle no lanza (deja la conexión
  // marcada si el permiso venció), igual que al cancelar un turno a mano; si
  // falla, el evento queda en Google pero ya sin el nombre.
  for (const turno of turnosCancelados) {
    if (!turno.googleEventId) continue;
    await borrarReservaDeGoogle(
      organizationId,
      turno.branchId,
      turno.googleEventId,
      clienteDeGoogle,
      turno.googleCalendarId ?? undefined,
    );
  }

  return {
    ...resultado,
    eventosDeGoogleLimpiados: google.limpiados,
    pendientes: google.pendientes,
  };
}

// ---------------------------------------------------------------------------
// Calificación del lead — qualifyLead (paso 3 de docs/ai-agent-architecture.md
// §9; decisiones en la nota fechada del paso 3 bajo §6).
//
// UNA función detrás de las dos tools create_lead / update_lead: no hay
// entidad Lead, son columnas de Contact, y un "create" que falle si ya hay
// datos sería un modelo pisándose contra un estado que no puede observar.
// Idempotente: cada campo que viene se escribe; `notes` SIEMPRE se agrega y
// `aiData` SIEMPRE se mergea — nunca pisan lo acumulado en conversaciones
// anteriores (comentario de leadNotes en el schema).
//
// LO QUE NO TOCA, y es la mitad del contrato: lifecycleStage (decisión humana,
// mismo precedente que la ingesta — CAMPOS_IGNORADOS de ingestContact.schema.ts),
// customFields (sin catálogo de definiciones todavía) y cualquier otro campo
// de Contact. El repositorio (updateLeadQualification) no los acepta.
//
// ÍTEM 116: LAS TRES EXCEPCIONES, firstName / lastName / email. El agente
// escuchaba "soy Diego Ramírez, mi mail es diego@ejemplo.com" y no tenía
// NINGUNA herramienta para guardarlo: el contacto quedaba en el CRM como
// "WhatsApp +5491100000000", sin mail, con toda la calificación cargada y sin
// forma de saber con quién habló el vendedor.
//
// Entran por acá y no por una tool aparte porque llegan en la misma frase que
// la calificación. Lo que las hace seguras son las reglas de abajo, que viven
// en este service y NO en el repositorio: pisar el nombre de un contacto es
// justo el tipo de cosa que "la IA nunca hace solo porque el modelo lo
// decidió". El modelo propone; acá se decide.
// ---------------------------------------------------------------------------

export interface QualifyLeadInput {
  // Ítem 116. Solo se aplican si pasan las reglas de identidadAplicable().
  firstName?: string;
  lastName?: string;
  email?: string;
  // El teléfono que la persona dio en el chat (D3: en el canal web hace falta
  // un teléfono o un email antes de reservar). Se guarda solo si el contacto
  // no tiene uno, normalizado como cualquier otra escritura de Contact.phone.
  phone?: string;
  // 0..100 — el CHECK contacts_lead_score_range_check es el respaldo; el borde
  // (la tool) valida antes para fallar con un mensaje y no con un error de
  // Postgres.
  score?: number;
  intent?: string;
  serviceOfInterest?: string;
  urgency?: LeadUrgency;
  budgetAmount?: number;
  // ISO 4217; la tool exige que venga junto con budgetAmount.
  budgetCurrency?: string;
  location?: string;
  // SE AGREGA, nunca reemplaza.
  notes?: string;
  // Merge superficial, nunca reemplaza.
  aiData?: Record<string, unknown>;
}

// Marcador al frente de cada nota agregada, para poder distinguir de dónde
// vino cada una cuando el texto ya acumuló varias conversaciones. Solo la
// fecha (no hora): es lo que un vendedor lee de un vistazo, y dos notas del
// mismo día quedan en líneas distintas de todos modos.
// El día es el de la zona de la organización cuando quien llama la tiene; si
// no, UTC (la unión de contactos y las filas de una importación, donde
// buscarla costaría una consulta más por contacto).
function marcarNota(nota: string, hoy: Date, zona: string): string {
  return `[${diaEnLaZona(hoy, zona)}] ${nota.trim()}`;
}

export function appendLeadNotes(
  actual: string | null,
  nueva: string,
  hoy = new Date(),
  zona = "UTC",
): string {
  const marcada = marcarNota(nueva, hoy, zona);
  return actual && actual.trim().length > 0 ? `${actual}\n${marcada}` : marcada;
}

// Superficial a propósito: claves nuevas pisan claves viejas del mismo nombre,
// el resto se conserva. Si lo guardado no es un objeto (null, o un valor
// suelto escrito por otra vía), el nuevo va tal cual — no hay nada con qué
// mergear.
export function mergeLeadAiData(
  actual: Prisma.JsonValue | null,
  nuevo: Record<string, unknown>,
): Record<string, unknown> {
  const esObjeto = actual !== null && typeof actual === "object" && !Array.isArray(actual);
  return esObjeto ? { ...(actual as Record<string, unknown>), ...nuevo } : { ...nuevo };
}

// Ítem 116 — cuándo el contacto puede quedarse con lo que el cliente dijo.
//
// EL NOMBRE se pisa solo si lo que hay es un MARCADOR, no un nombre: vacío, o
// el que pone el canal cuando el perfil de WhatsApp no trae ninguno
// ("WhatsApp" + el número). Si un vendedor ya escribió un nombre, gana el
// vendedor — el modelo puede estar leyendo mal un apodo, y un CRM que se
// renombra solo es peor que uno desactualizado.
//
// EL MAIL se completa solo si está vacío. Nunca se reemplaza: el mail es por
// dónde el negocio le escribe al cliente, y pisarlo con uno mal transcripto
// rompe el contacto sin que nadie se entere.
export function nombreEsUnMarcador(contacto: { firstName: string; lastName: string | null }) {
  // Vacío, el de WhatsApp sin perfil o el del visitante del widget
  // (OPUS-B-03 / FABLE-B-10, docs-privados, local): ver nombreProvisorio.ts.
  return esNombreProvisorio(contacto);
}

// Decisión de Rocco (08/10/2026): antes de una oportunidad o una reserva hace
// falta nombre Y apellido (tieneNombreCompleto), y el agente los pide en ese
// momento. Para que eso no se trabe, lo que el cliente dice tiene que poder
// entrar cuando el nombre está incompleto, sin pisar lo que escribió una
// persona:
//   - un nombre PROVISORIO se reemplaza entero, como siempre;
//   - un nombre INCOMPLETO que puso el CANAL desde el perfil de la persona
//     ("Martín", "Juancho 🚗": Contact.source es WhatsApp, Messenger o
//     Instagram) también se reemplaza entero — el perfil es un apodo, no un
//     dato cargado por el negocio;
//   - en cualquier otro caso (un vendedor o una importación lo cargaron), solo
//     se COMPLETA lo que falta: una parte sin letras se puede escribir, una
//     parte con letras nunca se pisa. "Ana" sin apellido + "Ana Gómez" queda
//     "Ana Gómez"; "Ana Pérez" + "Carla Gómez" no cambia nada.
export function nombreReemplazableDesdeElChat(contacto: {
  firstName: string;
  lastName: string | null;
  source?: string | null;
}): boolean {
  return (
    nombreEsUnMarcador(contacto) ||
    (!tieneNombreCompleto(contacto) && vieneDeUnPerfilDeCanal(contacto.source))
  );
}

//
// EL TELÉFONO, igual que el mail: solo si está vacío. Es por donde el negocio
// llama o le escribe por WhatsApp; uno ya cargado no se pisa desde el chat. La
// normalización y el choque con el teléfono de otro contacto los resuelve
// qualifyLead, que es quien tiene el país de la organización.
export function identidadAplicable(
  contacto: {
    firstName: string;
    lastName: string | null;
    email: string | null;
    phone?: string | null;
    source?: string | null;
  },
  input: Pick<QualifyLeadInput, "firstName" | "lastName" | "email" | "phone">,
  // ISSUE-010: en una clínica, el nombre que puso el canal (el perfil de
  // WhatsApp, Contact.nameSetByChannel) se reemplaza entero, una vez.
  opciones: { nombreDelCanalReemplazable?: boolean } = {},
): { aplica: UpdateLeadQualificationData; ignorados: string[] } {
  const aplica: UpdateLeadQualificationData = {};
  const ignorados: string[] = [];

  const puedeNombre =
    opciones.nombreDelCanalReemplazable === true || nombreReemplazableDesdeElChat(contacto);
  for (const campo of ["firstName", "lastName"] as const) {
    const valor = input[campo]?.trim();
    if (valor === undefined || valor.length === 0) continue;
    if (puedeNombre || !tieneLetras(contacto[campo])) aplica[campo] = valor;
    else ignorados.push(campo);
  }

  const email = input.email?.trim();
  if (email !== undefined && email.length > 0) {
    if (contacto.email === null || contacto.email.trim().length === 0) aplica.email = email;
    else ignorados.push("email");
  }

  const phone = input.phone?.trim();
  if (phone !== undefined && phone.length > 0) {
    if (!contacto.phone || contacto.phone.trim().length === 0) aplica.phone = phone;
    else ignorados.push("phone");
  }

  return { aplica, ignorados };
}

// Por qué no quedó guardado el teléfono que dio el cliente, para que la tool
// se lo pueda decir al modelo sin revelarle nada de otro contacto.
export type MotivoDelTelefono = "no-valido" | "no-disponible";

function esTelefonoDuplicado(err: unknown): boolean {
  return err instanceof AppError && err.statusCode === 409 && err.message === TELEFONO_DUPLICADO;
}

export async function qualifyLead(
  organizationId: string,
  contactId: string,
  input: QualifyLeadInput,
) {
  // 404 si no existe, no es de esta organización, o está borrado.
  const contacto = await getContactById(organizationId, contactId);

  // ISSUE-010: el nombre que puso el canal, en una clínica, se reemplaza una
  // vez. El rubro se lee solo si el contacto tiene la marca y vino un nombre.
  const traeNombre = Boolean(input.firstName?.trim() || input.lastName?.trim());
  const nombreDelCanalReemplazable =
    contacto.nameSetByChannel &&
    traeNombre &&
    (await findEdicionYRubro(organizationId))?.industry === "CLINICA";
  const { aplica: identidad, ignorados: identidadIgnorada } = identidadAplicable(contacto, input, {
    nombreDelCanalReemplazable,
  });
  // Reemplazado una vez, el nombre ya es el que dio la persona.
  if (contacto.nameSetByChannel && (identidad.firstName || identidad.lastName)) {
    identidad.nameSetByChannel = false;
  }
  let motivoDelTelefono: MotivoDelTelefono | undefined;
  if (identidad.phone !== undefined) {
    // Misma forma normalizada que el resto de las escrituras de Contact.phone.
    // Uno que no se puede normalizar no tumba la calificación: se ignora y el
    // modelo se entera para volver a pedirlo.
    const normalizado = normalizarTelefono(
      identidad.phone,
      await findDefaultPhoneCountryCode(organizationId),
    );
    if (normalizado === null) {
      delete identidad.phone;
      identidadIgnorada.push("phone");
      motivoDelTelefono = "no-valido";
    } else {
      identidad.phone = normalizado;
    }
  }

  const data: UpdateLeadQualificationData = {
    ...identidad,
    ...(input.score !== undefined ? { leadScore: input.score } : {}),
    ...(input.intent !== undefined ? { leadIntent: input.intent } : {}),
    ...(input.serviceOfInterest !== undefined
      ? { leadServiceOfInterest: input.serviceOfInterest }
      : {}),
    ...(input.urgency !== undefined ? { leadUrgency: input.urgency } : {}),
    ...(input.budgetAmount !== undefined ? { leadBudgetAmount: input.budgetAmount } : {}),
    ...(input.budgetCurrency !== undefined ? { leadBudgetCurrency: input.budgetCurrency } : {}),
    ...(input.location !== undefined ? { leadLocation: input.location } : {}),
    ...(input.notes !== undefined && input.notes.trim().length > 0
      ? {
          leadNotes: appendLeadNotes(
            contacto.leadNotes,
            input.notes,
            new Date(),
            await findZonaDeLaOrganizacion(organizationId),
          ),
        }
      : {}),
    ...(input.aiData !== undefined
      ? {
          leadAiData: mergeLeadAiData(contacto.leadAiData, input.aiData) as Prisma.InputJsonValue,
        }
      : {}),
  };

  if (Object.keys(data).length === 0) {
    // Nada que escribir. No es un error: la tool ya exige al menos un campo,
    // y llegar acá con todo undefined solo pasa desde código.
    return { contacto, identidadIgnorada, motivoDelTelefono };
  }

  // Ítem 116: el mail es único por organización (contacts_org_email_unique,
  // sobre lower(email)). Dos personas distintas pueden dar el mismo —una
  // pareja, el mail de la empresa— y eso NO puede tumbar el turno: el error
  // de Postgres subía crudo desde acá, se llevaba puesta la calificación
  // entera y el cliente se quedaba sin respuesta. Apareció corriendo el
  // harness contra el modelo real.
  //
  // Se reintenta sin el mail y se lo suma a identidadIgnorada: la calificación
  // —que es el dato que vale— se guarda igual, y el modelo se entera de que el
  // mail no quedó para no decirle al cliente que sí.
  //
  // El teléfono, lo mismo: si ya es el de OTRO contacto (el 409 de
  // conTelefonoUnico, bajo el lock de la organización), se reintenta sin él.
  // Como mucho dos reintentos: uno por el mail y uno por el teléfono.
  const pendiente = { ...data };
  let result;
  for (;;) {
    try {
      result = await conTelefonoUnico(organizationId, pendiente.phone, contactId, (db) =>
        updateLeadQualification(contactId, organizationId, pendiente, db),
      );
      break;
    } catch (err) {
      if (esConflictoDeEmail(err) && pendiente.email !== undefined) {
        delete pendiente.email;
        identidadIgnorada.push("email");
      } else if (esTelefonoDuplicado(err) && pendiente.phone !== undefined) {
        delete pendiente.phone;
        identidadIgnorada.push("phone");
        motivoDelTelefono = "no-disponible";
      } else {
        throw err;
      }
      if (Object.keys(pendiente).length === 0) {
        return { contacto, identidadIgnorada, motivoDelTelefono };
      }
    }
  }
  if (result.count === 0) {
    // Se borró entre el pre-chequeo y la escritura. Mismo 404.
    throw new AppError("Contacto no encontrado", 404);
  }

  // `identidadIgnorada` sube hasta la tool para que el modelo sepa qué NO se
  // guardó: sin eso le diría al cliente "ya anoté tu mail" habiendo guardado
  // solo la calificación (ítem 100).
  return {
    contacto: await getContactById(organizationId, contactId),
    identidadIgnorada,
    motivoDelTelefono,
  };
}
