import { describe, expect, it } from "vitest";
import { esUrgente, urgentesPrimero } from "./prioridad";

describe("prioridad (QA-P-01)", () => {
  it("esUrgente lee el campo, no el asunto", () => {
    expect(esUrgente({ priority: "URGENTE" })).toBe(true);
    expect(esUrgente({ priority: "NORMAL" })).toBe(false);
  });

  it("urgentesPrimero conserva el orden dentro de cada parte y no muta la lista", () => {
    const lista = [
      { id: "a", priority: "NORMAL" as const },
      { id: "b", priority: "URGENTE" as const },
      { id: "c", priority: "NORMAL" as const },
      { id: "d", priority: "URGENTE" as const },
    ];
    expect(urgentesPrimero(lista).map((t) => t.id)).toEqual(["b", "d", "a", "c"]);
    expect(lista.map((t) => t.id)).toEqual(["a", "b", "c", "d"]);
  });
});
