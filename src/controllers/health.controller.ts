import type { Request, Response } from "express";
import { chequearEnvios } from "../services/alertaDeEnvios.service";
import { checkHealth } from "../services/health.service";
import { asyncHandler } from "../utils/asyncHandler";

export const getHealth = asyncHandler(async (_req: Request, res: Response) => {
  const health = await checkHealth();
  res.status(health.status === "ok" ? 200 : 503).json(health);
});

// Solo el estado: qué chequeo falló y los conteos van al log, nunca acá
// (decisión de Rocco, 2026-12-08).
export const getHealthEnvios = asyncHandler(async (_req: Request, res: Response) => {
  const status = await chequearEnvios();
  res
    .status(status === "ok" ? 200 : 503)
    .set("Cache-Control", "no-store")
    .json({ status });
});
