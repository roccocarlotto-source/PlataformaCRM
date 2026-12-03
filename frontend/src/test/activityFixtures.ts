import type { Activity, ActivityListItem } from "../features/activity/types";

// Fixture compartida entre los tests de features/activity/. dueDate/
// completedAt son ISO 8601 completos (con hora) — a diferencia de
// opportunityFixtures.ts, nunca solo fecha.
export function makeActivity(overrides: Partial<Activity> = {}): Activity {
  return {
    id: "act1",
    organizationId: "org-1",
    type: "TASK",
    authorId: "u1",
    assigneeId: null,
    companyId: "co1",
    contactId: null,
    opportunityId: null,
    subject: "Llamar para renovación",
    body: null,
    priority: "NORMAL",
    origin: "PERSONA",
    agentId: null,
    dueDate: null,
    completedAt: null,
    confirmedAt: null,
    confirmedById: null,
    occurredAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
    ...overrides,
  };
}

// Una fila del listado: la actividad con el nombre de su contacto y de su
// oportunidad, y el agente que la dejó (null por defecto, como una sin esas
// relaciones).
export function makeActivityListItem(overrides: Partial<ActivityListItem> = {}): ActivityListItem {
  return {
    ...makeActivity(overrides),
    contact: null,
    opportunity: null,
    agent: null,
    ...overrides,
  };
}
