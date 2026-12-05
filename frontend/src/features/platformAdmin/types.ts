// Contrato de POST /api/admin/organizations
// (src/controllers/organizationAdmin.controller.ts) — Fase 4a del módulo
// SaaS. Herramienta del platform admin, no un signup público.

// docs/ediciones.md §1.1. La lista de las que se pueden elegir hoy la da el
// backend (GET /api/admin/organizations/editions): acá no hay una constante.
export type OrganizationEdition = "COMPLETA" | "ESENCIAL";

// docs/rubros.md §1.1. Mismo criterio: la lista de los que se pueden elegir
// hoy la da el backend (GET /api/admin/organizations/industries).
export type OrganizationIndustry = "AUTOMOTORA" | "CLINICA";
// El perfil de salud de una clínica (docs/primera-clinica.md §4).
export type HealthProfile = "MEDICO" | "ESTETICA";
export type ContactTerm = "PACIENTE" | "CLIENTE";

export interface CreateOrganizationInput {
  organizationName: string;
  adminFullName: string;
  adminEmail: string;
  // Solo se manda si se pudo elegir (más de una edición disponible).
  edition?: OrganizationEdition;
  // Ídem, con los rubros.
  industry?: OrganizationIndustry;
  // Solo con industry CLINICA (docs/primera-clinica.md §4). Sin él, MEDICO.
  healthProfile?: HealthProfile;
  // Solo con industry CLINICA (ISSUE-024). Sin él, PACIENTE; el formulario lo
  // pide siempre en una clínica.
  contactTerm?: ContactTerm;
  // País (código, sin "+"), moneda y zona. Sin ellos el backend usa Uruguay,
  // USD y America/Montevideo; el formulario los manda siempre.
  defaultPhoneCountryCode?: string;
  preferredCurrency?: string;
  timezone?: string;
}

export interface CreateOrganizationResponse {
  organization: {
    id: string;
    name: string;
    slug: string;
    edition: OrganizationEdition;
    industry: OrganizationIndustry;
  };
  admin: { id: string; email: string; fullName: string; role: "ADMIN" };
}

// Contrato de POST /api/admin/organizations/taller-qa y /clinica-qa
// (docs/monitoreo-sintetico.md §4.1): el body solo elige un sufijo. La
// respuesta trae la organización; los usuarios no reciben mail.
export type RubroDeQa = "AUTOMOTORA" | "CLINICA";
export interface CreateOrganizacionDeQaInput {
  sufijo?: string;
}

// Contrato de POST /api/admin/organizations/clinica-demo
// (src/clinicas/demo/clinicaDemo.controller.ts) — docs/rubros.md §12.1, R19.
// La organización es siempre "Clínica Demo" (con un sufijo opcional), CLINICA
// y ESENCIAL: el body no elige ni rubro ni edición.
export interface CreateClinicaDemoInput {
  adminFullName: string;
  adminEmail: string;
  sufijo?: string;
}

// La respuesta del alta más lo que se cargó; la pantalla muestra lo mismo que
// en el alta común.
export interface CreateClinicaDemoResponse extends CreateOrganizationResponse {
  datosDeEjemplo: Record<string, number>;
}

// Contrato de POST /api/admin/organizations/taller-demo
// (src/automotora/demo/tallerDemo.controller.ts) — docs/taller-demo.md. La
// organización es siempre "Taller Demo" (con un sufijo opcional), AUTOMOTORA y
// COMPLETA con el módulo Servicios, en modo demo. Pide los tres usuarios: el
// admin (el "Primer administrador"), un vendedor y el encargado del taller.
export interface UsuarioDeLaDemoInput {
  fullName: string;
  email: string;
}

export interface CreateTallerDemoInput {
  sufijo?: string;
  usuarios: {
    admin: UsuarioDeLaDemoInput;
    vendedor: UsuarioDeLaDemoInput;
    taller: UsuarioDeLaDemoInput;
  };
}

export interface UsuarioDeLaDemoCreado {
  id: string;
  email: string;
  fullName: string;
  role: "ADMIN" | "USER";
  // Si salió el mail para elegir la contraseña (el correo tiene un cupo por
  // hora). Si no, se reenvía desde Organizaciones.
  invitacionEnviada: boolean;
}

export interface CreateTallerDemoResponse extends CreateOrganizationResponse {
  usuarios: {
    admin: UsuarioDeLaDemoCreado;
    vendedor: UsuarioDeLaDemoCreado;
    taller: UsuarioDeLaDemoCreado;
  };
  datosDeEjemplo: Record<string, number>;
}

// Contrato de POST /api/admin/organizations/:organizationId/admin-invitation/resend
// (src/services/organizationAdmin.service.ts). En una organización común sale
// un solo mail (`email`). En una demo cubre a todos los usuarios que no
// abrieron el mail: `reenviadas` y, si el cupo del correo frenó a alguno,
// `sinEnviar`. Un backend anterior manda solo `email`.
export interface ReenvioDeInvitacion {
  email: string;
  reenviadas?: string[];
  sinEnviar?: string[];
}

// El reinicio de una demo corre en segundo plano
// (src/services/reinicioDeDemo.service.ts): POST .../demo/reiniciar responde 202
// con REINICIANDO, y GET .../demo/reinicio dice en qué quedó. NINGUNO: no hubo
// reinicio desde que arrancó el servidor (o se reinició en medio de uno).
export type EstadoDelReinicioDeLaDemo =
  | { estado: "NINGUNO" }
  | { estado: "REINICIANDO"; iniciadoEn: string }
  | { estado: "LISTO"; iniciadoEn: string; terminadoEn: string; resultado: ReinicioDeLaDemo }
  | { estado: "FALLO"; iniciadoEn: string; terminadoEn: string; mensaje: string };

// El resultado de un reinicio terminado (src/clinicas/demo/reinicioDeLaDemo.service.ts)
// — docs/rubros.md §12.3. Las filas borradas por tabla y lo que se volvió a cargar.
export interface ReinicioDeLaDemo {
  organizationId: string;
  borrados: Record<string, number>;
  // Los de la Clínica Demo; el Taller Demo devuelve los suyos (contactos,
  // unidades, ordenes…), por eso los dos juegos son opcionales.
  cargados: Partial<CargadosDelTallerDemo> &
    Partial<{
      bloqueos: number;
      pacientes: number;
      turnosProximos: number;
      sobreturnos: number;
      turnosConfirmados: number;
      turnosAtendidos: number;
      turnosOmitidos: number;
    }>;
}

// Lo que vuelve a cargar el reinicio del Taller Demo (docs/taller-demo.md §4).
export interface CargadosDelTallerDemo {
  contactos: number;
  unidades: number;
  oportunidades: number;
  vehiculosDeClientes: number;
  ordenes: number;
  tareas: number;
  conversaciones: number;
}

// Contrato de PUT /api/admin/agents/:agentId/whatsapp-phone-number
// (src/controllers/agentAdmin.controller.ts) — ítem 127. null libera el número.
export interface AssignWhatsappNumberInput {
  agentId: string;
  whatsappPhoneNumberId: string | null;
}

// Contrato de PUT /api/admin/agents/:agentId/facebook-page
// (src/controllers/agentAdmin.controller.ts) — backend del ítem 169, pantalla
// del ítem 173. null libera la página.
export interface AssignFacebookPageInput {
  agentId: string;
  facebookPageId: string | null;
}

// Contratos de PUT /api/admin/agents/:agentId/model y
// PUT /api/admin/organizations/:organizationId/internal-agent/model
// (src/controllers/agentAdmin.controller.ts) — B-05: el modelo de IA lo elige
// solo la plataforma. modelProvider es opcional (el backend usa OpenRouter).
export interface AssignAgentModelInput {
  agentId: string;
  modelProvider?: string;
  modelName: string;
}

export interface AssignInternalAgentModelInput {
  organizationId: string;
  modelProvider?: string;
  modelName: string;
}

// Contrato de GET /api/admin/organizations/:organizationId/agents
// (src/controllers/agentAdmin.controller.ts): los agentes vigentes de una
// organización, ordenados por nombre, para el selector de "Modelo de IA".
export interface PlatformAgentDeOrganizacion {
  id: string;
  name: string;
  branchName: string;
  modelProvider: string;
  modelName: string;
  isActive: boolean;
}

// Contrato de GET /api/admin/organizations
// (src/controllers/organizationAdmin.controller.ts): las organizaciones
// vigentes, para el selector de las pantallas de plataforma.
export interface PlatformOrganization {
  id: string;
  name: string;
  slug: string;
  edition: OrganizationEdition;
  industry: OrganizationIndustry;
  // Los módulos activables vigentes (docs/servicios.md §1.5), en orden.
  modulosActivados: string[];
  // Modo demo (docs-privados/taller-demo-diseno.md §2, local). Opcional: un
  // backend anterior no lo manda.
  isDemo?: boolean;
  // Organización de QA del monitoreo sintético (docs/monitoreo-sintetico.md
  // §4). Opcional: un backend anterior no lo manda.
  isQa?: boolean;
  // El asistente "¿Cómo se hace?" prendido en la organización. Opcional: un
  // backend anterior no lo manda (y entonces vale prendido, su default).
  helpAssistantEnabled?: boolean;
}

// Contrato de GET /api/admin/organizations/editions.
export interface EdicionesDisponibles {
  editions: OrganizationEdition[];
}

// Contrato de GET /api/admin/organizations/industries.
export interface RubrosDisponibles {
  industries: OrganizationIndustry[];
}

// Contrato de GET /api/admin/llm-usage (B4): el gasto en el modelo por
// organización de los últimos `dias` días. costUsd es null si ningún turno
// de la ventana trajo costo (el proveedor no lo informó).
export interface LlmUsageDeOrganizacion {
  organizationId: string;
  organizationName: string;
  turnos: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number | null;
}

export interface LlmUsageSummary {
  dias: number;
  organizaciones: LlmUsageDeOrganizacion[];
}

// La conexión con Facebook de una organización elegida (02/10/2026: la hace
// el platform admin, no el ADMIN del negocio). La respuesta de
// POST /api/admin/organizations/:id/integrations/meta/connect: la URL de
// autorización de Meta en el cuerpo, no un 302 (un redirect no lleva el
// header Authorization).
export interface MetaAuthorization {
  authorizationUrl: string;
}

// Lo que el callback de Meta le rebota al CRM en el fragmento de la URL
// (#metaCode=…&metaState=…) para que lo complete la sesión de quien empezó.
export interface MetaConnectionPendiente {
  code: string;
  state: string;
}

// El WABA propio de una clínica (docs/whatsapp-alta-clinica.md). null = la
// organización usa el WABA de la plataforma.
// Dos formas de conectar: como socio (PARTNER, la clínica nos suma a su
// cuenta) o con la app de Meta de la clínica (OWN_APP). Nunca trae el token ni
// el App Secret.
export interface ConexionDeWhatsappDeLaClinica {
  id: string;
  wabaId: string;
  kind: "PARTNER" | "OWN_APP";
  status: "ACTIVE" | "REVOKED" | "ERROR";
  // Solo con app propia: si Meta ya verificó su webhook, desde cuándo rechaza
  // su token (null = anda) y la URL que se carga en su app.
  webhookVerifiedAt: string | null;
  tokenRejectedAt: string | null;
  webhookUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AltaDeWabaDeLaClinica {
  conexion: ConexionDeWhatsappDeLaClinica;
  reglasSincronizadas: number;
  erroresDeSincronizacion: { automationId: string; error: string }[];
}

// El alta con app propia devuelve, UNA sola vez, el token de verificación de
// su webhook en claro.
export interface AltaConAppPropia extends AltaDeWabaDeLaClinica {
  webhook: { url: string; verifyToken: string };
}

export interface DatosDeAppPropia {
  wabaId: string;
  metaAppId: string;
  accessToken: string;
  appSecret: string;
}

// Contrato de GET /api/admin/help-assistant/questions: "Preguntas a la ayuda",
// lo que le preguntan al asistente "¿Cómo se hace?" en todas las
// organizaciones. Ninguna fila dice quién preguntó ni de qué organización.
export type DiasDelInforme = 7 | 30 | 90;
export type ResultadoDeLaPregunta =
  "ANSWERED" | "NOT_COVERED" | "DATA_REDIRECT" | "OFF_TOPIC" | "ERROR";
export type FeedbackDeLaPregunta = "UP" | "DOWN";

export interface FiltrosDelInforme {
  dias: DiasDelInforme;
  industry?: OrganizationIndustry;
  role?: string;
  screen?: string;
  outcome?: ResultadoDeLaPregunta;
  feedback?: FeedbackDeLaPregunta;
}

export interface InformeDePreguntas {
  dias: DiasDelInforme;
  resumen: {
    preguntas: number;
    porResultado: Record<ResultadoDeLaPregunta, number>;
    utiles: number;
    noUtiles: number;
    // De las que no fallaron, cuántas leyeron el caché del prompt.
    conCache: number;
    // null: ninguna pregunta del período informó costo.
    costoUsd: number | null;
  };
  // Con todos los filtros salvo el de pantalla. clave null = sin pantalla.
  pantallas: { clave: string | null; titulo: string | null; preguntas: number }[];
  frecuentes: { pregunta: string; veces: number; ultima: string }[];
  recientes: {
    id: string;
    createdAt: string;
    industry: OrganizationIndustry;
    role: string;
    screen: string | null;
    question: string;
    sources: string[];
    outcome: ResultadoDeLaPregunta;
    feedback: FeedbackDeLaPregunta | null;
  }[];
}
