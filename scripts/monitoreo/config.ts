import { z } from "zod";

// ---------------------------------------------------------------------------
// La configuración del simulador, del entorno (docs/monitoreo-sintetico.md
// §3.1). Lee process.env y nunca src/config/env: el simulador corre en GitHub
// Actions sin la configuración del servidor.
//
// Los secretos (QA_API_SECRETO, OPENROUTER_API_KEY_SIMULADOR, los tokens del
// widget) se leen acá y no se imprimen nunca: los errores de configuración
// nombran la variable, no su valor.
// ---------------------------------------------------------------------------

export type Rubro = "taller" | "clinica";
export type Canal = "web" | "whatsapp";

export interface OrganizacionDeQa {
  agentId: string;
  // Sin token, esa organización conversa solo por WhatsApp (la Clínica Demo,
  // y por lo tanto la Clínica QA, no atiende por la web).
  tokenDelWidget: string | null;
}

export interface ConfiguracionDelSimulador {
  apiUrl: string;
  secretoDeQa: string;
  // El origen propio de QA, registrado en los orígenes permitidos del agente.
  origenDelWidget: string | null;
  organizaciones: Partial<Record<Rubro, OrganizacionDeQa>>;
  cliente: { apiKey: string; modelo: string; baseUrl: string };
  topes: { corridaUsd: number; diaUsd: number };
  // Cuántas conversaciones de cada tipo por corrida.
  conGuion: number;
  conPersonaje: number;
  maxTurnosDelCliente: number;
  pausaMs: { min: number; max: number };
  // Cuánto se espera la respuesta de un entrante de WhatsApp (la saca el
  // worker, no el pedido).
  esperaDeWhatsappMs: number;
  carpetaDelDetalle: string;
  semilla: number | null;
}

const numero = (porDefecto: number) =>
  z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v.trim() === "") return porDefecto;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) {
        ctx.addIssue({ code: "custom", message: "tiene que ser un número no negativo" });
        return z.NEVER;
      }
      return n;
    });

const texto = z.string().trim().min(1, "falta");
const opcional = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === "" ? null : v.trim()));

const esquema = z.object({
  MONITOREO_API_URL: z.string().trim().url("tiene que ser una URL"),
  QA_API_SECRETO: texto,
  MONITOREO_ORIGEN_WIDGET: opcional,
  MONITOREO_TALLER_AGENTE: opcional,
  MONITOREO_TALLER_TOKEN_WIDGET: opcional,
  MONITOREO_CLINICA_AGENTE: opcional,
  MONITOREO_CLINICA_TOKEN_WIDGET: opcional,
  OPENROUTER_API_KEY_SIMULADOR: texto,
  SIMULADOR_MODELO: opcional,
  SIMULADOR_OPENROUTER_URL: opcional,
  MONITOREO_TOPE_CORRIDA_USD: numero(0.15),
  MONITOREO_TOPE_DIA_USD: numero(0.5),
  MONITOREO_CON_GUION: numero(2),
  MONITOREO_CON_PERSONAJE: numero(3),
  MONITOREO_MAX_TURNOS: numero(8),
  MONITOREO_PAUSA_MIN_MS: numero(5_000),
  MONITOREO_PAUSA_MAX_MS: numero(20_000),
  MONITOREO_ESPERA_WHATSAPP_MS: numero(120_000),
  MONITOREO_DETALLE: opcional,
  MONITOREO_SEMILLA: opcional,
});

// El cliente simulado: barato y suficiente para escribir como una persona.
export const MODELO_DEL_CLIENTE_POR_DEFECTO = "google/gemini-2.5-flash-lite";

export class ErrorDeConfiguracion extends Error {}

export function leerConfiguracion(entorno: NodeJS.ProcessEnv): ConfiguracionDelSimulador {
  const r = esquema.safeParse(entorno);
  if (!r.success) {
    // Solo el nombre de la variable y qué le pasa: nunca el valor.
    const motivos = r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new ErrorDeConfiguracion(`Configuración del simulador inválida: ${motivos.join("; ")}`);
  }
  const e = r.data;
  const organizacion = (agentId: string | null, token: string | null) =>
    agentId === null ? undefined : { agentId, tokenDelWidget: token };
  const organizaciones: Partial<Record<Rubro, OrganizacionDeQa>> = {};
  const taller = organizacion(e.MONITOREO_TALLER_AGENTE, e.MONITOREO_TALLER_TOKEN_WIDGET);
  const clinica = organizacion(e.MONITOREO_CLINICA_AGENTE, e.MONITOREO_CLINICA_TOKEN_WIDGET);
  if (taller) organizaciones.taller = taller;
  if (clinica) organizaciones.clinica = clinica;
  if (!taller && !clinica) {
    throw new ErrorDeConfiguracion(
      "Configuración del simulador inválida: falta MONITOREO_TALLER_AGENTE o MONITOREO_CLINICA_AGENTE",
    );
  }
  const conToken = Object.values(organizaciones).some((o) => o.tokenDelWidget !== null);
  if (conToken && e.MONITOREO_ORIGEN_WIDGET === null) {
    throw new ErrorDeConfiguracion(
      "Configuración del simulador inválida: con un token del widget hace falta MONITOREO_ORIGEN_WIDGET",
    );
  }
  if (e.MONITOREO_PAUSA_MIN_MS > e.MONITOREO_PAUSA_MAX_MS) {
    throw new ErrorDeConfiguracion(
      "Configuración del simulador inválida: MONITOREO_PAUSA_MIN_MS es mayor que MONITOREO_PAUSA_MAX_MS",
    );
  }
  const semilla = e.MONITOREO_SEMILLA === null ? null : Number(e.MONITOREO_SEMILLA);
  return {
    apiUrl: e.MONITOREO_API_URL.replace(/\/+$/, ""),
    secretoDeQa: e.QA_API_SECRETO,
    origenDelWidget: e.MONITOREO_ORIGEN_WIDGET,
    organizaciones,
    cliente: {
      apiKey: e.OPENROUTER_API_KEY_SIMULADOR,
      modelo: e.SIMULADOR_MODELO ?? MODELO_DEL_CLIENTE_POR_DEFECTO,
      baseUrl: (e.SIMULADOR_OPENROUTER_URL ?? "https://openrouter.ai/api/v1").replace(/\/+$/, ""),
    },
    topes: { corridaUsd: e.MONITOREO_TOPE_CORRIDA_USD, diaUsd: e.MONITOREO_TOPE_DIA_USD },
    conGuion: Math.floor(e.MONITOREO_CON_GUION),
    conPersonaje: Math.floor(e.MONITOREO_CON_PERSONAJE),
    maxTurnosDelCliente: Math.max(1, Math.floor(e.MONITOREO_MAX_TURNOS)),
    pausaMs: { min: e.MONITOREO_PAUSA_MIN_MS, max: e.MONITOREO_PAUSA_MAX_MS },
    esperaDeWhatsappMs: e.MONITOREO_ESPERA_WHATSAPP_MS,
    carpetaDelDetalle: e.MONITOREO_DETALLE ?? ".monitoreo",
    semilla: semilla !== null && Number.isFinite(semilla) ? semilla : null,
  };
}
