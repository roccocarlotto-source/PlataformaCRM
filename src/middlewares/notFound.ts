import type { NextFunction, Request, Response } from "express";
import { redactarUrl } from "../lib/logger";
import { AppError } from "../utils/AppError";

export function notFound(req: Request, _res: Response, next: NextFunction): void {
  next(new AppError(`Ruta no encontrada: ${req.method} ${redactarUrl(req.originalUrl)}`, 404));
}
