import { monedaLocalVisible, type MonedaVisible } from "../utils/monedaLocal";
import type { ContactTerm, OrganizationEdition, OrganizationIndustry } from "@prisma/client";
import {
  guardarAvisoDePrivacidad,
  guardarTerminoDelContacto,
  leerConfiguracionDeClinica,
} from "../clinicas/repositories/clinicSettings.repository";
import {
  findLatestExchangeRates,
  findOrganizationById,
  updateOrganizationSettings as updateOrganizationSettingsRepo,
} from "../repositories/organization.repository";
import { prisma } from "../lib/prisma";
import { findWabaPropio } from "../repositories/whatsappBusinessConnection.repository";
import { AppError } from "../utils/AppError";
import { tokenDeWhatsappInvalidoDesde } from "./estadoDelTokenDeWhatsapp";
import {
  currenciesNeedingRate,
  dispararActualizacionDeCotizaciones,
  type ResumenDeActualizacion,
} from "./exchangeRate.service";
import { exigirSinAgentesActivos } from "../clinicas/avisoDePrivacidad";

// ---------------------------------------------------------------------------
// Configuración de la organización expuesta por la API (Fase 2c del módulo de
// stock de vehículos): la moneda de preferencia y la alternativa, y la última
// cotización USD→X de cada una. Desde F5-b (docs-privados/prueba-en-vivo-2026-09-29.md (local, no está en GitHub)),
// también el país por defecto de los teléfonos.
//
// LA RESPUESTA ES UN OBJETO ACOTADO, NUNCA EL ROW DE Organization. El row
// tiene campos internos (slug, nextVehicleStockNumber…) que no son parte de
// este contrato
// — mismo criterio que me.controller.ts, que serializa el AuthContext a mano
// en vez de devolver una fila de Prisma.
// ---------------------------------------------------------------------------

export interface OrganizationExchangeRate {
  targetCurrency: string;
  // Decimal y @db.Date se sirven como texto, igual que el resto del módulo
  // (vehicle.service.ts): "40.123456" y "YYYY-MM-DD".
  rate: string;
  rateDate: string;
}

export interface OrganizationSettings {
  id: string;
  name: string;
  preferredCurrency: string | null;
  alternateCurrency: string | null;
  // La moneda local ya resuelta (utils/monedaLocal.ts: la que no es USD) y
  // cómo se escribe, para que las pantallas digan "Precio de lista ($U)" con
  // la misma regla que el agente. null = sin moneda local: el agente no da
  // precios en pesos y las pantallas lo avisan.
  monedaLocal: MonedaVisible | null;
  // F5-b: código de país sin "+" ("598"), o null = sin país por defecto.
  defaultPhoneCountryCode: string | null;
  // T-01: zona IANA de la organización ("America/Montevideo"); "UTC" si
  // nunca se configuró. La usan el dashboard y la fecha de cierre.
  timezone: string;
  exchangeRates: OrganizationExchangeRate[];
  // Rubros (docs/rubros.md §1.1 y §3): la edición y el rubro, de solo lectura
  // (los cambia el platform admin), y el término del contacto, que el ADMIN
  // de una clínica elige acá. null en una automotora: no lo tiene.
  edition: OrganizationEdition;
  industry: OrganizationIndustry;
  contactTerm: ContactTerm | null;
  // R16: solo en una clínica (una automotora recibe las claves de antes).
  privacyNoticeText?: string | null;
  privacyPolicyUrl?: string | null;
  // OPS-03: desde cuándo Meta rechaza el token GLOBAL de WhatsApp, solo si
  // esta organización lo usa (tiene un número de WhatsApp en un agente y no
  // tiene WABA propio, como las clínicas). null = nada que avisar.
  whatsappTokenInvalidoDesde: string | null;
}

async function avisoDelTokenDeWhatsapp(organizationId: string): Promise<string | null> {
  const desde = tokenDeWhatsappInvalidoDesde();
  // Con el token andando, ni una consulta.
  if (!desde) return null;
  const [propio, conNumero] = await Promise.all([
    findWabaPropio(organizationId),
    prisma.agent.count({
      where: { organizationId, whatsappPhoneNumberId: { not: null } },
    }),
  ]);
  return propio === null && conNumero > 0 ? desde.toISOString() : null;
}

/** El término del contacto de una clínica (ClinicSettings.contactTerm; sin
 *  configuración, PACIENTE). Una lectura, sin el resto de la configuración:
 *  lo usa el asistente "¿Cómo se hace?". */
export async function terminoDelContactoDeLaClinica(organizationId: string): Promise<ContactTerm> {
  return (await leerConfiguracionDeClinica(organizationId)).contactTerm;
}

export async function getOrganizationSettings(
  organizationId: string,
): Promise<OrganizationSettings> {
  const organization = await findOrganizationById(organizationId);
  if (!organization) {
    throw new AppError("Organización no encontrada", 404);
  }
  const [rates, clinica, whatsappTokenInvalidoDesde] = await Promise.all([
    findLatestExchangeRates(
      currenciesNeedingRate([organization.preferredCurrency, organization.alternateCurrency]),
    ),
    organization.industry === "CLINICA"
      ? leerConfiguracionDeClinica(organizationId)
      : Promise.resolve(null),
    avisoDelTokenDeWhatsapp(organizationId),
  ]);
  return {
    id: organization.id,
    name: organization.name,
    preferredCurrency: organization.preferredCurrency,
    alternateCurrency: organization.alternateCurrency,
    monedaLocal: monedaLocalVisible(organization),
    defaultPhoneCountryCode: organization.defaultPhoneCountryCode,
    timezone: organization.timezone,
    exchangeRates: rates.map((row) => ({
      targetCurrency: row.targetCurrency,
      rate: row.rate.toString(),
      rateDate: row.rateDate.toISOString().slice(0, 10),
    })),
    edition: organization.edition,
    industry: organization.industry,
    contactTerm: clinica?.contactTerm ?? null,
    whatsappTokenInvalidoDesde,
    ...(clinica
      ? {
          privacyNoticeText: clinica.privacyNoticeText,
          privacyPolicyUrl: clinica.privacyPolicyUrl,
          // Solo lectura: lo elige el admin de plataforma. La pantalla ajusta
          // las etiquetas de los mensajes de salud (ISSUE-025).
          healthProfile: clinica.healthProfile,
        }
      : {}),
  };
}

export interface UpdateOrganizationSettingsInput {
  // null = "des-configurar esa moneda"; undefined = no tocarla.
  preferredCurrency?: string | null;
  alternateCurrency?: string | null;
  // F5-b. null = sacar el país por defecto; undefined = no tocarlo.
  defaultPhoneCountryCode?: string | null;
  // T-01. Zona IANA ya validada por el controller; undefined = no tocarla.
  timezone?: string;
  // Rubros (docs/rubros.md §3): solo en una clínica (400 en una automotora).
  contactTerm?: ContactTerm;
  // R16 (docs/rubros.md §8.1): el aviso de privacidad, solo en una clínica.
  // null = borrarlo.
  privacyNoticeText?: string | null;
  privacyPolicyUrl?: string | null;
}

export const TERMINO_SOLO_EN_CLINICAS =
  "El término del contacto solo se configura en una organización del rubro clínica";

export const AVISO_SOLO_EN_CLINICAS =
  "El aviso de privacidad solo se configura en una organización del rubro clínica";

export const MONEDAS_IGUALES = "La moneda de preferencia y la alternativa no pueden ser la misma";

// SOLO PARA TESTS (§24): la búsqueda de cotización que se dispara tras
// guardar. Producción no pasa nada y usa fetchAndStoreExchangeRates.
export interface OpcionesDeActualizacionDeMoneda {
  actualizarCotizaciones?: () => Promise<ResumenDeActualizacion>;
}

export async function updateOrganizationSettings(
  organizationId: string,
  input: UpdateOrganizationSettingsInput,
  opciones: OpcionesDeActualizacionDeMoneda = {},
): Promise<OrganizationSettings> {
  const organization = await findOrganizationById(organizationId);
  if (!organization) {
    throw new AppError("Organización no encontrada", 404);
  }

  // Se valida con lo que la fila QUEDA (el body aplicado sobre lo actual), no
  // con el body solo: mandar solo alternateCurrency igual a la preferida ya
  // configurada también deja un par sin sentido.
  const preferred =
    input.preferredCurrency !== undefined
      ? input.preferredCurrency
      : organization.preferredCurrency;
  const alternate =
    input.alternateCurrency !== undefined
      ? input.alternateCurrency
      : organization.alternateCurrency;
  if (preferred !== null && alternate !== null && preferred === alternate) {
    throw new AppError(MONEDAS_IGUALES, 400);
  }
  if (input.contactTerm !== undefined && organization.industry !== "CLINICA") {
    throw new AppError(TERMINO_SOLO_EN_CLINICAS, 400);
  }
  if (
    (input.privacyNoticeText !== undefined || input.privacyPolicyUrl !== undefined) &&
    organization.industry !== "CLINICA"
  ) {
    throw new AppError(AVISO_SOLO_EN_CLINICAS, 400);
  }

  const { contactTerm, privacyNoticeText, privacyPolicyUrl, ...deLaOrganizacion } = input;
  if (Object.keys(deLaOrganizacion).length > 0) {
    await updateOrganizationSettingsRepo(organizationId, deLaOrganizacion);
  }
  if (contactTerm !== undefined) {
    await guardarTerminoDelContacto(organizationId, contactTerm);
  }
  if (privacyNoticeText !== undefined || privacyPolicyUrl !== undefined) {
    // Sin aviso, un agente activo dejaría de mandarlo: borrarlo exige
    // desactivarlos primero (el mismo requisito que para activarlos).
    if (privacyNoticeText === null || privacyPolicyUrl === null) {
      await exigirSinAgentesActivos(organizationId);
    }
    await guardarAvisoDePrivacidad(organizationId, {
      ...(privacyNoticeText !== undefined ? { privacyNoticeText } : {}),
      ...(privacyPolicyUrl !== undefined ? { privacyPolicyUrl } : {}),
    });
  }

  // §24: la cotización de lo que QUEDÓ configurado se busca ahora, a pedido,
  // sin esperar al worker (cuya primera pasada fue al arrancar el proceso,
  // no al guardar esto). Sin await a propósito: no bloquea la respuesta, y
  // el desenlace se loguea adentro. El GET de abajo lee la base ANTES de que
  // la fuente conteste, así que esta respuesta normalmente no trae todavía
  // la cotización nueva; la trae el GET siguiente.
  //
  // Solo si el PATCH tocó alguna moneda: cambiar únicamente el país por
  // defecto de los teléfonos (F5-b) no tiene por qué consultar la fuente.
  if (input.preferredCurrency !== undefined || input.alternateCurrency !== undefined) {
    dispararActualizacionDeCotizaciones([preferred, alternate], opciones.actualizarCotizaciones);
  }

  return getOrganizationSettings(organizationId);
}
