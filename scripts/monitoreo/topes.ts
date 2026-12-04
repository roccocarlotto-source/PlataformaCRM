// ---------------------------------------------------------------------------
// Los topes de gasto (docs/monitoreo-sintetico.md §8): por corrida y por día.
// Se miran ANTES de empezar cada conversación, con lo que puede costar una
// (agente más cliente), para cortar antes de pasarse y no después.
// ---------------------------------------------------------------------------

// Lo que puede gastar una conversación, con margen sobre lo medido (~US$ 0,010
// el agente y ~US$ 0,002 el cliente).
export const COSTO_ESTIMADO_DE_UNA_CONVERSACION_USD = 0.02;

export type MotivoDeCorte = "tope-de-la-corrida" | "tope-del-dia";

export interface GastoDelDia {
  // Lo de los agentes de QA desde las 00:00 UTC (API de QA).
  agentesUsd: number;
  // Lo de la key del simulador desde las 00:00 UTC, si OpenRouter lo informa.
  clienteUsd: number | null;
}

export class ControlDeGasto {
  private agenteUsd = 0;
  private clienteUsd = 0;
  // Cuántas llamadas no informaron costo: el total se queda corto.
  sinCosto = 0;

  constructor(private readonly topes: { corridaUsd: number; diaUsd: number }) {}

  sumarAgente(usd: number, turnosSinCosto = 0) {
    this.agenteUsd += usd;
    this.sinCosto += turnosSinCosto;
  }

  sumarCliente(usd: number | null) {
    if (usd === null) this.sinCosto += 1;
    else this.clienteUsd += usd;
  }

  get corrida() {
    return {
      agenteUsd: this.agenteUsd,
      clienteUsd: this.clienteUsd,
      totalUsd: this.agenteUsd + this.clienteUsd,
    };
  }

  // Lo del día: los agentes de QA (que ya incluyen lo de esta corrida) más el
  // cliente. Si OpenRouter no informó el gasto del día de la key, al menos lo
  // de esta corrida.
  totalDelDia(dia: GastoDelDia): number {
    return dia.agentesUsd + Math.max(dia.clienteUsd ?? 0, this.clienteUsd);
  }

  // null: se puede empezar otra conversación.
  antesDeOtra(dia: GastoDelDia): MotivoDeCorte | null {
    const proxima = COSTO_ESTIMADO_DE_UNA_CONVERSACION_USD;
    if (this.corrida.totalUsd + proxima > this.topes.corridaUsd) return "tope-de-la-corrida";
    if (this.totalDelDia(dia) + proxima > this.topes.diaUsd) return "tope-del-dia";
    return null;
  }
}
