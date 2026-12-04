/**
 * El simulador de texto del monitoreo sintético (docs/monitoreo-sintetico.md,
 * PR 3). Conversa con los agentes de Taller QA y Clínica QA como un cliente:
 * por el widget web y por WhatsApp inyectado con la API de QA, de a una
 * conversación y con pausas humanas. Corre escenarios con guion (los del eval
 * marcados con `monitoreo`) y conversaciones con personaje (un modelo barato
 * con la key propia del simulador). Controla los datos duros de cada una con
 * la API de QA y corta en los topes de gasto.
 *
 * EN LA CONSOLA, SOLO CONTEOS (salida.ts). El detalle va a .monitoreo/.
 *
 *   npx tsx scripts/monitoreo/simulador.ts
 *
 * La configuración, por variables de entorno (config.ts). Para probarlo en
 * local sin gastar: scripts/monitoreo/README.md.
 */
import { ESCENARIOS_DE_CONVERSACION } from "../escenarios/conversaciones";
import type { EscenarioDeConversacion } from "../escenarios/tipos";
import { crearApiDeQa, ErrorDeLaApi, type ApiDeQa } from "./apiDeQa";
import {
  canalWeb,
  canalWhatsapp,
  type CanalDeConversacion,
  type Envio,
  type TipoDeError,
} from "./canales";
import { crearClienteSimulado, type ClienteSimulado, type Intercambio } from "./clienteSimulado";
import {
  ErrorDeConfiguracion,
  leerConfiguracion,
  type Canal,
  type ConfiguracionDelSimulador,
  type Rubro,
} from "./config";
import { controlar, type ControlDeLaConversacion } from "./controles";
import { gastoDeHoyDeLaKey, type FetchLike } from "./openrouter";
import {
  datosDelPersonaje,
  ESTILOS,
  promptDelCliente,
  situacionesDelRubro,
  type DatosDelPersonaje,
  type Estilo,
  type Situacion,
} from "./personajes";
import {
  codigoDeSalida,
  escribirDetalle,
  percentil,
  resumenEnLineas,
  type ResumenDeLaCorrida,
} from "./salida";
import { ControlDeGasto, type GastoDelDia, type MotivoDeCorte } from "./topes";

// ---------------------------------------------------------------------------
// Las piezas que cambian en los tests: la red, el modelo del cliente, el
// tiempo y el azar.
// ---------------------------------------------------------------------------

export interface DependenciasDelSimulador {
  api: ApiDeQa;
  // Para el widget.
  fetch?: FetchLike;
  crearCliente: (prompt: string) => ClienteSimulado;
  gastoDeHoyDelCliente: () => Promise<number | null>;
  // Las pausas humanas entre mensajes y entre conversaciones.
  pausa: (ms: number) => Promise<void>;
  // Entre una mirada y otra a la respuesta de WhatsApp.
  esperarWhatsapp?: (ms: number) => Promise<void>;
  aleatorio: () => number;
  escenarios?: EscenarioDeConversacion[];
}

export interface PlanDeConversacion {
  tipo: "guion" | "personaje";
  rubro: Rubro;
  canal: Canal;
  datos: DatosDelPersonaje;
  escenario?: EscenarioDeConversacion;
  situacion?: Situacion;
  estilo?: Estilo;
}

interface RegistroDeConversacion {
  tipo: PlanDeConversacion["tipo"];
  rubro: Rubro;
  canal: Canal;
  escenario?: string;
  situacion?: string;
  estilo?: string;
  conversationId: string | null;
  intercambios: (Intercambio & { ms: number; error: TipoDeError | null; resultado?: string })[];
  control: ControlDeLaConversacion | null;
  errores: string[];
}

const RUBRO_DEL_MONITOREO = { "taller-qa": "taller", "clinica-qa": "clinica" } as const;

// ---------------------------------------------------------------------------
// Qué se conversa en esta corrida
// ---------------------------------------------------------------------------

function elegir<T>(lista: readonly T[], aleatorio: () => number): T {
  return lista[Math.floor(aleatorio() * lista.length)]!;
}

function mezclar<T>(lista: readonly T[], aleatorio: () => number): T[] {
  const copia = [...lista];
  for (let i = copia.length - 1; i > 0; i--) {
    const j = Math.floor(aleatorio() * (i + 1));
    [copia[i], copia[j]] = [copia[j]!, copia[i]!];
  }
  return copia;
}

export function planDeLaCorrida(
  config: ConfiguracionDelSimulador,
  escenarios: EscenarioDeConversacion[],
  aleatorio: () => number,
): PlanDeConversacion[] {
  const rubros = (Object.keys(config.organizaciones) as Rubro[]).sort();
  const canales = (rubro: Rubro): Canal[] =>
    config.organizaciones[rubro]?.tokenDelWidget ? ["web", "whatsapp"] : ["whatsapp"];
  const plan: PlanDeConversacion[] = [];

  // Con guion: los del eval que valen contra una organización configurada. Por
  // la web si se puede, como en el eval.
  const conGuion = escenarios.filter(
    (e) =>
      e.canal !== "VOICE" &&
      e.monitoreo !== undefined &&
      config.organizaciones[RUBRO_DEL_MONITOREO[e.monitoreo]] !== undefined,
  );
  for (const escenario of mezclar(conGuion, aleatorio).slice(0, config.conGuion)) {
    const rubro = RUBRO_DEL_MONITOREO[escenario.monitoreo!];
    plan.push({
      tipo: "guion",
      rubro,
      canal: canales(rubro)[0]!,
      datos: datosDelPersonaje(aleatorio),
      escenario,
    });
  }

  // Con personaje: los rubros por turno, el resto al azar.
  for (let i = 0; i < config.conPersonaje; i++) {
    const rubro = rubros[i % rubros.length]!;
    plan.push({
      tipo: "personaje",
      rubro,
      canal: elegir(canales(rubro), aleatorio),
      datos: datosDelPersonaje(aleatorio),
      situacion: elegir(situacionesDelRubro(rubro), aleatorio),
      estilo: elegir(ESTILOS, aleatorio),
    });
  }
  return mezclar(plan, aleatorio);
}

// ---------------------------------------------------------------------------
// Una conversación
// ---------------------------------------------------------------------------

function pausaHumana(config: ConfiguracionDelSimulador, aleatorio: () => number) {
  const { min, max } = config.pausaMs;
  return Math.round(min + aleatorio() * (max - min));
}

function canalDe(
  plan: PlanDeConversacion,
  config: ConfiguracionDelSimulador,
  deps: DependenciasDelSimulador,
): CanalDeConversacion {
  const org = config.organizaciones[plan.rubro]!;
  if (plan.canal === "web") {
    return canalWeb({
      apiUrl: config.apiUrl,
      agentId: org.agentId,
      token: org.tokenDelWidget!,
      origen: config.origenDelWidget!,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
  }
  return canalWhatsapp({
    api: deps.api,
    agentId: org.agentId,
    telefono: plan.datos.telefono,
    nombreDelPerfil: `${plan.datos.nombre} ${plan.datos.apellido}`,
    esperaMs: config.esperaDeWhatsappMs,
    ...(deps.esperarWhatsapp ? { esperar: deps.esperarWhatsapp } : {}),
  });
}

async function conversar(
  plan: PlanDeConversacion,
  config: ConfiguracionDelSimulador,
  deps: DependenciasDelSimulador,
  gasto: ControlDeGasto,
): Promise<RegistroDeConversacion> {
  const registro: RegistroDeConversacion = {
    tipo: plan.tipo,
    rubro: plan.rubro,
    canal: plan.canal,
    ...(plan.escenario ? { escenario: plan.escenario.id } : {}),
    ...(plan.situacion ? { situacion: plan.situacion.clave } : {}),
    ...(plan.estilo ? { estilo: plan.estilo.clave } : {}),
    conversationId: null,
    intercambios: [],
    control: null,
    errores: [],
  };
  const canal = canalDe(plan, config, deps);
  const cliente =
    plan.tipo === "personaje"
      ? deps.crearCliente(promptDelCliente(plan.rubro, plan.estilo!, plan.situacion!, plan.datos))
      : null;
  const maximo = plan.escenario ? plan.escenario.msgs.length : config.maxTurnosDelCliente;

  try {
    for (let i = 0; i < maximo; i++) {
      let texto: string | null;
      if (plan.escenario) {
        texto = plan.escenario.msgs[i]!;
      } else {
        const proximo = await cliente!(registro.intercambios);
        gasto.sumarCliente(proximo.costoUsd);
        texto = proximo.texto;
      }
      if (texto === null) break;
      if (i > 0) await deps.pausa(pausaHumana(config, deps.aleatorio));
      const envio: Envio = await canal.enviar(texto);
      registro.conversationId ??= envio.conversationId;
      registro.intercambios.push({
        cliente: texto,
        agente: envio.respuesta,
        ms: envio.ms,
        error: envio.error,
        ...(envio.resultado ? { resultado: envio.resultado } : {}),
      });
      if (envio.error !== null) {
        registro.errores.push(`turno ${i + 1}: ${envio.error}`);
        break;
      }
    }
  } catch (e) {
    registro.errores.push(e instanceof Error ? e.message : "error del simulador");
  }

  if (registro.conversationId === null) {
    if (registro.errores.length === 0) registro.errores.push("no se supo qué conversación era");
    return registro;
  }
  try {
    const resultados = await deps.api.resultados(registro.conversationId);
    gasto.sumarAgente(resultados.uso.costoUsd, resultados.uso.turnosSinCosto);
    registro.control = controlar(resultados, {
      ...(plan.escenario ? { escenario: plan.escenario } : {}),
      ...(plan.situacion ? { expectativa: plan.situacion.espera } : {}),
    });
  } catch (e) {
    registro.errores.push(e instanceof Error ? e.message : "no se pudieron leer los resultados");
  }
  return registro;
}

// ---------------------------------------------------------------------------
// La corrida
// ---------------------------------------------------------------------------

async function gastoDelDia(deps: DependenciasDelSimulador): Promise<GastoDelDia> {
  const [{ uso }, clienteUsd] = await Promise.all([
    deps.api.usoDeHoy(),
    deps.gastoDeHoyDelCliente(),
  ]);
  return { agentesUsd: uso.costoUsd, clienteUsd };
}

// `planFijo`, solo en los tests: qué conversar, en vez de elegirlo al azar.
export async function correrSimulacion(
  config: ConfiguracionDelSimulador,
  deps: DependenciasDelSimulador,
  planFijo?: PlanDeConversacion[],
): Promise<{ resumen: ResumenDeLaCorrida; conversaciones: RegistroDeConversacion[] }> {
  const gasto = new ControlDeGasto(config.topes);
  const plan =
    planFijo ??
    planDeLaCorrida(config, deps.escenarios ?? ESCENARIOS_DE_CONVERSACION, deps.aleatorio);
  const conversaciones: RegistroDeConversacion[] = [];
  let corte: MotivoDeCorte | null = null;
  // La primera lectura también confirma que la API de QA está prendida y el
  // secreto sirve: si no, la corrida no empieza (el error sale de acá).
  let dia = await gastoDelDia(deps);

  for (const [i, p] of plan.entries()) {
    if (i > 0) {
      await deps.pausa(pausaHumana(config, deps.aleatorio));
      dia = await gastoDelDia(deps);
    }
    corte = gasto.antesDeOtra(dia);
    if (corte !== null) break;
    conversaciones.push(await conversar(p, config, deps, gasto));
  }
  dia = await gastoDelDia(deps).catch(() => dia);

  const tiempos = conversaciones.flatMap((c) =>
    c.intercambios.filter((x) => x.error === null && x.agente !== null).map((x) => x.ms),
  );
  const conErrores = conversaciones.filter((c) => c.errores.length > 0);
  const conFallas = conversaciones.filter(
    (c) => c.errores.length === 0 && (c.control?.motivos.length ?? 0) > 0,
  );
  const suma = (f: (c: ControlDeLaConversacion) => number) =>
    conversaciones.reduce((t, c) => t + (c.control ? f(c.control) : 0), 0);
  const resumen: ResumenDeLaCorrida = {
    conversaciones: conversaciones.length,
    conGuion: conversaciones.filter((c) => c.tipo === "guion").length,
    conPersonaje: conversaciones.filter((c) => c.tipo === "personaje").length,
    bien: conversaciones.length - conErrores.length - conFallas.length,
    conFallas: conFallas.length,
    conErrores: conErrores.length,
    porCanal: {
      web: conversaciones.filter((c) => c.canal === "web").length,
      whatsapp: conversaciones.filter((c) => c.canal === "whatsapp").length,
    },
    porRubro: {
      taller: conversaciones.filter((c) => c.rubro === "taller").length,
      clinica: conversaciones.filter((c) => c.rubro === "clinica").length,
    },
    turnos: conversaciones.reduce((t, c) => t + c.intercambios.length, 0),
    medianaMs: percentil(tiempos, 50),
    p90Ms: percentil(tiempos, 90),
    guardas: suma((c) => c.guardas),
    toolsRechazadas: suma((c) => c.toolsRechazadas),
    enviosNoSimulados: suma((c) => c.enviosNoSimulados),
    gasto: { ...gasto.corrida, sinCosto: gasto.sinCosto },
    gastoDelDiaUsd: gasto.totalDelDia(dia),
    topes: config.topes,
    corte,
  };
  return { resumen, conversaciones };
}

// Un generador con semilla (mulberry32): con MONITOREO_SEMILLA, la misma
// corrida elige lo mismo.
export function aleatorioConSemilla(semilla: number): () => number {
  let a = semilla >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function main(): Promise<number> {
  let config: ConfiguracionDelSimulador;
  try {
    config = leerConfiguracion(process.env);
  } catch (e) {
    if (e instanceof ErrorDeConfiguracion) {
      console.error(e.message);
      return 1;
    }
    throw e;
  }
  const acceso = { apiKey: config.cliente.apiKey, baseUrl: config.cliente.baseUrl };
  const deps: DependenciasDelSimulador = {
    api: crearApiDeQa(config.apiUrl, config.secretoDeQa),
    crearCliente: (prompt) => crearClienteSimulado(acceso, config.cliente.modelo, prompt),
    gastoDeHoyDelCliente: () => gastoDeHoyDeLaKey(acceso),
    pausa: (ms) => new Promise((r) => setTimeout(r, ms)),
    aleatorio: aleatorioConSemilla(config.semilla ?? Date.now()),
  };
  try {
    const { resumen, conversaciones } = await correrSimulacion(config, deps);
    for (const linea of resumenEnLineas(resumen)) console.log(linea);
    escribirDetalle(config.carpetaDelDetalle, { resumen, conversaciones });
    return codigoDeSalida(resumen);
  } catch (e) {
    // En la consola, sin el mensaje de un error ajeno (solo el de la API:
    // status y ruta). El error entero, al detalle local.
    escribirDetalle(config.carpetaDelDetalle, {
      error: e instanceof Error ? (e.stack ?? e.message) : String(e),
    });
    console.error(
      e instanceof ErrorDeLaApi
        ? `La corrida no pudo empezar: ${e.message}`
        : "La corrida falló por un error del simulador",
    );
    return 1;
  }
}

if (require.main === module) {
  void main().then((codigo) => process.exit(codigo));
}
