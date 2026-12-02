// ---------------------------------------------------------------------------
// EL TEXTO DEL MODELO, POR ORACIONES YA REVISADAS.
//
// En WhatsApp y web las guardas de salida miran la respuesta completa antes de
// mandarla. Por teléfono no se puede esperar al final: el cliente quedaría en
// silencio. Tampoco se puede soltar cada palabra: lo dicho no se puede
// desdecir. El punto medio es soltar de a oraciones: cada una se libera recién
// cuando todo lo dicho hasta ahí, con ella incluida, pasó las guardas.
//
// Si una oración no pasa, no se dice nada más de esa ronda. Lo que falte lo
// decide el cierre del turno, con las mismas guardas de siempre sobre el texto
// completo: `cerrar` recibe esa respuesta y dice solo la parte que no se dijo.
//
// Un "<" retiene todo lo que sigue: puede ser una etiqueta inventada por el
// modelo, y esas se limpian al cierre.
//
// Una oración que hay que descartar (`DescarteDeOraciones`: en otro idioma,
// voz/otroIdioma.ts) es distinto: no se dice ni queda en lo dicho, pero NO
// traba la ronda. Lo que sigue se revisa y se dice como siempre. Al cierre la
// respuesta ya llega sin esas oraciones, así que coincide con lo dicho.
// ---------------------------------------------------------------------------

// A partir de este largo también se corta en una coma: una oración larga no
// puede demorar la primera palabra.
const LARGO_PARA_CORTAR_EN_COMA = 80;
// Pero no enseguida (2026-11-30): en el eval de voz, ~30 % de los pedazos eran
// cortes en coma con el resto de la oración llegando 1-2 ms después. El corte
// no adelantaba nada y partía la oración en dos envíos, que la plataforma
// puede leer como dos frases cerradas. La coma se usa solo si la oración no
// terminó en este tiempo.
export const ESPERA_ANTES_DE_CORTAR_EN_COMA_MS = 400;

// Qué oraciones se descartan sin trabar la ronda. `descartar` solo decide; la
// salida avisa con `alDescartar` las que de verdad sacó.
export interface DescarteDeOraciones {
  descartar(oracion: string): boolean;
  alDescartar(oracion: string): void;
}

export interface SalidaPorOraciones {
  // Cada ronda de modelo arranca con la revisión que corresponde a esa ronda.
  empezarRonda(revisar: (acumulado: string) => boolean, descarte?: DescarteDeOraciones): void;
  agregar(fragmento: string): void;
  // Devuelve todo lo que se dijo en el turno: es lo que queda guardado.
  cerrar(respuestaFinal: string): string;
  readonly cerrada: boolean;
}

// Dónde termina el próximo tramo que se puede soltar, o -1 si todavía no hay.
// `enComa`: si sin una oración terminada vale cortar en una coma.
export function finDelProximoTramo(texto: string, enComa = true): number {
  if (texto.includes("<")) {
    return -1;
  }
  const oracion = /[.!?…]+["')\]»]*\s/.exec(texto);
  if (oracion) {
    return oracion.index + oracion[0].length;
  }
  if (enComa && texto.length >= LARGO_PARA_CORTAR_EN_COMA) {
    const ultima = [...texto.matchAll(/[,;:]\s/g)].at(-1);
    if (ultima) {
      return ultima.index + ultima[0].length;
    }
  }
  return -1;
}

// Lo que queda de `texto` después de `prefijo`, sin contar espacios; null si
// no empieza así (la respuesta final no es la continuación de lo dicho).
export function restoDespuesDe(texto: string, prefijo: string): string | null {
  let i = 0;
  for (const caracter of prefijo) {
    if (/\s/.test(caracter)) {
      continue;
    }
    while (i < texto.length && /\s/.test(texto[i])) {
      i++;
    }
    if (texto[i] !== caracter) {
      return null;
    }
    i++;
  }
  return texto.slice(i);
}

export function crearSalidaPorOraciones(opciones: {
  decir: (texto: string) => void;
  formatear: (texto: string) => string;
}): SalidaPorOraciones {
  const { decir, formatear } = opciones;
  const dichoEnRondasAnteriores: string[] = [];
  let revisar: (acumulado: string) => boolean = () => false;
  let descarte: DescarteDeOraciones | null = null;
  let pendiente = "";
  let liberadoDeLaRonda = "";
  let trabada = false;
  let cerrada = false;
  let corteEnComa: NodeJS.Timeout | null = null;

  function acumulado(mas: string): string {
    return [...dichoEnRondasAnteriores, liberadoDeLaRonda + mas].join(" ").trim();
  }

  function cancelarCorteEnComa(): void {
    if (corteEnComa) {
      clearTimeout(corteEnComa);
      corteEnComa = null;
    }
  }

  function archivarRonda(): void {
    cancelarCorteEnComa();
    if (liberadoDeLaRonda.trim().length > 0) {
      dichoEnRondasAnteriores.push(formatear(liberadoDeLaRonda).replace(/\s+/g, " ").trim());
    }
    pendiente = "";
    liberadoDeLaRonda = "";
    trabada = false;
  }

  // Suelta los tramos listos. Sin `enComa`, solo oraciones terminadas.
  function liberar(enComa: boolean): void {
    while (!trabada) {
      const fin = finDelProximoTramo(pendiente, enComa);
      if (fin === -1) {
        return;
      }
      const tramo = pendiente.slice(0, fin);
      if (descarte?.descartar(tramo)) {
        // Un pedazo cortado en una coma no se descarta solo: se espera a la
        // oración entera, que es lo que mira el cierre.
        if (finDelProximoTramo(pendiente, false) !== fin) {
          return;
        }
        descarte.alDescartar(tramo.trim());
        pendiente = pendiente.slice(fin);
        continue;
      }
      if (!revisar(acumulado(tramo))) {
        trabada = true;
        return;
      }
      pendiente = pendiente.slice(fin);
      liberadoDeLaRonda += tramo;
      decir(`${formatear(tramo).trim()} `);
    }
  }

  return {
    get cerrada() {
      return cerrada;
    },

    empezarRonda(revision, descarteDeLaRonda) {
      archivarRonda();
      revisar = revision;
      descarte = descarteDeLaRonda ?? null;
    },

    agregar(fragmento) {
      if (cerrada) {
        return;
      }
      pendiente += fragmento;
      cancelarCorteEnComa();
      liberar(false);
      // Queda una oración larga sin terminar: si no termina pronto, se corta en
      // la coma (ESPERA_ANTES_DE_CORTAR_EN_COMA_MS).
      if (!trabada && finDelProximoTramo(pendiente, true) !== -1) {
        corteEnComa = setTimeout(() => {
          corteEnComa = null;
          if (!cerrada) {
            liberar(true);
          }
        }, ESPERA_ANTES_DE_CORTAR_EN_COMA_MS);
      }
    },

    cerrar(respuestaFinal) {
      if (cerrada) {
        return dichoEnRondasAnteriores.join(" ");
      }
      cerrada = true;
      cancelarCorteEnComa();
      const resto = restoDespuesDe(respuestaFinal, formatear(liberadoDeLaRonda)) ?? respuestaFinal;
      const ultimo = resto.trim();
      if (ultimo.length > 0) {
        decir(ultimo);
        liberadoDeLaRonda += ` ${ultimo}`;
      }
      archivarRonda();
      return dichoEnRondasAnteriores.join(" ");
    },
  };
}
