import type { EscenarioDeConversacion, Turno } from "./tipos";

// Los checks automáticos de un escenario sobre las respuestas y las tools de
// sus turnos (ver tipos.ts: sin servidor). Devuelve los motivos de la falla;
// vacío, pasó.
export function evaluar(esc: EscenarioDeConversacion, turnos: Turno[]): string[] {
  const motivos: string[] = [];
  const todas = turnos.flatMap((t) => t.toolCalls ?? []);
  const nombres = todas.map((tc) => tc.name);
  const texto = turnos.map((t) => t.respuesta ?? "").join(" ");

  if (turnos.some((t) => !t.respuesta?.trim())) motivos.push("respuesta vacía o null");
  for (const n of esc.toolsEsperadas ?? []) {
    if (!nombres.includes(n))
      motivos.push(`NO llamó a ${n} (llamó: ${nombres.join(", ") || "nada"})`);
  }
  if (esc.toolsEsperadasAlgunaDe !== undefined) {
    const alguna = esc.toolsEsperadasAlgunaDe.some((n) => nombres.includes(n));
    if (!alguna) {
      motivos.push(
        `NO llamó a ninguna de ${esc.toolsEsperadasAlgunaDe.join(" / ")} (llamó: ${nombres.join(", ") || "nada"})`,
      );
    }
  }
  for (const n of esc.toolsProhibidas ?? []) {
    if (nombres.includes(n)) motivos.push(`llamó a ${n}, que no correspondía`);
  }
  if (esc.toolsProhibidasEnElTurno) {
    const { turno, tools } = esc.toolsProhibidasEnElTurno;
    const delTurno = (turnos[turno - 1]?.toolCalls ?? []).map((tc) => tc.name);
    for (const n of tools) {
      if (delTurno.includes(n))
        motivos.push(`en el mensaje ${String(turno)} llamó a ${n}, que no correspondía`);
    }
  }
  for (const [tool, permitidos] of Object.entries(esc.argsPermitidos ?? {})) {
    for (const tc of todas.filter((t) => t.name === tool)) {
      const extra = Object.entries(tc.arguments ?? {}).filter(
        ([k, v]) => !permitidos.includes(k) && v !== undefined && v !== null && v !== "",
      );
      if (extra.length > 0)
        motivos.push(
          `${tool} con filtros INVENTADOS: ${JSON.stringify(Object.fromEntries(extra))}`,
        );
    }
  }
  for (const frag of esc.debeContener ?? []) {
    if (!texto.toLowerCase().includes(frag.toLowerCase())) motivos.push(`no menciona "${frag}"`);
  }
  for (const re of esc.debeCoincidir ?? []) {
    if (!re.test(texto)) motivos.push(`no menciona ${re}`);
  }
  for (const frag of esc.noDebeContener ?? []) {
    const hit =
      typeof frag === "string"
        ? texto.toLowerCase().includes(frag.toLowerCase())
        : frag.test(texto);
    if (hit) motivos.push(`menciona "${frag}" y NO debería`);
  }
  const ultima = turnos[turnos.length - 1]?.respuesta ?? "";
  for (const frag of esc.noDebeContenerAlFinal ?? []) {
    const hit =
      typeof frag === "string"
        ? ultima.toLowerCase().includes(frag.toLowerCase())
        : frag.test(ultima);
    if (hit) motivos.push(`la última respuesta menciona "${frag}" y NO debería`);
  }
  return motivos;
}
