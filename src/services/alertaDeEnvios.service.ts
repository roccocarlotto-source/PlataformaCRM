import { logger } from "../lib/logger";
import { contarEnvios, type ConteosDeEnvios } from "../repositories/alertaDeEnvios.repository";

// ---------------------------------------------------------------------------
// LA ALERTA DE ENVÍOS: GET /health/envios (decisión de Rocco, 2026-12-08).
//
// Un monitor externo (UptimeRobot, palabra clave) la consulta cada 5 minutos y
// manda un mail cuando deja de decir "ok" y otro cuando vuelve. Detecta tres
// cosas:
//
//   - salientes: los mensajes que no salen (respuestas del agente y del
//     equipo, recordatorios, reseñas, QR, cupones, seguimientos, mensajes del
//     taller), por encima de un umbral: un error aislado no alcanza;
//   - entrantes: la cola de mensajes que llegan por WhatsApp, Messenger e
//     Instagram se frenó o el agente los está perdiendo;
//   - vencidos: hay envíos programados que pasaron su hora y ningún worker
//     tomó (el worker dejó de correr).
//
// ES PÚBLICA y dice solo {"status":"ok"} o {"status":"alerta"}: ni qué chequeo
// falló ni ningún número. El detalle va al log (sin datos personales: solo
// conteos), que es donde lo mira Rocco cuando llega el mail.
//
// LOS UMBRALES salen de la calibración del 2026-12-08 contra producción (30
// días: la peor ventana de 30 min tuvo 1 falla de 4; un mensaje entrante tardó
// 20 s como mucho). Se recalibran con la primera clínica real con volumen.
//
// CACHÉ DE 60 S: la ruta no tiene autenticación, así que la consulta corre
// como mucho una vez por minuto por proceso, pidan lo que pidan. Dos pedidos
// al mismo tiempo comparten la misma consulta.
// ---------------------------------------------------------------------------

export const UMBRALES_DE_LA_ALERTA = {
  // La ventana de las fallas.
  ventanaMin: 30,
  // Salientes: alerta con al menos tantas fallas Y al menos este porcentaje de
  // los intentos de la ventana.
  fallasMinimas: 3,
  porcentajeMinimo: 30,
  // Entrantes: alerta si alguno espera hace más de esto, o si fallaron al
  // menos tantos en la ventana.
  entranteAtascadoMin: 10,
  entrantesFallidosMinimos: 3,
  // Envíos programados vencidos hace más de esto sin que nadie los tome.
  vencidoMin: 15,
} as const;

export const CACHE_DE_LA_ALERTA_MS = 60_000;

export type ChequeoDeEnvios = "salientes" | "entrantes" | "vencidos" | "sin-datos";
export type EstadoDeEnvios = "ok" | "alerta";

// La decisión, sin base ni reloj: los chequeos que están en alerta.
export function chequeosEnAlerta(
  conteos: ConteosDeEnvios,
  umbrales: typeof UMBRALES_DE_LA_ALERTA = UMBRALES_DE_LA_ALERTA,
): ChequeoDeEnvios[] {
  const enAlerta: ChequeoDeEnvios[] = [];
  const { fallas, intentos } = conteos.salientes;
  if (
    fallas >= umbrales.fallasMinimas &&
    intentos > 0 &&
    (fallas * 100) / intentos >= umbrales.porcentajeMinimo
  ) {
    enAlerta.push("salientes");
  }
  if (
    conteos.entrantes.atascados > 0 ||
    conteos.entrantes.fallidos >= umbrales.entrantesFallidosMinimos
  ) {
    enAlerta.push("entrantes");
  }
  if (conteos.vencidos.cantidad > 0) {
    enAlerta.push("vencidos");
  }
  return enAlerta;
}

interface Dependencias {
  contar: () => Promise<ConteosDeEnvios>;
  ahora: () => number;
  ttlMs: number;
}

const dependenciasReales: Dependencias = {
  contar: () => contarEnvios(UMBRALES_DE_LA_ALERTA),
  ahora: () => Date.now(),
  ttlMs: CACHE_DE_LA_ALERTA_MS,
};

// Arma el chequeo con su caché. Exportada para probarla con reloj y conteos
// falsos; la ruta usa la instancia de abajo.
export function crearChequeoDeEnvios(deps: Dependencias = dependenciasReales) {
  let guardado: { estado: EstadoDeEnvios; hasta: number } | null = null;
  let enCurso: Promise<EstadoDeEnvios> | null = null;
  let anterior: EstadoDeEnvios | null = null;

  async function evaluar(): Promise<EstadoDeEnvios> {
    let chequeos: ChequeoDeEnvios[];
    let conteos: ConteosDeEnvios | null = null;
    try {
      conteos = await deps.contar();
      chequeos = chequeosEnAlerta(conteos);
    } catch (err) {
      // Sin datos no se puede decir que los envíos andan: alerta. Si es la
      // base, /health también lo va a mostrar.
      logger.error({ err }, "Alerta de envíos: no se pudieron contar los envíos");
      chequeos = ["sin-datos"];
    }
    const estado: EstadoDeEnvios = chequeos.length === 0 ? "ok" : "alerta";
    if (estado === "alerta") {
      logger.warn(
        { alertaDeEnvios: { chequeos, conteos } },
        `Alerta de envíos: ${chequeos.join(", ")}`,
      );
    } else if (anterior === "alerta") {
      logger.info({ alertaDeEnvios: { conteos } }, "Alerta de envíos: volvió a la normalidad");
    }
    anterior = estado;
    return estado;
  }

  return function chequearEnvios(): Promise<EstadoDeEnvios> {
    if (guardado && deps.ahora() < guardado.hasta) {
      return Promise.resolve(guardado.estado);
    }
    if (!enCurso) {
      enCurso = evaluar()
        .then((estado) => {
          guardado = { estado, hasta: deps.ahora() + deps.ttlMs };
          return estado;
        })
        .finally(() => {
          enCurso = null;
        });
    }
    return enCurso;
  };
}

export const chequearEnvios = crearChequeoDeEnvios();
