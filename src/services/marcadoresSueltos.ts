// B11-a (prueba general, 2026-12-09): con un visitante sin nombre, el agente
// contestó "Qué bueno que nos escribas, {nombre}.". Ningún texto del prompt
// tiene ese marcador: el modelo dejó un lugar para completar, como en una
// plantilla. Es raro (no se reprodujo en 10 corridas con el modelo real), pero
// cuando pasa el cliente ve una respuesta rota.
//
// La red de seguridad es determinista: antes de enviar, se saca cualquier
// marcador suelto ("{nombre}", "{fecha}") con la coma o el espacio que lo
// acompaña. No deriva ni frena al agente: lo demás de la respuesta sirve.
//
// Qué cuenta como marcador: una palabra entre llaves, que empieza con una
// letra y no tiene espacios ni comillas. Un JSON ({"a": 1}) o unas llaves con
// espacios no se tocan.

export const REGLA_DE_MARCADOR_SUELTO = "marcador_sin_reemplazar";

const PALABRA = String.raw`\{[\p{L}_][\p{L}\p{N}_]{0,29}\}`;
const MARCADOR = new RegExp(PALABRA, "gu");
// Al principio de una línea: "{nombre}, te cuento" → "Te cuento".
const AL_PRINCIPIO = new RegExp(
  String.raw`(^|\n)([ \t]*[¡¿]?)${PALABRA}[ \t]*[,:]?[ \t]*(\p{L})?`,
  "gu",
);
// En el medio: ", {nombre}" o " {nombre}" → "".
const EN_EL_MEDIO = new RegExp(String.raw`[ \t]*,?[ \t]*${PALABRA}`, "gu");

export function sinMarcadoresSueltos(texto: string): { texto: string; marcadores: string[] } {
  const marcadores = texto.match(MARCADOR) ?? [];
  if (marcadores.length === 0) {
    return { texto, marcadores: [] };
  }
  const limpio = texto
    .replace(
      AL_PRINCIPIO,
      (_todo, inicio: string, signo: string, letra: string | undefined) =>
        `${inicio}${signo}${letra?.toUpperCase() ?? ""}`,
    )
    .replace(EN_EL_MEDIO, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return { texto: limpio, marcadores };
}
