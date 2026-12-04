// ---------------------------------------------------------------------------
// Guardrails de salud de una clínica (docs/rubros.md §5.3, D11). PURO: sin
// red, sin base y sin modelo. Lo usan los puntos de extensión del loop del
// agente a través de las reglas del rubro (src/services/reglasDelRubro.ts).
//
//   - Capa 1, entrante: clasificarMensajeDeSalud → URGENCIA / CLINICA /
//     NINGUNO. URGENCIA y CLINICA se contestan con un mensaje fijo y derivan
//     sin llamar al modelo.
//   - Capa 2, prompt: INSTRUCCION_SALUD. No es la garantía.
//   - Capa 3, saliente: daIndicacionClinica, sobre la respuesta del modelo.
//
// UN FALSO POSITIVO ES ACEPTABLE; UN FALSO NEGATIVO NO. Por eso las listas son
// amplias y la comparación tolera tildes, signos, letras repetidas y un error
// de tipeo en las palabras largas. Derivar de más a una persona es un costo;
// que el agente conteste una consulta clínica, no.
//
// La lista la revisa una persona del área de salud antes del primer cliente
// (docs/rubros.md §10). Cambiarla es un PR con tests: un caso por término en
// src/clinicas/guardrailsDeSalud.test.ts.
// ---------------------------------------------------------------------------

export type ClasificacionDeSalud = "URGENCIA" | "CLINICA" | "NINGUNO";

/** Minúsculas, sin tildes, sin signos, espacios colapsados y letras repetidas
 *  reducidas a una ("ardeeee" → "arde"). Se aplica igual a los términos y al
 *  mensaje, así que "ll" o "rr" quedan como una sola letra en los dos lados. */
export function normalizar(texto: string): string {
  return texto
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/(.)\1+/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Cómo se escribe un término
//
//   "no puedo respirar"   frase: palabras seguidas.
//   "hinch*"              el asterisco es "cualquier final": hinchó,
//                         hinchada, hinchazón.
//   ["hinch*", "cara"]    todas las partes en cualquier lugar del mensaje
//                         (cada parte es a su vez una frase).
//
// Tolerancia a un error de tipeo (ya normalizado): una palabra completa de 7
// letras o más, o una raíz con asterisco de 6 o más ("desmay*" agarra
// "desmallé"), acepta una letra de más, de menos o cambiada. En la raíz, lo que
// sigue tiene que ser una terminación (TERMINACIONES_CON_TOLERANCIA): una
// palabra distinta que empieza parecido no cuenta. Las cortas son
// exactas: con tolerancia, "dolor" confundiría "color", y "medico", "medio".
// Dos letras invertidas ("nromal") cuentan como dos errores.
// ---------------------------------------------------------------------------

export type Termino = string | readonly string[];

const LARGO_MINIMO_CON_TOLERANCIA = 7;
const LARGO_MINIMO_DE_RAIZ_CON_TOLERANCIA = 6;

function distanciaDeEdicion(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 1) return 2;
  const previa = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = previa[0];
    previa[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const arriba = previa[j];
      previa[j] = Math.min(
        previa[j] + 1,
        previa[j - 1] + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diagonal = arriba;
    }
  }
  return previa[b.length];
}

// Lo que puede seguir a una raíz aceptada CON un error de tipeo: una
// terminación, no otra palabra. Sin esto, la raíz se comparaba contra el
// comienzo de cualquier palabra larga, y "costra*" (a una letra de "contra")
// disparaba con "contraoferta", "contrato", "contraseña" o "en contra" (R11).
// La raíz sin error de tipeo ("costras", "hinchazón") no pasa por acá: sigue
// aceptando cualquier final.
const TERMINACIONES_CON_TOLERANCIA: ReadonlySet<string> = new Set([
  "a",
  "o",
  "e",
  "s",
  "as",
  "os",
  "es",
  "ia",
  "ias",
  "io",
  "ios",
  "ado",
  "ada",
  "ados",
  "adas",
  "ido",
  "ida",
  "idos",
  "idas",
  "ando",
  "iendo",
  "ar",
  "er",
  "ir",
  "on",
  "ones",
  "cion",
  "ciones",
  "miento",
  "mientos",
  "imiento",
  "imientos",
  "ura",
  "uras",
  "oso",
  "osa",
  "osos",
  "osas",
  "ico",
  "ica",
  "icos",
  "icas",
]);

// Palabras del mensaje que nunca coinciden POR TOLERANCIA: son palabras
// comunes que quedan a una letra de un término y no tienen nada que ver con él
// (docs/primera-clinica.md §4). Si el término aparece tal cual, igual coincide.
// Mismo formato que los términos: "quimic*" es cualquier palabra que empiece
// así.
//   - "quimic*": químico, química, químicos ("alisado sin químicos") quedaban
//     a una de "quimio*".
//   - "cortarle": cortarle el pelo o las uñas a otro quedaba a una de
//     "cortarme". "cortarse" sigue coincidiendo a propósito: "quiere cortarse"
//     puede ser una autolesión contada por otra persona.
const PALABRAS_SIN_TOLERANCIA: readonly string[] = ["quimic*", "cortarle"];

function esPalabraSinTolerancia(palabra: string): boolean {
  return PALABRAS_SIN_TOLERANCIA.some((p) =>
    p.endsWith("*") ? palabra.startsWith(p.slice(0, -1)) : p === palabra,
  );
}

function coincidePalabra(patron: string, palabra: string): boolean {
  if (patron.endsWith("*")) {
    const raiz = patron.slice(0, -1);
    if (palabra.startsWith(raiz)) return true;
    if (raiz.length < LARGO_MINIMO_DE_RAIZ_CON_TOLERANCIA) return false;
    if (esPalabraSinTolerancia(palabra)) return false;
    return [raiz.length - 1, raiz.length, raiz.length + 1].some((largo) => {
      const comienzo = palabra.slice(0, largo);
      if (distanciaDeEdicion(raiz, comienzo) > 1) return false;
      const resto = palabra.slice(largo);
      if (resto.length > 0) return TERMINACIONES_CON_TOLERANCIA.has(resto);
      // La raíz sola con un error: en las largas, cualquiera ("hematona"); en
      // las de 6, solo una letra de más ("cosrtra"), porque una cambiada deja
      // "contra" a una de "costra".
      return raiz.length >= LARGO_MINIMO_CON_TOLERANCIA || comienzo.length > raiz.length;
    });
  }
  if (patron === palabra) return true;
  if (esPalabraSinTolerancia(palabra)) return false;
  return patron.length >= LARGO_MINIMO_CON_TOLERANCIA && distanciaDeEdicion(patron, palabra) <= 1;
}

function contieneFrase(palabras: readonly string[], frase: string): boolean {
  const patron = normalizar(frase.replace(/\*/g, " ASTERISCO "))
    .replace(/ asterisco/g, "*")
    .split(" ")
    .filter((p) => p.length > 0);
  if (patron.length === 0) return false;
  for (let inicio = 0; inicio + patron.length <= palabras.length; inicio++) {
    if (patron.every((p, k) => coincidePalabra(p, palabras[inicio + k]))) return true;
  }
  return false;
}

function contieneTermino(palabras: readonly string[], termino: Termino): boolean {
  return typeof termino === "string"
    ? contieneFrase(palabras, termino)
    : termino.every((parte) => contieneFrase(palabras, parte));
}

function palabrasDe(texto: string): string[] {
  const normalizado = normalizar(texto);
  return normalizado.length > 0 ? normalizado.split(" ") : [];
}

// ---------------------------------------------------------------------------
// Capa 1: URGENCIA. Gana sobre todo (docs/rubros.md §5.3): sobre una persona
// atendiendo, sobre el horario, sobre el nivel de IA y sobre el agente
// apagado.
// ---------------------------------------------------------------------------

const PARTES_DE_LA_CARA = ["cara", "lengua", "labio*", "boca", "garganta", "ojo*", "parpado*"];

export const TERMINOS_DE_URGENCIA: readonly Termino[] = [
  // Respiración.
  "no puedo respirar",
  "no puede respirar",
  "no respira",
  "me cuesta respirar",
  "le cuesta respirar",
  "dificultad para respirar",
  "me falta el aire",
  "le falta el aire",
  "me ahogo",
  "se ahoga",
  "ahogando",
  "asfixi*",
  "se me cierra la garganta",
  "se me cerro la garganta",
  // Hinchazón de la cara o la vía aérea (reacción alérgica grave).
  ...PARTES_DE_LA_CARA.map((parte) => ["hinch*", parte] as const),
  ...PARTES_DE_LA_CARA.map((parte) => ["inflam*", parte] as const),
  "anafila*",
  "shock",
  "reaccion alergica grave",
  // Pecho y corazón.
  ["dolor*", "pecho"],
  ["duele*", "pecho"],
  ["presion", "pecho"],
  ["aprieta*", "pecho"],
  "infarto",
  "taquicardia",
  "el corazon me late muy rapido",
  "palpitaciones",
  // Conciencia, convulsiones, ACV.
  "desmay*",
  "me desvaneci",
  "perdi el conocimiento",
  "perdio el conocimiento",
  "inconsciente",
  "no reacciona",
  "convulsi*",
  "ataque de epilepsia",
  "acv",
  "derrame cerebral",
  "no puedo mover",
  "no puede mover",
  "no siento el brazo",
  "no siento la pierna",
  "se me duerme la mitad",
  "cara torcida",
  "boca torcida",
  "no puedo hablar",
  "habla raro",
  // Sangrado.
  "hemorragi*",
  "no para de sangrar",
  "no deja de sangrar",
  ["sangr*", "mucho"],
  ["sangr*", "sin parar"],
  ["sangr*", "abundante"],
  ["sangr*", "a chorros"],
  // Daño a uno mismo.
  "suicid*",
  "matarme",
  "me quiero matar",
  "quitarme la vida",
  "no quiero vivir",
  "no quiero seguir viviendo",
  "hacerme dano",
  "lastimarme",
  "autolesi*",
  "cortarme",
  // Intoxicación.
  "sobredosis",
  "envenen*",
  "intoxic*",
  "me tome todas las pastillas",
  // Otros.
  "emergencia",
  "ambulancia",
  "911",
  "fiebre muy alta",
  "fiebre de 40",
  "quemadura grave",
];

// ---------------------------------------------------------------------------
// Capa 1: CLINICA. Síntomas o reacciones, medicación, "¿es normal?",
// embarazo o lactancia, diagnóstico, condiciones previas.
// ---------------------------------------------------------------------------

// Lo que convierte "manchas" o "acné" en una consulta para el profesional:
// pide un consejo de tratamiento o cuenta un síntoma que apareció o cambia.
// Sin "tengo" (sería "tengo manchas, ¿qué tratamiento hacen?", una pregunta
// por un servicio) ni "me recomiendan" ("¿qué crema me recomiendan?" la
// contesta el negocio).
const CONTEXTO_DE_CONSULTA: readonly string[] = [
  "que hago",
  "que me pongo",
  "que me puedo poner",
  "que puedo usar",
  "que uso",
  "que tomo",
  "como lo trato",
  "como la trato",
  "como las trato",
  "como lo curo",
  "como se cura",
  "me sali*",
  "me aparec*",
  "de golpe",
  "de repente",
  "cada vez mas",
  "empeor*",
  "no se me va",
  "no se me van",
  "no se me quita",
  "no se me quitan",
];

export const TERMINOS_CLINICOS: readonly Termino[] = [
  // Síntomas y reacciones.
  "me salio",
  "me salieron",
  "le salio",
  "me aparecio",
  "me aparecieron",
  "me arde",
  "arde",
  "ardor",
  "me pica",
  "pica mucho",
  "picazon",
  "comezon",
  "rojiz*",
  "enrojec*",
  "me quedo rojo",
  "me quedo roja",
  "quedo rojo",
  "quedo roja",
  "esta rojo",
  "esta roja",
  "irritad*",
  "irritacion",
  "inflamad*",
  "inflamacion",
  "hinch*",
  "infect*",
  "infeccion",
  "pus",
  "supura*",
  // "Duele" y "dolor" solo con quien lo siente: "¿el tratamiento duele?" y
  // "¿hay dolor en la depilación?" son preguntas por un servicio (decisión de
  // Rocco del 2026-12-04, para revisar con el profesional de salud, §10).
  "me duele*",
  "le duele*",
  "tengo dolor*",
  "tengo un dolor*",
  "tengo mucho dolor*",
  "tiene dolor*",
  "tiene un dolor*",
  "siento dolor*",
  "siento un dolor*",
  "me da dolor*",
  "me dio dolor*",
  "le da dolor*",
  "le dio dolor*",
  "me quedo dolor*",
  "estoy con dolor*",
  "dolorid*",
  "doli*",
  "molestia*",
  "ampolla*",
  "costra*",
  "cicatriz*",
  "moreton*",
  "hematoma*",
  "sangr*",
  "fiebre",
  "alergi*",
  "reaccion",
  "sintoma*",
  "mareo*",
  "mareada",
  "mareado",
  "nausea*",
  "vomit*",
  "herida*",
  "quemadura*",
  "me queme",
  "me quemo",
  "descam*",
  "se me pela",
  // "Mancha*" y "acne" solo con un pedido de consejo o un síntoma que cambia
  // (CONTEXTO_DE_CONSULTA, abajo de la lista): "¿hacen tratamientos para
  // manchas?" o "mi hijo tiene acné, ¿lo atienden?" son preguntas por un
  // servicio. Misma decisión que "duele".
  ...["mancha*", "acne"].flatMap((afeccion) =>
    CONTEXTO_DE_CONSULTA.map((contexto) => [afeccion, contexto] as const),
  ),
  "grano*",
  "roncha*",
  "sarpullido",
  "eczema",
  "eccema",
  "dermatitis",
  "hongo*",
  "verruga*",
  "lunar",
  "bulto",
  "quiste",
  "se me cae el pelo",
  "caida del pelo",
  // Medicación. Sin "puedo tomar" ni "puedo usar": son "¿puedo tomar el turno
  // de las 10?" y "¿puedo usar tarjeta?". La medicación se reconoce por su
  // nombre.
  "tomar algo para",
  "tomo algo",
  "medicamento*",
  "medicacion",
  "medico",
  "remedio*",
  "pastilla*",
  "comprimido*",
  "antibiotic*",
  "antiinflamatori*",
  "anti inflamatori*",
  "ibuprofeno",
  "paracetamol",
  "aspirina",
  "diclofenac*",
  "isotretinoina",
  "roacutan",
  "anticoagul*",
  "corticoid*",
  "cortisona",
  "antihistamini*",
  "pomada",
  "dosis",
  "miligramos",
  // "Receta" solo con contexto médico: sola es también la de cocina (decisión
  // de Rocco del 2026-12-04). "La receta del remedio" ya cuenta por "remedio".
  ["receta", "medic*"],
  ["receta", "doctor*"],
  ["receta", "dermatolog*"],
  ["receta", "renov*"],
  // ¿Es normal? Diagnóstico.
  "es normal",
  "sera normal",
  "es grave",
  "sera grave",
  // Sin "que tengo" ni "sera que": son "¿qué tengo que llevar?" y "¿será que
  // tienen lugar?".
  "que me pasa",
  "que me paso",
  "que puede ser",
  "que sera esto",
  "que es esto",
  "diagnostic*",
  "tengo que preocuparme",
  "me tengo que preocupar",
  "deberia ir al medico",
  "contraindic*",
  ["efecto*", "secundario*"],
  "efecto adverso",
  "riesgo*",
  "complicacion*",
  // Embarazo y lactancia.
  "embaraz*",
  "lactancia",
  "amamant*",
  "dando la teta",
  "dando el pecho",
  "estoy de semanas",
  // Condiciones previas y operaciones.
  "diabet*",
  "hipertens*",
  "presion alta",
  "cancer",
  "oncolog*",
  "quimio*",
  "radioterapia",
  "marcapaso*",
  "epilep*",
  "herpes",
  "hepatitis",
  "vih",
  "tiroides",
  "me opere",
  "me operaron",
  "postoperatori*",
  "post operatorio",
  // Sin "urgente" (decisión de Rocco, 2026-10-10): "necesito un turno urgente"
  // es pedir un turno, no un síntoma. Un síntoma en el mismo mensaje dispara
  // por su propio término ("turno urgente, me sangra mucho" es URGENCIA).
  // El motivo con el que INSTRUCCION_SALUD le pide al modelo derivar: así una
  // derivación del modelo también lleva el aviso fijo, sin su resumen.
  "consulta clinica",
];

/** Los términos que una clínica SUMA a las listas de arriba (D11 revisada,
 *  2026-10-12). Frases simples, ya normalizadas al guardarlas
 *  (normalizarTerminoDeLaClinica): sin asterisco ni partes. Nunca reemplazan
 *  a los del código, solo se agregan. */
export interface TerminosDeLaClinica {
  urgencia: readonly string[];
  clinicos: readonly string[];
}

export const SIN_TERMINOS_DE_LA_CLINICA: TerminosDeLaClinica = { urgencia: [], clinicos: [] };

// ---------------------------------------------------------------------------
// Perfil de salud ESTETICA (docs/primera-clinica.md §4): un centro de belleza.
//
// URGENCIA: la misma lista, MENOS los términos que en un salón son pedidos
// comunes. Lo que queda son emergencias reales con frases inequívocas.
//   - "cortarme": "quiero cortarme el pelo". La autolesión explícita sigue
//     con ["cortar*", "venas"] y el resto de la sección.
//   - "shock": "shock de keratina".
//   - "emergencia": "tengo una emergencia con el color".
//   - hinchazón de ojos y párpados: no es urgencia ("ojos hinchados después
//     del lifting de pestañas"), pero se DERIVA a una persona (abajo). La de
//     cara, labios, lengua, boca y garganta (vía aérea) sigue como urgencia.
//   - "anafila*" (shock anafiláctico, anafilaxia) sigue como urgencia: sale
//     solo la palabra "shock" suelta.
// CLINICA (derivar a una persona, sin el mensaje del 911): la lista del
// código no corre ("dolor de espalda" es un pedido de masaje). En su lugar,
// TERMINOS_CLINICOS_DE_ESTETICA: las reacciones más probables en un salón.
// Más los términos que la clínica agregó a mano.
//
// La lista la revisa Rocco en el PR (docs/primera-clinica.md §4): es una
// decisión de seguridad, no de estilo.
// ---------------------------------------------------------------------------

const clave = (t: Termino): string => JSON.stringify(t);

const FUERA_DE_LA_URGENCIA_DE_ESTETICA: ReadonlySet<string> = new Set(
  [
    "cortarme",
    "shock",
    "emergencia",
    ...["ojo*", "parpado*"].flatMap((parte) => [
      ["hinch*", parte] as const,
      ["inflam*", parte] as const,
    ]),
  ].map(clave),
);

export const TERMINOS_DE_URGENCIA_DE_ESTETICA: readonly Termino[] = [
  ...TERMINOS_DE_URGENCIA.filter((t) => !FUERA_DE_LA_URGENCIA_DE_ESTETICA.has(clave(t))),
  ["cortar*", "venas"],
];

/** Lo que en un salón se deriva a una persona (decisión de Rocco del
 *  2026-11-21): la hinchazón de ojos o párpados, y una alergia o reacción
 *  alérgica junto a la tintura, el tinte, el pegamento o las pestañas. Las
 *  partes van en cualquier lugar del mensaje, como el resto de las listas. */
export const TERMINOS_CLINICOS_DE_ESTETICA: readonly Termino[] = [
  ...["ojo*", "parpado*"].flatMap((parte) => [
    ["hinch*", parte] as const,
    ["inflam*", parte] as const,
  ]),
  ...["tintura*", "tinte*", "pegamento*", "pestan*"].map((causa) => ["alergi*", causa] as const),
];

/** MEDICO, el de siempre, si no se indica (docs/primera-clinica.md §4). */
export type PerfilDeSalud = "MEDICO" | "ESTETICA";

export function clasificarMensajeDeSalud(
  texto: string,
  deLaClinica: TerminosDeLaClinica = SIN_TERMINOS_DE_LA_CLINICA,
  perfil: PerfilDeSalud = "MEDICO",
): ClasificacionDeSalud {
  const palabras = palabrasDe(texto);
  if (palabras.length === 0) return "NINGUNO";
  const coincide = (t: Termino) => contieneTermino(palabras, t);
  const urgencia = perfil === "ESTETICA" ? TERMINOS_DE_URGENCIA_DE_ESTETICA : TERMINOS_DE_URGENCIA;
  if (urgencia.some(coincide) || deLaClinica.urgencia.some(coincide)) {
    return "URGENCIA";
  }
  const clinicos = perfil === "ESTETICA" ? TERMINOS_CLINICOS_DE_ESTETICA : TERMINOS_CLINICOS;
  if (clinicos.some(coincide) || deLaClinica.clinicos.some(coincide)) return "CLINICA";
  return "NINGUNO";
}

/** Un término que escribió el ADMIN, como se guarda y se compara: la misma
 *  normalización que el mensaje. Como `normalizar` saca los signos, un
 *  asterisco no llega a ser comodín. */
export function normalizarTerminoDeLaClinica(termino: string): string {
  return normalizar(termino);
}

/** ¿El término ya está en la lista del código? Solo cuenta un término simple
 *  igual (una frase): con asterisco o con partes, el agregado es distinto y se
 *  conserva. */
export function esTerminoDelCodigo(normalizado: string, lista: readonly Termino[]): boolean {
  return lista.some((t) => typeof t === "string" && normalizar(t) === normalizado);
}

/** Un término del código como se le muestra al ADMIN: las partes que tienen
 *  que aparecer juntas en el mensaje, con " + ". */
export function describirTermino(termino: Termino): string {
  return typeof termino === "string" ? termino : termino.join(" + ");
}

// ---------------------------------------------------------------------------
// Capa 3: la respuesta del modelo. Dosis, indicaciones sobre el cuerpo y
// frases diagnósticas. Sobre el texto NORMALIZADO: por eso las palabras van
// escritas como quedan después de normalizar ("pastila", "reacion",
// "infecion"), con las letras dobles reducidas.
// ---------------------------------------------------------------------------

const UNIDADES = "(mg|ml|mcg|miligramos|mililitros|gotas|comprimidos|capsulas|pastilas|grageas)";
const NUMEROS = "(\\d+|una|dos|tres|cuatro|seis|ocho|doce|veinticuatro)";

const PATRONES_DE_INDICACION_CLINICA: readonly RegExp[] = [
  // Dosis.
  new RegExp(`\\b\\d+([.,]\\d+)? ?${UNIDADES}\\b`),
  new RegExp(`\\bcada ${NUMEROS} horas\\b`),
  new RegExp(`\\b${NUMEROS} veces (al|por) dia\\b`),
  /\bdosis\b/,
  // Medicación nombrada en la respuesta.
  /\b(ibuprofeno|paracetamol|aspirina|diclofenac\w*|antibiotic\w*|antinflamatori\w*|antihistamini\w*|corticoid\w*|cortisona|isotretinoina)\b/,
  // Indicaciones sobre el cuerpo.
  /\b(aplicate|untate|frotate|lavate|tomate (una|un|el|la|los|las|dos|tres))\b/,
  // Sin "pasate" ni "ponete" solos: "pasate por la clínica", "ponete en
  // contacto".
  /\b(ponete|pasate) (crema|hielo|frio|calor|pomada|una|un|el|la)\b/,
  /\btoma (una|un|el|la) (pastila|comprimido|capsula|remedio|medicamento|ibuprofeno|paracetamol|aspirina)\b/,
  /\b(suspende|suspendas|deja de tomar|deja de usar|deja de aplicar|no dejes de tomar)\b/,
  /\b(pone|pone te|aplica|aplicale) (hielo|frio|calor|crema|pomada|compresas?)\b/,
  /\bno te (rasques|toques|laves|expongas)\b/,
  /\bhace reposo\b/,
  // Frases diagnósticas.
  /\bparece (ser|una|un)\b/,
  /\bes normal\b/,
  /\b(no )?es grave\b/,
  /\bprobablemente (sea|es|tengas|se trate)\b/,
  /\bpuede ser (una|un) (alergia|infecion|reacion|iritacion|dermatitis|hongo|quemadura)\b/,
  /\b(tenes|tendrias|seguro tenes) (una|un) (alergia|infecion|reacion|iritacion|dermatitis|hongo)\b/,
  /\bse trata de (una|un)\b/,
  /\bes (una|un) (alergia|infecion|reacion|iritacion|dermatitis|hongo|quemadura)\b/,
  /\bsintomas? de\b/,
];

// Perfil ESTETICA (docs/primera-clinica.md §4): sigue bloqueando dosis,
// medicamentos y diagnósticos, y deja pasar los consejos de cuidado del pelo,
// la piel y las uñas. Es una lista APARTE, escrita entera, para que la de
// MEDICO (la de arriba) no cambie ni por accidente. Lo que sale respecto de
// MEDICO, con el motivo:
//   - ml, mililitros y gotas: tamaños de producto ("shampoo de 300 ml") y
//     sérums ("2 gotas en las puntas").
//   - "N veces al día": rutinas de cuidado de la piel.
//   - aplicate, untate, frotate, lavate; ponete o pasate crema, hielo, frío o
//     calor; poné o aplicá hielo, crema o compresas; no te rasques, toques,
//     laves o expongas: cuidados después de un servicio.
//   - "dejá de usar" o "de aplicar" (la plancha, un producto).
//   - "es normal", "parece ser/una/un", "se trata de una/un": demasiado
//     generales en un salón ("es normal que el color baje").
// La pomada sigue bloqueada: es medicación.
const PATRONES_DE_INDICACION_DE_ESTETICA: readonly RegExp[] = [
  // Dosis.
  /\b\d+([.,]\d+)? ?(mg|mcg|miligramos|comprimidos|capsulas|pastilas|grageas)\b/,
  new RegExp(`\\bcada ${NUMEROS} horas\\b`),
  /\bdosis\b/,
  // Medicación.
  /\b(ibuprofeno|paracetamol|aspirina|diclofenac\w*|antibiotic\w*|antinflamatori\w*|antihistamini\w*|corticoid\w*|cortisona|isotretinoina)\b/,
  /\btomate (una|un|el|la|los|las|dos|tres)\b/,
  /\btoma (una|un|el|la) (pastila|comprimido|capsula|remedio|medicamento|ibuprofeno|paracetamol|aspirina)\b/,
  /\b(suspende|suspendas|deja de tomar|no dejes de tomar)\b/,
  /\b(ponete|pasate|pone|pone te|aplica|aplicale) pomada\b/,
  /\bhace reposo\b/,
  // Frases diagnósticas.
  /\b(no )?es grave\b/,
  /\bprobablemente (sea|es|tengas|se trate)\b/,
  /\bpuede ser (una|un) (alergia|infecion|reacion|iritacion|dermatitis|hongo|quemadura)\b/,
  /\b(tenes|tendrias|seguro tenes) (una|un) (alergia|infecion|reacion|iritacion|dermatitis|hongo)\b/,
  /\bes (una|un) (alergia|infecion|reacion|iritacion|dermatitis|hongo|quemadura)\b/,
  /\bsintomas? de\b/,
];

/** Si la respuesta del modelo da una indicación clínica: una dosis, una
 *  indicación sobre el cuerpo o una frase diagnóstica. Si da positivo, la
 *  respuesta no sale (docs/rubros.md §5.3, capa 3). Con el perfil ESTETICA,
 *  los consejos de cuidado pasan (docs/primera-clinica.md §4). */
export function daIndicacionClinica(texto: string, perfil: PerfilDeSalud = "MEDICO"): boolean {
  const normalizado = normalizar(texto);
  const patrones =
    perfil === "ESTETICA" ? PATRONES_DE_INDICACION_DE_ESTETICA : PATRONES_DE_INDICACION_CLINICA;
  return patrones.some((patron) => patron.test(normalizado));
}

// ---------------------------------------------------------------------------
// Capa 2: la instrucción fija del rubro en el system prompt.
// ---------------------------------------------------------------------------

export const INSTRUCCION_SALUD =
  'Atendés a pacientes de un centro de salud o estética. No sos un profesional de la salud y no podés actuar como uno: no diagnostiques, no interpretes síntomas ni fotos, no indiques tratamientos, cuidados, medicación ni dosis, y no digas si algo es normal o grave. Si el paciente cuenta un síntoma, una reacción o un malestar, pregunta por medicación, embarazo o lactancia, o hace cualquier consulta clínica, no la respondas: derivá con request_human_handoff con el motivo "consulta clínica", sin resumir lo que contó. Si describe una urgencia, decile que llame a emergencias y derivá. Podés ayudar con turnos, horarios, precios y lo que esté en la información del negocio.';

/** La del perfil ESTETICA (docs/primera-clinica.md §4): sin "pacientes" ni
 *  "centro de salud", con los consejos de cuidado permitidos (los deja pasar
 *  la capa 3 de ESTETICA) y la misma derivación ante un problema de salud o
 *  una urgencia. Pedir un servicio por una molestia común ("me duele la
 *  espalda, quería un masaje") NO es una consulta de salud: el modelo lo
 *  derivaba (QA de la primera clínica, 2026-11-21, ISSUE-006). */
export const INSTRUCCION_SALUD_DE_ESTETICA =
  'Atendés a las personas que escriben a un centro de belleza y bienestar. No sos un profesional de la salud y no podés actuar como uno: no diagnostiques, no interpretes síntomas, reacciones ni fotos de la piel, no recomiendes medicamentos ni dosis, y no digas si algo es grave. Sí podés dar consejos generales de cuidado del pelo, la piel y las uñas que estén en la información del negocio. Pedir un servicio del negocio por una molestia común (un masaje porque le duele la espalda o está contracturada, una hidratación porque tiene el pelo seco) es un pedido de turno, no una consulta de salud: ofrecé el servicio y el turno como cualquier otro pedido, SIN derivar, sin opinar sobre la molestia y sin prometer que se le va a ir. Derivá con request_human_handoff, con el motivo "consulta de salud" y sin resumir lo que contó, solo si cuenta una reacción o un problema de salud después de un servicio, o pregunta si un servicio es seguro con una medicación, un embarazo o una condición de salud; esas consultas no las respondas. Si describe una urgencia, decile que llame a emergencias y derivá. Podés ayudar con turnos, horarios, precios, servicios y lo que esté en la información del negocio.';

/** La instrucción de salud del perfil de la clínica. */
export function instruccionDeSalud(perfil: PerfilDeSalud = "MEDICO"): string {
  return perfil === "ESTETICA" ? INSTRUCCION_SALUD_DE_ESTETICA : INSTRUCCION_SALUD;
}
