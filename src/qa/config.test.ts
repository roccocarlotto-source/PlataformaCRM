import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PATRONES_DE_SLUG_DE_PRUEBA,
  patronesQueCoinciden,
} from "../services/testOrganizationsPurge.service";
import { slugify } from "../utils/slug";
import { emailDeQa, esSlugDeQa, nombreDeQa } from "./config";

// Las organizaciones de QA del monitoreo sintético (docs/monitoreo-sintetico.md
// §4.1): el nombre, el slug y los emails sin mail.

test("el nombre de QA de cada rubro slugifica al slug de QA de ese rubro", () => {
  assert.equal(slugify(nombreDeQa("AUTOMOTORA")), "taller-qa");
  assert.equal(slugify(nombreDeQa("CLINICA")), "clinica-qa");
  assert.equal(slugify(nombreDeQa("CLINICA", " Norte ")), "clinica-qa-norte");
  assert.equal(nombreDeQa("AUTOMOTORA", "  "), "Taller QA");
});

test("esSlugDeQa: el slug de QA del rubro, con o sin sufijo, y nada más", () => {
  assert.equal(esSlugDeQa("AUTOMOTORA", "taller-qa"), true);
  assert.equal(esSlugDeQa("AUTOMOTORA", "taller-qa-norte"), true);
  assert.equal(esSlugDeQa("CLINICA", "clinica-qa"), true);
  assert.equal(esSlugDeQa("CLINICA", "taller-qa"), false, "el de otro rubro");
  assert.equal(esSlugDeQa("AUTOMOTORA", "clinica-qa"), false);
  assert.equal(esSlugDeQa("AUTOMOTORA", "taller-qanorte"), false);
  assert.equal(esSlugDeQa("AUTOMOTORA", "taller-demo"), false);
  assert.equal(esSlugDeQa("CLINICA", "clinica-demo"), false);
});

test("los emails de QA son @example.com y distintos por organización y por usuario", () => {
  assert.equal(emailDeQa("admin", "taller-qa"), "qa.admin.taller-qa@example.com");
  assert.notEqual(emailDeQa("admin", "taller-qa"), emailDeQa("admin", "taller-qa-norte"));
  assert.notEqual(emailDeQa("admin", "taller-qa"), emailDeQa("vendedor", "taller-qa"));
});

test("ninguna purga de organizaciones de test toca los slugs de QA sin sufijo de test", () => {
  assert.ok(PATRONES_DE_SLUG_DE_PRUEBA.length > 0);
  for (const slug of ["taller-qa", "clinica-qa", "taller-qa-norte", "clinica-qa-sur"]) {
    assert.deepEqual(patronesQueCoinciden(slug), [], slug);
  }
});
