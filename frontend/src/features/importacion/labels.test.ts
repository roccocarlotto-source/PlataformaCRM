import { describe, expect, it } from "vitest";
import {
  DESTINO_SIN_RESTRICCIONES,
  destinoDeImportacion,
  opcionesDeDestino,
  planillaModeloDeContactos,
  tiposDelDestino,
} from "./labels";

// B2-h y CB-3 de la prueba general (08/12/2026).

describe("destinoDeImportacion", () => {
  it("automotora COMPLETA usa todo; ESENCIAL, todo menos empresas; una clínica, nada de eso", () => {
    expect(destinoDeImportacion({ edition: "COMPLETA", industry: "AUTOMOTORA" })).toEqual(
      DESTINO_SIN_RESTRICCIONES,
    );
    expect(destinoDeImportacion({ edition: "ESENCIAL", industry: "AUTOMOTORA" })).toEqual({
      empresas: false,
      stock: true,
      vendedores: true,
    });
    for (const edition of ["COMPLETA", "ESENCIAL"] as const) {
      expect(destinoDeImportacion({ edition, industry: "CLINICA" })).toEqual({
        empresas: false,
        stock: false,
        vendedores: false,
      });
    }
    // Sin la organización (todavía cargando), no se esconde nada.
    expect(destinoDeImportacion(undefined)).toEqual(DESTINO_SIN_RESTRICCIONES);
  });

  it("los tipos y los destinos de contacto siguen al destino", () => {
    const clinica = destinoDeImportacion({ edition: "COMPLETA", industry: "CLINICA" });
    expect(tiposDelDestino(clinica).map((t) => t.value)).toEqual(["CONTACT", "ACTIVITY"]);
    const destinos = opcionesDeDestino("CONTACT", [], null, clinica).map((o) => o.value);
    expect(destinos).not.toContain("ownerEmail");
    expect(destinos).not.toContain("vehicleRef");
    expect(destinos).not.toContain("companyName");
    expect(destinos).toContain("customerSince");
    // El stock de una automotora conserva todos sus destinos.
    expect(opcionesDeDestino("VEHICLE", [], null, clinica).length).toBe(
      opcionesDeDestino("VEHICLE", [], null).length,
    );
  });
});

describe("planillaModeloDeContactos", () => {
  it("encabezados que se mapean solos, una fila de ejemplo y los campos personalizados al final", () => {
    const csv = planillaModeloDeContactos([
      { key: "obra_social", label: "Obra social", type: "TEXT", options: [] },
      { key: "x", label: "=Raro;con punto y coma", type: "TEXT", options: [] },
    ]);
    const [encabezados, ejemplo, resto] = csv.split("\r\n");
    expect(encabezados).toBe(
      'Nombre;Apellido;Celular;Email;Fecha de alta;Notas;Obra social;"\'=Raro;con punto y coma"',
    );
    expect(ejemplo).toBe(
      "Nombre Ejemplo;Apellido Ejemplo;099 000 000;persona@example.com;02/04/2024;Prefiere que le escriban de tarde;;",
    );
    expect(resto).toBe("");
  });
});
