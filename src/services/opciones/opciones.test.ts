import assert from "node:assert/strict";
import { test } from "node:test";
import { validarOpciones } from "../../utils/opcionesDeWhatsapp";
import {
  configuracionEfectiva,
  OPCIONES_DE_AUTOMOTORA,
  OPCIONES_DE_CLINICA,
} from "./configuracion";
import { leerEstadoDelFlujo, nuevoEstadoDelFlujo, VIGENCIA_DEL_FLUJO_MIN } from "./estado";
import { armarIdDeOpcion, leerIdDeOpcion } from "./idDeOpcion";
import { decidirConOpciones, type EntradaDelEnrutador, type FlujoDeOpciones } from "./enrutador";

// ---------------------------------------------------------------------------
// PR2 de docs/mensajes-con-opciones.md: el id de una opción, el estado del
// flujo, la configuración por agente y la decisión del enrutador. Puros.
// ---------------------------------------------------------------------------

const UUID = "3f2c9a1e-7b4d-4c2a-9e8f-1a2b3c4d5e6f";
const AHORA = new Date("2026-12-01T15:00:00.000Z");
const MENU = "11111111-1111-4111-8111-111111111111";
const OTRO_MENU = "22222222-2222-4222-8222-222222222222";

// ---- El id -----------------------------------------------------------------

test("leerIdDeOpcion: op1.<flujo>.<paso>[.<valor>]; el valor puede tener puntos", () => {
  assert.deepEqual(leerIdDeOpcion("op1.bienvenida.agendar"), {
    flujo: "bienvenida",
    paso: "agendar",
    valor: null,
  });
  assert.deepEqual(leerIdDeOpcion(`op1.reserva.horario.20261204T1530.${UUID}`), {
    flujo: "reserva",
    paso: "horario",
    valor: `20261204T1530.${UUID}`,
  });
  assert.equal(armarIdDeOpcion("reserva", "prestacion", UUID), `op1.reserva.prestacion.${UUID}`);
});

test("leerIdDeOpcion: un id armado desde afuera (forma rara, otra versión, muy largo) es null", () => {
  for (const id of [
    "CONFIRMAR",
    "op2.reserva.prestacion.abc",
    "op1.reserva",
    "op1..prestacion",
    "op1.reserva.prestacion.<script>",
    "op1.Reserva.prestacion",
    "op1.reserva.prestacion.con espacio",
    `op1.reserva.prestacion.${"a".repeat(300)}`,
    "",
  ]) {
    assert.equal(leerIdDeOpcion(id), null, id);
  }
});

// ---- El estado -------------------------------------------------------------

test("estado del flujo: nace con vigencia de 30 minutos y se lee mientras está vigente", () => {
  const estado = nuevoEstadoDelFlujo(
    { flujo: "reserva", paso: "horario", datos: { serviceTypeId: UUID }, menuMessageId: UUID },
    AHORA,
  );
  assert.equal(
    new Date(estado.venceEn).getTime() - AHORA.getTime(),
    VIGENCIA_DEL_FLUJO_MIN * 60 * 1000,
  );
  assert.deepEqual(leerEstadoDelFlujo(estado, AHORA), estado);
  const despues = new Date(new Date(estado.venceEn).getTime() + 1);
  assert.equal(leerEstadoDelFlujo(estado, despues), null, "vencido = como si no hubiera");
});

test("estado del flujo: lo que no valida (otra versión, campos de más, null) es como si no hubiera", () => {
  const estado = nuevoEstadoDelFlujo({ flujo: "reserva", paso: "horario", datos: {} }, AHORA);
  assert.equal(leerEstadoDelFlujo(null, AHORA), null);
  assert.equal(leerEstadoDelFlujo({ ...estado, version: 2 }, AHORA), null);
  assert.equal(leerEstadoDelFlujo({ ...estado, otro: 1 }, AHORA), null);
  assert.equal(leerEstadoDelFlujo("texto", AHORA), null);
});

// ---- La configuración ------------------------------------------------------

test("configuración: sin nada guardado, los defaults del rubro, APAGADOS en los dos rubros", () => {
  const clinica = configuracionEfectiva(OPCIONES_DE_CLINICA, null);
  assert.equal(clinica.activo, false);
  assert.deepEqual(clinica.bienvenida.botones, ["agendar", "informacion", "humano"]);
  const auto = configuracionEfectiva(OPCIONES_DE_AUTOMOTORA, null);
  assert.equal(auto.activo, false);
});

test("configuración: lo que guarda el agente se suma a los defaults, por sección", () => {
  const efectiva = configuracionEfectiva(OPCIONES_DE_CLINICA, {
    version: 1,
    activo: true,
    nombreDeLaAsistente: "Sofía",
    bienvenida: { volverAMostrarTrasDias: 3 },
  });
  assert.equal(efectiva.activo, true);
  assert.equal(efectiva.nombreDeLaAsistente, "Sofía");
  assert.equal(efectiva.bienvenida.volverAMostrarTrasDias, 3);
  assert.deepEqual(efectiva.bienvenida.botones, OPCIONES_DE_CLINICA.bienvenida.botones);
});

test("configuración: una guardada que no valida se usa APAGADA (nunca prende por error)", () => {
  for (const crudo of [
    { version: 2, activo: true },
    { version: 1, activo: "si" },
    { version: 1, activo: true, campoDeMas: 1 },
    { version: 1, activo: true, bienvenida: { botones: ["a", "b", "c", "d"] } },
  ]) {
    assert.equal(configuracionEfectiva(OPCIONES_DE_CLINICA, crudo).activo, false);
  }
});

test("configuración: los títulos por defecto entran en los topes de Meta", () => {
  for (const opciones of [OPCIONES_DE_CLINICA, OPCIONES_DE_AUTOMOTORA]) {
    const botones = opciones.bienvenida.botones.map((b) => ({
      id: armarIdDeOpcion("bienvenida", b.replace("_", "-")),
      titulo: opciones.bienvenida.titulos[b] ?? b,
    }));
    assert.deepEqual(
      validarOpciones({ cuerpo: "Hola", opciones: { tipo: "botones", botones } }),
      [],
    );
    const filas = opciones.informacion.temas.map((t, i) => ({
      id: armarIdDeOpcion("info", `tema${i}`),
      titulo: t.titulo,
    }));
    assert.deepEqual(
      validarOpciones({
        cuerpo: "Elegí",
        opciones: { tipo: "lista", textoDelBoton: "Ver temas", secciones: [{ filas }] },
      }),
      [],
    );
  }
});

// ---- El enrutador ----------------------------------------------------------

interface Llamadas {
  resolver: string[];
  opcionVieja: string[];
  resolverTexto: string[];
}

function flujoDePrueba(llamadas: Llamadas, extra: Partial<FlujoDeOpciones> = {}): FlujoDeOpciones {
  return {
    nombre: "prueba",
    esEntrada: (paso) => paso === "empezar",
    resolver: ({ id }) => {
      llamadas.resolver.push(`${id.paso}:${id.valor ?? ""}`);
      return Promise.resolve({ cuerpo: "resuelto", paso: id.paso });
    },
    opcionVieja: ({ id }) => {
      llamadas.opcionVieja.push(id.paso);
      return Promise.resolve(null);
    },
    aceptaTexto: (paso, texto) => paso === "apellido" && /^[a-záéíóúñ]+$/i.test(texto.trim()),
    resolverTexto: ({ texto }) => {
      llamadas.resolverTexto.push(texto);
      return Promise.resolve({ cuerpo: "apellido guardado", paso: "fin" });
    },
    ...extra,
  };
}

function entrada(extra: Partial<EntradaDelEnrutador> = {}): EntradaDelEnrutador {
  return {
    activo: true,
    canal: "WHATSAPP",
    texto: "",
    opcion: null,
    estado: null,
    esConsultaQueResuelveElRubro: () => false,
    ahora: AHORA,
    ...extra,
  };
}

function nuevasLlamadas(): Llamadas {
  return { resolver: [], opcionVieja: [], resolverTexto: [] };
}

test("enrutador: apagado, o por un canal que no es WhatsApp, siempre va a la IA", async () => {
  const llamadas = nuevasLlamadas();
  const flujos = new Map([["prueba", flujoDePrueba(llamadas)]]);
  const opcion = { id: "op1.prueba.empezar" };
  assert.deepEqual(await decidirConOpciones(entrada({ activo: false, opcion }), flujos), {
    tipo: "ia",
  });
  assert.deepEqual(await decidirConOpciones(entrada({ canal: "WEB", opcion }), flujos), {
    tipo: "ia",
  });
  assert.deepEqual(llamadas.resolver, []);
});

test("enrutador: ids armados desde afuera (forma rara, otra versión, muy largo, flujo que no existe) van a la IA sin llamar a ningún flujo", async () => {
  const llamadas = nuevasLlamadas();
  const flujos = new Map([["prueba", flujoDePrueba(llamadas)]]);
  for (const id of [
    "CONFIRMAR",
    "op2.prueba.empezar",
    "op1.prueba",
    `op1.prueba.empezar.${"x".repeat(300)}`,
    "op1.prueba.empezar.<script>",
    "op1.otro.empezar",
  ]) {
    assert.deepEqual(
      await decidirConOpciones(entrada({ opcion: { id } }), flujos),
      { tipo: "ia" },
      id,
    );
  }
  assert.deepEqual(llamadas, nuevasLlamadas());
});

test("enrutador: una opción de entrada vale siempre, haya o no estado", async () => {
  const llamadas = nuevasLlamadas();
  const flujos = new Map([["prueba", flujoDePrueba(llamadas)]]);
  const r = await decidirConOpciones(entrada({ opcion: { id: "op1.prueba.empezar" } }), flujos);
  assert.equal(r.tipo, "flujo");
  assert.deepEqual(llamadas.resolver, ["empezar:"]);
});

test("enrutador: una de mitad de flujo con su estado y su menú se resuelve; sin estado o de otro menú, decide opcionVieja (y si no sabe, la IA)", async () => {
  const llamadas = nuevasLlamadas();
  const flujos = new Map([["prueba", flujoDePrueba(llamadas)]]);
  const estado = nuevoEstadoDelFlujo(
    { flujo: "prueba", paso: "elegir", datos: {}, menuMessageId: MENU },
    AHORA,
  );
  const enSuMenu = await decidirConOpciones(
    entrada({ opcion: { id: "op1.prueba.elegir.a", respondeA: MENU }, estado }),
    flujos,
  );
  assert.equal(enSuMenu.tipo, "flujo");
  assert.deepEqual(llamadas.resolver, ["elegir:a"]);

  const sinEstado = await decidirConOpciones(
    entrada({ opcion: { id: "op1.prueba.elegir.a", respondeA: MENU } }),
    flujos,
  );
  assert.deepEqual(sinEstado, { tipo: "ia" });
  const deOtroMenu = await decidirConOpciones(
    entrada({ opcion: { id: "op1.prueba.elegir.a", respondeA: OTRO_MENU }, estado }),
    flujos,
  );
  assert.deepEqual(deOtroMenu, { tipo: "ia" });
  assert.deepEqual(llamadas.opcionVieja, ["elegir", "elegir"]);
});

test("enrutador: el texto que espera el flujo (el apellido) lo resuelve el flujo; otro texto va a la IA y el estado se conserva", async () => {
  const llamadas = nuevasLlamadas();
  const flujos = new Map([["prueba", flujoDePrueba(llamadas)]]);
  const estado = nuevoEstadoDelFlujo({ flujo: "prueba", paso: "apellido", datos: {} }, AHORA);
  const apellido = await decidirConOpciones(entrada({ texto: "Pérez", estado }), flujos);
  assert.equal(apellido.tipo, "flujo");
  const otro = await decidirConOpciones(
    entrada({ texto: "¿cuánto sale la consulta?", estado }),
    flujos,
  );
  assert.deepEqual(otro, { tipo: "ia" });
  assert.deepEqual(llamadas.resolverTexto, ["Pérez"]);
});

// Ajuste de Rocco (2026-11-28): el texto libre que acepta el flujo pasa antes
// por las reglas de entrada del rubro (las consultas clínicas no
// prioritarias). Un toque de opción, no: es un id nuestro.
test("enrutador: un texto clínico mientras el flujo espera el apellido va a la IA (y a sus reglas), aunque tenga la forma de un apellido", async () => {
  const llamadas = nuevasLlamadas();
  const flujos = new Map([["prueba", flujoDePrueba(llamadas)]]);
  const estado = nuevoEstadoDelFlujo({ flujo: "prueba", paso: "apellido", datos: {} }, AHORA);
  const r = await decidirConOpciones(
    entrada({
      texto: "Ibuprofeno",
      estado,
      esConsultaQueResuelveElRubro: (t) => t === "Ibuprofeno",
    }),
    flujos,
  );
  assert.deepEqual(r, { tipo: "ia" });
  assert.deepEqual(llamadas.resolverTexto, []);
  // Un toque de opción no pasa por ese detector.
  let consultado = false;
  const toque = await decidirConOpciones(
    entrada({
      opcion: { id: "op1.prueba.empezar" },
      esConsultaQueResuelveElRubro: () => {
        consultado = true;
        return true;
      },
    }),
    flujos,
  );
  assert.equal(toque.tipo, "flujo");
  assert.equal(consultado, false);
});

test("enrutador: si el flujo falla, el turno va a la IA sin romper", async () => {
  const llamadas = nuevasLlamadas();
  const flujos = new Map([
    ["prueba", flujoDePrueba(llamadas, { resolver: () => Promise.reject(new Error("se rompió")) })],
  ]);
  const r = await decidirConOpciones(entrada({ opcion: { id: "op1.prueba.empezar" } }), flujos);
  assert.deepEqual(r, { tipo: "ia", error: "se rompió" });
});

// PR4 (§4.1): la entrada por texto (la bienvenida) solo sin flujo en curso y
// sin opción tocada; si ningún flujo la toma, la IA.
test("enrutador: un texto sin flujo en curso lo puede tomar un flujo como entrada (la bienvenida); con flujo en curso u opción tocada, no", async () => {
  const vistos: string[] = [];
  const conEntrada = flujoDePrueba(nuevasLlamadas(), {
    entradaPorTexto: ({ texto }) => {
      vistos.push(texto);
      return Promise.resolve(texto === "hola" ? { cuerpo: "¡Hola!", paso: "bienvenida" } : null);
    },
  });
  const flujos = new Map([["prueba", conEntrada]]);
  const r = await decidirConOpciones(entrada({ texto: "hola" }), flujos);
  assert.equal(r.tipo, "flujo");
  assert.equal(r.tipo === "flujo" ? r.respuesta.cuerpo : "", "¡Hola!");
  assert.deepEqual(await decidirConOpciones(entrada({ texto: "quiero un turno" }), flujos), {
    tipo: "ia",
  });

  vistos.length = 0;
  const estado = nuevoEstadoDelFlujo({ flujo: "prueba", paso: "horario", datos: {} }, AHORA);
  assert.deepEqual(await decidirConOpciones(entrada({ texto: "hola", estado }), flujos), {
    tipo: "ia",
  });
  await decidirConOpciones(
    entrada({ texto: "hola", opcion: { id: "op1.prueba.empezar" } }),
    flujos,
  );
  assert.deepEqual(vistos, [], "con flujo en curso u opción tocada no se pregunta");
});

// El atajo "menú" (decisión de Rocco del 2026-12-04): un texto que un flujo
// toma SIEMPRE, antes que el paso a medias de otro flujo (lo corta). En modo
// derivado es lo único que se pregunta: ni opciones tocadas, ni flujo en
// curso, ni la bienvenida por saludo.
function conAtajo(vistos: string[]): FlujoDeOpciones {
  return flujoDePrueba(nuevasLlamadas(), {
    atajoPorTexto: ({ texto, modoDerivado }) => {
      vistos.push(`${texto}:${String(modoDerivado)}`);
      if (texto !== "menú") return Promise.resolve(null);
      return Promise.resolve(
        modoDerivado
          ? { cuerpo: "ya le avisamos al equipo", paso: "menu_derivada", estado: null }
          : { cuerpo: "el menú", paso: "menu", estado: null },
      );
    },
    entradaPorTexto: () => Promise.resolve({ cuerpo: "¡Hola!", paso: "bienvenida" }),
  });
}

test("enrutador: el atajo corta el flujo en curso (va antes que el texto que espera el paso)", async () => {
  const vistos: string[] = [];
  const flujos = new Map([["prueba", conAtajo(vistos)]]);
  const estado = nuevoEstadoDelFlujo({ flujo: "prueba", paso: "apellido", datos: {} }, AHORA);
  const r = await decidirConOpciones(entrada({ texto: "menú", estado }), flujos);
  assert.equal(r.tipo, "flujo");
  assert.equal(r.tipo === "flujo" ? r.respuesta.paso : "", "menu");
  assert.equal(r.tipo === "flujo" ? r.respuesta.estado : undefined, null);

  // Otro texto: el atajo no lo toma y el paso a medias sigue como siempre.
  const apellido = await decidirConOpciones(entrada({ texto: "Pérez", estado }), flujos);
  assert.equal(apellido.tipo === "flujo" ? apellido.respuesta.paso : "", "fin");
});

test("enrutador: en modo derivado solo corre el atajo; un toque, un flujo en curso o un saludo van a la IA", async () => {
  const vistos: string[] = [];
  const llamadas = nuevasLlamadas();
  const flujos = new Map([
    ["prueba", { ...conAtajo(vistos), resolver: flujoDePrueba(llamadas).resolver }],
  ]);
  const r = await decidirConOpciones(entrada({ texto: "menú", modoDerivado: true }), flujos);
  assert.equal(r.tipo === "flujo" ? r.respuesta.paso : "", "menu_derivada");
  assert.deepEqual(vistos, ["menú:true"]);

  assert.deepEqual(
    await decidirConOpciones(entrada({ texto: "hola", modoDerivado: true }), flujos),
    { tipo: "ia" },
    "sin la bienvenida por saludo",
  );
  const estado = nuevoEstadoDelFlujo({ flujo: "prueba", paso: "apellido", datos: {} }, AHORA);
  assert.deepEqual(
    await decidirConOpciones(entrada({ texto: "Pérez", estado, modoDerivado: true }), flujos),
    { tipo: "ia" },
    "sin el paso a medias",
  );
  assert.deepEqual(
    await decidirConOpciones(
      entrada({ texto: "", opcion: { id: "op1.prueba.empezar" }, modoDerivado: true }),
      flujos,
    ),
    { tipo: "ia" },
    "sin opciones tocadas",
  );
  assert.deepEqual(llamadas.resolver, []);
});
