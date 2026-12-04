// Reconstruido desde el contrato real del backend
// (src/controllers/organization.controller.ts, src/services/organization.service.ts,
// src/routes/organization.routes.ts). No se agrega ningún campo que el backend
// no devuelva o no acepte.
//
// A diferencia de source/ o branch/, esto NO es una lista: la organización es
// siempre la del token (la ruta no lleva :id), así que hay un solo GET y un
// solo PATCH, sin paginación, filtros ni detail por id.

// Cotización USD→targetCurrency más reciente de una moneda configurada.
// Decimal y @db.Date se sirven como texto, igual que el resto del módulo de
// stock: "40.123456" y "YYYY-MM-DD". Nunca hay una fila USD→USD.
export interface OrganizationExchangeRate {
  targetCurrency: string;
  rate: string;
  rateDate: string;
}

export interface OrganizationSettings {
  id: string;
  name: string;
  // ISO 4217 de tres letras, o null = sin configurar. El backend acepta
  // cualquier código; la UI acota a CURRENCY_OPTIONS (lib/currencies.ts).
  preferredCurrency: string | null;
  alternateCurrency: string | null;
  // La moneda local ya resuelta por el backend (src/utils/monedaLocal.ts: la
  // que no es USD) y cómo se escribe ("$U"). La misma regla que usa el agente.
  // null = sin moneda local: el agente no da precios en pesos.
  monedaLocal: { codigo: string; simbolo: string; nombre: string } | null;
  // F5-b (docs-privados/prueba-en-vivo-2026-09-29.md (local, no está en GitHub)): código de país sin "+" ("598")
  // con el que el backend completa los teléfonos cargados en formato local.
  // null = sin país por defecto.
  defaultPhoneCountryCode: string | null;
  // Seguimiento de T-01: zona IANA de la organización. Nunca null: "UTC" si
  // nunca se configuró. El backend acepta cualquier zona IANA válida; la UI
  // acota a ORGANIZATION_TIMEZONE_OPTIONS (features/branch/timezones.ts).
  timezone: string;
  // Una fila por moneda configurada distinta de USD (con cotización cargada).
  // Con el universo USD/UYU de la UI, como máximo una.
  exchangeRates: OrganizationExchangeRate[];
  // Rubros (docs/rubros.md §1.1 y §3): la edición y el rubro, de solo lectura
  // (los cambia el platform admin), y el término del contacto de una clínica.
  // null en una automotora: no lo tiene.
  edition: OrganizationEdition;
  industry: OrganizationIndustry;
  contactTerm: ContactTerm | null;
  // Solo en una clínica (docs/primera-clinica.md §4). Solo lectura.
  healthProfile?: "MEDICO" | "ESTETICA";
  // R16 (docs/rubros.md §8.1): el aviso de privacidad. Solo llega en una
  // clínica; null = sin cargar.
  privacyNoticeText?: string | null;
  privacyPolicyUrl?: string | null;
  // OPS-03: desde cuándo Meta rechaza el token de WhatsApp de la plataforma.
  // Solo llega con fecha en una organización que usa la conexión global (no
  // en una con número propio, como las clínicas); null = nada que avisar.
  whatsappTokenInvalidoDesde: string | null;
}

export type OrganizationEdition = "COMPLETA" | "ESENCIAL";
export type OrganizationIndustry = "AUTOMOTORA" | "CLINICA";
export type ContactTerm = "PACIENTE" | "CLIENTE";

// updateOrganizationSettingsSchema: cada campo es opcional Y nullable
// (null = desconfigurar esa moneda), y hay que mandar al menos uno. Si tras
// aplicar el body las dos quedan iguales (y ninguna es null), el backend
// responde 400 con "La moneda de preferencia y la alternativa no pueden ser
// la misma" — ese mensaje se muestra tal cual, no se replica en el cliente.
export interface UpdateOrganizationSettingsInput {
  preferredCurrency?: string | null;
  alternateCurrency?: string | null;
  defaultPhoneCountryCode?: string | null;
  // No nullable: la zona no se puede vaciar (400).
  timezone?: string;
  // Solo en una clínica: en una automotora el backend responde 400.
  contactTerm?: ContactTerm;
  // R16: solo en una clínica. null = borrarlo (409 con agentes activos).
  privacyNoticeText?: string | null;
  privacyPolicyUrl?: string | null;
}

// Conexión de la página de Facebook de la organización (ítem 173 en el
// frontend; backend del ítem 170) — la fila pública de GET
// /api/integrations/meta. Nunca trae el token. Una por organización, sin
// sucursal. REVOKED: se desconectó. ERROR: Meta dejó de aceptar el token;
// lastErrorMessage dice por qué.
export type MetaPageConnectionStatus = "ACTIVE" | "REVOKED" | "ERROR";

export interface MetaPageConnection {
  id: string;
  organizationId: string;
  pageId: string;
  // null = la página no tiene una cuenta de Instagram Business vinculada.
  instagramBusinessAccountId: string | null;
  // Los nombres para mostrar. null si Meta no los mandó o si el backend no
  // pudo completarlos para una conexión vieja: entonces se muestran los ids.
  // instagramUsername va sin la arroba.
  pageName: string | null;
  instagramUsername: string | null;
  status: MetaPageConnectionStatus;
  lastErrorAt: string | null;
  lastErrorMessage: string | null;
  connectedAt: string;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Mensajes de salud de una clínica (docs/rubros.md §5.3, D11 revisada). GET y
// PUT /api/clinica/mensajes-de-salud, solo ADMIN de una CLINICA. null en un
// texto = el texto por defecto; las listas son solo los términos agregados.
// ---------------------------------------------------------------------------

export interface MensajesDeSaludInput {
  urgencyMessageText: string | null;
  clinicalMessageText: string | null;
  extraUrgencyTerms: string[];
  extraClinicalTerms: string[];
}

export interface MensajesDeSalud extends MensajesDeSaludInput {
  porDefecto: {
    urgencyMessageText: string;
    clinicalMessageText: string;
    urgencyTerms: string[];
    clinicalTerms: string[];
  };
  ultimoCambio: { changedBy: { id: string; fullName: string }; createdAt: string } | null;
}
