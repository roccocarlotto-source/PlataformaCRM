import { Link } from "react-router-dom";
import { Badge } from "../../design-system/Badge";
import { Card } from "../../design-system/Card";
import { formatDateTime } from "../../design-system/detailFormat";
import { useContactNames } from "../opportunity/relationResolution";
import { esUrgente } from "./prioridad";
import { useActivities } from "./queries";
import { textoDeLaRelacion } from "./relationResolution";

// QA-P-01: arriba de "Todas las tareas" de una clínica, las urgentes que
// todavía no se completaron. La tabla viene paginada desde el servidor y
// ordenarla en el navegador ordenaría solo la página visible; este bloque las
// deja siempre a la vista, sin importar el orden ni la página. Sin urgentes
// abiertas no se muestra nada.
const TOPE = 20;

export function UrgentesSinCompletar({
  resolveUserLabel,
}: {
  resolveUserLabel: (userId: string | null) => string;
}) {
  const query = useActivities({
    page: 1,
    pageSize: TOPE,
    priority: "URGENTE",
    completed: false,
    sortBy: "dueDate",
    sortOrder: "asc",
  });
  // esUrgente de nuevo: lo que pinta la marca es el campo, no el filtro.
  const urgentes = (query.data?.data ?? []).filter(esUrgente);
  const nombres = useContactNames(
    urgentes.map((t) => t.contactId).filter((id): id is string => id !== null),
  );

  if (urgentes.length === 0) return null;
  const total = query.data?.pagination.total ?? urgentes.length;

  return (
    <Card heading="Urgentes sin completar" aria-label="Urgentes sin completar">
      <ul className="ds-stack">
        {urgentes.map((t) => (
          <li key={t.id} className="ds-cell-inline">
            <Badge variant="danger">Urgente</Badge>
            <Link to={`/activities/${t.id}/edit`}>{t.subject}</Link>
            {t.contactId ? (
              <span className="ds-cell-muted">
                {textoDeLaRelacion(
                  nombres.byId.get(t.contactId),
                  nombres.cargando.has(t.contactId),
                )}
              </span>
            ) : null}
            <span className="ds-cell-muted">
              {`Asignada a ${resolveUserLabel(t.assigneeId) || "nadie"} · vence ${formatDateTime(t.dueDate)}`}
            </span>
          </li>
        ))}
      </ul>
      {total > urgentes.length ? (
        <p className="ds-cell-muted">{`Y ${total - urgentes.length} más.`}</p>
      ) : null}
    </Card>
  );
}
