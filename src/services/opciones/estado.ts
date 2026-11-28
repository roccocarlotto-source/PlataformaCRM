import { z } from "zod";

// ---------------------------------------------------------------------------
// El estado del flujo de opciones de una conversación (D1: la columna JSON
// conversations.flow_state; docs/mensajes-con-opciones.md §1.6). Hay a lo sumo
// un flujo activo por conversación.
//
// Se escribe SOLO dentro del lock de la conversación (conLockDeConversacion,
// el mismo del turno de la IA) y con compare-and-swap contra el valor que se
// leyó (estadoDelFlujo.repository.ts): dos toques seguidos no avanzan dos
// veces. Lo que no valida, o venció, se trata como si no hubiera estado.
// ---------------------------------------------------------------------------

export const VIGENCIA_DEL_FLUJO_MIN = 30;
const PARTE = /^[a-z][a-z0-9-]{0,39}$/;

const estadoDelFlujoSchema = z
  .object({
    version: z.literal(1),
    flujo: z.string().regex(PARTE),
    paso: z.string().regex(PARTE),
    // Ids internos y datos del negocio (una prestación, un horario). Nunca
    // datos personales: el apellido que se pide va al contacto, no acá.
    datos: z.record(z.string().max(40), z.union([z.string().max(200), z.null()])),
    // El id (Message.id) del último mensaje con opciones del flujo: un toque que
    // responde a otro mensaje es un botón viejo (§7.3).
    menuMessageId: z.string().guid().optional(),
    actualizadoEn: z.string().datetime({ offset: true }),
    venceEn: z.string().datetime({ offset: true }),
  })
  .strict();

export type EstadoDelFlujo = z.infer<typeof estadoDelFlujoSchema>;

/** El estado guardado, o null si no hay, no valida o venció. Pura. */
export function leerEstadoDelFlujo(crudo: unknown, ahora: Date): EstadoDelFlujo | null {
  const r = estadoDelFlujoSchema.safeParse(crudo);
  if (!r.success) return null;
  return new Date(r.data.venceEn).getTime() > ahora.getTime() ? r.data : null;
}

/** Un estado nuevo, vigente desde `ahora`. Pura. */
export function nuevoEstadoDelFlujo(
  e: Pick<EstadoDelFlujo, "flujo" | "paso" | "datos"> & { menuMessageId?: string },
  ahora: Date,
  vigenciaMin = VIGENCIA_DEL_FLUJO_MIN,
): EstadoDelFlujo {
  return estadoDelFlujoSchema.parse({
    version: 1,
    flujo: e.flujo,
    paso: e.paso,
    datos: e.datos,
    ...(e.menuMessageId !== undefined ? { menuMessageId: e.menuMessageId } : {}),
    actualizadoEn: ahora.toISOString(),
    venceEn: new Date(ahora.getTime() + vigenciaMin * 60 * 1000).toISOString(),
  });
}
