import type { ActivityPriority, ActivityType, Prisma } from "@prisma/client";
import { prisma, type Db } from "../lib/prisma";

export interface ActivityFilters {
  search?: string;
  type?: ActivityType;
  priority?: ActivityPriority;
  authorId?: string;
  assigneeId?: string;
  companyId?: string;
  contactId?: string;
  opportunityId?: string;
  dueDateFrom?: Date;
  dueDateTo?: Date;
  completedAtFrom?: Date;
  completedAtTo?: Date;
  // true → completedAt not null; false → completedAt null; undefined → sin
  // filtro. Ver ListActivitiesParams en activity.service.ts.
  completed?: boolean;
  // Mismo patrón sobre confirmedAt (§29). Combinable con `completed`: la cola
  // del ADMIN es completed=true&confirmed=false; "Mis tareas" pide
  // confirmed=false (pendientes + completadas sin confirmar).
  confirmed?: boolean;
  // Lo que ve una Recepción de clínica (R20, activity.service): lo asignado a
  // sí misma, lo que no tiene sede y lo de sus sedes ("todas" = cualquier
  // sede). Se combina con AND con el resto de los filtros.
  visibleParaRecepcion?: { userId: string; branchIds: readonly string[] | "todas" };
}

export type ActivitySortBy =
  "occurredAt" | "createdAt" | "updatedAt" | "dueDate" | "completedAt" | "subject";
export type SortOrder = "asc" | "desc";

// organizationId siempre obligatorio y deletedAt: null siempre presente en
// lecturas — mismo criterio que el resto de las entidades. `search` (OR
// entre subject/body) convive con los filtros específicos en el mismo
// `where` — Prisma los combina con AND implícito, igual que en Contact.
function buildWhere(organizationId: string, filters: ActivityFilters): Prisma.ActivityWhereInput {
  return {
    organizationId,
    deletedAt: null,
    ...(filters.search
      ? {
          OR: [
            { subject: { contains: filters.search, mode: "insensitive" } },
            { body: { contains: filters.search, mode: "insensitive" } },
          ],
        }
      : {}),
    ...(filters.type ? { type: filters.type } : {}),
    ...(filters.priority ? { priority: filters.priority } : {}),
    ...(filters.authorId ? { authorId: filters.authorId } : {}),
    ...(filters.assigneeId ? { assigneeId: filters.assigneeId } : {}),
    ...(filters.companyId ? { companyId: filters.companyId } : {}),
    ...(filters.contactId ? { contactId: filters.contactId } : {}),
    ...(filters.opportunityId ? { opportunityId: filters.opportunityId } : {}),
    ...(filters.dueDateFrom !== undefined || filters.dueDateTo !== undefined
      ? {
          dueDate: {
            ...(filters.dueDateFrom !== undefined ? { gte: filters.dueDateFrom } : {}),
            ...(filters.dueDateTo !== undefined ? { lte: filters.dueDateTo } : {}),
          },
        }
      : {}),
    ...(filters.completedAtFrom !== undefined || filters.completedAtTo !== undefined
      ? {
          completedAt: {
            ...(filters.completedAtFrom !== undefined ? { gte: filters.completedAtFrom } : {}),
            ...(filters.completedAtTo !== undefined ? { lte: filters.completedAtTo } : {}),
          },
        }
      : {}),
    // Va DESPUÉS del rango: si alguien manda completed y completedAtFrom/To a
    // la vez, gana el booleano (una clave pisa a la otra en el spread). No
    // hay caller que combine los dos hoy; se deja explícito para que el
    // orden no sea accidental.
    ...(filters.completed !== undefined
      ? { completedAt: filters.completed ? { not: null } : null }
      : {}),
    ...(filters.confirmed !== undefined
      ? { confirmedAt: filters.confirmed ? { not: null } : null }
      : {}),
    // AND y no OR suelto: `search` ya usa la clave OR de este mismo objeto.
    ...(filters.visibleParaRecepcion
      ? {
          AND: [
            {
              OR: [
                { assigneeId: filters.visibleParaRecepcion.userId },
                { branchId: null },
                ...(filters.visibleParaRecepcion.branchIds === "todas"
                  ? [{ branchId: { not: null } }]
                  : [{ branchId: { in: [...filters.visibleParaRecepcion.branchIds] } }]),
              ],
            },
          ],
        }
      : {}),
  };
}

function buildOrderBy(
  sortBy: ActivitySortBy,
  sortOrder: SortOrder,
): Prisma.ActivityOrderByWithRelationInput {
  switch (sortBy) {
    case "updatedAt":
      return { updatedAt: sortOrder };
    case "dueDate":
      return { dueDate: sortOrder };
    case "completedAt":
      return { completedAt: sortOrder };
    case "subject":
      return { subject: sortOrder };
    // La línea de tiempo: cuándo pasó (P1 de docs/importacion-de-datos.md).
    case "occurredAt":
      return { occurredAt: sortOrder };
    case "createdAt":
    default:
      return { createdAt: sortOrder };
  }
}

export function findManyActivities(
  organizationId: string,
  filters: ActivityFilters,
  pagination: { skip: number; take: number },
  sort: { sortBy: ActivitySortBy; sortOrder: SortOrder },
  db: Db = prisma,
) {
  return db.activity.findMany({
    where: buildWhere(organizationId, filters),
    orderBy: buildOrderBy(sort.sortBy, sort.sortOrder),
    skip: pagination.skip,
    take: pagination.take,
  });
}

// Los nombres que muestran la actividad reciente del Dashboard y el listado
// para una página ya traída: contacto, oportunidad y el agente que la dejó.
// Antes el frontend pedía un GET por cada uno (12 pedidos en el Dashboard del
// Taller Demo). Hasta tres consultas en paralelo, cada una solo si hace falta,
// como findNombresParaElListado de las oportunidades. Contactos y
// oportunidades, solo los vigentes: uno borrado no viene, y la pantalla
// muestra "—".
export async function findNombresDeLasActividades(
  organizationId: string,
  ids: { contactos: string[]; oportunidades: string[]; agentes: string[] },
  db: Db = prisma,
) {
  const vigentes = (lista: string[]) => ({ organizationId, id: { in: lista }, deletedAt: null });
  const [contactos, oportunidades, agentes] = await Promise.all([
    ids.contactos.length === 0
      ? []
      : db.contact.findMany({
          where: vigentes(ids.contactos),
          select: { id: true, firstName: true, lastName: true },
        }),
    ids.oportunidades.length === 0
      ? []
      : db.opportunity.findMany({
          where: vigentes(ids.oportunidades),
          select: { id: true, title: true },
        }),
    // El agente aunque esté borrado: la tarea la dejó él igual.
    ids.agentes.length === 0
      ? []
      : db.agent.findMany({
          where: { organizationId, id: { in: ids.agentes } },
          select: { id: true, name: true },
        }),
  ]);
  return { contactos, oportunidades, agentes };
}

export function countActivities(organizationId: string, filters: ActivityFilters, db: Db = prisma) {
  return db.activity.count({ where: buildWhere(organizationId, filters) });
}

export function findActivityById(id: string, organizationId: string, db: Db = prisma) {
  return db.activity.findFirst({
    where: { id, organizationId, deletedAt: null },
  });
}

// Quién originó la actividad (ActivityOrigin en schema.prisma). Obligatorio en
// toda creación: así cada camino que crea una tarea o una nota decide si es de
// una persona, del agente (con cuál) o del sistema, y TypeScript no deja
// olvidarlo. El autor que muestra la pantalla sale de acá, no de authorId.
export type OrigenDeLaActividad =
  { origin: "PERSONA" | "SISTEMA"; agentId?: undefined } | { origin: "AGENTE"; agentId: string };

export const ORIGEN_PERSONA: OrigenDeLaActividad = { origin: "PERSONA" };
export const ORIGEN_SISTEMA: OrigenDeLaActividad = { origin: "SISTEMA" };
export function origenDelAgente(agentId: string): OrigenDeLaActividad {
  return { origin: "AGENTE", agentId };
}

export type CreateActivityData = DatosDeLaActividadNueva & OrigenDeLaActividad;

interface DatosDeLaActividadNueva {
  organizationId: string;
  authorId: string;
  type: ActivityType;
  assigneeId: string | null;
  companyId: string | null;
  contactId: string | null;
  opportunityId: string | null;
  subject: string;
  body?: string;
  priority?: ActivityPriority;
  dueDate?: Date;
  completedAt?: Date;
  // La sede de la tarea (R20): solo la escriben los flujos de clínica.
  branchId?: string | null;
  // La tarea después del turno (docs/rubros.md §7.3): el turno y la regla.
  sourceBookingId?: string | null;
  sourceAutomationId?: string | null;
  // S7 (docs/servicios.md §6.3): el aviso del próximo service.
  sourceNoticeId?: string | null;
  // S8 (docs/servicios.md §9): la orden de servicio que la originó.
  sourceServiceOrderId?: string | null;
}

export function createActivity(data: CreateActivityData, db: Db = prisma) {
  return db.activity.create({ data });
}

export interface UpdateActivityData {
  type?: ActivityType;
  assigneeId?: string | null;
  companyId?: string | null;
  contactId?: string | null;
  opportunityId?: string | null;
  subject?: string;
  body?: string | null;
  priority?: ActivityPriority;
  dueDate?: Date | null;
  completedAt?: Date | null;
  // Solo los escribe el service (§29): quién confirmó y cuándo se calculan
  // del actor y del reloj del server, nunca llegan del cliente.
  confirmedAt?: Date | null;
  confirmedById?: string | null;
}

// updateMany en vez de update: el WHERE efectivo tiene que exigir
// organizationId además de id (M4) — la escritura en sí es la garantía de
// aislamiento, no solo el pre-check del service. count === 0 se traduce a
// 404 en el service.
export function updateActivity(
  id: string,
  organizationId: string,
  data: UpdateActivityData,
  db: Db = prisma,
) {
  return db.activity.updateMany({ where: { id, organizationId }, data });
}

export function softDeleteActivity(id: string, organizationId: string, db: Db = prisma) {
  return db.activity.updateMany({
    where: { id, organizationId },
    data: { deletedAt: new Date() },
  });
}
