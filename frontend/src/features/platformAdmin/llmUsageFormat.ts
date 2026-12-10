// Formatos de la vista "Uso de IA" (B4). Fuera del componente para que el
// archivo de la página exporte solo el componente (react-refresh).

export const ENTEROS = new Intl.NumberFormat("es-AR");

const DOLARES = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});

// null = ningún turno de la ventana trajo costo (el proveedor no lo informó).
export function formatoDeCosto(costUsd: number | null): string {
  return costUsd === null ? "—" : DOLARES.format(costUsd);
}

// B7: la fila de total al pie. El costo suma lo informado; si ninguna
// organización trajo costo, el total tampoco lo tiene.
export function totalDelUso(
  organizaciones: readonly {
    turnos: number;
    promptTokens: number;
    completionTokens: number;
    costUsd: number | null;
  }[],
) {
  const conCosto = organizaciones.filter((o) => o.costUsd !== null);
  return {
    turnos: organizaciones.reduce((s, o) => s + o.turnos, 0),
    promptTokens: organizaciones.reduce((s, o) => s + o.promptTokens, 0),
    completionTokens: organizaciones.reduce((s, o) => s + o.completionTokens, 0),
    costUsd: conCosto.length === 0 ? null : conCosto.reduce((s, o) => s + (o.costUsd ?? 0), 0),
  };
}
