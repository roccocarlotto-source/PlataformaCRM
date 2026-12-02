import type { Response } from "express";
import { z } from "zod";
import { mensajesDeTipo } from "../../utils/erroresDeZod";
import type { AuthenticatedRequest } from "../../types/auth";
import { asyncHandler } from "../../utils/asyncHandler";
import { parseOrThrow } from "../../utils/validation";
import { crearClinicaDemo, crearClinicaQa } from "./clinicaDemo.service";

// ---------------------------------------------------------------------------
// POST /api/admin/organizations/clinica-demo (docs/rubros.md §12.1, R19).
// Detrás de authenticate + requirePlatformAdmin, como el resto del alta de
// organizaciones. El body no elige rubro, edición ni nombre: la demo es
// siempre "Clínica Demo" (con un sufijo opcional), CLINICA y ESENCIAL.
// ---------------------------------------------------------------------------

export const crearClinicaDemoSchema = z
  .object({
    adminFullName: z
      .string(mensajesDeTipo({ requerido: "adminFullName es requerido" }))
      .trim()
      .min(1, "adminFullName es requerido")
      .max(255, "adminFullName no puede superar los 255 caracteres"),
    adminEmail: z
      .string(mensajesDeTipo({ requerido: "adminEmail es requerido" }))
      .trim()
      .email("adminEmail inválido"),
    sufijo: z
      .string(mensajesDeTipo({ tipo: "sufijo debe ser un texto" }))
      .trim()
      .max(60, "sufijo no puede superar los 60 caracteres")
      .optional(),
  })
  .strict();

export const crearClinicaDemoHandler = asyncHandler<AuthenticatedRequest>(
  async (req, res: Response) => {
    const input = parseOrThrow(crearClinicaDemoSchema, req.body);
    res
      .status(201)
      .json(await crearClinicaDemo(input, undefined, { platformAdminUserId: req.auth.userId }));
  },
);

// POST /api/admin/organizations/clinica-qa (docs/monitoreo-sintetico.md
// §4.1). Misma cadena que la Clínica Demo. El body solo elige un sufijo: el
// nombre, el admin y su email los fija el alta de QA.
export const crearClinicaQaSchema = z
  .object({
    sufijo: z
      .string(mensajesDeTipo({ tipo: "sufijo debe ser un texto" }))
      .trim()
      .max(60, "sufijo no puede superar los 60 caracteres")
      .optional(),
  })
  .strict();

export const crearClinicaQaHandler = asyncHandler<AuthenticatedRequest>(
  async (req, res: Response) => {
    const input = parseOrThrow(crearClinicaQaSchema, req.body);
    res.status(201).json(await crearClinicaQa(input, req.auth.userId));
  },
);
