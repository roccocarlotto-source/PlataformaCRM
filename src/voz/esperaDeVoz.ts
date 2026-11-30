// ---------------------------------------------------------------------------
// LAS FRASES DE ESPERA. La plataforma de voz corta la llamada si el modelo tarda
// demasiado en dar el primer texto, y un silencio largo por teléfono parece una
// llamada caída. Mientras el turno trabaja se manda una frase corta y fija.
//
// Son textos fijos: no pasan por el modelo y no se guardan como respuesta. Van
// terminados en "... " porque así la plataforma sigue esperando lo que viene en
// vez de cerrar la frase con una entonación de final.
//
// CUÁNDO SALEN (2026-11-30, pedido de Rocco tras las llamadas por Fly). Antes
// salían por reloj (a los 1,5 s y a los 5 s). Con el modelo más rápido, la de
// 1,5 s quedaba pegada a la respuesta ("un momento..." y enseguida la
// respuesta), y en los turnos con herramientas los silencios largos eran en el
// medio: un turno de agenda hace 3 o 4 rondas del modelo, con ~1,5-3 s
// callado entre una y otra. Ahora:
//   - DE HERRAMIENTA: en el momento en que el turno empieza a correr la primera
//     herramienta con frase, la suya ("Miro la agenda..."). No choca con la
//     respuesta: la respuesta llega en la ronda siguiente, después; y lo que el
//     modelo dejó a medio escribir en la ronda que pidió la herramienta no se
//     dice (salidaPorOraciones.ts lo descarta al empezar la ronda nueva), así
//     que nada queda desordenado. Una sola por turno.
//   - DE SEGURIDAD: cuando hay silencio. Antes de decir nada en el turno, a los
//     3 s (el primer texto suele llegar antes y no se pisa). Una vez que el turno
//     ya dijo algo, a los 1,8 s: es el hueco entre rondas. Si hay una herramienta
//     corriendo, una variante de la suya; si no, una genérica.
//   - El silencio cuenta desde lo último que se DIJO. Lo que el modelo escribe
//     y todavía no se dijo solo la corre un poco (MARGEN_MIENTRAS_ESCRIBE_MS),
//     para no meter una frase en medio de una oración que está por salir: lo
//     escrito al final de una ronda con herramientas se descarta y no se dice,
//     y contarlo como sonido dejaba silencios de más de 4 s (eval del
//     2026-11-30).
//
// LO QUE NO CAMBIA (pedidos de Rocco tras la primera llamada, que repetía
// "sigo con esto, sigo con esto", y la del 2026-11-08, con tres frases
// seguidas antes de la respuesta):
//   - Como mucho DOS frases seguidas sin texto real en el medio, y TRES por
//     turno (eran dos por turno: alcanzaba con una ronda, no con cuatro).
//   - Ninguna afirma un resultado ni promete cuánto falta ("te lo dejo
//     anotado", "ya casi lo tengo"): sale mientras la herramienta corre, y la
//     herramienta puede fallar o el dato puede no estar confirmado todavía.
//   - Nunca la misma dos veces en un turno ni una que se dijo en el turno
//     anterior de la llamada: por eso cada herramienta tiene variantes. Si no
//     queda ninguna, el turno se queda callado: callar es mejor que repetir.
//   - Un turno que reemplaza a otro (turnoDeVoz.service.ts) sigue su reloj y
//     su cuenta.
//
// No hay corte por tiempo acá: abortar a los pocos segundos podría dejar una
// reserva por la mitad. El tope es el presupuesto del turno.
// ---------------------------------------------------------------------------

export const MAXIMO_DE_FRASES_POR_TURNO = 3;
export const MAXIMO_DE_FRASES_SEGUIDAS = 2;
// Silencio antes de la de seguridad: sin nada dicho todavía en el turno, desde
// el comienzo; con algo dicho, desde lo último que se dijo.
export const SILENCIO_ANTES_DE_UNA_FRASE_MS = 3_000;
export const SILENCIO_ENTRE_RONDAS_MS = 1_800;
// Lo que el modelo escribe sin que se diga todavía corre la de seguridad hasta
// este margen después de la última escritura.
export const MARGEN_MIENTRAS_ESCRIBE_MS = 700;

export const FRASES_GENERICAS = [
  "Dame un segundo... ",
  "Estoy en eso... ",
  "Un momento más... ",
  "Sigo con esto... ",
];

const DE_LA_AGENDA = ["Miro la agenda... ", "Me fijo en los horarios... ", "Reviso la agenda... "];
const CON_LA_AGENDA = ["Estoy con la agenda... ", "Lo veo en la agenda... "];
const CON_TUS_DATOS = ["Estoy con tus datos... ", "Un segundo con tus datos... "];

// Las variantes de cada herramienta, en orden de preferencia. Una herramienta
// que no está acá no dice nada al empezar (es rápida, o deriva).
export const FRASES_POR_HERRAMIENTA: Readonly<Record<string, readonly string[]>> = {
  search_vehicles: ["Me fijo en el stock... ", "Reviso el stock... "],
  get_service_types: DE_LA_AGENDA,
  get_availability: DE_LA_AGENDA,
  get_contact_bookings: DE_LA_AGENDA,
  create_booking: CON_LA_AGENDA,
  reschedule_booking: CON_LA_AGENDA,
  cancel_booking: CON_LA_AGENDA,
  get_contact_activities: ["Reviso lo que tenemos... ", "Me fijo en lo que tenemos... "],
  update_lead: CON_TUS_DATOS,
  create_opportunity: CON_TUS_DATOS,
};

// Para que un turno que reemplaza a otro siga donde quedó el otro. Un turno
// reemplazado no dijo nada real (turnoDeVoz.service.ts): sus frases cuentan
// como seguidas.
export interface EstadoDeLaEspera {
  inicio: number;
  dichas: readonly string[];
  ultimaVez: number | null;
}

export interface EsperaDeVoz {
  huboTexto(): void;
  // El modelo escribió algo que todavía no se dijo (la oración no terminó).
  escribiendo(): void;
  estado(): EstadoDeLaEspera;
  empezoHerramienta(nombre: string): void;
  terminoHerramienta(): void;
  parar(): void;
  // Las frases que se dijeron en este turno, en orden.
  dichas(): readonly string[];
}

// La frase de una herramienta: la primera variante que no esté prohibida, o una
// genérica si ya se usaron todas. null: no queda ninguna que se pueda decir.
export function elegirFrase(
  herramienta: string | null,
  prohibidas: ReadonlySet<string>,
): string | null {
  const variantes = herramienta ? FRASES_POR_HERRAMIENTA[herramienta] : undefined;
  const propia = variantes?.find((frase) => !prohibidas.has(frase));
  if (propia) {
    return propia;
  }
  return FRASES_GENERICAS.find((frase) => !prohibidas.has(frase)) ?? null;
}

// `delTurnoAnterior`: las frases del turno anterior de la misma llamada.
// `continuarDe`: el estado del turno que este reemplaza, si reemplaza a uno.
export function crearEsperaDeVoz(opciones: {
  decir: (frase: string) => void;
  delTurnoAnterior: ReadonlySet<string>;
  continuarDe?: EstadoDeLaEspera;
}): EsperaDeVoz {
  const { decir, delTurnoAnterior, continuarDe } = opciones;
  const inicio = continuarDe?.inicio ?? Date.now();
  const dichas: string[] = [...(continuarDe?.dichas ?? [])];
  // Lo último que se dijo (texto real o frase), o null si nada todavía.
  let ultimaVez: number | null = continuarDe?.ultimaVez ?? null;
  let ultimaEscritura: number | null = null;
  let seguidas = dichas.length;
  let herramienta: string | null = null;
  let temporizador: NodeJS.Timeout | null = null;
  let parada = false;
  let yaDijoLaDeHerramienta = false;

  const prohibidas = () => new Set([...delTurnoAnterior, ...dichas]);
  const quedaLugar = () =>
    !parada && dichas.length < MAXIMO_DE_FRASES_POR_TURNO && seguidas < MAXIMO_DE_FRASES_SEGUIDAS;

  function decirFrase(frase: string): void {
    dichas.push(frase);
    seguidas += 1;
    ultimaVez = Date.now();
    decir(frase);
  }

  function cuandoToca(): number {
    const porSilencio =
      ultimaVez === null
        ? inicio + SILENCIO_ANTES_DE_UNA_FRASE_MS
        : ultimaVez + SILENCIO_ENTRE_RONDAS_MS;
    return ultimaEscritura === null
      ? porSilencio
      : Math.max(porSilencio, ultimaEscritura + MARGEN_MIENTRAS_ESCRIBE_MS);
  }

  // La de seguridad.
  function programar(): void {
    if (temporizador) {
      clearTimeout(temporizador);
      temporizador = null;
    }
    if (!quedaLugar()) {
      return;
    }
    temporizador = setTimeout(
      () => {
        temporizador = null;
        const frase = elegirFrase(herramienta, prohibidas());
        if (frase === null) {
          return;
        }
        decirFrase(frase);
        programar();
      },
      Math.max(0, cuandoToca() - Date.now()),
    );
  }

  programar();

  return {
    huboTexto() {
      ultimaVez = Date.now();
      seguidas = 0;
      programar();
    },
    escribiendo() {
      ultimaEscritura = Date.now();
      programar();
    },
    estado() {
      return { inicio, dichas: [...dichas], ultimaVez };
    },
    empezoHerramienta(nombre) {
      herramienta = nombre;
      // Una de herramienta por turno; las que siguen las cubre la de seguridad.
      // Un turno reemplazado nunca llegó a correr una herramienta (si no, no se
      // reemplaza), así que alcanza con este turno.
      if (yaDijoLaDeHerramienta || !quedaLugar() || !FRASES_POR_HERRAMIENTA[nombre]) {
        return;
      }
      const frase = elegirFrase(nombre, prohibidas());
      if (frase === null) {
        return;
      }
      yaDijoLaDeHerramienta = true;
      decirFrase(frase);
      programar();
    },
    terminoHerramienta() {
      herramienta = null;
    },
    parar() {
      parada = true;
      if (temporizador) {
        clearTimeout(temporizador);
        temporizador = null;
      }
    },
    dichas() {
      return dichas;
    },
  };
}
