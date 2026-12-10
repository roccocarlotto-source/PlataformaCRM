import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ETIQUETAS_DE_DESTINO, etiquetaDelCampo } from "./importacionEtiquetas";

test("etiquetaDelCampo: fijo, personalizado y desconocido", () => {
  const personalizados = new Map([["obra_social", "Obra social"]]);
  assert.equal(etiquetaDelCampo("CONTACT", "firstName", personalizados), "Nombre");
  assert.equal(etiquetaDelCampo("COMPANY", "name", personalizados), "Nombre");
  assert.equal(etiquetaDelCampo("CONTACT", "custom:obra_social", personalizados), "Obra social");
  assert.equal(etiquetaDelCampo("CONTACT", "custom:borrado", personalizados), "borrado");
  assert.equal(etiquetaDelCampo("CONTACT", "otraCosa", personalizados), "otraCosa");
});

// Las mismas etiquetas que el asistente de importación: si se cambia una en el
// frontend, este test pide cambiarla acá también.
test("las etiquetas coinciden con las del frontend (importacion/labels.ts)", () => {
  const frontend = readFileSync(
    join(__dirname, "../../frontend/src/features/importacion/labels.ts"),
    "utf8",
  );
  const bloque = /export const DESTINOS: Record<[^>]+>> = \{([\s\S]*?)\n\};/.exec(frontend)?.[1];
  assert.ok(bloque, "no encontré DESTINOS en labels.ts");
  for (const [tipo, etiquetas] of Object.entries(ETIQUETAS_DE_DESTINO)) {
    const delTipo: string | undefined = new RegExp(`\\n  ${tipo}: \\{([\\s\\S]*?)\\n  \\}`).exec(
      bloque,
    )?.[1];
    assert.ok(delTipo, `no encontré ${tipo} en DESTINOS`);
    const delFrontend: Record<string, string> = Object.fromEntries(
      [...delTipo.matchAll(/^\s+(\w+): "([^"]*)",$/gm)].map((m) => [m[1], m[2]]),
    );
    assert.deepEqual(delFrontend, etiquetas, tipo);
  }
});
