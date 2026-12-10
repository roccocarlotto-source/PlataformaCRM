import { DateTime } from "luxon";
import { proximoMomentoParaEnviar } from "./horarioDeAtencion";
import type { FranjaSemanal } from "./workingHours";

// ---------------------------------------------------------------------------
// Cuándo vence una tarea que crea el sistema para el equipo (un turno dentro de
// un bloqueo, un recordatorio que no salió, una derivación del agente).
//
// Antes nacían vencidas (dueDate = ahora) y aparecían en rojo en "Mis tareas"
// apenas se creaban. Ahora tienen un plazo real, medido en el horario de la
// sede. La prioridad sigue siendo NORMAL: URGENTE queda para las urgencias de
// salud.
// ---------------------------------------------------------------------------

export const PLAZO_DE_TAREA_AUTOMATICA_MS = 2 * 60 * 60 * 1000;

// Hora del día del turno a la que vence la tarea de un bloqueo.
const HORA_DE_LA_TAREA_DE_BLOQUEO = 9;

// 2 h desde que la sede abre: si está abierta, desde ahora; si está cerrada,
// desde su próxima apertura. Sin horario cargado rige HORARIO_POR_DEFECTO,
// igual que en la ventana de envío.
export function vencimientoEnHorario(
  franjas: readonly FranjaSemanal[],
  zona: string,
  ahora: Date,
): Date {
  const desde = proximoMomentoParaEnviar(franjas, zona, ahora);
  return new Date(desde.getTime() + PLAZO_DE_TAREA_AUTOMATICA_MS);
}

// La tarea de un turno que quedó dentro de un bloqueo: vence el día del turno a
// las 9 de la sede; si el turno es hoy (o esa hora ya pasó), en 2 h. Nunca
// después del turno, y nunca antes de ahora.
export function vencimientoDeTareaDeBloqueo(turnoStartsAt: Date, zona: string, ahora: Date): Date {
  const turno = DateTime.fromJSDate(turnoStartsAt, { zone: zona });
  const hoy = DateTime.fromJSDate(ahora, { zone: zona });
  const aLasNueve = turno.set({
    hour: HORA_DE_LA_TAREA_DE_BLOQUEO,
    minute: 0,
    second: 0,
    millisecond: 0,
  });
  const candidato =
    turno.hasSame(hoy, "day") || aLasNueve.toMillis() <= ahora.getTime()
      ? ahora.getTime() + PLAZO_DE_TAREA_AUTOMATICA_MS
      : aLasNueve.toMillis();
  return new Date(Math.max(ahora.getTime(), Math.min(candidato, turnoStartsAt.getTime())));
}
