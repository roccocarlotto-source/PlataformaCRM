import { registrarMarcarAtendidoDeQa } from "../qa/apiDeQa.service";
import { marcarTurno } from "./services/atendido.service";

// ---------------------------------------------------------------------------
// Lo que la clínica aporta a la API de QA del monitoreo sintético
// (docs/monitoreo-sintetico.md §5.3): marcar un turno como atendido, con EL
// MISMO servicio que la pantalla (PATCH /bookings/:id/attended), así dispara lo
// mismo que en la app (la nota, booking.completed y lo que cuelga de él). Lo
// registra server.ts al arrancar; el núcleo no importa de un producto
// (docs/ordenamiento-productos.md §0.2).
// ---------------------------------------------------------------------------

export function registrarAtendidoEnLaApiDeQa(): void {
  registrarMarcarAtendidoDeQa((organizationId, bookingId, quien) =>
    marcarTurno(organizationId, bookingId, "COMPLETED", quien),
  );
}
