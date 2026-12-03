import type { ContextoDeLaRegla, DecisionDelRubro } from "../services/reglasDelRubro";
import {
  CUERPO_DE_LA_TAREA_FUERA_DE_PLAZO,
  CUERPO_DE_LA_TAREA_SIN_AUTOR,
  MOTIVO_CAMBIO_FUERA_DE_PLAZO,
  MOTIVO_CAMBIO_SIN_AUTOR,
  mensajeDeCambioFueraDePlazo,
  mensajeDeCambioSinAutor,
} from "./config/textosDelAgente";

// ---------------------------------------------------------------------------
// Las derivaciones por código cuando un turno no se puede cambiar ni cancelar
// por el chat (docs/rubros.md §5.1): el mismo mensaje fijo y la misma tarea,
// sin brief. Las usan las reglas de la clínica (el rechazo con código de las
// tools de turnos) y los botones de "Mis turnos" (docs/mensajes-con-opciones.md
// §4.2: "fuera de plazo, va la derivación con el mismo texto que hoy").
// ---------------------------------------------------------------------------

export const REGLA_CAMBIO_FUERA_DE_PLAZO = "cambio_de_turno_fuera_de_plazo";

export function derivacionPorCambioFueraDePlazo(contexto: ContextoDeLaRegla): DecisionDelRubro {
  return {
    regla: REGLA_CAMBIO_FUERA_DE_PLAZO,
    motivo: MOTIVO_CAMBIO_FUERA_DE_PLAZO,
    mensaje: mensajeDeCambioFueraDePlazo(contexto.nombreDeLaOrganizacion),
    aviso: { cuerpo: CUERPO_DE_LA_TAREA_FUERA_DE_PLAZO, urgente: false },
  };
}

export function derivacionPorCambioSinAutor(contexto: ContextoDeLaRegla): DecisionDelRubro {
  return {
    regla: "cambio_de_turno_sin_autor",
    motivo: MOTIVO_CAMBIO_SIN_AUTOR,
    mensaje: mensajeDeCambioSinAutor(contexto.nombreDeLaOrganizacion),
    aviso: { cuerpo: CUERPO_DE_LA_TAREA_SIN_AUTOR, urgente: false },
  };
}
