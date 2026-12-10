// El nombre completo de un contacto, como se muestra en cualquier pantalla:
// nombre y apellido, sin espacios de más. En una clínica el apellido es
// opcional y se guarda vacío (ISSUE-028), así que "Gabi" + "" tiene que ser
// "Gabi" y no "Gabi " (que en un texto armado deja dos espacios seguidos).
//
// Con los datos personales borrados, el backend deja el mismo marcador en el
// nombre y en el apellido (MARCADOR_DE_DATO_BORRADO, contact.repository.ts):
// se muestra una sola vez, no "[dato borrado] [dato borrado]" (B2-e).
export const MARCADOR_DE_DATO_BORRADO = "[dato borrado]";

export function nombreCompleto(contacto: { firstName: string; lastName?: string | null }): string {
  if (
    contacto.firstName === MARCADOR_DE_DATO_BORRADO &&
    contacto.lastName === MARCADOR_DE_DATO_BORRADO
  ) {
    return MARCADOR_DE_DATO_BORRADO;
  }
  return `${contacto.firstName} ${contacto.lastName ?? ""}`.trim();
}
