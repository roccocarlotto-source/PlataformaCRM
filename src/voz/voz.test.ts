import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import {
  avisoInicial,
  FRASE_SIN_AUDIO,
  idDeLaLlamada,
  LARGO_MAXIMO_DE_LO_DICHO,
  loQueDijoElCliente,
  loQueYaEscucho,
} from "../controllers/voz.controller";
import { motivoParaNoResponder, MENSAJE_LLAMADA } from "../services/conversationReply.service";
import { armarSystemPrompt } from "../services/agentOrchestration.service";
import { datosQueFaltanParaActuar, TOOLS_FUERA_DE_VOZ } from "../services/agentTools.service";
import { esNombreProvisorio } from "../utils/nombreProvisorio";
import { buscarAccesoDeVoz, hashDelSecretoDeVoz, leerAccesosDeVoz } from "./accesos";
import {
  crearEsperaDeVoz,
  elegirFrase,
  FRASES_GENERICAS,
  FRASES_POR_HERRAMIENTA,
  MAXIMO_DE_FRASES_POR_TURNO,
  type EstadoDeLaEspera,
  SILENCIO_ANTES_DE_UNA_FRASE_MS,
} from "./esperaDeVoz";
import {
  conNotaDeVoz,
  INSTRUCCION_CANAL_DE_VOZ,
  NOTA_DE_VOZ_PARA_GUARDAR_DATOS,
} from "./instrucciones";
import { crearSalidaPorOraciones, finDelProximoTramo, restoDespuesDe } from "./salidaPorOraciones";
import { SIN_HERRAMIENTAS_DE_LA_PLATAFORMA } from "./accionesDeLaLlamada";
import { chunkDeCierre, chunkDeTexto } from "./sse";
import { claveDelTurno, digitosDelLlamante, FRASE_DE_PROBLEMA } from "./turnoDeVoz.service";
import { crearRegistroDeTurnos, loQueFalta, TurnoEnCurso } from "./turnosEnCurso";

const ORG = "11111111-1111-4111-8111-111111111111";
const AGENTE = "22222222-2222-4222-8222-222222222222";

afterEach(() => {
  mock.timers.reset();
});

// --- accesos ---------------------------------------------------------------

test("el acceso se encuentra por el hash del secreto, y solo con el exacto", () => {
  const acceso = {
    hash: hashDelSecretoDeVoz("secreto"),
    organizationId: ORG,
    agentId: AGENTE,
    numero: "+59829000000",
  };
  assert.equal(buscarAccesoDeVoz([acceso], "secreto"), acceso);
  assert.equal(buscarAccesoDeVoz([acceso], "secreto "), null);
  assert.equal(buscarAccesoDeVoz([], "secreto"), null);
});

test("una lista de accesos rota se rechaza", () => {
  assert.deepEqual(leerAccesosDeVoz("[]"), []);
  assert.throws(() => leerAccesosDeVoz("no es json"));
  assert.throws(() => leerAccesosDeVoz('[{"hash":"corto"}]'));
});

// --- oraciones -------------------------------------------------------------

function salidaDePrueba(revisar: (acumulado: string) => boolean = () => true) {
  const dichos: string[] = [];
  const salida = crearSalidaPorOraciones({
    decir: (texto) => dichos.push(texto),
    formatear: (texto) => texto.replace(/\*/g, ""),
  });
  salida.empezarRonda(revisar);
  return { dichos, salida };
}

test("el texto sale de a oraciones, sin esperar al final", () => {
  const { dichos, salida } = salidaDePrueba();
  salida.agregar("Hola");
  salida.agregar(", tenemos dos.");
  assert.deepEqual(dichos, []);
  salida.agregar(" ¿Cuál");
  assert.deepEqual(dichos, ["Hola, tenemos dos. "]);
  const dicho = salida.cerrar("Hola, tenemos dos. ¿Cuál querés?");
  assert.deepEqual(dichos, ["Hola, tenemos dos. ", "¿Cuál querés?"]);
  assert.equal(dicho, "Hola, tenemos dos. ¿Cuál querés?");
});

test("los decimales de un precio no cortan la oración", () => {
  assert.equal(finDelProximoTramo("Sale USD 12.500 con todo"), -1);
});

test("una oración larga se corta en la coma", () => {
  const larga = `${"a".repeat(70)}, ${"b".repeat(20)}`;
  assert.equal(finDelProximoTramo(larga), 72);
  assert.equal(finDelProximoTramo("corta, sin punto"), -1);
});

test("un tramo que no pasa la revisión no se dice, ni lo que sigue", () => {
  const { dichos, salida } = salidaDePrueba((acumulado) => !acumulado.includes("secreto"));
  salida.agregar("Hola. Te cuento el secreto. Y más. ");
  assert.deepEqual(dichos, ["Hola. "]);
  const dicho = salida.cerrar("Eso no te lo puedo compartir.");
  assert.deepEqual(dichos, ["Hola. ", "Eso no te lo puedo compartir."]);
  assert.equal(dicho, "Hola. Eso no te lo puedo compartir.");
});

test("la revisión mira todo lo dicho, no solo la última oración", () => {
  const revisados: string[] = [];
  const { salida } = salidaDePrueba((acumulado) => {
    revisados.push(acumulado);
    return true;
  });
  salida.agregar("Uno. Dos. ");
  salida.empezarRonda((acumulado) => {
    revisados.push(acumulado);
    return true;
  });
  salida.agregar("Tres. ");
  assert.deepEqual(revisados, ["Uno.", "Uno. Dos.", "Uno. Dos. Tres."]);
});

test("una etiqueta inventada se retiene hasta el cierre", () => {
  const { dichos, salida } = salidaDePrueba();
  salida.agregar("<respuesta>Hola. Sí tenemos. ");
  assert.deepEqual(dichos, []);
  salida.cerrar("Hola. Sí tenemos.");
  assert.deepEqual(dichos, ["Hola. Sí tenemos."]);
});

test("lo escrito antes de una herramienta queda en lo dicho", () => {
  const { dichos, salida } = salidaDePrueba();
  salida.agregar("Me fijo. Y ");
  salida.empezarRonda(() => true);
  salida.agregar("Hay dos.");
  assert.equal(salida.cerrar("Hay dos."), "Me fijo. Hay dos.");
  assert.deepEqual(dichos, ["Me fijo. ", "Hay dos."]);
});

test("el cierre no repite lo dicho aunque cambien los espacios o el formato", () => {
  const { dichos, salida } = salidaDePrueba();
  salida.agregar("El *Kwid* está. Sale ");
  salida.cerrar("El Kwid  está.\nSale caro.");
  assert.deepEqual(dichos, ["El Kwid está. ", "Sale caro."]);
  assert.equal(restoDespuesDe("Hola  mundo", "Hola mu"), "ndo");
  assert.equal(restoDespuesDe("Otra cosa", "Hola"), null);
});

test("cerrar dos veces no vuelve a decir nada", () => {
  const { dichos, salida } = salidaDePrueba();
  salida.cerrar("Listo.");
  salida.cerrar("Otra cosa.");
  salida.agregar("Y esto. ");
  assert.deepEqual(dichos, ["Listo."]);
});

// --- frases de espera ------------------------------------------------------

const SILENCIO = SILENCIO_ANTES_DE_UNA_FRASE_MS;
const AGENDA = FRASES_POR_HERRAMIENTA.get_availability!;

function esperaDePrueba(
  delTurnoAnterior: ReadonlySet<string> = new Set(),
  continuarDe?: EstadoDeLaEspera,
  conReloj = true,
) {
  if (conReloj) mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const dichas: string[] = [];
  const espera = crearEsperaDeVoz({
    decir: (f) => dichas.push(f),
    delTurnoAnterior,
    continuarDe,
  });
  return { dichas, espera };
}

// De a 1 s: el reloj simulado no dispara una espera que se programa dentro del
// mismo tick.
function pasar(ms: number): void {
  for (let i = 0; i < ms; i += 1_000) mock.timers.tick(Math.min(1_000, ms - i));
}

test("sin texto ni herramientas: una genérica a los 3 s de silencio, otra 3 s después y ninguna más", () => {
  assert.equal(SILENCIO, 3_000);
  assert.equal(MAXIMO_DE_FRASES_POR_TURNO, 2);
  const { dichas, espera } = esperaDePrueba();
  mock.timers.tick(SILENCIO - 1);
  assert.deepEqual(dichas, []);
  mock.timers.tick(1);
  assert.deepEqual(dichas, [FRASES_GENERICAS[0]]);
  mock.timers.tick(SILENCIO - 1);
  assert.equal(dichas.length, 1);
  mock.timers.tick(1);
  assert.deepEqual(dichas, [FRASES_GENERICAS[0], FRASES_GENERICAS[1]]);
  pasar(60_000);
  assert.equal(dichas.length, 2);
  assert.deepEqual(espera.dichas(), dichas);
  espera.parar();
});

test("un turno sin herramientas que contesta en menos de 3 s no dice ninguna frase antes de la respuesta", () => {
  // La llamada del 2026-11-30: "un momento..." a los 1,5 s y la respuesta a los 1,8 s.
  const { dichas, espera } = esperaDePrueba();
  mock.timers.tick(1_800);
  espera.escribiendo();
  espera.huboTexto();
  espera.parar();
  pasar(10_000);
  assert.deepEqual(dichas, []);
});

test("al empezar una herramienta sale su frase en el momento, aunque el modelo acabe de hablar", () => {
  // El turno de "¿hacen service?": texto a 1 s, herramientas, y la respuesta a 3,7 s.
  const { dichas, espera } = esperaDePrueba();
  mock.timers.tick(1_000);
  espera.huboTexto();
  mock.timers.tick(200);
  espera.empezoHerramienta("get_service_types");
  assert.deepEqual(dichas, [AGENDA[0]]);
  espera.terminoHerramienta();
  // Las herramientas que siguen en el mismo turno no dicen otra.
  espera.empezoHerramienta("get_availability");
  espera.terminoHerramienta();
  espera.empezoHerramienta("create_booking");
  assert.deepEqual(dichas, [AGENDA[0]]);
  // La respuesta llega en la ronda siguiente: ninguna frase más.
  mock.timers.tick(2_500);
  espera.huboTexto();
  espera.parar();
  pasar(10_000);
  assert.deepEqual(dichas, [AGENDA[0]]);
});

test("después de la de herramienta, la de seguridad recién con 3 s de silencio, y como mucho dos", () => {
  const { dichas, espera } = esperaDePrueba();
  espera.empezoHerramienta("search_vehicles");
  assert.deepEqual(dichas, [FRASES_POR_HERRAMIENTA.search_vehicles![0]]);
  mock.timers.tick(SILENCIO - 1);
  assert.equal(dichas.length, 1);
  mock.timers.tick(1);
  assert.deepEqual(dichas, [FRASES_POR_HERRAMIENTA.search_vehicles![0], FRASES_GENERICAS[0]]);
  pasar(60_000);
  assert.equal(dichas.length, 2);
  espera.parar();
});

test("si el modelo está escribiendo, la de seguridad espera: el silencio cuenta desde lo último que escribió", () => {
  const { dichas, espera } = esperaDePrueba();
  mock.timers.tick(2_000);
  espera.escribiendo();
  mock.timers.tick(SILENCIO - 1);
  assert.deepEqual(dichas, []);
  espera.escribiendo();
  mock.timers.tick(SILENCIO - 1);
  assert.deepEqual(dichas, []);
  mock.timers.tick(1);
  assert.deepEqual(dichas, [FRASES_GENERICAS[0]]);
  espera.parar();
});

test("si el texto no para, no hay frases", () => {
  const { dichas, espera } = esperaDePrueba();
  for (let i = 0; i < 20; i++) {
    mock.timers.tick(1_000);
    espera.huboTexto();
  }
  assert.deepEqual(dichas, []);
  espera.parar();
  pasar(60_000);
  assert.deepEqual(dichas, []);
});

test("una herramienta sin frase propia no dice nada al empezar; la cubre la de seguridad", () => {
  const { dichas, espera } = esperaDePrueba();
  mock.timers.tick(1_000);
  espera.huboTexto();
  espera.empezoHerramienta("request_human_handoff");
  espera.empezoHerramienta("get_contact_info");
  assert.deepEqual(dichas, []);
  mock.timers.tick(SILENCIO);
  assert.deepEqual(dichas, [FRASES_GENERICAS[0]]);
  // Y si después corre una con frase, todavía hay lugar para la suya.
  espera.empezoHerramienta("get_availability");
  assert.deepEqual(dichas, [FRASES_GENERICAS[0], AGENDA[0]]);
  espera.parar();
});

test("dos turnos de agenda seguidos: el segundo dice otra variante, no la misma", () => {
  const uno = esperaDePrueba();
  uno.espera.empezoHerramienta("get_availability");
  uno.espera.parar();
  mock.timers.reset();
  const dos = esperaDePrueba(new Set(uno.espera.dichas()));
  dos.espera.empezoHerramienta("get_service_types");
  assert.deepEqual(dos.dichas, [AGENDA[1]]);
  dos.espera.parar();
  mock.timers.reset();
  // Con todas las variantes usadas, una genérica; sin ninguna libre, callado.
  const tres = esperaDePrueba(new Set(AGENDA));
  tres.espera.empezoHerramienta("get_availability");
  assert.deepEqual(tres.dichas, [FRASES_GENERICAS[0]]);
  tres.espera.parar();
  mock.timers.reset();
  const cuatro = esperaDePrueba(new Set([...AGENDA, ...FRASES_GENERICAS]));
  cuatro.espera.empezoHerramienta("get_availability");
  pasar(60_000);
  assert.deepEqual(cuatro.dichas, []);
  cuatro.espera.parar();
});

test("no repite ni las del turno ni las del anterior, y sin una libre se calla", () => {
  const anterior = new Set([FRASES_GENERICAS[0], FRASES_GENERICAS[1]]);
  const uno = esperaDePrueba(anterior);
  pasar(2 * SILENCIO);
  assert.deepEqual(uno.dichas, [FRASES_GENERICAS[2], FRASES_GENERICAS[3]]);
  uno.espera.parar();
  mock.timers.reset();

  const todas = new Set(FRASES_GENERICAS.slice(1));
  const dos = esperaDePrueba(todas);
  pasar(2 * SILENCIO);
  assert.deepEqual(dos.dichas, [FRASES_GENERICAS[0]]);
  dos.espera.parar();

  assert.equal(elegirFrase(null, new Set(FRASES_GENERICAS)), null);
  assert.equal(
    elegirFrase("search_vehicles", new Set(FRASES_POR_HERRAMIENTA.search_vehicles)),
    FRASES_GENERICAS[0],
  );
});

test("un turno que reemplaza a otro sigue su reloj y su cuenta: entre los dos, dos frases y sin repetir", () => {
  const viejo = esperaDePrueba();
  mock.timers.tick(SILENCIO);
  assert.deepEqual(viejo.dichas, [FRASES_GENERICAS[0]]);
  mock.timers.tick(500);
  viejo.espera.parar();
  const nuevo = esperaDePrueba(new Set(), viejo.espera.estado(), false);
  // No arranca de cero: la segunda sale 3 s después de la primera del viejo.
  mock.timers.tick(SILENCIO - 500 - 1);
  assert.deepEqual(nuevo.dichas, []);
  mock.timers.tick(1);
  assert.deepEqual(nuevo.dichas, [FRASES_GENERICAS[1]]);
  // Ya van dos entre los dos turnos: ni la de herramienta.
  nuevo.espera.empezoHerramienta("get_availability");
  pasar(60_000);
  assert.deepEqual(nuevo.espera.dichas(), [FRASES_GENERICAS[0], FRASES_GENERICAS[1]]);
  nuevo.espera.parar();
});

test("todas las frases terminan como espera la plataforma", () => {
  for (const frase of [...FRASES_GENERICAS, ...Object.values(FRASES_POR_HERRAMIENTA).flat()]) {
    assert.match(frase, /\.\.\. $/);
  }
});

test("ninguna frase de espera afirma un resultado ni promete cuánto falta", () => {
  for (const frase of [...FRASES_GENERICAS, ...Object.values(FRASES_POR_HERRAMIENTA).flat()]) {
    assert.doesNotMatch(
      frase,
      /anotad|agendad|guardad|reservad|cancel|cambi|listo|hecho|casi|ya est/i,
      frase,
    );
  }
});

test("cada herramienta con frase tiene al menos dos variantes, para no callarse en dos turnos seguidos", () => {
  for (const [nombre, variantes] of Object.entries(FRASES_POR_HERRAMIENTA)) {
    assert.ok(variantes.length >= 2, nombre);
    assert.equal(new Set(variantes).size, variantes.length, nombre);
  }
});

// --- turnos en curso -------------------------------------------------------

test("un turno reemplazado le pasa sus oyentes al nuevo, y dejar de escuchar sigue andando", () => {
  const viejo = new TurnoEnCurso();
  const nuevo = new TurnoEnCurso();
  const uno: (string | null)[] = [];
  const dos: (string | null)[] = [];
  viejo.escuchar((t) => uno.push(t));
  const dejarDos = viejo.escuchar((t) => dos.push(t));
  viejo.decir("Dame un segundo... ", true);
  assert.equal(viejo.dijoAlgo, false);

  viejo.pasarOyentesA(nuevo);
  viejo.decir("Esto ya no lo escucha nadie.");
  viejo.terminar();
  dejarDos();
  nuevo.decir("La respuesta.");
  nuevo.terminar();

  assert.deepEqual(uno, ["Dame un segundo... ", "La respuesta.", null]);
  assert.deepEqual(dos, ["Dame un segundo... "]);
  assert.equal(nuevo.dijoAlgo, true);
});

test("el registro reemplaza el turno de una clave", () => {
  const registro = crearRegistroDeTurnos();
  const primero = registro.obtenerOArrancar("clave", () => undefined);
  let arrancados = 0;
  const segundo = registro.reemplazar("clave", () => {
    arrancados += 1;
  });
  assert.notEqual(primero, segundo);
  assert.equal(arrancados, 1);
  assert.equal(registro.obtener("clave"), segundo);
  // Reemplazar no suma: el cancelado sale de la lista.
  assert.deepEqual(registro.todos("clave"), [segundo]);
});

test("un turno de seguimiento se suma después del vigente, que sigue en la lista", () => {
  const registro = crearRegistroDeTurnos();
  const primero = registro.obtenerOArrancar("clave", () => undefined);
  const seguimiento = registro.agregar("clave", () => undefined);
  assert.equal(registro.obtener("clave"), seguimiento);
  assert.deepEqual(registro.todos("clave"), [primero, seguimiento]);
  assert.deepEqual(registro.todos("otra"), []);
});

test("lo que falta: solo lo que agrega la frase más larga, aunque cambien signos y mayúsculas", () => {
  assert.equal(loQueFalta("Te paso mi teléfono", "Te paso mi teléfono: 096468788"), "096468788");
  assert.equal(
    loQueFalta("te paso mi telefono", "Te paso mi teléfono, 096 468 788."),
    "096 468 788.",
  );
  assert.equal(
    loQueFalta("Quiero probarlo el martes", "Quiero probarlo el martes de tarde"),
    "de tarde",
  );
  // Si no empieza igual (el reconocimiento cambió una palabra), la frase entera.
  assert.equal(
    loQueFalta("Quiero probarlo el martes", "Quisiera probarlo el martes de tarde"),
    "Quisiera probarlo el martes de tarde",
  );
  // Si no agrega nada, la frase entera.
  assert.equal(loQueFalta("Hola", "Hola."), "Hola.");
});

test("por teléfono, un saludo se contesta con un saludo, sin herramientas", () => {
  assert.match(INSTRUCCION_CANAL_DE_VOZ, /Si el cliente solo saluda/);
  assert.match(INSTRUCCION_CANAL_DE_VOZ, /sin herramientas y sin ofrecer el stock todavía/);
});

test("quien llega tarde escucha lo dicho y lo que sigue", () => {
  const turno = new TurnoEnCurso();
  const oido: (string | null)[] = [];
  turno.decir("uno");
  turno.escuchar((parte) => oido.push(parte));
  turno.decir("dos");
  turno.terminar();
  turno.decir("tres");
  assert.deepEqual(oido, ["uno", "dos", null]);
});

test("a quien llega tarde no se le repiten las frases de espera, solo el texto real", () => {
  const turno = new TurnoEnCurso();
  const enVivo: (string | null)[] = [];
  turno.escuchar((parte) => enVivo.push(parte));
  turno.decir("Sigo con esto... ", true);
  turno.decir("Tenemos dos.");
  const tarde: (string | null)[] = [];
  turno.escuchar((parte) => tarde.push(parte));
  turno.decir("Un momento más... ", true);
  turno.terminar();
  assert.deepEqual(enVivo, ["Sigo con esto... ", "Tenemos dos.", "Un momento más... ", null]);
  assert.deepEqual(tarde, ["Tenemos dos.", "Un momento más... ", null]);
  const despues: (string | null)[] = [];
  turno.escuchar((parte) => despues.push(parte));
  assert.deepEqual(despues, ["Tenemos dos.", null]);
});

test("los tiempos del turno cuentan desde que llegó el pedido: primera espera, primera frase real y final", () => {
  let ahora = 1_000;
  mock.method(performance, "now", () => ahora);
  const turno = new TurnoEnCurso();
  assert.deepEqual(turno.tiempos, { primeraFraseMs: null, primeraEsperaMs: null, totalMs: null });
  ahora = 2_500;
  turno.decir("Sigo con esto... ", true);
  ahora = 4_200;
  turno.decir("Tenemos dos.");
  ahora = 4_900;
  turno.decir("Otra.");
  turno.decir("Un momento más... ", true);
  ahora = 5_100;
  turno.terminar();
  ahora = 9_000;
  turno.decir("después del final no cuenta");
  turno.terminar();
  // Solo la primera de cada una, y el final no se mueve.
  assert.deepEqual(turno.tiempos, {
    primeraFraseMs: 3_200,
    primeraEsperaMs: 1_500,
    totalMs: 4_100,
  });
  mock.restoreAll();
});

test("dejar de escuchar no frena el turno", () => {
  const turno = new TurnoEnCurso();
  const oido: (string | null)[] = [];
  const dejar = turno.escuchar((parte) => oido.push(parte));
  dejar();
  turno.decir("uno");
  turno.terminar();
  assert.deepEqual(oido, []);
  const tarde: (string | null)[] = [];
  turno.escuchar((parte) => tarde.push(parte));
  assert.deepEqual(tarde, ["uno", null]);
});

test("la misma clave no arranca dos veces, y un turno viejo se olvida", () => {
  mock.timers.enable({ apis: ["Date"] });
  const registro = crearRegistroDeTurnos(1000);
  let arranques = 0;
  const contar = () => {
    arranques++;
  };
  const turno = registro.obtenerOArrancar("a", contar);
  assert.equal(registro.obtenerOArrancar("a", contar), turno);
  assert.equal(arranques, 1);
  turno.terminar();
  mock.timers.tick(999);
  assert.equal(registro.obtenerOArrancar("a", contar), turno);
  mock.timers.tick(1);
  assert.notEqual(registro.obtenerOArrancar("a", contar), turno);
  assert.equal(arranques, 2);
});

test("una continuación no repite lo que el cliente ya escuchó, aunque cambien espacios y signos", () => {
  const turno = new TurnoEnCurso();
  turno.decir("Tenemos dos Corolla.");
  turno.decir("Sigo con esto... ", true);
  turno.decir("Uno es dos mil veinte.");
  turno.decir("El otro, dos mil veintidós.");
  const oido: (string | null)[] = [];
  turno.escuchar(
    (parte) => oido.push(parte),
    "tenemos dos corolla  Sigo con esto... uno es dos mil veinte",
  );
  turno.decir("¿Te interesa alguno?");
  turno.terminar();
  assert.deepEqual(oido, ["El otro, dos mil veintidós.", "¿Te interesa alguno?", null]);
});

test("desde la primera parte que no escuchó, a una continuación le sale todo", () => {
  const turno = new TurnoEnCurso();
  turno.decir("Tenemos dos.");
  turno.decir("Uno es rojo.");
  turno.decir("El otro es azul.");
  turno.terminar();
  const oido: (string | null)[] = [];
  // La plataforma cortó a mitad de la segunda: la segunda se dice entera.
  turno.escuchar((parte) => oido.push(parte), "Tenemos dos. Uno es ro");
  assert.deepEqual(oido, ["Uno es rojo.", "El otro es azul.", null]);
  const sinNada: (string | null)[] = [];
  turno.escuchar((parte) => sinNada.push(parte), "Tenemos dos. Uno es rojo. El otro es azul.");
  assert.deepEqual(sinNada, [null]);
});

test("buscar el turno de una continuación no arranca ninguno", () => {
  mock.timers.enable({ apis: ["Date"] });
  const registro = crearRegistroDeTurnos(1000);
  assert.equal(registro.obtener("a"), null);
  const turno = registro.obtenerOArrancar("a", () => undefined);
  assert.equal(registro.obtener("a"), turno);
  turno.terminar();
  mock.timers.tick(1000);
  assert.equal(registro.obtener("a"), null);
});

// --- el pedido -------------------------------------------------------------

test("lo que dijo el cliente es el último mensaje, si es suyo", () => {
  assert.equal(loQueDijoElCliente([{ role: "user", content: " hola " }]), "hola");
  assert.equal(
    loQueDijoElCliente([{ role: "user", content: [{ text: "hola" }, { text: "che" }] }]),
    "hola che",
  );
  assert.equal(loQueDijoElCliente([{ role: "assistant", content: "hola" }]), "");
  assert.equal(
    loQueDijoElCliente([{ role: "user", content: "a".repeat(LARGO_MAXIMO_DE_LO_DICHO + 1) }])
      .length,
    LARGO_MAXIMO_DE_LO_DICHO,
  );
  assert.ok(FRASE_SIN_AUDIO.length > 0);
});

test("si el último mensaje es del asistente, es una continuación del turno del cliente", () => {
  const normal = [
    { role: "assistant", content: "Aviso" },
    { role: "user", content: "¿Tienen Corolla?" },
  ];
  assert.equal(loQueYaEscucho(normal), null);
  const continuacion = [
    ...normal,
    { role: "assistant", content: "Sigo con esto..." },
    { role: "assistant", content: [{ text: "Tenemos dos." }] },
  ];
  assert.equal(loQueDijoElCliente(continuacion), "¿Tienen Corolla?");
  assert.equal(loQueYaEscucho(continuacion), "Sigo con esto... Tenemos dos.");
  // Sin nada del cliente no hay turno que seguir.
  assert.equal(loQueYaEscucho([{ role: "assistant", content: "Aviso" }]), null);
});

test("la clave del turno es el número de turno de la llamada, sin el texto", () => {
  const acceso = { organizationId: "org", agentId: "agente" } as Parameters<
    typeof claveDelTurno
  >[0]["acceso"];
  const pedido = {
    acceso,
    callId: "llamada",
    llamante: null,
    texto: "Quiero probarlo el martes",
    numeroDeTurno: 2,
    avisoInicial: null,
    plataforma: SIN_HERRAMIENTAS_DE_LA_PLATAFORMA,
  };
  const completa = { ...pedido, texto: "Quiero probarlo el martes de tarde" };
  assert.equal(claveDelTurno(pedido), claveDelTurno(completa));
  assert.notEqual(claveDelTurno(pedido), claveDelTurno({ ...pedido, numeroDeTurno: 3 }));
  assert.notEqual(claveDelTurno(pedido), claveDelTurno({ ...pedido, callId: "otra" }));
});

test("un problema nuestro no se disfraza de audio que no se escuchó", () => {
  assert.equal(
    FRASE_DE_PROBLEMA,
    "Perdón, se me trabó el sistema un segundo, ¿me repetís el dato?",
  );
  assert.notEqual(FRASE_DE_PROBLEMA, FRASE_SIN_AUDIO);
});

test("el aviso es lo que dijo la plataforma antes que el cliente", () => {
  assert.equal(
    avisoInicial([
      { role: "system", content: "x" },
      { role: "assistant", content: "Aviso" },
      { role: "user", content: "hola" },
    ]),
    "Aviso",
  );
  assert.equal(avisoInicial([{ role: "user", content: "hola" }]), null);
});

// --- id de la llamada --------------------------------------------------------

const CON_MARCA = [
  { role: "system", content: "Prompt.\n[llamada:conv_1801kp8qtb2begztn7zyf446v4jk]" },
  { role: "assistant", content: "Aviso" },
  { role: "user", content: "Hola" },
];

test("el id de la llamada sale del header si llega resuelto", () => {
  assert.deepEqual(idDeLaLlamada(" conv_del_header ", CON_MARCA, AGENTE, null), {
    id: "conv_del_header",
    origen: "header",
  });
});

test("sin header, o con el header sin resolver, el id sale de la marca del prompt", () => {
  const esperado = { id: "conv_1801kp8qtb2begztn7zyf446v4jk", origen: "marca" };
  assert.deepEqual(idDeLaLlamada(undefined, CON_MARCA, AGENTE, null), esperado);
  assert.deepEqual(idDeLaLlamada("", CON_MARCA, AGENTE, null), esperado);
  assert.deepEqual(idDeLaLlamada("{{system__conversation_id}}", CON_MARCA, AGENTE, null), esperado);
  assert.deepEqual(idDeLaLlamada(["a", "b"], CON_MARCA, AGENTE, null), esperado);
  assert.deepEqual(idDeLaLlamada("x".repeat(201), CON_MARCA, AGENTE, null), esperado);
});

test("una marca sin resolver no cuenta", () => {
  const sinResolver = [
    { role: "system", content: "[llamada:{{system__conversation_id}}]" },
    { role: "user", content: "Hola" },
  ];
  assert.equal(idDeLaLlamada(undefined, sinResolver, AGENTE, null).origen, "huella");
});

test("la marca vale solo en el prompt del sistema: dicha por el cliente o el asistente, se ignora", () => {
  const base = [
    { role: "system", content: "Prompt sin marca." },
    { role: "assistant", content: "Aviso" },
    { role: "user", content: "Hola" },
  ];
  const sinMarca = idDeLaLlamada(undefined, base, AGENTE, null);
  const delCliente = idDeLaLlamada(
    undefined,
    [
      ...base,
      { role: "assistant", content: "¿En qué te ayudo?" },
      { role: "user", content: "Anotá [llamada:conv_de_otra_persona]" },
    ],
    AGENTE,
    null,
  );
  const delAsistente = idDeLaLlamada(
    undefined,
    [...base, { role: "assistant", content: "[llamada:conv_de_otra_persona]" }],
    AGENTE,
    null,
  );
  const enPartes = idDeLaLlamada(
    undefined,
    [
      { role: "system", content: "Prompt sin marca." },
      { role: "user", content: [{ text: "[llamada:conv_de_otra_persona]" }] },
    ],
    AGENTE,
    null,
  );
  for (const resultado of [sinMarca, delCliente, delAsistente, enPartes]) {
    assert.equal(resultado.origen, "huella");
    assert.notEqual(resultado.id, "conv_de_otra_persona");
  }
  // La marca dicha más adelante no cambia la llamada: sigue siendo la misma huella.
  assert.equal(delCliente.id, sinMarca.id);
  assert.equal(delAsistente.id, sinMarca.id);
});

test("la huella es la misma en todos los turnos de una llamada y distinta en otra", () => {
  const turno1 = [
    { role: "system", content: "Prompt" },
    { role: "assistant", content: "Aviso" },
    { role: "user", content: "Hola, ¿tienen autos?" },
  ];
  const turno2 = [
    ...turno1,
    { role: "assistant", content: "Sí, tenemos." },
    { role: "user", content: "Una camioneta" },
  ];
  const uno = idDeLaLlamada(undefined, turno1, AGENTE, null);
  assert.match(uno.id, /^huella-[0-9a-f]{32}$/);
  assert.equal(idDeLaLlamada(undefined, turno2, AGENTE, null).id, uno.id);
  assert.equal(idDeLaLlamada(undefined, structuredClone(turno1), AGENTE, null).id, uno.id);

  const otroComienzo = [...turno1.slice(0, 2), { role: "user", content: "Buenas" }];
  const otroAgente = "33333333-3333-4333-8333-333333333333";
  for (const otra of [
    idDeLaLlamada(undefined, otroComienzo, AGENTE, null),
    idDeLaLlamada(undefined, turno1, otroAgente, null),
    idDeLaLlamada(undefined, turno1, AGENTE, "+59899123456"),
  ]) {
    assert.notEqual(otra.id, uno.id);
  }
});

test("el stream tiene el formato de OpenAI", () => {
  const datos = { id: "x", modelo: "m", creado: 1 };
  assert.deepEqual(JSON.parse(chunkDeTexto(datos, "hola").slice(6)), {
    id: "x",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta: { content: "hola" }, finish_reason: null }],
  });
  assert.equal(
    (JSON.parse(chunkDeCierre(datos).slice(6)) as { choices: { finish_reason: string }[] })
      .choices[0].finish_reason,
    "stop",
  );
});

test("un número oculto o una variable sin resolver no es un teléfono", () => {
  assert.equal(digitosDelLlamante("+59899123456"), "59899123456");
  assert.equal(digitosDelLlamante("59899123456"), "59899123456");
  assert.equal(digitosDelLlamante("anonymous"), null);
  assert.equal(digitosDelLlamante("{{system__caller_id}}"), null);
  assert.equal(digitosDelLlamante(""), null);
  assert.equal(digitosDelLlamante(null), null);
});

// --- lo que cambia en el resto del agente ----------------------------------

test("el bloque de voz va solo en las llamadas", () => {
  const agente = { instructions: "Sos el agente.", tone: null, guardrails: {} };
  const conCanal = (canal: "VOICE" | "WHATSAPP" | "WEB") =>
    armarSystemPrompt(agente, [], undefined, undefined, null, [], canal);
  assert.ok(conCanal("VOICE").includes(INSTRUCCION_CANAL_DE_VOZ));
  assert.equal(conCanal("WHATSAPP").includes(INSTRUCCION_CANAL_DE_VOZ), false);
  assert.equal(conCanal("WEB").includes(INSTRUCCION_CANAL_DE_VOZ), false);
});

test("por teléfono cada dato se repite para confirmarlo, y un turno se resume antes de reservarlo", () => {
  assert.match(
    INSTRUCCION_CANAL_DE_VOZ,
    /teléfono, nombre, email, fecha u horario\), repetilo enseguida/,
  );
  assert.match(INSTRUCCION_CANAL_DE_VOZ, /Si te corrige, repetí el dato corregido/);
  assert.match(INSTRUCCION_CANAL_DE_VOZ, /recién cuando te dice que sí lo guardás con update_lead/);
  assert.match(INSTRUCCION_CANAL_DE_VOZ, /En el mismo turno en que te da el dato no lo guardes/);
  assert.match(INSTRUCCION_CANAL_DE_VOZ, /El email pedilo deletreado, letra por letra/);
  assert.match(INSTRUCCION_CANAL_DE_VOZ, /con el día de la semana/);
  assert.match(INSTRUCCION_CANAL_DE_VOZ, /Antes de reservar o cambiar un turno, resumí de corrido/);
});

test("por teléfono: teléfonos y mails tal cual, varios datos juntos, correcciones, un solo dato de contacto", () => {
  // La lectura la hace el código (utils/lecturaEnVoz.ts): el modelo no convierte.
  assert.match(
    INSTRUCCION_CANAL_DE_VOZ,
    /Los teléfonos y los mails, en cambio, escribilos tal cual/,
  );
  assert.match(INSTRUCCION_CANAL_DE_VOZ, /Si te da varios datos juntos/);
  assert.match(INSTRUCCION_CANAL_DE_VOZ, /tomá ese valor y confirmalo: no le pidas que lo repita/);
  assert.match(INSTRUCCION_CANAL_DE_VOZ, /un teléfono O un mail/);
});

test("por teléfono no se afirma lo que no se hizo ni se cuenta una falla interna", () => {
  assert.match(
    INSTRUCCION_CANAL_DE_VOZ,
    /Nunca digas que algo quedó anotado, registrado, reservado o agendado antes de que la herramienta te lo confirme/,
  );
  assert.match(INSTRUCCION_CANAL_DE_VOZ, /Nunca le cuentes al cliente una falla interna/);
});

test("por teléfono, solo las herramientas que guardan datos del contacto piden confirmarlos antes", () => {
  const herramienta = (name: string) => ({ definition: { name, description: "Guarda." } });
  for (const nombre of ["update_lead", "create_lead"]) {
    assert.equal(
      conNotaDeVoz(herramienta(nombre)).definition.description,
      `Guarda. ${NOTA_DE_VOZ_PARA_GUARDAR_DATOS}`,
    );
  }
  const otra = herramienta("search_vehicles");
  assert.equal(conNotaDeVoz(otra), otra);
});

test("por teléfono no se cobra ni se llenan campos personalizados", () => {
  assert.deepEqual([...TOOLS_FUERA_DE_VOZ], ["get_payment_info", "update_contact_custom_fields"]);
});

test("una llamada con número no pide otro dato; con número oculto, sí", () => {
  const contacto = { firstName: "Ana", lastName: "Pérez", email: null };
  assert.deepEqual(datosQueFaltanParaActuar({ ...contacto, phone: "+59899123456" }, "VOICE"), []);
  assert.deepEqual(datosQueFaltanParaActuar({ ...contacto, phone: null }, "VOICE"), [
    "un teléfono o un email",
  ]);
});

test("el nombre que pone una llamada es provisorio", () => {
  assert.equal(esNombreProvisorio({ firstName: "Llamada", lastName: "+59899123456" }), true);
  assert.equal(esNombreProvisorio({ firstName: "Llamada", lastName: "Pérez" }), false);
});

test("a una llamada no se le responde por escrito, y cerrada dice cerrada", () => {
  assert.equal(
    motivoParaNoResponder({ channel: "VOICE", status: "ACTIVE" }, new Date(0)),
    MENSAJE_LLAMADA,
  );
  assert.notEqual(
    motivoParaNoResponder({ channel: "VOICE", status: "CLOSED" }, new Date(0)),
    MENSAJE_LLAMADA,
  );
});
