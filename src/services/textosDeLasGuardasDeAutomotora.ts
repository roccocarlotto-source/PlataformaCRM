// ---------------------------------------------------------------------------
// Textos fijos de las guardas de una automotora, SIN IMPORTS a propósito: los
// leen también los escenarios del eval y el simulador del monitoreo sintético
// (scripts/escenarios/), que corren sin la configuración del servidor. Desde
// reglasDelRubro.ts, que la exige, no se los podría importar.
// ---------------------------------------------------------------------------

/** El reemplazo de una respuesta de una automotora que afirma o promete un
 *  turno que la tool no hizo en este turno (src/services/afirmacionesDeTurnos.ts).
 *  Honesto en los dos casos posibles: que no se haya hecho nada, o que el
 *  turno sea de un mensaje anterior y el modelo lo haya repetido de memoria. */
export const MENSAJE_AFIRMACION_SIN_ACCION_DE_AUTOMOTORA =
  "Perdón, me expresé mal y no quiero confirmarte algo que no hice. ¿Me decís qué necesitás con tu turno y lo reviso ahora en la agenda?";
