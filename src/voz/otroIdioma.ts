// ---------------------------------------------------------------------------
// ORACIONES EN OTRO IDIOMA, SOLO POR TELÉFONO.
//
// Desde que el razonamiento está apagado en voz (razonamientoDelCanal), a veces
// el modelo piensa dentro del texto, en inglés, en la frase que acompaña una
// llamada a una herramienta ("The 10:00 slot is free. Now I'll book it…"). Por
// teléfono eso se dice en voz alta mientras corre la herramienta. Estas
// oraciones se descartan (no se dicen ni se guardan) y el resto sigue.
//
// SOLO EN VOZ: en web y WhatsApp un cliente puede escribir en inglés o en
// portugués y el agente le contesta en su idioma. Ahí esto no se usa nunca.
//
// CÓMO SE DETECTA: por palabras funcionales (artículos, pronombres,
// preposiciones, auxiliares), no por vocabulario. Las marcas, los modelos y las
// palabras sueltas en inglés que se usan en español ("el test drive", "un SUV
// full", "te mando el link") no son palabras funcionales: no cuentan. Se
// cuentan las del inglés y del portugués contra las del español; las que
// existen en más de un idioma ("a", "no", "me", "de", "que", "para", "por",
// "te", "se", "está"…) no cuentan para ningún lado.
// ---------------------------------------------------------------------------

// Inglés: palabras funcionales que no son palabras del español. Afuera "a",
// "no", "me" (español), "he" y "has" (del verbo haber: "he reservado").
// Suman los días y los meses: el modelo los escribe en inglés cuando piensa
// ("Thursday is December 3rd."), y en español no existen.
const DEL_INGLES = `
  the an is are was were be been will would can can't do does don't doesn't
  won't have not i i'm i'll i've i'd it it's its you you're your we we're
  our they she my this that these those there here what which of to and or
  but if so for with on at in about from yet first then now just let's
  monday tuesday wednesday thursday friday saturday sunday january february
  march april june july august september october november december
`;

// Portugués: lo mismo. Afuera "da", "dos", "das", "nos" (también son palabras
// del español), "mas" (un "más" sin tilde) y "ele" (la letra L, al deletrear).
const DEL_PORTUGUES = `
  você vocês não é um uma com ao aos pelo pela na eu isso isto esse essa ela
  muito também então vou vai tem estou seu sua meu minha agora aqui já sim
  quero posso obrigado obrigada
`;

// Español: palabras funcionales que no son del inglés ni del portugués (afuera
// "este" y "esta", que también son portugués).
const DEL_ESPANOL = `
  el la los las lo del al es un una unos unas y con en su sus mi mis le les
  muy pero hay tengo tenés tiene querés podés ya sí qué cómo cuándo dónde
  más también entonces ahora acá aquí eso ese esa porque cuando donde
`;

const lista = (palabras: string): string[] => palabras.trim().split(/\s+/);
const OTRO_IDIOMA: ReadonlySet<string> = new Set([...lista(DEL_INGLES), ...lista(DEL_PORTUGUES)]);
const ESPANOL: ReadonlySet<string> = new Set(lista(DEL_ESPANOL));

// Con menos de dos palabras del otro idioma, la oración se dice: una sola
// ("the", "is") aparece en nombres de marcas o en una frase citada.
const MINIMO_DEL_OTRO_IDIOMA = 2;
// Y por cada palabra del español tiene que haber al menos cuatro del otro
// idioma: una oración en español que cita algo en inglés lleva sus propios
// "el", "la", "es", "un", y con eso alcanza para que se diga. Con dos o tres
// del otro idioma, ninguna del español.
const DEL_OTRO_IDIOMA_POR_CADA_UNA_DEL_ESPANOL = 4;

// El nombre de la regla en la auditoría (Message.toolCalls) y en el log.
export const REGLA_DE_OTRO_IDIOMA = "oracion_en_otro_idioma";

function palabras(oracion: string): string[] {
  return (
    oracion
      // Lo citado entre comillas no cuenta: son palabras de otro (en el eval
      // del 2026-12-02, «The customer said "reservame una prueba de manejo del
      // Kwid", so the motivo is…» pasaba como español por la cita).
      .replace(/"[^"]*"|“[^”]*”|«[^»]*»/g, " ")
      // Un mail o un link no son palabras: "example.com" no es portugués.
      .replace(/\S+@\S+|https?:\/\/\S+|\bwww\.\S+/gi, " ")
      .replace(/’/g, "'")
      .toLowerCase()
      // Letras, números y apóstrofos juntos: "i10" no es "i".
      .match(/[\p{L}\p{N}_']+/gu) ?? []
  );
}

// Si la oración está escrita en otro idioma (inglés o portugués).
export function esDeOtroIdioma(oracion: string): boolean {
  let delOtro = 0;
  let delEspanol = 0;
  for (const palabra of palabras(oracion)) {
    if (OTRO_IDIOMA.has(palabra)) {
      delOtro++;
    } else if (ESPANOL.has(palabra)) {
      delEspanol++;
    }
  }
  return (
    delOtro >= MINIMO_DEL_OTRO_IDIOMA &&
    delEspanol * DEL_OTRO_IDIOMA_POR_CADA_UNA_DEL_ESPANOL <= delOtro
  );
}

// El mismo corte de oración que la salida por teléfono (salidaPorOraciones.ts):
// las dos tienen que partir igual para que lo dicho coincida con lo guardado.
const FIN_DE_ORACION = /[.!?…]+["')\]»]*\s+/g;

export function partirEnOraciones(texto: string): string[] {
  const oraciones: string[] = [];
  let desde = 0;
  for (const fin of texto.matchAll(FIN_DE_ORACION)) {
    const hasta = fin.index + fin[0].length;
    oraciones.push(texto.slice(desde, hasta));
    desde = hasta;
  }
  if (desde < texto.length) {
    oraciones.push(texto.slice(desde));
  }
  return oraciones;
}

// El texto sin las oraciones en otro idioma, y cuáles se sacaron. Si no sacó
// ninguna, el texto vuelve tal cual.
export function sinOracionesDeOtroIdioma(texto: string): {
  texto: string;
  descartadas: string[];
} {
  const descartadas: string[] = [];
  const quedan: string[] = [];
  for (const oracion of partirEnOraciones(texto)) {
    if (esDeOtroIdioma(oracion)) {
      descartadas.push(oracion.trim());
    } else {
      quedan.push(oracion);
    }
  }
  return descartadas.length === 0
    ? { texto, descartadas }
    : { texto: quedan.join("").trim(), descartadas };
}
