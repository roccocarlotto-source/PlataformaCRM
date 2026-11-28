import { z } from "zod";

// ---------------------------------------------------------------------------
// Mensajes con opciones de WhatsApp: botones de respuesta y listas
// (docs/mensajes-con-opciones.md, PR1). Acá van el tipo y la validación de los
// topes de Meta (§2), puros y sin red. El envío vive en whatsappGraph.service.ts
// (sendWhatsappInteractiveReal) y la lectura de la opción tocada en
// whatsappWebhook.service.ts.
//
// LOS IDS DE LAS OPCIONES NUNCA LLEVAN DATOS PERSONALES (Rocco, 2026-11-28):
// ni teléfono, ni nombre, ni email. Solo ids internos (uuids) y datos del
// negocio (un paso del flujo, un horario). Viajan a Meta, vuelven en el
// webhook y se guardan en messages.option_id. validarOpciones rechaza lo que
// se puede detectar (un "@", 9 dígitos seguidos, espacios, tildes); un nombre
// suelto sin tildes no se puede distinguir de un paso del flujo, así que la
// regla vale igual para quien arma los ids.
// ---------------------------------------------------------------------------

export interface BotonDeRespuesta {
  // El id que vuelve en el webhook (button_reply.id). Forma op1.<flujo>.<paso>[.<valor>].
  id: string;
  titulo: string;
}

export interface FilaDeLista {
  // El id que vuelve en el webhook (list_reply.id). Misma forma que el de un botón.
  id: string;
  titulo: string;
  descripcion?: string;
}

export interface SeccionDeLista {
  // Obligatorio si la lista tiene más de una sección.
  titulo?: string;
  filas: FilaDeLista[];
}

export type OpcionesDeWhatsapp =
  | { tipo: "botones"; botones: BotonDeRespuesta[] }
  | { tipo: "lista"; textoDelBoton: string; secciones: SeccionDeLista[] };

export interface MensajeConOpciones {
  cuerpo: string;
  // Solo texto (Meta admite imagen en el encabezado de los botones; no se usa).
  encabezado?: string;
  pie?: string;
  opciones: OpcionesDeWhatsapp;
}

// Los topes de Meta (docs/mensajes-con-opciones.md §2, documentación oficial
// del 2026-11-27).
export const TOPES = {
  botones: 3,
  tituloDeBoton: 20,
  idDeBoton: 256,
  cuerpoConBotones: 1024,
  filas: 10,
  secciones: 10,
  tituloDeFila: 24,
  descripcionDeFila: 72,
  idDeFila: 200,
  tituloDeSeccion: 24,
  botonDeLista: 20,
  cuerpoConLista: 4096,
  encabezado: 60,
  pie: 60,
} as const;

// op<versión>.<parte>.<parte>…: letras y números sin tildes, guion y guion bajo.
// Sin espacios, sin "@", sin "+".
const FORMA_DEL_ID = /^op\d+(\.[A-Za-z0-9_-]+)+$/;
// Un teléfono: 9 dígitos seguidos o más. Una fecha compacta (20261204) son 8 y
// pasa. Un uuid sí puede juntarlos (su último bloque son 12 caracteres hex, y
// a veces salen todos dígitos: ~0,4 % de los uuids al azar), así que los uuids
// se sacan antes de buscar el teléfono (PR3, 2026-11-28).
const PARECE_TELEFONO = /\d{9,}/;
const UUID_EN_EL_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function erroresDelId(id: string, tope: number): string[] {
  const errores: string[] = [];
  if (id.length > tope) errores.push(`el id "${id.slice(0, 40)}…" pasa los ${tope} caracteres`);
  if (!FORMA_DEL_ID.test(id)) {
    errores.push(
      `el id "${id}" no tiene la forma op1.<flujo>.<paso>[.<valor>] (sin espacios, tildes ni "@": nunca datos personales)`,
    );
  }
  if (PARECE_TELEFONO.test(id.replace(UUID_EN_EL_ID, ""))) {
    errores.push(`el id "${id}" tiene 9 dígitos seguidos o más: nunca un teléfono en un id`);
  }
  return errores;
}

function largo(texto: string, tope: number, que: string): string[] {
  return texto.length > tope ? [`${que} pasa los ${tope} caracteres`] : [];
}

function repetidos(valores: string[], que: string): string[] {
  return new Set(valores).size !== valores.length ? [`hay ${que} repetidos`] : [];
}

/** Lo que el mensaje incumple de los topes de Meta y de la regla de los ids.
 *  Vacío si se puede mandar. Pura. */
export function validarOpciones(mensaje: MensajeConOpciones): string[] {
  const errores: string[] = [];
  const { opciones } = mensaje;
  if (mensaje.cuerpo.trim() === "") errores.push("el cuerpo no puede estar vacío");
  if (mensaje.encabezado !== undefined) {
    errores.push(...largo(mensaje.encabezado, TOPES.encabezado, "el encabezado"));
  }
  if (mensaje.pie !== undefined) errores.push(...largo(mensaje.pie, TOPES.pie, "el pie"));

  if (opciones.tipo === "botones") {
    errores.push(...largo(mensaje.cuerpo, TOPES.cuerpoConBotones, "el cuerpo"));
    if (opciones.botones.length === 0) errores.push("hace falta al menos un botón");
    if (opciones.botones.length > TOPES.botones) {
      errores.push(`van como mucho ${TOPES.botones} botones`);
    }
    for (const b of opciones.botones) {
      errores.push(...largo(b.titulo, TOPES.tituloDeBoton, `el título "${b.titulo}"`));
      errores.push(...erroresDelId(b.id, TOPES.idDeBoton));
    }
    errores.push(
      ...repetidos(
        opciones.botones.map((b) => b.titulo),
        "títulos",
      ),
    );
    errores.push(
      ...repetidos(
        opciones.botones.map((b) => b.id),
        "ids",
      ),
    );
    return errores;
  }

  errores.push(...largo(mensaje.cuerpo, TOPES.cuerpoConLista, "el cuerpo"));
  errores.push(...largo(opciones.textoDelBoton, TOPES.botonDeLista, "el botón de la lista"));
  if (opciones.secciones.length > TOPES.secciones) {
    errores.push(`van como mucho ${TOPES.secciones} secciones`);
  }
  const filas = opciones.secciones.flatMap((s) => s.filas);
  if (filas.length === 0) errores.push("hace falta al menos una fila");
  if (filas.length > TOPES.filas) errores.push(`van como mucho ${TOPES.filas} filas en total`);
  for (const s of opciones.secciones) {
    if (opciones.secciones.length > 1 && !s.titulo?.trim()) {
      errores.push("con más de una sección, cada una lleva título de sección");
    }
    if (s.titulo !== undefined) {
      errores.push(...largo(s.titulo, TOPES.tituloDeSeccion, `la sección "${s.titulo}"`));
    }
  }
  for (const f of filas) {
    errores.push(...largo(f.titulo, TOPES.tituloDeFila, `el título "${f.titulo}"`));
    if (f.descripcion !== undefined) {
      errores.push(...largo(f.descripcion, TOPES.descripcionDeFila, "una descripción"));
    }
    errores.push(...erroresDelId(f.id, TOPES.idDeFila));
  }
  errores.push(
    ...repetidos(
      filas.map((f) => f.id),
      "ids",
    ),
  );
  return errores;
}

// Las opciones de un saliente tal como se guardan en messages.options
// (PR2): todo menos el cuerpo, que va en `content`. Lo que no valida es
// null y el mensaje sale como texto.
const botonSchema = z.object({ id: z.string(), titulo: z.string() }).strict();
const filaSchema = z
  .object({ id: z.string(), titulo: z.string(), descripcion: z.string().optional() })
  .strict();
const opcionesGuardadasSchema = z
  .object({
    encabezado: z.string().optional(),
    pie: z.string().optional(),
    opciones: z.discriminatedUnion("tipo", [
      z.object({ tipo: z.literal("botones"), botones: z.array(botonSchema).max(10) }).strict(),
      z
        .object({
          tipo: z.literal("lista"),
          textoDelBoton: z.string(),
          secciones: z
            .array(
              z
                .object({ titulo: z.string().optional(), filas: z.array(filaSchema).max(20) })
                .strict(),
            )
            .max(10),
        })
        .strict(),
    ]),
  })
  .strict();

export function leerOpcionesGuardadas(crudo: unknown): Omit<MensajeConOpciones, "cuerpo"> | null {
  const r = opcionesGuardadasSchema.safeParse(crudo);
  return r.success ? r.data : null;
}
