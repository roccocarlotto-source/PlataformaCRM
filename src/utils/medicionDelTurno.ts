import { AsyncLocalStorage } from "node:async_hooks";

// ---------------------------------------------------------------------------
// En qué se va el tiempo de un turno del agente (2026-10-18).
//
// Un turno en producción tardaba ~27 s contra ~11 s del mismo turno en local,
// y el log solo decía el total. Medido en local con un proxy: ~12 s son el
// modelo y el resto son ~400 idas y vueltas a la base. Esto deja el desglose
// en el log de cada turno, para medir en producción en vez de estimar (la
// mudanza a São Paulo, el pooler en modo sesión):
//
//   - modeloMs / llamadasAlModelo: las llamadas al LLM del turno;
//   - porLlamadaAlModelo (2026-11-30): lo que tardó cada una, en orden. Con
//     solo la suma no se sabía si un turno lento era una llamada lenta o
//     varias normales (la prueba de voz por Fly: ~5 s en 3 llamadas).
//   - herramientasMs / llamadasAHerramientas: lo que tardaron las tools;
//   - consultas: operaciones de Prisma durante el turno (el middleware de
//     lib/prisma.ts), y consultasEnHerramientas, las que hicieron las tools;
//   - porHerramienta: cada tool del turno, en orden, con su nombre, lo que
//     tardó y sus consultas (2026-11-08: una reserva por teléfono se fue a
//     39 consultas en tres tools y no se sabía cuál). Solo el nombre de la
//     tool: nada de lo que dijo el cliente.
//   - porHerramienta[].detalle (2026-11-09): lo que una tool decide anotar de
//     sí misma con anotarHerramienta(). Hoy solo search_vehicles: los filtros
//     de stock que usó (marca, modelo, año, precio), cuántas unidades
//     encontró y si hubo nombres parecidos. Nunca datos del contacto.
//     Son OPERACIONES, no idas y vueltas: con pgbouncer=true cada una son
//     varias (docs-privados/latencia-y-mudanza-2026-10-15.md, local).
//
// El turno se marca con AsyncLocalStorage: no cambia ninguna firma, y fuera
// de un turno contar no hace nada.
// ---------------------------------------------------------------------------

export interface MedicionDeUnaHerramienta {
  nombre: string;
  ms: number;
  consultas: number;
  detalle?: Record<string, unknown>;
}

export interface MedicionDelTurno {
  modeloMs: number;
  llamadasAlModelo: number;
  porLlamadaAlModelo: number[];
  herramientasMs: number;
  llamadasAHerramientas: number;
  consultas: number;
  consultasEnHerramientas: number;
  porHerramienta: MedicionDeUnaHerramienta[];
}

interface Estado extends MedicionDelTurno {
  // Las tools que están corriendo, la de más adentro al final (las de una
  // ronda corren en serie, pero una tool podría llamar a otra). Una consulta
  // se le cuenta a la de más adentro.
  enCurso: MedicionDeUnaHerramienta[];
}

const turnoEnCurso = new AsyncLocalStorage<Estado>();

/** Corre `fn` como un turno medido; devuelve su resultado y la medición. */
export async function medirTurno<T>(
  fn: () => Promise<T>,
): Promise<{ resultado: T; medicion: MedicionDelTurno }> {
  const estado: Estado = {
    modeloMs: 0,
    llamadasAlModelo: 0,
    porLlamadaAlModelo: [],
    herramientasMs: 0,
    llamadasAHerramientas: 0,
    consultas: 0,
    consultasEnHerramientas: 0,
    porHerramienta: [],
    enCurso: [],
  };
  const resultado = await turnoEnCurso.run(estado, fn);
  return {
    resultado,
    medicion: {
      modeloMs: Math.round(estado.modeloMs),
      llamadasAlModelo: estado.llamadasAlModelo,
      porLlamadaAlModelo: estado.porLlamadaAlModelo.map((ms) => Math.round(ms)),
      herramientasMs: Math.round(estado.herramientasMs),
      llamadasAHerramientas: estado.llamadasAHerramientas,
      consultas: estado.consultas,
      consultasEnHerramientas: estado.consultasEnHerramientas,
      porHerramienta: estado.porHerramienta.map((h) => ({ ...h, ms: Math.round(h.ms) })),
    },
  };
}

/** Una operación de Prisma (lo llama el middleware de lib/prisma.ts). */
export function contarConsulta(): void {
  const estado = turnoEnCurso.getStore();
  if (!estado) return;
  estado.consultas += 1;
  const herramienta = estado.enCurso.at(-1);
  if (herramienta) {
    estado.consultasEnHerramientas += 1;
    herramienta.consultas += 1;
  }
}

/** Cronometra una llamada al modelo del turno en curso. */
export async function medirModelo<T>(fn: () => Promise<T>): Promise<T> {
  const estado = turnoEnCurso.getStore();
  if (!estado) return fn();
  const inicio = performance.now();
  try {
    return await fn();
  } finally {
    const ms = performance.now() - inicio;
    estado.modeloMs += ms;
    estado.llamadasAlModelo += 1;
    estado.porLlamadaAlModelo.push(ms);
  }
}

/** Cronometra una tool del turno en curso. `nombre`: el de la tool, nunca datos del cliente. */
export async function medirHerramienta<T>(nombre: string, fn: () => Promise<T>): Promise<T> {
  const estado = turnoEnCurso.getStore();
  if (!estado) return fn();
  const inicio = performance.now();
  const herramienta: MedicionDeUnaHerramienta = { nombre, ms: 0, consultas: 0 };
  estado.porHerramienta.push(herramienta);
  estado.enCurso.push(herramienta);
  try {
    return await fn();
  } finally {
    estado.enCurso.splice(estado.enCurso.lastIndexOf(herramienta), 1);
    herramienta.ms = performance.now() - inicio;
    estado.herramientasMs += herramienta.ms;
    estado.llamadasAHerramientas += 1;
  }
}

/**
 * Anota un detalle en la tool que está corriendo (la de más adentro), para el
 * log del turno. Fuera de un turno o de una tool no hace nada. Solo datos de
 * la búsqueda o del negocio: nunca nada del contacto.
 */
export function anotarHerramienta(detalle: Record<string, unknown>): void {
  const herramienta = turnoEnCurso.getStore()?.enCurso.at(-1);
  if (!herramienta) return;
  herramienta.detalle = { ...herramienta.detalle, ...detalle };
}
