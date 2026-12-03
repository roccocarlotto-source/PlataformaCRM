import { useMemo } from "react";
import { CUARTOS, proximoCuartoDeHora } from "./cuartosDeHora";

// Fecha y hora en dos controles: la fecha con el selector de fecha del
// navegador y la hora en una lista de 15 en 15 minutos (00:00 a 23:45). Reemplaza
// a <input type="datetime-local">, incómodo para elegir una hora exacta
// (prueba de la Clínica Demo, 2026-12-03). Mismo contrato que aquel: el valor
// es "AAAA-MM-DDTHH:mm" en hora local, o "" si está vacío, así que las
// conversiones de cada pantalla (toDatetimeLocalValue y compañía) no cambian.
//
// Al elegir la fecha de un campo sin hora, la hora arranca en el próximo
// cuarto de hora (16:52 → 17:00). La hora queda deshabilitada hasta que haya
// fecha. Un valor que no cae en un cuarto (por ejemplo, 17:10 de un dato
// viejo) se muestra como una opción más, para no perderlo al editar.

export interface FechaYHoraProps {
  /** "AAAA-MM-DDTHH:mm" en hora local, o "". */
  value: string;
  onChange: (value: string) => void;
  /** Nombre del campo: los controles se llaman "<label> (fecha)" y "<label> (hora)". */
  label: string;
  required?: boolean;
  disabled?: boolean;
  /** Solo para los tests: el "ahora" del próximo cuarto de hora. */
  ahora?: () => Date;
}

export function FechaYHora({
  value,
  onChange,
  label,
  required = false,
  disabled = false,
  ahora = () => new Date(),
}: FechaYHoraProps) {
  const [fecha, hora] = value ? [value.slice(0, 10), value.slice(11, 16)] : ["", ""];

  const opciones = useMemo(
    () => (hora && !CUARTOS.includes(hora) ? [...CUARTOS, hora].sort() : CUARTOS),
    [hora],
  );

  function cambiarFecha(nuevaFecha: string) {
    if (!nuevaFecha) {
      onChange("");
      return;
    }
    onChange(`${nuevaFecha}T${hora || proximoCuartoDeHora(ahora())}`);
  }

  return (
    <span className="ds-fecha-y-hora">
      <input
        type="date"
        aria-label={`${label} (fecha)`}
        value={fecha}
        required={required}
        disabled={disabled}
        onChange={(event) => cambiarFecha(event.target.value)}
      />
      <select
        aria-label={`${label} (hora)`}
        value={hora}
        required={required}
        disabled={disabled || !fecha}
        onChange={(event) => onChange(`${fecha}T${event.target.value}`)}
      >
        {hora ? null : <option value="">--:--</option>}
        {opciones.map((opcion) => (
          <option key={opcion} value={opcion}>
            {opcion}
          </option>
        ))}
      </select>
    </span>
  );
}
