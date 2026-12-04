import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MotivoDeCorte } from "./topes";

// ---------------------------------------------------------------------------
// LO ÚNICO QUE EL SIMULADOR ESCRIBE EN LA CONSOLA, y son solo conteos y montos
// (docs/monitoreo-sintetico.md §3): los logs de GitHub Actions de un repo
// público los ve cualquiera. Ni textos de la conversación, ni ids, ni nombres,
// ni motivos con datos. El detalle (transcripciones y motivos) va a un
// archivo local (escribirDetalle), que no se imprime.
//
// resumenEnLineas recibe solo números y claves fijas: no hay por dónde se
// cuele un texto. salida.test.ts lo controla con una corrida entera.
// ---------------------------------------------------------------------------

export interface ResumenDeLaCorrida {
  conversaciones: number;
  conGuion: number;
  conPersonaje: number;
  bien: number;
  conFallas: number;
  // Errores HTTP, sin respuesta o una excepción del simulador.
  conErrores: number;
  porCanal: { web: number; whatsapp: number };
  porRubro: { taller: number; clinica: number };
  turnos: number;
  // Tiempos de respuesta de los turnos, en ms.
  medianaMs: number | null;
  p90Ms: number | null;
  guardas: number;
  toolsRechazadas: number;
  enviosNoSimulados: number;
  gasto: { agenteUsd: number; clienteUsd: number; totalUsd: number; sinCosto: number };
  gastoDelDiaUsd: number;
  topes: { corridaUsd: number; diaUsd: number };
  corte: MotivoDeCorte | null;
}

export function percentil(valores: number[], p: number): number | null {
  if (valores.length === 0) return null;
  const orden = [...valores].sort((a, b) => a - b);
  const i = Math.min(orden.length - 1, Math.ceil((p / 100) * orden.length) - 1);
  return orden[Math.max(0, i)]!;
}

const usd = (n: number) => n.toFixed(4);
const seg = (ms: number | null) => (ms === null ? "-" : (ms / 1000).toFixed(1));
const n = (x: number) => String(Math.trunc(x));

export function resumenEnLineas(r: ResumenDeLaCorrida): string[] {
  return [
    "Monitoreo sintético · simulador de texto",
    `conversaciones: ${n(r.conversaciones)} (con guion ${n(r.conGuion)}, con personaje ${n(r.conPersonaje)})`,
    `  bien ${n(r.bien)} · con fallas ${n(r.conFallas)} · con errores ${n(r.conErrores)}`,
    `  web ${n(r.porCanal.web)} · whatsapp ${n(r.porCanal.whatsapp)} · taller ${n(r.porRubro.taller)} · clínica ${n(r.porRubro.clinica)}`,
    `turnos: ${n(r.turnos)} · respuesta mediana ${seg(r.medianaMs)} s · p90 ${seg(r.p90Ms)} s`,
    `guardas disparadas: ${n(r.guardas)} · tools rechazadas: ${n(r.toolsRechazadas)}`,
    `envíos no simulados: ${n(r.enviosNoSimulados)}`,
    `gasto US$: agente ${usd(r.gasto.agenteUsd)} · cliente ${usd(r.gasto.clienteUsd)} · total ${usd(r.gasto.totalUsd)}` +
      (r.gasto.sinCosto > 0 ? ` · ${n(r.gasto.sinCosto)} llamadas sin costo informado` : ""),
    `gasto del día US$: ${usd(r.gastoDelDiaUsd)} (tope ${usd(r.topes.diaUsd)}) · tope de la corrida ${usd(r.topes.corridaUsd)}`,
    r.corte === null
      ? "topes: no se alcanzó ninguno"
      : `topes: se cortó por el ${r.corte === "tope-de-la-corrida" ? "tope de la corrida" : "tope del día"}`,
  ];
}

// Con fallas, errores, un envío no simulado o un tope alcanzado, el job falla
// (la alerta del PR 6 es eso).
export function codigoDeSalida(r: ResumenDeLaCorrida): 0 | 1 {
  return r.conFallas + r.conErrores + r.enviosNoSimulados > 0 || r.corte !== null ? 1 : 0;
}

export function escribirDetalle(carpeta: string, detalle: unknown, ahora = new Date()): string {
  mkdirSync(carpeta, { recursive: true });
  const archivo = join(carpeta, `corrida-${ahora.toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(archivo, JSON.stringify(detalle, null, 2));
  return archivo;
}
