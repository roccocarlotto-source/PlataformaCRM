import { request } from "../../lib/api";
import { getAccessToken } from "../../auth/getAccessToken";
import type {
  Contact,
  ContactListQuery,
  ContactListResponse,
  ConsultasListResponse,
  CreateContactInput,
  ResultadoDeBorrado,
  UpdateContactInput,
} from "./types";

// Reutiliza request()/getAccessToken tal cual — sin cliente Supabase propio,
// sin persistencia manual de tokens. organizationId nunca viaja acá: se
// resuelve exclusivamente server-side desde el JWT (ver types.ts).
function buildListQueryString(query: ContactListQuery): string {
  const params = new URLSearchParams();
  if (query.page !== undefined) params.set("page", String(query.page));
  if (query.pageSize !== undefined) params.set("pageSize", String(query.pageSize));
  if (query.search) params.set("search", query.search);
  if (query.companyId) params.set("companyId", query.companyId);
  if (query.ownerId) params.set("ownerId", query.ownerId);
  if (query.lifecycleStage) params.set("lifecycleStage", query.lifecycleStage);
  if (query.vista) params.set("vista", query.vista);
  if (query.channel) params.set("channel", query.channel);
  if (query.sortBy) params.set("sortBy", query.sortBy);
  if (query.sortOrder) params.set("sortOrder", query.sortOrder);
  const queryString = params.toString();
  return queryString ? `?${queryString}` : "";
}

export function listContacts(
  query: ContactListQuery,
  signal?: AbortSignal,
): Promise<ContactListResponse> {
  return request<ContactListResponse>(`/contacts${buildListQueryString(query)}`, {
    getAccessToken,
    signal,
  });
}

// La pestaña "Consultas sin identificar" (ítem 184): el mismo endpoint con
// vista=consultas, cuyas filas traen además la última conversación.
export function listConsultasSinIdentificar(
  query: Omit<ContactListQuery, "vista">,
  signal?: AbortSignal,
): Promise<ConsultasListResponse> {
  return request<ConsultasListResponse>(
    `/contacts${buildListQueryString({ ...query, vista: "consultas" })}`,
    { getAccessToken, signal },
  );
}

// Descartar una consulta sin identificar: POST /api/contacts/:id/descartar.
export function descartarConsulta(id: string): Promise<void> {
  return request<void>(`/contacts/${encodeURIComponent(id)}/descartar`, {
    method: "POST",
    getAccessToken,
  });
}

export function getContact(id: string, signal?: AbortSignal): Promise<Contact> {
  return request<Contact>(`/contacts/${id}`, { getAccessToken, signal });
}

export function createContact(input: CreateContactInput): Promise<Contact> {
  return request<Contact>("/contacts", {
    method: "POST",
    body: input,
    getAccessToken,
  });
}

export function updateContact(id: string, input: UpdateContactInput): Promise<Contact> {
  return request<Contact>(`/contacts/${id}`, {
    method: "PATCH",
    body: input,
    getAccessToken,
  });
}

// Borrado de datos personales a pedido del titular: irreversible, solo ADMIN.
export function erasePersonalData(id: string): Promise<ResultadoDeBorrado> {
  return request<ResultadoDeBorrado>(`/contacts/${id}/erase-personal-data`, {
    method: "POST",
    getAccessToken,
  });
}

// Antes de confirmar el borrado: de qué fuentes de importación o
// sincronización vino. El borrado se lleva sus vínculos, y la próxima
// sincronización la crearía como contacto nuevo (revisión de #585).
export interface VistaPreviaDelBorrado {
  fuentes: string[];
  // CB-1: cuántos turnos confirmados todavía por venir se van a cancelar.
  turnosFuturos: number;
}

export function vistaPreviaDelBorrado(id: string): Promise<VistaPreviaDelBorrado> {
  return request<VistaPreviaDelBorrado>(`/contacts/${id}/erase-preview`, { getAccessToken });
}

export function deleteContact(id: string): Promise<void> {
  return request<void>(`/contacts/${id}`, {
    method: "DELETE",
    getAccessToken,
  });
}
