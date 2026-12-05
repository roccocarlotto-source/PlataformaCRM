import { Router } from "express";
import {
  asignarModeloDeAgenteHandler,
  asignarModeloDeAgenteInternoHandler,
  asignarNumeroDeWhatsappHandler,
  asignarPaginaDeFacebookHandler,
  cambiarTokenDeLaAppPropiaHandler,
  conectarAppPropiaDeLaClinicaHandler,
  conectarWabaDeLaClinicaHandler,
  desconectarWabaDeLaClinicaHandler,
  listarAgentesDeOrganizacionHandler,
  obtenerWabaDeLaClinicaHandler,
} from "../controllers/agentAdmin.controller";
import { authenticate } from "../middlewares/authenticate";
import { businessWriteRateLimiter } from "../middlewares/rateLimit";
import { requirePlatformAdmin } from "../middlewares/requirePlatformAdmin";

export const agentAdminRouter = Router();

// ---------------------------------------------------------------------------
// Asignación del número de WhatsApp de un agente por un platform admin (ítem
// 127). Es el único camino que escribe agents.whatsapp_phone_number_id: el
// CRUD del tenant ya no lo cambia (ver agent.service.ts).
//
// Misma cadena exacta que organizationAdmin.routes.ts:
// authenticate + businessWriteRateLimiter + requirePlatformAdmin, y NO
// authorize("ADMIN") — un PlatformAdmin es global, no un rol dentro de la
// organización del agente.
// ---------------------------------------------------------------------------
agentAdminRouter.put(
  "/admin/agents/:agentId/whatsapp-phone-number",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  asignarNumeroDeWhatsappHandler,
);

// La página de Facebook del agente (ítem 169), con la misma cadena exacta: es
// el único camino que escribe agents.facebook_page_id.
agentAdminRouter.put(
  "/admin/agents/:agentId/facebook-page",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  asignarPaginaDeFacebookHandler,
);

// El modelo de IA de un agente y el del agente interno de una organización
// (B-05 de docs-privados/auditoria-2026-09-24-punta-a-punta.md, local), con
// la misma cadena exacta: son los únicos caminos que escriben el modelo.
agentAdminRouter.put(
  "/admin/agents/:agentId/model",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  asignarModeloDeAgenteHandler,
);

agentAdminRouter.put(
  "/admin/organizations/:organizationId/internal-agent/model",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  asignarModeloDeAgenteInternoHandler,
);

// Los agentes de una organización, para el selector de la pantalla "Modelo de
// IA" (la plataforma ya no pega el id del agente a mano). Misma cadena exacta
// que GET /admin/organizations: es una lectura, pero de datos de OTRA
// organización, y solo la hace un platform admin.
agentAdminRouter.get(
  "/admin/organizations/:organizationId/agents",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  listarAgentesDeOrganizacionHandler,
);

// El WABA propio de una clínica (docs/whatsapp-alta-clinica.md): alta manual
// del platform admin en la v1. Misma cadena exacta que las de arriba.
agentAdminRouter.get(
  "/admin/organizations/:organizationId/whatsapp-business",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  obtenerWabaDeLaClinicaHandler,
);

agentAdminRouter.put(
  "/admin/organizations/:organizationId/whatsapp-business",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  conectarWabaDeLaClinicaHandler,
);

// Con app propia de la clínica: el alta (valida con Meta, suscribe su app y
// devuelve UNA vez el verify token de su webhook) y el cambio de su token.
agentAdminRouter.put(
  "/admin/organizations/:organizationId/whatsapp-business/app-propia",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  conectarAppPropiaDeLaClinicaHandler,
);

agentAdminRouter.patch(
  "/admin/organizations/:organizationId/whatsapp-business/app-propia",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  cambiarTokenDeLaAppPropiaHandler,
);

agentAdminRouter.delete(
  "/admin/organizations/:organizationId/whatsapp-business",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  desconectarWabaDeLaClinicaHandler,
);
