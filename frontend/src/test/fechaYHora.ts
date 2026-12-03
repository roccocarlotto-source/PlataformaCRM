import { fireEvent, screen } from "@testing-library/react";

// Para los tests de las pantallas con FechaYHora (design-system/FechaYHora.tsx):
// el campo son dos controles, "<label> (fecha)" y "<label> (hora)".

/** Carga "AAAA-MM-DDTHH:mm" en el campo `label`; "" lo vacía. */
export function elegirFechaYHora(label: string, valor: string) {
  const fecha = screen.getByLabelText(`${label} (fecha)`);
  if (!valor) {
    fireEvent.change(fecha, { target: { value: "" } });
    return;
  }
  fireEvent.change(fecha, { target: { value: valor.slice(0, 10) } });
  fireEvent.change(screen.getByLabelText(`${label} (hora)`), {
    target: { value: valor.slice(11, 16) },
  });
}

/** El valor del campo `label` como "AAAA-MM-DDTHH:mm" ("" si está vacío). */
export function valorDeFechaYHora(label: string): string {
  const fecha = (screen.getByLabelText(`${label} (fecha)`) as HTMLInputElement).value;
  const hora = (screen.getByLabelText(`${label} (hora)`) as HTMLSelectElement).value;
  return fecha ? `${fecha}T${hora}` : "";
}
