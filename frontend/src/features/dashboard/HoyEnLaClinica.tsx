import { useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../../auth/AuthContext";
import { vocabularioDe } from "../../auth/vocabulario";
import { Badge } from "../../design-system/Badge";
import { Card } from "../../design-system/Card";
import { esUrgente } from "../activity/prioridad";
import { useMyPendingActivities } from "../activity/queries";
import { bucketFor } from "../activity/taskBuckets";
import { BRANCHES_PARA_SELECT, useBranches } from "../branch/queries";
import { instanteLocal, MINUTOS_DEL_DIA } from "../booking/calendar";
import { hoyComoFecha } from "../booking/format";
import { useBookings } from "../booking/queries";
import { useContactNames } from "../opportunity/relationResolution";
import { RESOURCES_PARA_SELECT, useResources } from "../resource/queries";
import { SERVICE_TYPES_PARA_SELECT, useServiceTypes } from "../serviceType/queries";

// ---------------------------------------------------------------------------
// "Hoy" en el inicio de una clínica (UX-03, decisión de Rocco del 2026-12-03):
// qué hacer hoy, para Recepción y ADMIN. Tres cosas y un link a cada pantalla,
// sin repetirlas enteras:
//
// - Urgentes: las tareas urgentes abiertas de quien mira (QA-P-01). Solo si
//   hay.
// - Turnos de hoy: cuántos hay y los próximos 5. El backend ya limita a una
//   Recepción a sus sedes. El día es el de la primera sede de quien entra,
//   como el calendario de la agenda (las sedes de una clínica comparten zona).
// - Tareas: cuántas vencidas y cuántas de hoy. Las mismas tareas que "Mis
//   tareas" (la misma consulta, así que comparten caché).
//
// Lo monta DashboardPage solo en una clínica y para ADMIN o RECEPCION.
// ---------------------------------------------------------------------------

const PROXIMOS_TURNOS = 5;

export function HoyEnLaClinica() {
  const { me } = useAuth();
  const vocabulario = vocabularioDe(me);
  // Fijado al montar (react-hooks/purity), como "Mis tareas".
  const [ahora] = useState(() => new Date());

  const tareasQuery = useMyPendingActivities(me?.id);
  const abiertas = (tareasQuery.data ?? []).filter((t) => t.completedAt === null);
  const urgentes = abiertas.filter(esUrgente);
  const vencidas = abiertas.filter((t) => bucketFor(t.dueDate, ahora) === "OVERDUE").length;
  const paraHoy = abiertas.filter((t) => bucketFor(t.dueDate, ahora) === "TODAY").length;

  const branchesQuery = useBranches(BRANCHES_PARA_SELECT);
  // La zona de la primera sede de quien entra: una Recepción, de las suyas
  // (me.sedes); un ADMIN ("todas"), de cualquiera. Sin importar de
  // features/clinica (frontera de productos, docs/ordenamiento-productos.md §0.2).
  const suyas = Array.isArray(me?.sedes) ? new Set(me.sedes.map((s) => s.id)) : null;
  const zona = (branchesQuery.data?.data ?? []).find(
    (b) => suyas === null || suyas.has(b.id),
  )?.timezone;
  const fecha = hoyComoFecha(ahora);
  const turnosQuery = useBookings(
    zona
      ? {
          from: instanteLocal(fecha, 0, zona).toISOString(),
          to: instanteLocal(fecha, MINUTOS_DEL_DIA, zona).toISOString(),
          pageSize: 100,
          sortBy: "startsAt",
          sortOrder: "asc",
        }
      : {},
    { enabled: zona !== undefined },
  );
  const turnos = (turnosQuery.data?.data ?? []).filter((b) => b.status !== "CANCELLED");
  const proximos = turnos
    .filter((b) => b.status === "CONFIRMED" && new Date(b.endsAt) > ahora)
    .slice(0, PROXIMOS_TURNOS);

  const nombres = useContactNames([
    ...proximos.map((b) => b.contactId),
    ...urgentes.flatMap((t) => (t.contactId ? [t.contactId] : [])),
  ]);
  const nombreDe = (id: string) => nombres.byId.get(id) ?? "—";
  const resourcesQuery = useResources(RESOURCES_PARA_SELECT);
  const profesional = new Map((resourcesQuery.data?.data ?? []).map((r) => [r.id, r.name]));
  const serviceTypesQuery = useServiceTypes(SERVICE_TYPES_PARA_SELECT);
  const prestacion = new Map((serviceTypesQuery.data?.data ?? []).map((s) => [s.id, s.name]));
  const hora = new Intl.DateTimeFormat("es-UY", {
    timeZone: zona,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

  const turnosPlural = vocabulario.reserva.plural;

  return (
    <Card heading="Hoy" aria-label="Hoy">
      {urgentes.length > 0 ? (
        <section aria-labelledby="hoy-urgentes" className="ds-stack">
          <h3 id="hoy-urgentes">Urgentes</h3>
          <ul className="ds-task-list">
            {urgentes.map((t) => (
              <li key={t.id} className="ds-task-row">
                <div className="ds-task-main">
                  <div className="ds-task-title">
                    <Badge variant="danger">Urgente</Badge>
                    <Link to="/tasks">{t.subject}</Link>
                  </div>
                  {t.contactId ? (
                    <div className="ds-task-related">{nombreDe(t.contactId)}</div>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {tareasQuery.isError ? <p role="alert">No pudimos cargar tus tareas.</p> : null}
      {turnosQuery.isError ? (
        <p role="alert">No pudimos cargar los {turnosPlural} de hoy.</p>
      ) : null}

      <dl className="ds-card-grid">
        <div className="ds-kpi">
          <dt className="ds-kpi-label">{`${vocabulario.reserva.pluralTitulo} de hoy`}</dt>
          <dd className="ds-kpi-value">{turnosQuery.isSuccess ? turnos.length : "—"}</dd>
        </div>
        <div className="ds-kpi">
          <dt className="ds-kpi-label">Tus tareas vencidas</dt>
          <dd className="ds-kpi-value">{tareasQuery.isSuccess ? vencidas : "—"}</dd>
        </div>
        <div className="ds-kpi">
          <dt className="ds-kpi-label">Tus tareas para hoy</dt>
          <dd className="ds-kpi-value">{tareasQuery.isSuccess ? paraHoy : "—"}</dd>
        </div>
      </dl>

      {proximos.length > 0 ? (
        <section aria-labelledby="hoy-proximos" className="ds-stack">
          <h3 id="hoy-proximos">{`Próximos ${turnosPlural}`}</h3>
          <ul className="ds-task-list">
            {proximos.map((b) => (
              <li key={b.id} className="ds-task-row">
                <span className="ds-task-due">{hora.format(new Date(b.startsAt))}</span>
                <div className="ds-task-main">
                  <div className="ds-task-title">{nombreDe(b.contactId)}</div>
                  <div className="ds-task-related">
                    {[prestacion.get(b.serviceTypeId), profesional.get(b.resourceId)]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <p>
        <Link to="/agenda">Ver la {vocabulario.agenda.singular}</Link>
        {" · "}
        <Link to="/tasks">Ver mis tareas</Link>
      </p>
    </Card>
  );
}
