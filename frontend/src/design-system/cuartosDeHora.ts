// Las horas de FechaYHora: de 15 en 15 minutos, 00:00 a 23:45.
export const CUARTOS: readonly string[] = Array.from({ length: 96 }, (_, i) => {
  const h = String(Math.floor(i / 4)).padStart(2, "0");
  const m = String((i % 4) * 15).padStart(2, "0");
  return `${h}:${m}`;
});

/** El próximo cuarto de hora de `ahora`, "HH:mm" (17:00 queda 17:00). Pasada
 *  las 23:45 da "00:00". */
export function proximoCuartoDeHora(ahora: Date): string {
  const minutos = ahora.getHours() * 60 + ahora.getMinutes() + (ahora.getSeconds() > 0 ? 1 : 0);
  const redondeado = (Math.ceil(minutos / 15) * 15) % (24 * 60);
  return CUARTOS[redondeado / 15]!;
}
