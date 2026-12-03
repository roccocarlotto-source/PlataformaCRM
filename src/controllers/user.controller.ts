import type { OrganizationIndustry } from "@prisma/client";
import type { Response } from "express";
import { z } from "zod";
import { exigirRolDelRubro } from "../config/ediciones";
import { deleteUser, listUsers, updateUser } from "../services/user.service";
import type { AuthenticatedRequest } from "../types/auth";
import { asyncHandler } from "../utils/asyncHandler";
import { parseOrThrow } from "../utils/validation";

const idParamSchema = z.string().guid("id inválido");

// Los tres roles que conoce el sistema; cuál admite la organización lo decide
// su rubro (exigirRolDelRubro, docs/rubros.md §11.1).
const roleSchema = z.enum(["ADMIN", "USER", "RECEPCION"]);

// z.coerce.boolean() coacciona cualquier string no vacío (incluido "false")
// a true — no sirve para un query param booleano. Se acepta explícitamente
// "true"/"false" y se traduce a boolean acá.
const booleanQueryParam = z.enum(["true", "false"]).transform((v) => v === "true");

const listQuerySchema = z.object({
  // Tope de cordura, el mismo que ingestionEvent (S2-5) — B-21.
  page: z.coerce.number().int().positive().max(10_000).default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(20),
  role: roleSchema.optional(),
  isActive: booleanQueryParam.optional(),
  sortBy: z.enum(["fullName", "createdAt"]).default("fullName"),
  sortOrder: z.enum(["asc", "desc"]).default("asc"),
});

// No es un editor genérico: únicamente isActive, role, —desde el ítem 179—
// canUseInternalAgent y —desde 2026-12-03— fullName (el nombre que se muestra). email/id/organizationId/deletedAt no son campos de este
// schema — no hay forma de enviarlos, ni por error.
const updateUserSchema = z
  .object({
    isActive: z.boolean(),
    role: roleSchema,
    // Acceso al agente de IA interno. Para un ADMIN no cambia nada (siempre lo
    // tiene), pero se guarda igual: si después se lo degrada a USER, conserva
    // lo que el ADMIN haya decidido para él.
    canUseInternalAgent: z.boolean(),
    // Las sedes de una Recepción de clínica (docs/rubros.md §11.5, R20). En
    // una automotora se ignora.
    branchIds: z.array(z.string().guid("branchId inválido")).max(100),
    // El nombre que se muestra en toda la app ("Asignado a", el autor, el
    // menú). Sin espacios en los bordes; vacío no.
    fullName: z.string().trim().min(1, "El nombre no puede quedar vacío").max(255),
  })
  .partial()
  .refine((data) => Object.keys(data).length > 0, {
    message: "Debe enviar al menos un campo para actualizar",
  });

// En una automotora `branchIds` no existe (R20): se saca ANTES de validar, así
// un body que solo trae eso da el mismo 400 de siempre ("al menos un campo").
export function sinSedesFueraDeClinica(body: unknown, industry: OrganizationIndustry): unknown {
  if (industry === "CLINICA" || typeof body !== "object" || body === null) return body;
  const resto: Record<string, unknown> = { ...(body as Record<string, unknown>) };
  delete resto.branchIds;
  return resto;
}

export const listUsersHandler = asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
  const query = parseOrThrow(listQuerySchema, req.query);
  const result = await listUsers(req.auth.organizationId, query, req.auth.industry);
  res.status(200).json(result);
});

export const updateUserHandler = asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
  const id = parseOrThrow(idParamSchema, req.params.id);
  const input = parseOrThrow(updateUserSchema, sinSedesFueraDeClinica(req.body, req.auth.industry));
  // R12: pasar a alguien a un rol que el rubro no admite → 400.
  if (input.role !== undefined) {
    exigirRolDelRubro(input.role, req.auth.industry);
  }
  const user = await updateUser(
    req.auth.organizationId,
    req.auth.userId,
    id,
    input,
    req.auth.industry,
  );
  res.status(200).json(user);
});

export const deleteUserHandler = asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
  const id = parseOrThrow(idParamSchema, req.params.id);
  await deleteUser(req.auth.organizationId, req.auth.userId, id);
  res.status(204).send();
});
