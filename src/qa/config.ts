import type { OrganizationIndustry } from "@prisma/client";

// ---------------------------------------------------------------------------
// Las organizaciones de QA del monitoreo sintético (docs/monitoreo-sintetico.md
// §4): Taller QA y Clínica QA, contra las que conversan los clientes
// simulados. Nacen demo (todo envío se simula) y con la marca is_qa, que la
// base no deja cambiar después (migración 20261202120000).
//
// Los slugs (`taller-qa`, `clinica-qa`, con un sufijo opcional) no coinciden
// con los de las demos de venta (`taller-demo`, `clinica-demo`) ni con los
// patrones de las purgas de test (PATRONES_DE_SLUG_DE_PRUEBA), que siempre
// llevan fecha y un hex.
// ---------------------------------------------------------------------------

export const NOMBRE_DEL_TALLER_QA = "Taller QA";
export const SLUG_DEL_TALLER_QA = "taller-qa";
export const NOMBRE_DE_LA_CLINICA_QA = "Clínica QA";
export const SLUG_DE_LA_CLINICA_QA = "clinica-qa";

function slugBase(industry: OrganizationIndustry): string {
  return industry === "CLINICA" ? SLUG_DE_LA_CLINICA_QA : SLUG_DEL_TALLER_QA;
}

/** "Norte" → "Taller QA Norte" (slug taller-qa-norte). */
export function nombreDeQa(industry: OrganizationIndustry, sufijo?: string): string {
  const base = industry === "CLINICA" ? NOMBRE_DE_LA_CLINICA_QA : NOMBRE_DEL_TALLER_QA;
  const limpio = sufijo?.trim();
  return limpio ? `${base} ${limpio}` : base;
}

/** El slug de una organización de QA de ese rubro: el base o el base con un
 *  sufijo. Es lo único que acepta el alta con la opción qa. */
export function esSlugDeQa(industry: OrganizationIndustry, slug: string): boolean {
  const base = slugBase(industry);
  return slug === base || slug.startsWith(`${base}-`);
}

/** Los usuarios de una organización de QA no reciben mail (§4.1): emails
 *  @example.com, únicos por organización, que nadie lee. Rocco entra como
 *  platform admin. */
export function emailDeQa(clave: string, slug: string): string {
  return `qa.${clave}.${slug}@example.com`;
}
