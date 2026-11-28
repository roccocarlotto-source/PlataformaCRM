import assert from "node:assert/strict";
import { test } from "node:test";
import {
  leerOpcionesGuardadas,
  validarOpciones,
  type MensajeConOpciones,
} from "./opcionesDeWhatsapp";

// ---------------------------------------------------------------------------
// Los topes de Meta para botones y listas (docs/mensajes-con-opciones.md §2) y
// la regla de los ids (§1.3): nunca datos personales.
// ---------------------------------------------------------------------------

const UUID = "3f2c9a1e-7b4d-4c2a-9e8f-1a2b3c4d5e6f";

const BOTONES: MensajeConOpciones = {
  cuerpo: "¡Hola! ¿En qué te puedo ayudar?",
  opciones: {
    tipo: "botones",
    botones: [
      { id: "op1.bienvenida.agendar", titulo: "Agendar un turno" },
      { id: "op1.bienvenida.info", titulo: "Más información" },
      { id: "op1.bienvenida.persona", titulo: "Hablar con alguien" },
    ],
  },
};

const LISTA: MensajeConOpciones = {
  cuerpo: "¿Qué prestación querés?",
  opciones: {
    tipo: "lista",
    textoDelBoton: "Ver prestaciones",
    secciones: [
      {
        filas: [
          {
            id: `op1.reserva.prestacion.${UUID}`,
            titulo: "Consulta dermatológica",
            descripcion: "Dra. Ejemplo · 30 min · $ 2.000",
          },
          { id: `op1.reserva.horario.20261204T1530.${UUID}`, titulo: "Viernes 4, 15:30" },
        ],
      },
    ],
  },
};

function conBotones(botones: { id: string; titulo: string }[]): MensajeConOpciones {
  return { cuerpo: "Elegí una opción", opciones: { tipo: "botones", botones } };
}

function conFilas(
  filas: { id: string; titulo: string; descripcion?: string }[],
  extra: Partial<{ textoDelBoton: string }> = {},
): MensajeConOpciones {
  return {
    cuerpo: "Elegí una opción",
    opciones: {
      tipo: "lista",
      textoDelBoton: extra.textoDelBoton ?? "Ver opciones",
      secciones: [{ filas }],
    },
  };
}

test("un mensaje con botones y uno con lista dentro de los topes no tienen errores", () => {
  assert.deepEqual(validarOpciones(BOTONES), []);
  assert.deepEqual(validarOpciones(LISTA), []);
});

test("botones: como mucho 3, al menos 1, títulos de hasta 20 y sin repetir", () => {
  const cuatro = conBotones(
    ["a", "b", "c", "d"].map((x) => ({ id: `op1.prueba.${x}`, titulo: x })),
  );
  assert.match(validarOpciones(cuatro).join(" "), /como mucho 3 botones/);
  assert.match(validarOpciones(conBotones([])).join(" "), /al menos un botón/);
  const largo = conBotones([{ id: "op1.prueba.a", titulo: "Un título de más de veinte" }]);
  assert.match(validarOpciones(largo).join(" "), /20 caracteres/);
  const repetidos = conBotones([
    { id: "op1.prueba.a", titulo: "Igual" },
    { id: "op1.prueba.b", titulo: "Igual" },
  ]);
  assert.match(validarOpciones(repetidos).join(" "), /títulos repetidos/);
});

test("lista: como mucho 10 filas en total, títulos de 24, descripción de 72 y botón de 20", () => {
  const once = conFilas(
    Array.from({ length: 11 }, (_, i) => ({ id: `op1.prueba.${i}`, titulo: `Fila ${i}` })),
  );
  assert.match(validarOpciones(once).join(" "), /como mucho 10 filas/);
  const tituloLargo = conFilas([{ id: "op1.prueba.a", titulo: "Un título de fila de más de 24" }]);
  assert.match(validarOpciones(tituloLargo).join(" "), /24 caracteres/);
  const descripcionLarga = conFilas([
    { id: "op1.prueba.a", titulo: "Fila", descripcion: "x".repeat(73) },
  ]);
  assert.match(validarOpciones(descripcionLarga).join(" "), /72 caracteres/);
  const botonLargo = conFilas([{ id: "op1.prueba.a", titulo: "Fila" }], {
    textoDelBoton: "Un botón de más de veinte",
  });
  assert.match(validarOpciones(botonLargo).join(" "), /botón de la lista/);
});

test("lista con más de una sección: cada sección lleva título", () => {
  const msj: MensajeConOpciones = {
    cuerpo: "Elegí",
    opciones: {
      tipo: "lista",
      textoDelBoton: "Ver",
      secciones: [
        { filas: [{ id: "op1.prueba.a", titulo: "A" }] },
        { titulo: "Más", filas: [{ id: "op1.prueba.b", titulo: "B" }] },
      ],
    },
  };
  assert.match(validarOpciones(msj).join(" "), /título de sección/);
});

test("el cuerpo: obligatorio, 1024 caracteres con botones y 4096 con lista", () => {
  assert.match(validarOpciones({ ...BOTONES, cuerpo: "  " }).join(" "), /cuerpo/);
  assert.match(validarOpciones({ ...BOTONES, cuerpo: "x".repeat(1025) }).join(" "), /1024/);
  assert.deepEqual(validarOpciones({ ...LISTA, cuerpo: "x".repeat(4096) }), []);
  assert.match(validarOpciones({ ...LISTA, cuerpo: "x".repeat(4097) }).join(" "), /4096/);
});

test("los ids: con versión, sin repetir, y de hasta 256 (botón) o 200 (fila)", () => {
  const sinVersion = conBotones([{ id: "bienvenida.agendar", titulo: "Agendar" }]);
  assert.match(validarOpciones(sinVersion).join(" "), /forma op1/);
  const repetidos = conBotones([
    { id: "op1.prueba.a", titulo: "Uno" },
    { id: "op1.prueba.a", titulo: "Dos" },
  ]);
  assert.match(validarOpciones(repetidos).join(" "), /ids repetidos/);
  const botonLargo = conBotones([{ id: `op1.${"a".repeat(253)}`, titulo: "Largo" }]);
  assert.match(validarOpciones(botonLargo).join(" "), /256/);
  const filaLarga = conFilas([{ id: `op1.${"a".repeat(197)}`, titulo: "Larga" }]);
  assert.match(validarOpciones(filaLarga).join(" "), /200/);
});

// Rocco, 2026-11-28: los ids viajan a Meta y vuelven en el webhook; se guardan
// en messages.option_id. Nunca llevan teléfono, nombre ni email: solo ids
// internos y datos del negocio.
test("los ids nunca llevan datos personales: ni email, ni teléfono, ni nombres con espacios o tildes", () => {
  const casos = [
    "op1.reserva.email.ana@example.com",
    "op1.reserva.telefono.59899123456",
    "op1.reserva.telefono.099123456",
    "op1.reserva.nombre.Ana Pérez",
    "op1.reserva.apellido.Pérez",
  ];
  for (const id of casos) {
    assert.notDeepEqual(
      validarOpciones(conBotones([{ id, titulo: "Prueba" }])),
      [],
      `debería rechazar ${id}`,
    );
  }
  // Un uuid y un horario (8 dígitos de fecha) sí pasan.
  assert.deepEqual(validarOpciones(LISTA), []);
});

// PR2: lo que guarda el enrutador en messages.options y lee el worker para
// mandarlo con botones. Lo que no valida sale como texto.
test("leerOpcionesGuardadas: botones y lista válidos se leen; lo demás es null", () => {
  const botones = {
    opciones: { tipo: "botones", botones: [{ id: "op1.prueba.a", titulo: "A" }] },
  };
  assert.deepEqual(leerOpcionesGuardadas(botones), botones);
  const lista = {
    pie: "Clínica",
    opciones: {
      tipo: "lista",
      textoDelBoton: "Ver",
      secciones: [{ filas: [{ id: "op1.prueba.a", titulo: "A", descripcion: "x" }] }],
    },
  };
  assert.deepEqual(leerOpcionesGuardadas(lista), lista);
  for (const crudo of [
    null,
    "texto",
    {},
    { opciones: { tipo: "otro" } },
    { ...botones, extra: 1 },
  ]) {
    assert.equal(leerOpcionesGuardadas(crudo), null);
  }
});

// PR3 (2026-11-28): un uuid cuyo último bloque son todos dígitos (~0,4 % de
// los uuids al azar) no es un teléfono. Uno suelto de 9 dígitos, sí.
test("un uuid con su último bloque todo en dígitos pasa; 9 dígitos fuera de un uuid, no", () => {
  const conUuid = conBotones([
    { id: "op1.reserva.prestacion.11111111-1111-4111-8111-111111111111", titulo: "Uno" },
    { id: "op1.reserva.prestacion.3f2c9a1e-7b4d-4c2a-9e8f-123456789012", titulo: "Dos" },
  ]);
  assert.deepEqual(validarOpciones(conUuid), []);
  const telefonoAlLado = conBotones([
    { id: "op1.reserva.x.11111111-1111-4111-8111-111111111111.099123456", titulo: "Tres" },
  ]);
  assert.match(validarOpciones(telefonoAlLado).join(" "), /9 dígitos/);
});
