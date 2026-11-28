import { z } from "zod";
import { logger } from "../../lib/logger";

// ---------------------------------------------------------------------------
// La configuración de los mensajes con opciones de un agente
// (agents.options_config; docs/mensajes-con-opciones.md §3.2 y §3.3).
//
// NULL = los defaults del rubro, que viven acá (en código, no en la base) y
// nacen APAGADOS en los dos rubros (D11: se prende por organización, a mano,
// después de medir). Lo que guarda el agente se suma a los defaults sección
// por sección. Una configuración guardada que no valida se usa APAGADA: nunca
// prende algo por error. Hasta el PR5 no hay API ni pantalla que la escriba.
// ---------------------------------------------------------------------------

const BOTONES_DE_BIENVENIDA = ["agendar", "informacion", "humano", "ver_autos"] as const;
export type BotonDeBienvenida = (typeof BOTONES_DE_BIENVENIDA)[number];

const TIPOS_DE_TEMA = [
  "HORARIOS",
  "DIRECCION",
  "PRECIOS",
  "MEDIOS_DE_PAGO",
  "FINANCIACION",
  "ENTRADA",
  "PREGUNTA",
] as const;

const temaSchema = z
  .object({
    tipo: z.enum(TIPOS_DE_TEMA),
    titulo: z.string().min(1).max(24),
    entradaId: z.string().guid().optional(),
  })
  .strict();

const configuracionGuardadaSchema = z
  .object({
    version: z.literal(1),
    activo: z.boolean(),
    nombreDeLaAsistente: z.string().min(1).max(40).optional(),
    bienvenida: z
      .object({
        texto: z.string().min(1).max(1024).optional(),
        botones: z.array(z.enum(BOTONES_DE_BIENVENIDA)).min(1).max(3).optional(),
        titulos: z
          .partialRecord(z.enum(BOTONES_DE_BIENVENIDA), z.string().min(1).max(20))
          .optional(),
        volverAMostrarTrasDias: z.number().int().min(1).max(365).optional(),
      })
      .strict()
      .optional(),
    reserva: z
      .object({ elegirProfesional: z.enum(["si_hay_mas_de_uno", "nunca"]).optional() })
      .strict()
      .optional(),
    informacion: z
      .object({ temas: z.array(temaSchema).min(1).max(10).optional() })
      .strict()
      .optional(),
  })
  .strict();

export interface ConfiguracionDeOpciones {
  activo: boolean;
  nombreDeLaAsistente: string | null;
  bienvenida: {
    texto: string;
    botones: BotonDeBienvenida[];
    titulos: Partial<Record<BotonDeBienvenida, string>>;
    volverAMostrarTrasDias: number;
  };
  reserva: { elegirProfesional: "si_hay_mas_de_uno" | "nunca" };
  informacion: { temas: z.infer<typeof temaSchema>[] };
}

const TEXTO_DE_BIENVENIDA =
  "¡Hola! Soy {asistente}, la asistente virtual de {organizacion}. ¿En qué te puedo ayudar?";

/** Clínica (§3.3). Apagada. */
export const OPCIONES_DE_CLINICA: ConfiguracionDeOpciones = {
  activo: false,
  nombreDeLaAsistente: null,
  bienvenida: {
    texto: TEXTO_DE_BIENVENIDA,
    botones: ["agendar", "informacion", "humano"],
    titulos: {
      agendar: "Agendar un turno",
      informacion: "Más información",
      humano: "Hablar con alguien",
    },
    volverAMostrarTrasDias: 7,
  },
  reserva: { elegirProfesional: "si_hay_mas_de_uno" },
  informacion: {
    temas: [
      { tipo: "HORARIOS", titulo: "Horarios" },
      { tipo: "DIRECCION", titulo: "Cómo llegar" },
      { tipo: "PRECIOS", titulo: "Precios" },
      { tipo: "MEDIOS_DE_PAGO", titulo: "Medios de pago" },
      { tipo: "PREGUNTA", titulo: "Otra pregunta" },
    ],
  },
};

/** Automotora (§3.3). Apagada: hasta el PR10 la automotora no cambia. */
export const OPCIONES_DE_AUTOMOTORA: ConfiguracionDeOpciones = {
  activo: false,
  nombreDeLaAsistente: null,
  bienvenida: {
    texto: TEXTO_DE_BIENVENIDA,
    botones: ["ver_autos", "agendar", "humano"],
    titulos: {
      ver_autos: "Ver autos",
      agendar: "Agendar una visita",
      humano: "Hablar con vendedor",
    },
    volverAMostrarTrasDias: 7,
  },
  reserva: { elegirProfesional: "nunca" },
  informacion: {
    temas: [
      { tipo: "HORARIOS", titulo: "Horarios" },
      { tipo: "DIRECCION", titulo: "Cómo llegar" },
      { tipo: "FINANCIACION", titulo: "Financiación" },
      { tipo: "PREGUNTA", titulo: "Otra pregunta" },
    ],
  },
};

/** La configuración que vale para el agente: los defaults del rubro con lo que
 *  guardó el agente encima. Pura (salvo el log de una guardada inválida). */
export function configuracionEfectiva(
  defaults: ConfiguracionDeOpciones,
  guardada: unknown,
  contexto: { agentId?: string } = {},
): ConfiguracionDeOpciones {
  if (guardada === null || guardada === undefined) return defaults;
  const r = configuracionGuardadaSchema.safeParse(guardada);
  if (!r.success) {
    logger.warn(
      { agentId: contexto.agentId },
      "Mensajes con opciones: la configuración del agente no valida; se usa apagada",
    );
    return { ...defaults, activo: false };
  }
  const g = r.data;
  return {
    activo: g.activo,
    nombreDeLaAsistente: g.nombreDeLaAsistente ?? defaults.nombreDeLaAsistente,
    bienvenida: {
      texto: g.bienvenida?.texto ?? defaults.bienvenida.texto,
      botones: g.bienvenida?.botones ?? defaults.bienvenida.botones,
      titulos: { ...defaults.bienvenida.titulos, ...g.bienvenida?.titulos },
      volverAMostrarTrasDias:
        g.bienvenida?.volverAMostrarTrasDias ?? defaults.bienvenida.volverAMostrarTrasDias,
    },
    reserva: {
      elegirProfesional: g.reserva?.elegirProfesional ?? defaults.reserva.elegirProfesional,
    },
    informacion: { temas: g.informacion?.temas ?? defaults.informacion.temas },
  };
}
