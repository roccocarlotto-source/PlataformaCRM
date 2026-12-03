import type { Activity } from "./types";

// ---------------------------------------------------------------------------
// QA-P-01 (decisión de Rocco del 2026-12-03): la prioridad de una tarea. La
// única puerta para saber si una tarea es urgente: lee el campo priority
// (antes una urgencia se marcaba con el prefijo "URGENTE · " en el asunto).
// ---------------------------------------------------------------------------

export function esUrgente(tarea: Pick<Activity, "priority">): boolean {
  return tarea.priority === "URGENTE";
}

// Las urgentes primero, cada parte en el orden en que llegó (el de
// vencimiento que pide "Mis tareas"). No muta la lista.
export function urgentesPrimero<T extends Pick<Activity, "priority">>(tareas: readonly T[]): T[] {
  return [...tareas.filter(esUrgente), ...tareas.filter((t) => !esUrgente(t))];
}
