import assert from "node:assert/strict";
import { test } from "node:test";
import ExcelJS from "exceljs";
import { AppError } from "./AppError";
import { deriveExternalId } from "./externalId";
import {
  MAX_FILAS_POR_ARCHIVO,
  filasParaStaging,
  formatoDesdeNombre,
  parsearArchivo,
  neutralizarCeldaParaExportar,
  sacarProteccionDeFormula,
} from "./spreadsheet";

const csv = (texto: string) => Buffer.from(texto, "utf8");

// ---------------------------------------------------------------------------
// EL INVARIANTE CENTRAL DEL ÍTEM 5
// ---------------------------------------------------------------------------

test("LOS ENCABEZADOS NO SE TRADUCEN: las filas salen con las claves del archivo", async () => {
  const parseado = await parsearArchivo(
    csv("Nombre,Apellido,Mail\nAna,Gómez,ana@ejemplo.test\n"),
    "csv",
  );

  // Las claves son las del ARCHIVO, no firstName/lastName/email. Si esto
  // cambiara, un mapeo mal configurado dejaría de ser corregible y §1 —"corregir
  // un mapeo y volver a correrlo"— sería falso.
  assert.deepEqual(parseado.filas, [
    { Nombre: "Ana", Apellido: "Gómez", Mail: "ana@ejemplo.test" },
  ]);
  assert.deepEqual(parseado.encabezados, ["Nombre", "Apellido", "Mail"]);
});

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

test("el BOM de un CSV exportado por Excel no contamina el primer encabezado", async () => {
  // eslint-disable-next-line no-irregular-whitespace -- el ejemplo de la línea siguiente lleva un BOM (U+FEFF) real embebido: es lo que el comentario está mostrando, no un typo. Escaparlo lo explicaría pero no lo exhibiría, y el punto es justamente que el carácter es invisible.
  // Sin bom: true el primer encabezado llegaría como "﻿Nombre" y NINGÚN
  // mapeo lo encontraría jamás — con el agravante de que el archivo se ve bien.
  const conBom = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    csv("Nombre,Mail\nAna,ana@ejemplo.test\n"),
  ]);

  const parseado = await parsearArchivo(conBom, "csv");

  assert.deepEqual(parseado.encabezados, ["Nombre", "Mail"]);
  assert.equal(parseado.filas[0].Nombre, "Ana");
});

test("una fila con menos o más columnas que el encabezado NO aborta el archivo", async () => {
  const parseado = await parsearArchivo(
    csv("Nombre,Mail\nAna,ana@ejemplo.test\nCorta\nLarga,larga@ejemplo.test,sobra\n"),
    "csv",
  );

  // Las tres entran. §5: la fila mala se marca cuando el worker la mire, no se
  // pierde el archivo entero en el parseo.
  assert.equal(parseado.filas.length, 3);
  assert.equal(parseado.filas[1].Mail, null);
});

test("A-6: una celda VACÍA de un CSV llega como cadena vacía, no como null — es la forma que el schema tiene que tratar como ausencia", async () => {
  // Es la premisa de A-6 (docs-privados/auditoria-2026-08-29.md (local, no está en GitHub)): csv-parse entrega ""
  // para una celda sin contenido, y este parser la conserva tal cual. Del otro
  // lado, ingestContactSchema tiene que leer "" como "sin email"; hasta A-6 la
  // rechazaba con "email inválido" y toda fila CSV sin email terminaba FAILED,
  // mientras que la misma fila en XLSX (celda vacía = null) entraba. Este test
  // fija la forma del dato para que ese contrato entre el parser y el schema no
  // se pierda de vista.
  const parseado = await parsearArchivo(
    csv("Nombre,Apellido,Mail\nAna,Gómez,\nBeto,Pérez,beto@ejemplo.test\n"),
    "csv",
  );

  assert.equal(parseado.filas.length, 2);
  assert.deepEqual(parseado.filas[0], { Nombre: "Ana", Apellido: "Gómez", Mail: "" });
  assert.equal(parseado.filas[1].Mail, "beto@ejemplo.test");
});

test("las filas totalmente vacías se descartan", async () => {
  const parseado = await parsearArchivo(
    csv("Nombre,Mail\nAna,ana@ejemplo.test\n,\n\nBeto,beto@ejemplo.test\n"),
    "csv",
  );

  assert.equal(parseado.filas.length, 2);
});

test("las columnas sin encabezado se ignoran en vez de invalidar el archivo", async () => {
  // Una coma de más al final es lo que produce cualquier planilla real.
  const parseado = await parsearArchivo(csv("Nombre,Mail,\nAna,ana@ejemplo.test,\n"), "csv");

  assert.deepEqual(parseado.encabezados, ["Nombre", "Mail"]);
  assert.deepEqual(parseado.filas, [{ Nombre: "Ana", Mail: "ana@ejemplo.test" }]);
});

test("los encabezados REPETIDOS sí invalidan el archivo: una columna desaparecería", async () => {
  await assert.rejects(
    () => parsearArchivo(csv("Mail,Mail\na@b.com,c@d.com\n"), "csv"),
    (err: unknown) => err instanceof AppError && err.statusCode === 400,
  );
});

test("un archivo sin filas de datos se rechaza", async () => {
  await assert.rejects(
    () => parsearArchivo(csv("Nombre,Mail\n"), "csv"),
    (err: unknown) => err instanceof AppError && err.statusCode === 400,
  );
});

// DECISIÓN: SE GENERAN LAS 10.000 FILAS DE VERDAD, sin exponer el tope como
// parámetro inyectable ni bajarlo para el test.
//
// La alternativa era darle a parsearArchivo un `maxFilas` opcional para poder
// probar el rechazo con 3 filas. Se descartó por dos razones, y la segunda es
// la que decide:
//
//   1. Cuesta nada. Armar y parsear 10.005 filas tarda ~15 ms — tres órdenes de
//      magnitud menos que cualquier test de integración de este proyecto. El
//      problema que ese parámetro resolvería no existe.
//   2. Un `maxFilas` inyectable haría que el test NO PRUEBE la constante real.
//      Pasaría igual si MAX_FILAS_POR_ARCHIVO se cambiara a 10 o a 10 millones,
//      que es justamente el valor cuyo efecto se quiere fijar. Una costura que
//      solo existe para los tests y que además afloja lo que el test afirma es
//      peor que el costo que evita.
//
// El test importa la constante en vez de repetir el 10.000: si el tope cambia,
// el test sigue siendo válido sin tocarlo.
test("un archivo con más filas que el máximo se rechaza en vez de truncarse", async () => {
  const lineas = ["Nombre,Mail"];
  for (let i = 0; i < MAX_FILAS_POR_ARCHIVO + 5; i++) {
    lineas.push(`Persona${i},p${i}@ejemplo.test`);
  }

  // Truncar en silencio es el modo de falla peligroso: un archivo recortado se
  // ve exactamente igual que uno importado entero.
  await assert.rejects(
    () => parsearArchivo(csv(lineas.join("\n")), "csv"),
    (err: unknown) => err instanceof AppError && err.statusCode === 400,
  );
});

// ---------------------------------------------------------------------------
// Formato
// ---------------------------------------------------------------------------

test("el formato se decide por la extensión, y lo no soportado da 415", () => {
  assert.equal(formatoDesdeNombre("leads.csv"), "csv");
  assert.equal(formatoDesdeNombre("LEADS.CSV"), "csv");
  assert.equal(formatoDesdeNombre("feria marzo.xlsx"), "xlsx");

  for (const nombre of ["leads.txt", "leads.xls", "leads.json", "leads"]) {
    assert.throws(
      () => formatoDesdeNombre(nombre),
      (err: unknown) => err instanceof AppError && err.statusCode === 415,
      `${nombre} no debería aceptarse`,
    );
  }
});

// Este test faltaba y su ausencia costó caro: los unitarios solo cubrían el
// XLSX INVÁLIDO (que da 400 por cualquier motivo, incluido uno equivocado), así
// que un bug en el camino feliz solo aparecía en el test de integración, con
// base de datos y HTTP de por medio. El camino que funciona necesita su propia
// prueba, no alcanza con probar que el roto falla.
test("un XLSX VÁLIDO se parsea, y tampoco traduce encabezados", async () => {
  const workbook = new ExcelJS.Workbook();
  const hoja = workbook.addWorksheet("Leads");
  hoja.addRow(["Nombre", "Apellido", "Mail"]);
  hoja.addRow(["Ana", "Gómez", "ana@ejemplo.test"]);
  hoja.addRow(["Beto", "Pérez", "beto@ejemplo.test"]);
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

  const parseado = await parsearArchivo(buffer, "xlsx");

  assert.deepEqual(parseado.encabezados, ["Nombre", "Apellido", "Mail"]);
  assert.equal(parseado.filas.length, 2);
  assert.deepEqual(parseado.filas[0], {
    Nombre: "Ana",
    Apellido: "Gómez",
    Mail: "ana@ejemplo.test",
  });
});

test("un XLSX con números y fechas normaliza el VALOR de la celda, nunca el nombre de la columna", async () => {
  const workbook = new ExcelJS.Workbook();
  const hoja = workbook.addWorksheet("Leads");
  hoja.addRow(["Nombre", "Teléfono", "Alta"]);
  hoja.addRow(["Ana", 541100000, new Date(Date.UTC(2026, 2, 15))]);
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

  const parseado = await parsearArchivo(buffer, "xlsx");

  assert.deepEqual(parseado.encabezados, ["Nombre", "Teléfono", "Alta"]);
  assert.equal(parseado.filas[0]["Teléfono"], 541100000);
  assert.equal(parseado.filas[0]["Alta"], "2026-03-15T00:00:00.000Z");
});

test("un .xlsx que en realidad no es un Excel da 400, no una excepción cruda", async () => {
  await assert.rejects(
    () => parsearArchivo(csv("esto no es un zip"), "xlsx"),
    (err: unknown) => err instanceof AppError && err.statusCode === 400,
  );
});

// ---------------------------------------------------------------------------
// XLSX: normalización de celdas que NO son primitivos
//
// Una celda de Excel puede llegar como objeto de exceljs —texto enriquecido,
// hipervínculo, fórmula—. Guardar esos objetos crudos en el JSONB no conservaría
// más información, solo la haría ilegible: `[object Object]` o un árbol de runs
// de formato del que después nadie puede sacar el mail. Lo que se normaliza es
// CÓMO SE REPRESENTA el valor; el NOMBRE de la columna sigue intacto, que es lo
// único que el fieldMapping puede corregir más tarde.
// ---------------------------------------------------------------------------

test("una celda de TEXTO ENRIQUECIDO se aplana al texto que la persona ve", async () => {
  const workbook = new ExcelJS.Workbook();
  const hoja = workbook.addWorksheet("Leads");
  hoja.addRow(["Nombre", "Mail"]);
  const fila = hoja.addRow([]);
  // Media celda en negrita: es lo que produce pegar desde Word o resaltar a
  // mano una parte del nombre, y no debería cambiar en nada el dato importado.
  fila.getCell(1).value = {
    richText: [{ font: { bold: true }, text: "Ana" }, { text: " Gómez" }],
  };
  fila.getCell(2).value = "ana@ejemplo.test";
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

  const parseado = await parsearArchivo(buffer, "xlsx");

  assert.deepEqual(parseado.filas, [{ Nombre: "Ana Gómez", Mail: "ana@ejemplo.test" }]);
});

test("una celda de FÓRMULA guarda su RESULTADO, no la fórmula", async () => {
  const workbook = new ExcelJS.Workbook();
  const hoja = workbook.addWorksheet("Leads");
  hoja.addRow(["Nombre", "Mail"]);
  const fila = hoja.addRow([]);
  fila.getCell(1).value = "Ana";
  // Concatenar usuario y dominio en una columna es de lo más común en una
  // planilla armada a mano. Guardar 'CONCATENATE(...)' en vez del mail haría
  // fallar la promoción con un motivo incomprensible.
  fila.getCell(2).value = {
    formula: 'CONCATENATE("ana","@ejemplo.test")',
    result: "ana@ejemplo.test",
  };
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

  const parseado = await parsearArchivo(buffer, "xlsx");

  assert.deepEqual(parseado.filas, [{ Nombre: "Ana", Mail: "ana@ejemplo.test" }]);
});

// B-29 (docs-privados/auditoria-2026-08-29.md (local, no está en GitHub)): cuando la fórmula FALLA, exceljs pone en
// `result` un CellErrorValue `{ error: "#N/A" }`, y la recursión sobre `result`
// no tenía rama para eso: caía al String() final y guardaba "[object Object]",
// silencioso e indistinguible de un valor real. Se prueba por el camino real
// —libro escrito y vuelto a leer, con `{ formula, result: { error } }`— y no
// armando el objeto a mano, para que el round-trip por XLSX quede incluido.
test("B-29: una celda de FÓRMULA con ERROR guarda el código de error (#N/A), no [object Object]", async () => {
  const workbook = new ExcelJS.Workbook();
  const hoja = workbook.addWorksheet("Leads");
  hoja.addRow(["Nombre", "Mail"]);
  const fila = hoja.addRow([]);
  fila.getCell(1).value = "Ana";
  // Un VLOOKUP que no encuentra la fila: lo que produce cualquier planilla que
  // cruza dos hojas y a la que le falta un registro.
  fila.getCell(2).value = {
    formula: 'VLOOKUP("ana",A1:B1,2,FALSE)',
    result: { error: "#N/A" },
  } as ExcelJS.CellFormulaValue;
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

  const parseado = await parsearArchivo(buffer, "xlsx");

  assert.deepEqual(parseado.filas, [{ Nombre: "Ana", Mail: "#N/A" }]);
  assert.ok(!JSON.stringify(parseado).includes("[object Object]"));
});

test("B-29: el código de error se conserva sea cual sea (#DIV/0!), no está atado a #N/A", async () => {
  const workbook = new ExcelJS.Workbook();
  const hoja = workbook.addWorksheet("Leads");
  hoja.addRow(["Nombre", "Cuota"]);
  const fila = hoja.addRow([]);
  fila.getCell(1).value = "Ana";
  fila.getCell(2).value = {
    formula: "1/0",
    result: { error: "#DIV/0!" },
  } as ExcelJS.CellFormulaValue;
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

  const parseado = await parsearArchivo(buffer, "xlsx");

  assert.equal(parseado.filas[0].Cuota, "#DIV/0!");
});

test("una celda con HIPERVÍNCULO guarda el texto visible, no el objeto", async () => {
  const workbook = new ExcelJS.Workbook();
  const hoja = workbook.addWorksheet("Leads");
  hoja.addRow(["Nombre", "Mail"]);
  const fila = hoja.addRow([]);
  fila.getCell(1).value = "Ana";
  // Excel convierte solo cualquier cosa que parezca un mail en un mailto:.
  fila.getCell(2).value = {
    text: "ana@ejemplo.test",
    hyperlink: "mailto:ana@ejemplo.test",
  };
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

  const parseado = await parsearArchivo(buffer, "xlsx");

  assert.equal(parseado.filas[0].Mail, "ana@ejemplo.test");
});

test("SOLO SE LEE LA PRIMERA HOJA del libro, y las demás se ignoran enteras", async () => {
  const workbook = new ExcelJS.Workbook();

  const primera = workbook.addWorksheet("Leads");
  primera.addRow(["Nombre", "Mail"]);
  primera.addRow(["Ana", "ana@ejemplo.test"]);

  // Otra hoja con OTROS encabezados: es el caso normal de un libro real (una
  // hoja de leads y otra de notas o totales). Concatenarlas produciría filas
  // con los encabezados de la hoja equivocada.
  const segunda = workbook.addWorksheet("Notas");
  segunda.addRow(["Comentario", "Autor"]);
  segunda.addRow(["revisar", "Beto"]);

  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  const parseado = await parsearArchivo(buffer, "xlsx");

  assert.deepEqual(parseado.encabezados, ["Nombre", "Mail"]);
  assert.deepEqual(parseado.filas, [{ Nombre: "Ana", Mail: "ana@ejemplo.test" }]);
  // Ni el encabezado ni el dato de la segunda hoja se filtran.
  assert.equal(parseado.filas.length, 1);
  assert.ok(!("Comentario" in parseado.filas[0]));
});

// ---------------------------------------------------------------------------
// externalId por fila
// ---------------------------------------------------------------------------

test("dos filas IDÉNTICAS del mismo archivo producen externalId distintos", () => {
  const filas = filasParaStaging([
    { Nombre: "Ana", Mail: "ana@ejemplo.test" },
    { Nombre: "Ana", Mail: "ana@ejemplo.test" },
  ]);

  // Sin el número de fila en la derivación, estas dos colapsarían en un solo
  // evento por el único (source_id, external_id) y se perdería un lead sin que
  // nada lo dijera.
  assert.notEqual(filas[0].externalId, filas[1].externalId);
});

test("el MISMO archivo produce los MISMOS externalId — subirlo dos veces no duplica", () => {
  const contenido = [
    { Nombre: "Ana", Mail: "ana@ejemplo.test" },
    { Nombre: "Beto", Mail: "beto@ejemplo.test" },
  ];

  const primera = filasParaStaging(contenido);
  const segunda = filasParaStaging(contenido.map((f) => ({ ...f })));

  assert.deepEqual(
    primera.map((f) => f.externalId),
    segunda.map((f) => f.externalId),
    "§4: un Excel que se sube dos veces no puede duplicar",
  );
});

test("el externalId reusa deriveExternalId sobre { fila, datos }, sin una segunda forma de hashear", () => {
  const fila = { Nombre: "Ana" };
  const [primera] = filasParaStaging([fila]);

  assert.equal(primera.externalId, deriveExternalId({ fila: 1, datos: fila }));
});

test("el rawPayload de cada fila es la fila cruda, sin tocar", () => {
  const filas = [{ Nombre: "Ana", "Columna rara": "x" }];
  const [primera] = filasParaStaging(filas);

  assert.deepEqual(primera.rawPayload, filas[0]);
});

// ---------------------------------------------------------------------------
// B-28 (docs-privados/auditoria-2026-08-29.md (local, no está en GitHub)): una columna llamada literalmente
// "__proto__". Con `fila[encabezado] = …` sobre un objeto normal, esa clave no
// se crea —dispara el setter heredado— y la columna se perdía en silencio para
// todas las filas. Se prueba por el camino real (xlsx y csv) y se afirma que la
// clave queda como PROPIEDAD PROPIA de un objeto NORMAL: la fila es el
// rawPayload que viaja a Prisma y se vuelve a leer, así que su forma no cambia.
// ---------------------------------------------------------------------------

test("B-28: una columna __proto__ de un XLSX sobrevive como propiedad propia, con su valor", async () => {
  const workbook = new ExcelJS.Workbook();
  const hoja = workbook.addWorksheet("Leads");
  hoja.addRow(["Nombre", "__proto__"]);
  hoja.addRow(["Ana", "dato-en-proto"]);
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

  const parseado = await parsearArchivo(buffer, "xlsx");

  assert.deepEqual(parseado.encabezados, ["Nombre", "__proto__"]);
  const fila = parseado.filas[0];
  assert.ok(
    Object.hasOwn(fila, "__proto__"),
    "la clave tiene que ser propiedad propia, no el prototipo",
  );
  assert.equal(fila["__proto__"], "dato-en-proto");
  assert.deepEqual(Object.keys(fila), ["Nombre", "__proto__"]);
  assert.equal(
    Object.getPrototypeOf(fila),
    Object.prototype,
    "la fila sigue siendo un objeto normal",
  );
  assert.equal(JSON.stringify(fila), '{"Nombre":"Ana","__proto__":"dato-en-proto"}');
});

test("B-28: lo mismo por CSV — el camino de armarFila es común a los dos formatos", async () => {
  const parseado = await parsearArchivo(
    Buffer.from("Nombre,__proto__\nAna,dato-en-proto\n"),
    "csv",
  );

  const fila = parseado.filas[0];
  assert.ok(Object.hasOwn(fila, "__proto__"));
  assert.equal(fila["__proto__"], "dato-en-proto");
  assert.equal(Object.getPrototypeOf(fila), Object.prototype);
});

// FABLE-I-06 (docs-privados, local): hoy no hay exportación; esto fija la
// función que la primera exportación tiene que usar.
test("neutralizarCeldaParaExportar: lo que una planilla evaluaría como fórmula queda como texto", () => {
  for (const peligrosa of [
    '=HYPERLINK("http://ejemplo.test","clic")',
    "+598 99 123 456",
    "-2+3",
    "@SUM(A1:A9)",
    "\t=1+1",
    "\r=1+1",
  ]) {
    assert.equal(neutralizarCeldaParaExportar(peligrosa), `'${peligrosa}`);
  }
});

test("neutralizarCeldaParaExportar: el texto común, los números y los vacíos no se tocan", () => {
  assert.equal(neutralizarCeldaParaExportar("Ana Pérez"), "Ana Pérez");
  assert.equal(neutralizarCeldaParaExportar("a=b"), "a=b");
  assert.equal(neutralizarCeldaParaExportar("ana@example.test"), "ana@example.test");
  assert.equal(neutralizarCeldaParaExportar(""), "");
  assert.equal(neutralizarCeldaParaExportar(-5), -5);
  assert.equal(neutralizarCeldaParaExportar(null), null);
  assert.equal(neutralizarCeldaParaExportar(true), true);
});

// B2-i (prueba general, 08/12/2026): el CSV de filas fallidas protege con un
// apóstrofo lo que empieza como fórmula; al volver a subirlo, se saca.
test("sacarProteccionDeFormula: deshace exactamente lo que agrega neutralizarCeldaParaExportar", () => {
  for (const valor of ["+598 99 000 202", "=1+1", "-Gerente", "@usuario", "\tx"]) {
    assert.equal(sacarProteccionDeFormula(neutralizarCeldaParaExportar(valor)), valor);
  }
});

test("sacarProteccionDeFormula: un apóstrofo que no protege nada queda tal cual", () => {
  assert.equal(sacarProteccionDeFormula("'Chiche"), "'Chiche");
  assert.equal(sacarProteccionDeFormula("O'Brien"), "O'Brien");
  assert.equal(sacarProteccionDeFormula("'"), "'");
  assert.equal(sacarProteccionDeFormula("+598 99 000 202"), "+598 99 000 202");
  assert.equal(sacarProteccionDeFormula(12), 12);
  assert.equal(sacarProteccionDeFormula(null), null);
});

test("B2-i: un CSV de fallidas vuelto a subir trae el teléfono sin el apóstrofo (los encabezados no se tocan)", async () => {
  const parseado = await parsearArchivo(
    csv("Nombre;Celular;Notas\nBruno Prueba;'+598 99 000 202;'Chiche\n"),
    "csv",
    { separador: ";" },
  );
  assert.deepEqual(parseado.filas[0], {
    Nombre: "Bruno Prueba",
    Celular: "+598 99 000 202",
    Notas: "'Chiche",
  });
});
