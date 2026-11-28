import type { ConversationChannel } from "@prisma/client";
import { listFutureConfirmedBookingsOfContact } from "../../repositories/booking.repository";
import { findContactById } from "../../repositories/contact.repository";
import {
  MAX_RESERVAS_FUTURAS_POR_CONTACTO,
  datosQueFaltanParaActuar,
} from "../../services/agentTools.service";
import { relojDeReservas } from "../../services/booking.service";

// ---------------------------------------------------------------------------
// Lo que se valida antes de reservar un turno de clínica, EN COMÚN entre la
// tool create_booking (toolsDeAgenda.ts) y la reserva por opciones
// (opciones/flujoDeReserva.ts; docs/mensajes-con-opciones.md §7.2). Devuelve
// un código: la tool lo traduce a los textos de siempre para el modelo, y el
// flujo a textos para la persona. La prestación de la sede y el turno
// repetido los resuelve cada uno con lo mismo (prestacionDeLaSede o la lista
// de la sede, y turnoDelMismoServicio sobre `futuras`); el horario pasado y
// ocupado, crearTurnoDeClinica.
// ---------------------------------------------------------------------------

export type RechazoAntesDeReservar =
  { codigo: "SIN_CONTACTO" } | { codigo: "FALTA_IDENTIDAD"; faltan: string[] } | { codigo: "TOPE" };

export async function antesDeReservar(c: {
  organizationId: string;
  contactId: string;
  channel: ConversationChannel;
}): Promise<
  | {
      ok: true;
      futuras: Awaited<ReturnType<typeof listFutureConfirmedBookingsOfContact>>;
    }
  | { ok: false; rechazo: RechazoAntesDeReservar }
> {
  const contacto = await findContactById(c.contactId, c.organizationId);
  if (!contacto) return { ok: false, rechazo: { codigo: "SIN_CONTACTO" } };
  const faltan = datosQueFaltanParaActuar(contacto, c.channel);
  if (faltan.length > 0) return { ok: false, rechazo: { codigo: "FALTA_IDENTIDAD", faltan } };
  const futuras = await listFutureConfirmedBookingsOfContact(
    c.contactId,
    c.organizationId,
    relojDeReservas.ahora(),
  );
  if (futuras.length >= MAX_RESERVAS_FUTURAS_POR_CONTACTO) {
    return { ok: false, rechazo: { codigo: "TOPE" } };
  }
  return { ok: true, futuras };
}
