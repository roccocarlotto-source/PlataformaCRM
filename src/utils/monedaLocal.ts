import { formatearMonto } from "./formatoDeMonto";

// ---------------------------------------------------------------------------
// LA MONEDA LOCAL DE UNA ORGANIZACIÓN Y CÓMO SE ESCRIBE (decisión de Rocco del
// 2026-12-04).
//
// Antes el agente recibía los precios en pesos como "en moneda local", sin el
// código, y lo deducía: el mismo precio salía a veces como "ARS 43.168.000" y
// a veces como "UYU 43.168.000". Desde acá, todo lo que le llega al modelo o a
// una pantalla con un monto local dice la moneda de la organización.
//
// - El dato es de la organización: la moneda que no es USD entre la preferida
//   y la alternativa (la misma regla que la importación de stock). Sin una, no
//   hay moneda local y el precio en pesos no se da: nunca se adivina.
// - Cómo se escribe sale de esta tabla fija por código. En el chat va el
//   símbolo ("$U 43.168.000"); el código ISO queda para los datos.
// ---------------------------------------------------------------------------

export interface MonedaVisible {
  codigo: string;
  simbolo: string;
  nombre: string;
}

const MONEDAS: Readonly<Record<string, { simbolo: string; nombre: string }>> = {
  UYU: { simbolo: "$U", nombre: "pesos uruguayos" },
  ARS: { simbolo: "$", nombre: "pesos argentinos" },
  USD: { simbolo: "US$", nombre: "dólares" },
  CLP: { simbolo: "$", nombre: "pesos chilenos" },
  MXN: { simbolo: "$", nombre: "pesos mexicanos" },
  COP: { simbolo: "$", nombre: "pesos colombianos" },
  BRL: { simbolo: "R$", nombre: "reales" },
  PYG: { simbolo: "₲", nombre: "guaraníes" },
  PEN: { simbolo: "S/", nombre: "soles" },
  BOB: { simbolo: "Bs", nombre: "bolivianos" },
  EUR: { simbolo: "€", nombre: "euros" },
};

/** La moneda local: la que no es USD, la preferida primero. null = la
 *  organización no tiene una configurada. */
export function codigoDeMonedaLocal(organizacion: {
  preferredCurrency: string | null;
  alternateCurrency: string | null;
}): string | null {
  const { preferredCurrency, alternateCurrency } = organizacion;
  if (preferredCurrency && preferredCurrency !== "USD") return preferredCurrency;
  if (alternateCurrency && alternateCurrency !== "USD") return alternateCurrency;
  return null;
}

/** Cómo se escribe un código. Uno que no está en la tabla, tal cual. */
export function monedaVisible(codigo: string): MonedaVisible {
  const conocida = MONEDAS[codigo];
  return conocida ? { codigo, ...conocida } : { codigo, simbolo: codigo, nombre: codigo };
}

/** La moneda local de la organización, lista para mostrar. null = sin una. */
export function monedaLocalVisible(organizacion: {
  preferredCurrency: string | null;
  alternateCurrency: string | null;
}): MonedaVisible | null {
  const codigo = codigoDeMonedaLocal(organizacion);
  return codigo ? monedaVisible(codigo) : null;
}

/** "$U 43.168.000": el símbolo adelante, el número como en formatearMonto. */
export function precioEnMonedaLocal(
  monto: { toString(): string } | number,
  moneda: MonedaVisible,
): string {
  return `${moneda.simbolo} ${formatearMonto(monto, "")}`;
}

/** La línea del system prompt: una sola por organización, igual en cada
 *  turno. */
export function lineaDeMonedaLocalParaElPrompt(moneda: MonedaVisible): string {
  const ejemplo = precioEnMonedaLocal(43_168_000, moneda);
  return `La moneda local de este negocio son los ${moneda.nombre}. Un precio en esa moneda se escribe exactamente así: «${ejemplo}» (el símbolo «${moneda.simbolo}», un espacio y el número). No le agregues el código de la moneda (${moneda.codigo}) ni una barra invertida antes del símbolo, no uses otro símbolo, y no deduzcas la moneda de otro lado: es esta.`;
}
