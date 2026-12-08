import { Router } from "express";
import { getHealth, getHealthEnvios } from "../controllers/health.controller";

export const healthRouter = Router();

healthRouter.get("/health", getHealth);
// La alerta de envíos (services/alertaDeEnvios.service.ts): pública, solo
// "ok" o "alerta".
healthRouter.get("/health/envios", getHealthEnvios);
