import { ActivityPriority, ActivityType, type OrganizationIndustry } from "@prisma/client";
import type { Response } from "express";
import { z } from "zod";
import { enumNativo } from "../utils/erroresDeZod";
import {
  createActivityAsActor,
  deleteActivity,
  getActivityById,
  listActivities,
  updateActivity,
  type ActivityActor,
} from "../services/activity.service";
import { modulosDe } from "../config/ediciones";
import { CAMPOS_DE_CLINICA, sinCamposDeClinica } from "../clinicas/camposDeClinica";
import { CAMPOS_DE_SERVICIOS, sinCamposDeServicios } from "../servicios/camposDeServicios";
import type { AuthenticatedRequest } from "../types/auth";
import { asyncHandler } from "../utils/asyncHandler";
import { instanteSchema, sinFechaComoUndefined, parseOrThrow } from "../utils/validation";

const idParamSchema = z.string().guid("id inválido");

// R20 (docs/rubros.md §11.2): activities.branch_id es de las clínicas. Una
// automotora recibe la tarea con las claves de antes (camposDeClinica.ts). Y
// las columnas del módulo Servicios (S6) solo salen con el módulo activado
// (camposDeServicios.ts).
function paraElRubro<T extends object>(
  activity: T,
  auth: { industry: OrganizationIndustry; modulosActivados?: readonly string[] },
): T {
  return sinCamposDeServicios(
    sinCamposDeClinica(activity, auth.industry, CAMPOS_DE_CLINICA.activity),
    auth.modulosActivados,
    CAMPOS_DE_SERVICIOS.activity,
  );
}

// enumNativo (z.nativeEnum) sobre el enum real de Prisma: si ActivityType cambia en
// schema.prisma, este schema se actualiza solo, sin duplicar los valores a
// mano (a diferencia de OpportunityStatus en opportunity.controller.ts).
const activityTypeSchema = enumNativo(ActivityType);
// QA-P-01: NORMAL o URGENTE; sin el campo, NORMAL (el default de la base).
const activityPrioritySchema = enumNativo(ActivityPriority);

// Campos compartidos entre create y update que nunca cambian de
// nullability entre ambos (type nunca se limpia, subject nunca se limpia).
const activityFields = {
  type: activityTypeSchema,
  subject: z
    .string()
    .trim()
    .min(1, "subject es requerido")
    .max(255, "subject no puede superar los 255 caracteres"),
};

const createActivitySchema = z
  .object({
    ...activityFields,
    body: z.string().trim().min(1).optional(),
    priority: activityPrioritySchema.optional(),
    dueDate: instanteSchema("dueDate").optional().transform(sinFechaComoUndefined),
    completedAt: instanteSchema("completedAt").optional().transform(sinFechaComoUndefined),
    assigneeId: z.string().guid("assigneeId inválido").optional(),
    companyId: z.string().guid("companyId inválido").optional(),
    contactId: z.string().guid("contactId inválido").optional(),
    opportunityId: z.string().guid("opportunityId inválido").optional(),
  })
  .refine(
    (data) => Boolean(data.companyId) || Boolean(data.contactId) || Boolean(data.opportunityId),
    {
      message: "Debe indicar companyId, contactId, opportunityId, o una combinación de estos",
    },
  );

// body/dueDate/completedAt/assigneeId/companyId/contactId/opportunityId son
// .nullable() acá (a diferencia de create): permiten limpiarse
// explícitamente. Sin .nullable(), z.coerce.date() convertiría un `null`
// explícito de dueDate/completedAt en 1970-01-01 en vez de limpiar el campo
// — mismo bug que se corrigió en Opportunity. La invariante "al menos una
// relación" no se puede validar acá (un PATCH puede no tocar ninguna de las
// tres relaciones y seguir siendo válido): se valida en el service contra el
// estado final (actual + payload) — ver activity.service.ts.
const updateActivitySchema = z
  .object({
    ...activityFields,
    body: z.string().trim().min(1).nullable().optional(),
    priority: activityPrioritySchema.optional(),
    dueDate: instanteSchema("dueDate").optional(),
    completedAt: instanteSchema("completedAt").optional(),
    assigneeId: z.string().guid("assigneeId inválido").nullable().optional(),
    companyId: z.string().guid("companyId inválido").nullable().optional(),
    contactId: z.string().guid("contactId inválido").nullable().optional(),
    opportunityId: z.string().guid("opportunityId inválido").nullable().optional(),
    // §29: acción de Confirmar (true) / Rechazar (false), solo ADMIN. Nunca
    // confirmedAt/confirmedById: los calcula el service (ver
    // UpdateActivityInput en activity.service.ts).
    confirmed: z.boolean().optional(),
  })
  .partial()
  .refine((data) => Object.keys(data).length > 0, {
    message: "Debe enviar al menos un campo para actualizar",
  });

const listQuerySchema = z
  .object({
    // Tope de cordura, el mismo que ingestionEvent (S2-5) — B-21.
    page: z.coerce.number().int().positive().max(10_000).default(1),
    pageSize: z.coerce.number().int().positive().max(100).default(20),
    search: z.string().trim().min(1).optional(),
    type: activityTypeSchema.optional(),
    // QA-P-01: "Urgentes sin completar" arriba de "Todas las tareas".
    priority: activityPrioritySchema.optional(),
    authorId: z.string().guid("authorId inválido").optional(),
    assigneeId: z.string().guid("assigneeId inválido").optional(),
    companyId: z.string().guid("companyId inválido").optional(),
    contactId: z.string().guid("contactId inválido").optional(),
    opportunityId: z.string().guid("opportunityId inválido").optional(),
    dueDateFrom: z.coerce.date().optional(),
    dueDateTo: z.coerce.date().optional(),
    completedAtFrom: z.coerce.date().optional(),
    completedAtTo: z.coerce.date().optional(),
    // "true"/"false" explícitos, NO z.coerce.boolean(): Boolean("false") es
    // true, así que ?completed=false pediría las completadas. Mismo helper
    // que isActive en user.controller.ts.
    completed: z
      .enum(["true", "false"])
      .transform((value) => value === "true")
      .optional(),
    // §29, mismo trato: confirmed=false es lo que pide "Mis tareas";
    // completed=true&confirmed=false, la cola de pendientes de confirmar.
    confirmed: z
      .enum(["true", "false"])
      .transform((value) => value === "true")
      .optional(),
    sortBy: z
      .enum(["occurredAt", "createdAt", "updatedAt", "dueDate", "completedAt", "subject"])
      // Por cuándo pasó, no por cuándo se cargó: con el historial importado,
      // las dos fechas dejan de coincidir (docs/importacion-de-datos.md §5.3).
      .default("occurredAt"),
    sortOrder: z.enum(["asc", "desc"]).default("desc"),
  })
  .refine((data) => !data.dueDateFrom || !data.dueDateTo || data.dueDateFrom <= data.dueDateTo, {
    message: "dueDateFrom no puede ser posterior a dueDateTo",
    path: ["dueDateFrom"],
  })
  .refine(
    (data) =>
      !data.completedAtFrom || !data.completedAtTo || data.completedAtFrom <= data.completedAtTo,
    {
      message: "completedAtFrom no puede ser posterior a completedAtTo",
      path: ["completedAtFrom"],
    },
  );

// Quién pide, para las reglas de autorización a nivel de RECURSO que viven
// en el service (lectura acotada por assignee para USER, §25; self-service
// del PATCH; a quién puede asignar al crear, B-18). Siempre desde req.auth,
// nunca desde la query ni el body.
function actorFromRequest(req: AuthenticatedRequest): ActivityActor {
  return {
    userId: req.auth.userId,
    role: req.auth.role,
    industry: req.auth.industry,
    ...(req.auth.sedes ? { sedes: req.auth.sedes } : {}),
  };
}

export const createActivityHandler = asyncHandler<AuthenticatedRequest>(
  async (req, res: Response) => {
    const input = parseOrThrow(createActivitySchema, req.body);
    // B-18: ADMIN y USER llegan acá; a quién puede asignar cada uno lo decide
    // el service (un USER, solo a sí mismo).
    const activity = await createActivityAsActor(
      req.auth.organizationId,
      actorFromRequest(req),
      input,
    );
    res.status(201).json(paraElRubro(activity, req.auth));
  },
);

export const listActivitiesHandler = asyncHandler<AuthenticatedRequest>(
  async (req, res: Response) => {
    const query = parseOrThrow(listQuerySchema, req.query);
    // El actor decide qué se ve (activity.service.ts): un USER recibe solo
    // lo suyo aunque la query traiga otro assigneeId o ninguno.
    const result = await listActivities(req.auth.organizationId, query, actorFromRequest(req));
    // El título de la oportunidad viaja en la fila (ensayo del 2026-10-17)
    // solo con el módulo oportunidades: sin él, GET /opportunities/:id da
    // 403 y la pantalla mostraba "—". Igual que antes.
    const conOportunidades = modulosDe(
      req.auth.edition,
      req.auth.industry,
      req.auth.modulosActivados,
    ).has("oportunidades");
    res.status(200).json({
      ...result,
      data: result.data.map((a) =>
        paraElRubro(conOportunidades ? a : { ...a, opportunity: null }, req.auth),
      ),
    });
  },
);

export const getActivityHandler = asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
  const id = parseOrThrow(idParamSchema, req.params.id);
  const activity = await getActivityById(req.auth.organizationId, id, actorFromRequest(req));
  res.status(200).json(paraElRubro(activity, req.auth));
});

export const updateActivityHandler = asyncHandler<AuthenticatedRequest>(
  async (req, res: Response) => {
    const id = parseOrThrow(idParamSchema, req.params.id);
    const input = parseOrThrow(updateActivitySchema, req.body);
    // El actor real decide la autorización a nivel de recurso en el service
    // (ver activity.routes.ts: PATCH ya no lleva authorize("ADMIN")).
    const activity = await updateActivity(
      req.auth.organizationId,
      id,
      input,
      actorFromRequest(req),
    );
    res.status(200).json(paraElRubro(activity, req.auth));
  },
);

export const deleteActivityHandler = asyncHandler<AuthenticatedRequest>(
  async (req, res: Response) => {
    const id = parseOrThrow(idParamSchema, req.params.id);
    await deleteActivity(req.auth.organizationId, id);
    res.status(204).send();
  },
);
