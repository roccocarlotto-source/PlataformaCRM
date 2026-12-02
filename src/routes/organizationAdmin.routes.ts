import { Router } from "express";
import {
  activarModuloHandler,
  changeHelpAssistantHandler,
  changeOrganizationEditionHandler,
  changeOrganizationIndustryHandler,
  createOrganizationHandler,
  desactivarModuloHandler,
  listEditionsHandler,
  listIndustriesHandler,
  estadoDelTokenDeWhatsappHandler,
  listLlmUsageHandler,
  listOrganizationsHandler,
  previaDeActivacionHandler,
  reenviarInvitacionDelAdministradorHandler,
} from "../controllers/organizationAdmin.controller";
import {
  crearTallerDemoHandler,
  crearTallerQaHandler,
} from "../automotora/demo/tallerDemo.controller";
import {
  crearClinicaDemoHandler,
  crearClinicaQaHandler,
} from "../clinicas/demo/clinicaDemo.controller";
import {
  estadoDelReinicioDeDemoHandler,
  reiniciarDemoHandler,
} from "../controllers/reinicioDeDemo.controller";
import { authenticate } from "../middlewares/authenticate";
import { businessWriteRateLimiter } from "../middlewares/rateLimit";
import { requirePlatformAdmin } from "../middlewares/requirePlatformAdmin";

export const organizationAdminRouter = Router();

// ---------------------------------------------------------------------------
// Alta de una organización nueva con su primer ADMIN por un platform admin
// (Fase 4a del módulo SaaS). Herramienta interna del operador de la
// plataforma, no un signup público: reemplaza en la práctica a
// POST /api/onboarding, que queda montado pero sin uso.
//
// Cadena: authenticate + businessWriteRateLimiter + requirePlatformAdmin, y NO
// authorize("ADMIN") — un PlatformAdmin es global, no un rol dentro de la
// Organization que está creando (ver middlewares/requirePlatformAdmin.ts).
// ---------------------------------------------------------------------------
organizationAdminRouter.post(
  "/admin/organizations",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  createOrganizationHandler,
);

// R19 (docs/rubros.md §12.1): la Clínica Demo con datos de ejemplo. Misma
// cadena. Es el único camino que crea una clínica con CLINICA_HABILITADA en
// false (ver src/clinicas/demo/clinicaDemo.service.ts).
organizationAdminRouter.post(
  "/admin/organizations/clinica-demo",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  crearClinicaDemoHandler,
);

// El Taller Demo con datos de ejemplo (docs/taller-demo.md): una automotora
// en modo demo con el módulo Servicios y tres usuarios. Misma cadena.
organizationAdminRouter.post(
  "/admin/organizations/taller-demo",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  crearTallerDemoHandler,
);

// Taller QA y Clínica QA del monitoreo sintético (docs/monitoreo-sintetico.md
// §4.1): los datos de las demos, en modo demo, con la marca is_qa y sin
// ningún mail. Misma cadena.
organizationAdminRouter.post(
  "/admin/organizations/taller-qa",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  crearTallerQaHandler,
);
organizationAdminRouter.post(
  "/admin/organizations/clinica-qa",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  crearClinicaQaHandler,
);

// Reiniciar los datos de una demo (Clínica Demo, docs/rubros.md §12.3; Taller
// Demo, docs/taller-demo.md §4): borra los datos de uso y vuelve a cargar los
// de ejemplo, según el rubro. Misma cadena; 400 si no es una demo. Corre en
// segundo plano (202): el estado se consulta con el GET de abajo.
organizationAdminRouter.post(
  "/admin/organizations/:organizationId/demo/reiniciar",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  reiniciarDemoHandler,
);
organizationAdminRouter.get(
  "/admin/organizations/:organizationId/demo/reinicio",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  estadoDelReinicioDeDemoHandler,
);

// El listado, con la misma cadena: el nombre de cada cliente de la plataforma
// es información de la plataforma, no de ningún tenant.
organizationAdminRouter.get(
  "/admin/organizations",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  listOrganizationsHandler,
);

// Ediciones (docs/ediciones.md §10, PR 4): las que se pueden elegir en el
// alta, y subir una organización de ESENCIAL a COMPLETA. Misma cadena.
organizationAdminRouter.get(
  "/admin/organizations/editions",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  listEditionsHandler,
);

organizationAdminRouter.patch(
  "/admin/organizations/:organizationId/edition",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  changeOrganizationEditionHandler,
);

// El asistente "¿Cómo se hace?" (docs-privados/asistente-de-ayuda-diseno.md
// §4.2, local): prenderlo o apagarlo en una organización. Misma cadena.
organizationAdminRouter.patch(
  "/admin/organizations/:organizationId/help-assistant",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  changeHelpAssistantHandler,
);

// Módulos activables (docs/servicios.md §1.5): activar y desactivar uno en
// una organización. Misma cadena.
organizationAdminRouter.put(
  "/admin/organizations/:organizationId/modulos/:modulo",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  activarModuloHandler,
);

organizationAdminRouter.delete(
  "/admin/organizations/:organizationId/modulos/:modulo",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  desactivarModuloHandler,
);

// Qué va a pasar al activar el módulo (S10, docs/servicios.md §5). Misma cadena.
organizationAdminRouter.get(
  "/admin/organizations/:organizationId/modulos/:modulo/previa",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  previaDeActivacionHandler,
);

// Rubros (docs/rubros.md §15, R3): los que se pueden elegir en el alta, y
// cambiar el rubro de una organización sin datos de negocio (D1). Misma
// cadena.
organizationAdminRouter.get(
  "/admin/organizations/industries",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  listIndustriesHandler,
);

organizationAdminRouter.patch(
  "/admin/organizations/:organizationId/industry",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  changeOrganizationIndustryHandler,
);

// Reenviar la invitación al administrador que todavía no la aceptó. Misma
// cadena.
organizationAdminRouter.post(
  "/admin/organizations/:organizationId/admin-invitation/resend",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  reenviarInvitacionDelAdministradorHandler,
);

// OPS-03: el estado del token global de WhatsApp, misma cadena.
organizationAdminRouter.get(
  "/admin/whatsapp-token",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  estadoDelTokenDeWhatsappHandler,
);

// B4: el gasto en el modelo por organización (últimos 30 días), misma cadena.
organizationAdminRouter.get(
  "/admin/llm-usage",
  authenticate,
  businessWriteRateLimiter,
  requirePlatformAdmin,
  listLlmUsageHandler,
);
