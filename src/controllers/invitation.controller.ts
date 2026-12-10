import { InvitationStatus } from "@prisma/client";
import type { Response } from "express";
import { z } from "zod";
import { enumNativo } from "../utils/erroresDeZod";
import { exigirRolDelRubro } from "../config/ediciones";
import { acceptInvitationSchema, estadoDeInvitacionSchema } from "../schemas/invitation.schema";
import {
  acceptInvitation,
  estadoDeLaInvitacion,
  createInvitation,
  listInvitations,
  resendInvitation,
  revokeInvitation,
} from "../services/invitation.service";
import type { AuthenticatedRequest, InvitationAcceptRequest } from "../types/auth";
import { asyncHandler } from "../utils/asyncHandler";
import { parseOrThrow } from "../utils/validation";

const idParamSchema = z.string().guid("id inválido");

// Los tres roles que conoce el sistema; cuál admite la organización lo decide
// su rubro (exigirRolDelRubro, docs/rubros.md §11.1).
const roleSchema = z.enum(["ADMIN", "USER", "RECEPCION"]);
// enumNativo (z.nativeEnum) sobre el enum real de Prisma — mismo criterio que
// activity.controller.ts con ActivityType, en vez de duplicar los valores
// de InvitationStatus a mano.
const statusSchema = enumNativo(InvitationStatus);

const createInvitationSchema = z.object({
  email: z
    .string()
    .trim()
    .email("email inválido")
    .max(255, "email no puede superar los 255 caracteres"),
  role: roleSchema,
  // Las sedes de una Recepción de clínica (docs/rubros.md §11.5, R20):
  // obligatorias para ese rol. En una automotora se ignoran.
  branchIds: z.array(z.string().guid("branchId inválido")).max(100).optional(),
});

const listQuerySchema = z.object({
  // Tope de cordura, el mismo que ingestionEvent (S2-5) — B-21.
  page: z.coerce.number().int().positive().max(10_000).default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(20),
  status: statusSchema.optional(),
  sortBy: z.enum(["createdAt", "expiresAt"]).default("createdAt"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
});

export const createInvitationHandler = asyncHandler<AuthenticatedRequest>(
  async (req, res: Response) => {
    const input = parseOrThrow(createInvitationSchema, req.body);
    // R12: USER en una clínica o RECEPCION en una automotora → 400, antes de
    // crear nada ni mandar el mail.
    exigirRolDelRubro(input.role, req.auth.industry);
    const invitation = await createInvitation(
      req.auth.organizationId,
      req.auth.userId,
      req.auth.industry === "CLINICA" ? input : { email: input.email, role: input.role },
      req.auth.industry,
    );
    res.status(201).json(invitation);
  },
);

export const listInvitationsHandler = asyncHandler<AuthenticatedRequest>(
  async (req, res: Response) => {
    const query = parseOrThrow(listQuerySchema, req.query);
    const result = await listInvitations(req.auth.organizationId, query, req.auth.industry);
    res.status(200).json(result);
  },
);

export const resendInvitationHandler = asyncHandler<AuthenticatedRequest>(
  async (req, res: Response) => {
    const id = parseOrThrow(idParamSchema, req.params.id);
    const invitation = await resendInvitation(req.auth.organizationId, id, req.auth.userId);
    res.status(200).json(invitation);
  },
);

export const revokeInvitationHandler = asyncHandler<AuthenticatedRequest>(
  async (req, res: Response) => {
    const id = parseOrThrow(idParamSchema, req.params.id);
    const invitation = await revokeInvitation(req.auth.organizationId, id);
    res.status(200).json(invitation);
  },
);

// Sin authenticate: quien acepta todavía no tiene fila en public.users, así
// que el middleware estándar (resolveAuthContext) fallaría con 403
// exactamente en el caso que este endpoint necesita resolver.
// La cadena de crearCadenaDeAceptacion (verifyInvitationAcceptIdentity.ts,
// montada en invitation.routes.ts antes de este handler) ya verificó el JWT de
// Supabase, aplicó el cupo por identidad y resolvió la identidad contra la
// Admin API, dejándola en req.invitationAcceptIdentity — no se vuelve a
// verificar acá.
export const acceptInvitationHandler = asyncHandler<InvitationAcceptRequest>(
  async (req, res: Response) => {
    const input = parseOrThrow(acceptInvitationSchema, req.body);
    const user = await acceptInvitation(req.invitationAcceptIdentity, input);
    res.status(201).json(user);
  },
);

// B4: el estado de la invitación al abrir la pantalla de aceptar. Misma
// cadena de identidad que aceptar (cadenaDeEstadoDeInvitacion), así que solo
// responde por la invitación del email de la sesión.
export const estadoDeInvitacionHandler = asyncHandler<InvitationAcceptRequest>(
  async (req, res: Response) => {
    const { invitationId } = parseOrThrow(estadoDeInvitacionSchema, req.body);
    res
      .status(200)
      .json({ estado: await estadoDeLaInvitacion(req.invitationAcceptIdentity, invitationId) });
  },
);
