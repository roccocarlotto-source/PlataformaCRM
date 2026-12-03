// Reconstruido desde el contrato real del backend (src/routes/activity.routes.ts,
// src/controllers/activity.controller.ts, src/services/activity.service.ts,
// src/repositories/activity.repository.ts, prisma/schema.prisma modelo Activity).
// No se agrega ningún campo que el backend no devuelva o no acepte: no hay
// status/priority/isCompleted en el modelo real (verificado, no asumido).

export type ActivityType = "CALL" | "MEETING" | "EMAIL" | "TASK" | "NOTE";

export const ACTIVITY_TYPES: ActivityType[] = ["CALL", "MEETING", "EMAIL", "TASK", "NOTE"];

export const ACTIVITY_TYPE_LABELS: Record<ActivityType, string> = {
  CALL: "Llamada",
  MEETING: "Reunión",
  EMAIL: "Email",
  TASK: "Tarea",
  NOTE: "Nota",
};

// dueDate/completedAt son DateTime reales (con hora) en Prisma — sin
// @db.Date, a diferencia de Opportunity.expectedCloseDate/actualCloseDate.
// Viajan como ISO 8601 completo, nunca como "YYYY-MM-DD" — ver
// activity/datetimeLocal.ts para la conversión hacia/desde
// <input type="datetime-local">.
// QA-P-01: la prioridad de una tarea. Una derivación de salud nace URGENTE;
// en una clínica, una tarea manual se puede marcar urgente en el formulario.
// Se lee siempre con esUrgente (prioridad.ts).
export type ActivityPriority = "NORMAL" | "URGENTE";

// Quién originó la actividad: una persona, el agente (agentId, y en el listado
// su nombre en `agent`) o un proceso automático. El autor que muestra la
// pantalla sale de acá (autorDeLaActividad), no de authorId: una tarea del
// agente o del sistema la firma igual una persona.
export type ActivityOrigin = "PERSONA" | "AGENTE" | "SISTEMA";

export interface Activity {
  id: string;
  organizationId: string;
  type: ActivityType;
  authorId: string;
  assigneeId: string | null;
  companyId: string | null;
  contactId: string | null;
  opportunityId: string | null;
  subject: string;
  body: string | null;
  priority: ActivityPriority;
  origin: ActivityOrigin;
  agentId: string | null;
  dueDate: string | null;
  completedAt: string | null;
  // §29: confirmación del ADMIN sobre una tarea completada. Tres estados
  // derivados: pendiente (completedAt null) → pendiente de confirmar
  // (completedAt set, confirmedAt null) → confirmada (las dos set). Nunca
  // se mandan al backend: los calcula el service (ver `confirmed` abajo).
  confirmedAt: string | null;
  confirmedById: string | null;
  // Cuándo pasó; createdAt es cuándo se cargó. Iguales salvo en el historial
  // importado (docs/importacion-de-datos.md §5.3).
  occurredAt: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export type ActivityConfirmationStatus = "NOT_COMPLETED" | "AWAITING_CONFIRMATION" | "CONFIRMED";

// Una sola definición de los tres estados, usada por la columna, el filtro
// y el detalle de ActivityListPage y por el agrupado de MyTasksPage.
export function confirmationStatusOf(
  activity: Pick<Activity, "completedAt" | "confirmedAt">,
): ActivityConfirmationStatus {
  if (activity.completedAt === null) return "NOT_COMPLETED";
  return activity.confirmedAt === null ? "AWAITING_CONFIRMATION" : "CONFIRMED";
}

export interface ActivityListPagination {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

// Una fila del listado (GET /api/activities): la actividad con el nombre de
// su contacto y de su oportunidad, para no pedir un GET por cada uno. null
// si no tiene la relación o si está borrada (la pantalla muestra "—").
// `agent`: el agente que la dejó (origin AGENTE), aunque ya esté borrado.
export interface ActivityListItem extends Activity {
  contact: { id: string; firstName: string; lastName: string } | null;
  opportunity: { id: string; title: string } | null;
  agent: { id: string; name: string } | null;
}

export interface ActivityListResponse {
  data: ActivityListItem[];
  pagination: ActivityListPagination;
}

export type ActivitySortBy =
  "occurredAt" | "createdAt" | "updatedAt" | "dueDate" | "completedAt" | "subject";
export type SortOrder = "asc" | "desc";

// Filtros reales de GET /api/activities (activity.controller.ts listQuerySchema)
// — dueDateFrom/dueDateTo y completedAtFrom/completedAtTo son rangos, no
// igualdad exacta; search cubre subject/body vía OR server-side.
export interface ActivityListQuery {
  // QA-P-01: "Urgentes sin completar" de "Todas las tareas".
  priority?: ActivityPriority;
  page?: number;
  pageSize?: number;
  search?: string;
  type?: ActivityType;
  authorId?: string;
  assigneeId?: string;
  companyId?: string;
  contactId?: string;
  opportunityId?: string;
  dueDateFrom?: string;
  dueDateTo?: string;
  completedAtFrom?: string;
  completedAtTo?: string;
  // false → solo pendientes (completedAt null); true → solo completadas.
  // Filtro real del backend (listQuerySchema), agregado para "Mis tareas":
  // los rangos completedAtFrom/To no pueden expresar "es null".
  completed?: boolean;
  // §29, mismo trato sobre confirmedAt. "Mis tareas" pide confirmed=false
  // (pendientes + completadas sin confirmar); la cola del ADMIN en
  // "Actividades" es completed=true&confirmed=false.
  confirmed?: boolean;
  sortBy?: ActivitySortBy;
  sortOrder?: SortOrder;
}

// Create: companyId/contactId/opportunityId son opcionales acá pero el
// backend exige al menos uno (refine de Zod) — validado también en el
// frontend antes del submit (ver relationPatch.ts hasAtLeastOneRelation).
// Nunca nullable en create (a diferencia de update): un valor vacío se
// OMITE, nunca se envía null (createActivitySchema no tiene .nullable()
// en ningún campo).
export interface CreateActivityInput {
  type: ActivityType;
  subject: string;
  body?: string;
  priority?: ActivityPriority;
  dueDate?: string;
  completedAt?: string;
  assigneeId?: string;
  companyId?: string;
  contactId?: string;
  opportunityId?: string;
}

// Update: todos opcionales, y body/dueDate/completedAt/assigneeId/companyId/
// contactId/opportunityId aceptan además `null` explícito para limpiar
// (updateActivitySchema: .nullable().optional() en los siete). authorId NO
// existe acá — no se puede editar, sale exclusivamente de req.auth.userId.
export interface UpdateActivityInput {
  type?: ActivityType;
  subject?: string;
  body?: string | null;
  priority?: ActivityPriority;
  dueDate?: string | null;
  completedAt?: string | null;
  assigneeId?: string | null;
  companyId?: string | null;
  contactId?: string | null;
  opportunityId?: string | null;
  // §29: acción de Confirmar (true) / Rechazar (false), solo ADMIN, solo
  // sobre una completada. Se manda SOLO, nunca con completedAt (el backend
  // rechaza la combinación con 400). confirmedAt/confirmedById no existen
  // acá: los calcula el service.
  confirmed?: boolean;
}
