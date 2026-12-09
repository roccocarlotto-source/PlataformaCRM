import type { OrganizationEdition, OrganizationIndustry } from "@prisma/client";
import { modulosDe, type Modulo } from "../config/ediciones";
import { prisma, type Db } from "../lib/prisma";
import type { AjustesDeImportacion } from "../utils/importacionMapeo";
import type { FilaCruda } from "../utils/spreadsheet";

// ---------------------------------------------------------------------------
// La importación y los módulos de la organización DESTINO (docs/ediciones.md
// §2.2 y §10, paso G; docs/rubros.md para la clínica). La importación no pasa
// por el gate de módulos (la hace el platform admin sobre otra organización,
// en un worker), así que la regla vive acá:
//
//   - un lote de empresas sin el módulo `empresas`, o de stock sin `stock`, se
//     rechaza al subirlo;
//   - en un lote de contactos, una columna mapeada a algo que el destino no
//     tiene (empresa, vehículo de interés, vendedor) se IGNORA, con una
//     advertencia por fila en la vista previa, y no se crea ni vincula nada.
//
// Lo decide modulosDe (edición y rubro), como el gate y /api/me. Una clínica
// no tiene ninguno de los tres (B2-h de la prueba general, 08/12/2026); una
// automotora ESENCIAL tiene stock y vendedores, pero no empresas.
// ---------------------------------------------------------------------------

type Destino = { edition: OrganizationEdition; industry: OrganizationIndustry };

/** Los módulos de la organización destino, o null si no existe. */
export async function modulosDelDestino(
  organizationId: string,
  db: Db = prisma,
): Promise<ReadonlySet<Modulo> | null> {
  const org: Destino | null = await db.organization.findFirst({
    where: { id: organizationId },
    select: { edition: true, industry: true },
  });
  return org === null ? null : modulosDe(org.edition, org.industry);
}

// Cada destino de contacto que depende de un módulo, y cómo se nombra en la
// advertencia.
const DESTINOS_CON_MODULO = [
  { destino: "companyName", modulo: "empresas", nombre: "empresas" },
  { destino: "vehicleRef", modulo: "stock", nombre: "stock de vehículos" },
  { destino: "ownerEmail", modulo: "oportunidades", nombre: "vendedores" },
] as const satisfies readonly { destino: string; modulo: Modulo; nombre: string }[];

function ignorados(modulos: ReadonlySet<Modulo>) {
  return DESTINOS_CON_MODULO.filter((d) => !modulos.has(d.modulo));
}

/** Los ajustes del lote sin las columnas que el destino no tiene (y sin crear
 *  empresas si no tiene empresas). El análisis y la promoción traducen las
 *  filas con estos ajustes, así que esos datos nunca llegan al contacto. */
export function ajustesDelDestino(
  ajustes: AjustesDeImportacion,
  modulos: ReadonlySet<Modulo>,
): AjustesDeImportacion {
  const fuera = new Set<string>(ignorados(modulos).map((d) => d.destino));
  if (fuera.size === 0) return ajustes;
  return {
    ...ajustes,
    mapeo: Object.fromEntries(
      Object.entries(ajustes.mapeo).filter(([, destino]) => !fuera.has(destino)),
    ),
    crearEmpresas: modulos.has("empresas") ? ajustes.crearEmpresas : false,
  };
}

/** Las advertencias de una fila por los datos que se ignoran (vacío si la
 *  fila no trae ninguno). Usa los ajustes ORIGINALES (con las columnas
 *  mapeadas). */
export function advertenciasDeColumnasIgnoradas(
  ajustes: AjustesDeImportacion,
  fila: FilaCruda,
  modulos: ReadonlySet<Modulo>,
): string[] {
  const advertencias: string[] = [];
  for (const { destino, nombre } of ignorados(modulos)) {
    const columna = Object.entries(ajustes.mapeo).find(([, d]) => d === destino)?.[0];
    if (columna === undefined || !Object.hasOwn(fila, columna)) continue;
    const valor = fila[columna];
    if (valor === null || valor === undefined || String(valor).trim() === "") continue;
    advertencias.push(`La organización no usa ${nombre}: «${String(valor).trim()}» se ignora`);
  }
  return advertencias;
}

/** El mensaje del 400 al subir un lote de un tipo que el destino no tiene, o
 *  null si se puede. */
export function rechazoPorModulo(entityType: string, modulos: ReadonlySet<Modulo>): string | null {
  if (entityType === "COMPANY" && !modulos.has("empresas")) return MENSAJE_SIN_EMPRESAS;
  if (entityType === "VEHICLE" && !modulos.has("stock")) return MENSAJE_SIN_STOCK;
  return null;
}

export const MENSAJE_SIN_EMPRESAS =
  "Esta organización no usa empresas: no se pueden importar empresas.";
export const MENSAJE_SIN_STOCK =
  "Esta organización no tiene stock de vehículos: no se puede importar stock.";
