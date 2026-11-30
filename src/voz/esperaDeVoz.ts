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
// respuesta), y en los turnos con herramientas el silencio largo era en el
// medio: el modelo decía algo, corría las herramientas y quedaba ~2,5 s callado
// hasta la ronda siguiente. Ahora:
//   - DE HERRAMIENTA: en el momento en que el turno empieza a correr una
//     herramienta, la de esa herramienta ("Miro la agenda..."). Tapa la
//     herramienta y la ronda siguiente del modelo. No choca con la respuesta: la
//     respuesta llega en la ronda siguiente, después; y lo que el modelo dejó a
//     medio escribir en la ronda que pidió la herramienta no se dice
//     (salidaPorOraciones.ts lo descarta al empezar la ronda nueva), así que
//     nada queda desordenado. Una sola por turno: un turno de agenda corre
//     varias seguidas (get_service_types, get_availability, create_booking).
//   - DE SEGURIDAD: una genérica si pasan 3 s de silencio desde el comienzo del
//     turno o desde lo último que se dijo o escribió (una llamada al modelo que
//     se demora, o una herramienta sin frase propia).
//
// LO QUE NO CAMBIA (pedidos de Rocco tras la primera llamada, que repetía
// "sigo con esto, sigo con esto", y la del 2026-11-08):
//   - Como mucho dos por turno.
//   - Ninguna afirma un resultado ni promete cuánto falta ("te lo dejo
//     anotado", "ya casi lo tengo"): sale mientras la herramienta corre, y la
//     herramienta puede fallar o el dato puede no estar confirmado todavía.
//   - Nunca la misma dos veces en un turno ni una que se dijo en el turno
//     anterior de la llamada: por eso cada herramienta tiene variantes. Si no
//     queda ninguna, el turno se queda callado: callar es mejor que repetir.
//   - Un turno que reemplaza a otro (turnoDeVoz.service.ts) sigue su reloj y
//     su cuenta: entre los dos, nunca más de dos.
//
// No hay corte por tiempo acá: abortar a los pocos segundos podría dejar una
// reserva por la mitad. El tope es el presupuesto del turno.
// ---------------------------------------------------------------------------

export const MAXIMO_DE_FRASES_POR_TURNO = 2;
// Silencio después del cual sale una genérica: desde el comienzo del turno o
// desde lo último que se dijo (o que escribió el modelo).
export const SILENCIO_ANTES_DE_UNA_FRASE_MS = 3_000;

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

// Para que un turno que reemplaza a otro siga donde quedó el otro.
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
// genérica si ya se usaron todas. null: la herramienta no tiene frase, o no
// queda ninguna que se pueda decir.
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
  let ultimaVez: number | null = continuarDe?.ultimaVez ?? null;
  let temporizador: NodeJS.Timeout | null = null;
  let parada = false;
  let yaDijoLaDeHerramienta = false;

  const prohibidas = () => new Set([...delTurnoAnterior, ...dichas]);
  const quedaLugar = () => !parada && dichas.length < MAXIMO_DE_FRASES_POR_TURNO;

  function decirFrase(frase: string): void {
    dichas.push(frase);
    ultimaVez = Date.now();
    decir(frase);
  }

  // La de seguridad: una genérica después de SILENCIO_ANTES_DE_UNA_FRASE_MS.
  function programar(): void {
    if (temporizador) {
      clearTimeout(temporizador);
      temporizador = null;
    }
    if (!quedaLugar()) {
      return;
    }
    const cuando = (ultimaVez ?? inicio) + SILENCIO_ANTES_DE_UNA_FRASE_MS;
    temporizador = setTimeout(
      () => {
        temporizador = null;
        const frase = elegirFrase(null, prohibidas());
        if (frase === null) {
          return;
        }
        decirFrase(frase);
        programar();
      },
      Math.max(0, cuando - Date.now()),
    );
  }

  programar();

  return {
    huboTexto() {
      ultimaVez = Date.now();
      programar();
    },
    escribiendo() {
      ultimaVez = Date.now();
      programar();
    },
    estado() {
      return { inicio, dichas: [...dichas], ultimaVez };
    },
    empezoHerramienta(nombre) {
      // Una de herramienta por turno: las que siguen en el mismo turno ya están
      // cubiertas por la primera.
      if (!quedaLugar() || !FRASES_POR_HERRAMIENTA[nombre]) {
        return;
      }
      // Un turno reemplazado nunca llegó a correr una herramienta (si no, no se
      // reemplaza: turnoDeVoz.service.ts), así que alcanza con este turno.
      if (yaDijoLaDeHerramienta) {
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
      // Nada: la frase sale al empezar. Se mantiene en la interfaz porque el
      // turno avisa los dos momentos.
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
