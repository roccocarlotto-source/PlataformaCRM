import type { Response } from "express";
import { z } from "zod";
import { mensajesDeTipo } from "../../utils/erroresDeZod";
import type { AuthenticatedRequest } from "../../types/auth";
import { asyncHandler } from "../../utils/asyncHandler";
import { parseOrThrow } from "../../utils/validation";
import { crearTallerDemo, crearTallerQa } from "./tallerDemo.service";

// ---------------------------------------------------------------------------
// POST /api/admin/organizations/taller-demo (docs/taller-demo.md). Detrás de
// authenticate + businessWriteRateLimiter + requirePlatformAdmin, como la
// Clínica Demo. El body no elige rubro, edición ni nombre: la demo es siempre
// "Taller Demo" (con un sufijo opcional), AUTOMOTORA y COMPLETA, con el
// módulo Servicios. Pide los tres usuarios.
// ---------------------------------------------------------------------------

const usuarioSchema = z
  .object({
    fullName: z
      .string(mensajesDeTipo({ requerido: "fullName es requerido" }))
      .trim()
      .min(1, "fullName es requerido")
      .max(255, "fullName no puede superar los 255 caracteres"),
    email: z
      .string(mensajesDeTipo({ requerido: "email es requerido" }))
      .trim()
      .email("email inválido"),
  })
  .strict();

export const crearTallerDemoSchema = z
  .object({
    sufijo: z
      .string(mensajesDeTipo({ tipo: "sufijo debe ser un texto" }))
      .trim()
      .max(60, "sufijo no puede superar los 60 caracteres")
      .optional(),
    usuarios: z
      .object({
        admin: usuarioSchema,
        vendedor: usuarioSchema,
        taller: usuarioSchema,
      })
      .strict(),
  })
  .strict();

export const crearTallerDemoHandler = asyncHandler<AuthenticatedRequest>(
  async (req, res: Response) => {
    const input = parseOrThrow(crearTallerDemoSchema, req.body);
    res
      .status(201)
      .json(await crearTallerDemo(input, undefined, { platformAdminUserId: req.auth.userId }));
  },
);

// POST /api/admin/organizations/taller-qa (docs/monitoreo-sintetico.md §4.1).
// Misma cadena que el Taller Demo. El body solo elige un sufijo: el nombre,
// los usuarios y sus emails los fija el alta de QA.
export const crearTallerQaSchema = z
  .object({
    sufijo: z
      .string(mensajesDeTipo({ tipo: "sufijo debe ser un texto" }))
      .trim()
      .max(60, "sufijo no puede superar los 60 caracteres")
      .optional(),
  })
  .strict();

export const crearTallerQaHandler = asyncHandler<AuthenticatedRequest>(
  async (req, res: Response) => {
    const input = parseOrThrow(crearTallerQaSchema, req.body);
    res.status(201).json(await crearTallerQa(input, req.auth.userId));
  },
);
