// ---------------------------------------------------------------------------
// El id de una opción (docs/mensajes-con-opciones.md §1.3):
//
//   op1.<flujo>.<paso>[.<valor>]
//
// `op1` es la versión del esquema. El id viene de afuera (vuelve en el
// webhook) y NO es de confianza: lo que no tiene exactamente esta forma, o es
// de otra versión, se trata como texto y va a la IA. Y lo que sí la tiene se
// vuelve a validar en el flujo (que la prestación sea de la sede, que el
// horario siga libre…). Nunca lleva datos personales: ver
// utils/opcionesDeWhatsapp.ts.
// ---------------------------------------------------------------------------

export const VERSION_DE_LAS_OPCIONES = 1;
const MAX_LARGO = 256;
const PARTE = "[a-z][a-z0-9-]{0,39}";
const FORMA = new RegExp(`^op(\\d+)\\.(${PARTE})\\.(${PARTE})(?:\\.([A-Za-z0-9_.-]{1,200}))?$`);

export interface IdDeOpcion {
  flujo: string;
  paso: string;
  // Lo que sigue al paso (un uuid, un horario y un uuid…), o null.
  valor: string | null;
}

/** El id leído, o null si no tiene la forma, es de otra versión o es demasiado
 *  largo. Pura. */
export function leerIdDeOpcion(id: string): IdDeOpcion | null {
  if (id.length === 0 || id.length > MAX_LARGO) return null;
  const m = FORMA.exec(id);
  if (!m || Number(m[1]) !== VERSION_DE_LAS_OPCIONES) return null;
  return { flujo: m[2], paso: m[3], valor: m[4] ?? null };
}

/** El id de una opción de un flujo. Lanza si las partes no tienen la forma: es
 *  un error de quien arma el flujo, no un dato de afuera. */
export function armarIdDeOpcion(flujo: string, paso: string, valor?: string): string {
  const id = `op${VERSION_DE_LAS_OPCIONES}.${flujo}.${paso}${valor !== undefined ? `.${valor}` : ""}`;
  if (!leerIdDeOpcion(id)) throw new Error(`Id de opción inválido: ${id}`);
  return id;
}
