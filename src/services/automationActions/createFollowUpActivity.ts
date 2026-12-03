import { ActivityType } from "@prisma/client";
import { z } from "zod";
import { mensajesDeTipo } from "../../utils/erroresDeZod";
import { findZonaDeLaOrganizacion } from "../../repositories/organization.repository";
import { findOpportunityById } from "../../repositories/opportunity.repository";
import { vencimientoAlFinDelDia } from "../../utils/timezone";
import { createActivity } from "../activity.service";
import type { AccionRegistrada } from "../automationActions";
import {
  TRIGGER_BOOKING_COMPLETED,
  TRIGGER_OPPORTUNITY_WON,
  TRIGGER_SERVICE_NEXT_SERVICE_DUE,
  TRIGGER_SERVICE_ORDER_DELIVERED,
  TRIGGER_SERVICE_ORDER_STATUS_CHANGED,
  TRIGGER_SERVICE_REPLACEMENT_DUE,
} from "../automationTriggers";
import { crearTareaDespuesDelTurno } from "../../clinicas/postTurno/tarea";
import { crearTareaDelAviso } from "../../servicios/recordatorio/tarea";
import { payloadDeLaOrdenSchema } from "../../servicios/eventosDeLaOrden/config";
import { crearTareaDeLaOrden } from "../../servicios/eventosDeLaOrden/tarea";
import { crearTareaDelRecambio } from "../../servicios/recambio/tarea";
import { ORIGEN_SISTEMA } from "../../repositories/activity.repository";

// ---------------------------------------------------------------------------
// Acción `activity.create_follow_up` — la primera del catálogo
// (docs/automations-architecture.md §7). Crea una Activity de seguimiento
// asignada al dueño de la oportunidad que disparó el evento.
//
// NO SE REGISTRA SOLA AL IMPORTARSE: exporta su AccionRegistrada y es
// automationRegistrations.ts quien la mete en el registro al arrancar el
// servidor (o el test, en el suyo). Un archivo que se registrara a sí mismo
// como efecto de lado del import dependería del orden de imports para
// existir, que es justo lo que el registro está diseñado para no permitir.
// ---------------------------------------------------------------------------

export const ACTION_CREATE_FOLLOW_UP = "activity.create_follow_up";

// SIN DEFAULTS OCULTOS: si a la regla le falta daysUntilDue, falla la
// validación al crearla (400 del CRUD), no en tiempo de ejecución. max(200)
// en subject deja margen bajo el VarChar(255) de Activity.subject.
//
// EL TOPE DE `notes` ES NUESTRO, NO DE LA BASE: Activity.body es `Text`, sin
// largo máximo, y el endpoint manual de actividades tampoco le pone uno. 5.000
// es un límite de cordura elegido acá —holgado para lo que es (el detalle de
// una tarea, no un documento) y lejos de cualquier uso legítimo—, explícito y
// con su motivo en el mensaje de error: un campo sin tope del que cuelga una
// fila por cada oportunidad ganada es una forma silenciosa de llenar la tabla.
export const MAX_NOTES = 5000;

export const configDeSeguimientoSchema = z.object({
  subject: z
    .string(mensajesDeTipo({ requerido: "subject es requerido" }))
    .trim()
    .min(1, "subject es requerido")
    .max(200, "subject no puede superar los 200 caracteres"),
  daysUntilDue: z
    .number(
      mensajesDeTipo({
        requerido: "daysUntilDue es requerido",
        tipo: "daysUntilDue debe ser un número entero",
      }),
    )
    .int("daysUntilDue debe ser un número entero")
    .min(0, "daysUntilDue no puede ser negativo")
    .max(365, "daysUntilDue no puede superar los 365 días"),
  // OPCIONAL, y "vacío" no es un valor: el string vacío se rechaza en vez de
  // aceptarse como "sin notas". Quien no quiere notas omite la clave; mandar
  // "" sería guardar en la regla una intención que no existe, y terminaría en
  // un Activity.body vacío indistinguible de uno nunca escrito.
  notes: z
    .string()
    .trim()
    .min(1, "notes no puede ser un string vacío")
    .max(MAX_NOTES, "notes no puede superar los 5000 caracteres")
    .optional(),
});

export type ConfigDeSeguimiento = z.infer<typeof configDeSeguimientoSchema>;

// Lo que los triggers de oportunidad ponen en el payload: opportunity.won
// (opportunity.service.ts) y opportunity.stale (opportunityStaleWorker.ts)
// emiten la MISMA forma, y agent.draft_follow_up lo reusa. Se valida acá, en el consumidor, y no solo se confía en el productor: un
// payload viejo o de otra forma tiene que fallar con un mensaje legible en
// AutomationExecution.error, no con un TypeError dentro de createActivity.
export const payloadDeOportunidadSchema = z.object({
  opportunityId: z.string().guid("payload.opportunityId debe ser un UUID"),
  ownerId: z.string().guid("payload.ownerId debe ser un UUID"),
});

// booking.completed (docs/rubros.md §7.3, solo clínicas): el payload del turno.
// El handler no recibe el triggerType: lo distingue la forma del payload. Sin
// bookingId sigue el camino de la oportunidad, con su mensaje de error de
// siempre.
const payloadDelTurnoSchema = z.object({
  bookingId: z.string().guid("payload.bookingId debe ser un UUID"),
});

// S13 (docs/servicios.md §7.2): el aviso de recambio.
const payloadDelRecambioSchema = z.object({
  noticeId: z.string().guid("payload.noticeId debe ser un UUID"),
  customerVehicleId: z.string().guid("payload.customerVehicleId debe ser un UUID"),
});

// S7 (docs/servicios.md §6.3): el aviso del próximo service.
const payloadDelAvisoSchema = z.object({
  noticeId: z.string().guid("payload.noticeId debe ser un UUID"),
});

export const accionCrearActividadDeSeguimiento: AccionRegistrada = {
  actionType: ACTION_CREATE_FOLLOW_UP,
  schema: configDeSeguimientoSchema,
  // Solo opportunity.won (ítem 76). Colgada de opportunity.stale crearía la
  // misma tarea todos los días: esta acción no deja la marca anti-redraft
  // (Opportunity.lastStaleFollowUpDraftedAt), así que el worker de
  // oportunidades estancadas volvería a emitir el evento en cada pasada.
  //
  // booking.completed (docs/rubros.md §7.3): la tarea después del turno de una
  // clínica. El trigger es del módulo post_turno: una automotora no lo puede
  // elegir (MODULO_DEL_TRIGGER), así que para ella la acción es la de siempre.
  // La lógica del turno vive en src/clinicas/postTurno/tarea.ts.
  //
  // S8 (docs/servicios.md §9): los eventos de la orden de servicio, solo con
  // el módulo Servicios (MODULO_DEL_TRIGGER). La tarea de la orden vive en
  // src/servicios/eventosDeLaOrden/tarea.ts.
  triggers: [
    TRIGGER_OPPORTUNITY_WON,
    TRIGGER_BOOKING_COMPLETED,
    TRIGGER_SERVICE_NEXT_SERVICE_DUE,
    TRIGGER_SERVICE_ORDER_STATUS_CHANGED,
    TRIGGER_SERVICE_ORDER_DELIVERED,
    // S13: la tarea del recambio, para ventas (§7.3).
    TRIGGER_SERVICE_REPLACEMENT_DUE,
  ],
  async handler({ organizationId, automationId, config, payload }) {
    // El dispatcher ya validó `config` contra el schema de arriba; se vuelve a
    // parsear acá solo para recuperar el TIPO (config llega como
    // Record<string, unknown>), no porque se desconfíe. Es un objeto de dos
    // campos: el costo es nulo y el handler queda autocontenido.
    const { subject, daysUntilDue, notes } = configDeSeguimientoSchema.parse(config);
    if (payload && typeof payload === "object" && "bookingId" in payload) {
      const { bookingId } = payloadDelTurnoSchema.parse(payload);
      await crearTareaDespuesDelTurno({
        organizationId,
        automationId,
        bookingId,
        subject,
        daysUntilDue,
        ...(notes === undefined ? {} : { notes }),
      });
      return;
    }
    // S13: el recambio. ANTES que la rama del próximo service: los dos
    // eventos traen noticeId; el del recambio, además, replacementDueOn.
    if (payload && typeof payload === "object" && "replacementDueOn" in payload) {
      const { noticeId, customerVehicleId } = payloadDelRecambioSchema.parse(payload);
      await crearTareaDelRecambio({
        organizationId,
        automationId,
        noticeId,
        customerVehicleId,
        subject,
        daysUntilDue,
        ...(notes === undefined ? {} : { notes }),
      });
      return;
    }
    // S7: "Llamar a {cliente} por el service de {vehiculo}", una por aviso.
    if (payload && typeof payload === "object" && "noticeId" in payload) {
      const { noticeId } = payloadDelAvisoSchema.parse(payload);
      await crearTareaDelAviso({
        organizationId,
        automationId,
        noticeId,
        subject,
        daysUntilDue,
        ...(notes === undefined ? {} : { notes }),
      });
      return;
    }
    // S8: la tarea de la orden de servicio, una por (regla, orden).
    if (payload && typeof payload === "object" && "serviceOrderId" in payload) {
      const { serviceOrderId } = payloadDeLaOrdenSchema.parse(payload);
      await crearTareaDeLaOrden({
        organizationId,
        automationId,
        serviceOrderId,
        subject,
        daysUntilDue,
        ...(notes === undefined ? {} : { notes }),
      });
      return;
    }
    const { opportunityId, ownerId } = payloadDeOportunidadSchema.parse(payload);

    // Por createActivity() de activity.service.ts y no por el repositorio: sus
    // validaciones (el assignee existe, está activo y es de la organización;
    // la oportunidad existe y no está borrada) valen igual para una actividad
    // generada por una regla que para una creada a mano.
    //
    // TASK y no CALL/MEETING/EMAIL/NOTE: de los cinco tipos de Activity es el
    // único que describe "algo pendiente que alguien tiene que hacer, con una
    // fecha límite" — que es lo que "Mis tareas" lista. CALL/MEETING/EMAIL
    // presuponen el medio, que la regla no conoce; NOTE es el registro de algo
    // que ya pasó.
    //
    // actorUserId = ownerId (el dueño figura como autor de su propia tarea):
    // no existe un "usuario sistema" en el codebase y Activity.authorId es NOT
    // NULL con FK a users. Es el default reversible más simple; queda anotado
    // como decisión abierta en §10 del documento de arquitectura.
    //
    // `notes` -> Activity.body: el mismo campo de texto libre que el formulario
    // manual de actividades muestra bajo el rótulo "Notas". Sin notas la clave
    // NO se manda —y no un ""—, igual que hace ese formulario con
    // `body: input.body || undefined`: la actividad queda con body null, que es
    // lo que significa "sin notas".
    //
    // F4 de docs-privados/prueba-en-vivo-2026-09-29.md (local, no está en GitHub): la tarea lleva también el
    // contacto de la oportunidad. Con solo opportunityId no aparecía en la
    // ficha del contacto (GET /api/activities?contactId=… venía vacío). Se
    // relee la oportunidad porque el payload del evento no trae el contacto;
    // si ya no existe o no tiene contacto, la tarea sale como antes y
    // createActivity decide sobre la oportunidad con su propia validación.
    const oportunidad = await findOpportunityById(opportunityId, organizationId);
    // Vence al final del día (hoy + daysUntilDue) en la zona de la
    // organización: con 0 nacía vencida, en el instante en que corría la regla.
    const zona = await findZonaDeLaOrganizacion(organizationId);
    await createActivity(
      organizationId,
      ownerId,
      {
        type: ActivityType.TASK,
        subject,
        dueDate: vencimientoAlFinDelDia(new Date(), zona, daysUntilDue),
        assigneeId: ownerId,
        opportunityId,
        ...(oportunidad?.contactId ? { contactId: oportunidad.contactId } : {}),
        ...(notes === undefined ? {} : { body: notes }),
      },
      { origen: ORIGEN_SISTEMA },
    );
  },
};
