import { findBloqueosQueSeSuperponen } from "../clinicas/repositories/bloqueos.repository";
import { esProfesionalDeLaPrestacion } from "../clinicas/repositories/serviceTypeResource.repository";
import { logger } from "../lib/logger";
import { findConfirmedBookingsInRange } from "../repositories/booking.repository";
import { findBusinessHoursByBranch } from "../repositories/branchBusinessHours.repository";
import { findResourceById } from "../repositories/resource.repository";
import { findWorkingHoursByResource } from "../repositories/workingHours.repository";
import { AppError } from "../utils/AppError";
import { enParalelo } from "../utils/enParalelo";
import {
  estaDentroDelHorario,
  expandirFranjas,
  generarGrilla,
  recortarAlHorario,
  seSuperponen,
  type Intervalo,
} from "../utils/workingHours";
import { getBranchById } from "./branch.service";
import { consultarDisponibilidad } from "./googleCalendarConnection.service";
import type { ClienteGoogleCalendar } from "./googleCalendar.service";
import { estaEnSusSedes, type ActorConSedes } from "./permisos";
import { getServiceTypeById } from "./serviceType.service";

// ---------------------------------------------------------------------------
// GET /api/availability — el endpoint que el paso 2 dejó explícitamente afuera.
//
// LA CUENTA, en una línea: los horarios que el recurso trabaja, MENOS lo que
// Google reporta ocupado, MENOS lo que ya está reservado acá cuando el cupo se
// agotó.
//
// LAS TRES RESTAS SON DE NATURALEZA DISTINTA y conviene tenerlo claro:
//
//   1. HORARIO DE TRABAJO (working_hours). Es configuración nuestra. Define el
//      universo de horarios posibles; sin franjas cargadas no hay
//      disponibilidad, y eso es correcto, no un error.
//   2. OCUPADO EN GOOGLE (freebusy). Es lo que el negocio ya tenía en su
//      calendario antes de usar este CRM, más lo que reflejamos nosotros. Es
//      información de un tercero y puede no estar disponible.
//   3. CUPO YA TOMADO (bookings). Es nuestro propio conteo, y es el único que
//      manda para ServiceType.capacity > 1 — una clase de yoga con 20 lugares
//      aparece OCUPADA en Google desde la primera inscripción, así que si
//      solamente restáramos Google, una clase con un solo inscripto se vería
//      llena.
//
// EL PUNTO 3 ES POR LO QUE LA CAPACIDAD NO PUEDE DELEGARSE EN GOOGLE, y es
// exactamente lo que §1 del documento de diseño ya anticipaba al decir que "el
// control de capacidad vive en este CRM, no en el proveedor de calendario".
// ---------------------------------------------------------------------------

// Tope de rango consultable. No es antojadizo: cada consulta expande franjas
// semanales día por día y hace UNA llamada a Google. Un rango de un año son 365
// iteraciones y una respuesta de freebusy potencialmente enorme, para una
// pantalla que nadie mira así. 62 días cubre "los próximos dos meses", que es el
// horizonte real de una agenda de turnos.
export const MAX_DIAS_DE_RANGO = 62;

export interface ParametrosDeDisponibilidad {
  resourceId: string;
  serviceTypeId: string;
  desde: Date;
  hasta: Date;
  // R8 (docs/rubros.md §4.6): Google por profesional, el de una clínica. A cada
  // profesional se le resta SOLO lo de su propio calendario; uno sin
  // calendario no resta nada de Google, y el calendario de la sede nunca se
  // resta. Sin pasarlo (o false), lo de siempre: el calendario de la sede,
  // para cualquier recurso (D17: el freebusy de una automotora no se toca).
  googlePorProfesional?: boolean;
  // QA de la primera clínica (2026-11-21): recortar el horario de trabajo al
  // horario de atención de la sede, si la sede tiene uno propio cargado. Lo
  // pasa solo una clínica (src/clinicas/services/agendaClinica.service.ts);
  // sin pasarlo, lo de siempre (la automotora no cambia).
  limitarAlHorarioDeLaSede?: boolean;
  // Evals del 2026-11-28: para la consulta del AGENTE, `hasta` cuenta
  // INICIOS. El modelo pide "de 9:00 a 10:00" pensando en a qué hora
  // empieza el turno; con el recorte de siempre, el de 9:40 a 10:20 quedaba
  // afuera y el modelo decía que no estaba libre. Con esto, las franjas se
  // expanden hasta `hasta` + la duración del turno y se ofrecen los que
  // empiezan antes de `hasta`. Sin pasarlo, lo de siempre (las pantallas y
  // POST /api/bookings no cambian).
  hastaCuentaInicios?: boolean;
}

export interface TurnoDisponible {
  inicio: Date;
  fin: Date;
  // Cuántos lugares quedan. Para capacity = 1 siempre es 1 (si estuviera tomado,
  // el turno no aparecería). Para una clase, es lo que hay que mostrarle a quien
  // se está por inscribir.
  lugaresDisponibles: number;
}

// ---------------------------------------------------------------------------
// El núcleo, PURO: sin base y sin red. Recibe todo resuelto y devuelve turnos.
//
// Está separado del resto para que se pueda probar como test unitario — es
// donde vive la aritmética que decide qué se le ofrece a un cliente, y no
// debería hacer falta un Postgres ni un Google para verificarla.
// ---------------------------------------------------------------------------
export interface EntradaDelCalculo {
  franjasDeTrabajo: Intervalo[];
  ocupadosEnGoogle: Intervalo[];
  // Los bloqueos del profesional (docs/rubros.md §4.5, R6): misma regla que
  // Google, cualquier superposición descarta el turno. Una automotora no
  // tiene, así que para ella la cuenta es la de antes.
  bloqueos?: Intervalo[];
  reservasConfirmadas: Intervalo[];
  duracionMin: number;
  capacidad: number;
  // A-5: los turnos que EMPIEZAN antes de este instante no se ofrecen (ya
  // pasaron, o quedan antes del rango pedido). Es un FILTRO sobre la grilla ya
  // generada, no un corrimiento de la grilla — ver el comentario del bucle.
  desde?: Date;
  // Ver ParametrosDeDisponibilidad.hastaCuentaInicios: los turnos que
  // empiezan en este instante o después no se ofrecen.
  empiezanAntesDe?: Date;
}

export function calcularTurnos({
  franjasDeTrabajo,
  ocupadosEnGoogle,
  bloqueos = [],
  reservasConfirmadas,
  duracionMin,
  capacidad,
  desde,
  empiezanAntesDe,
}: EntradaDelCalculo): TurnoDisponible[] {
  const turnos: TurnoDisponible[] = [];

  for (const franja of franjasDeTrabajo) {
    // LA GRILLA ARRANCA EN EL BORDE REAL DE CADA FRANJA y avanza de a
    // `duracionMin`: turnos consecutivos, sin huecos. Es la política más simple
    // y la más predecible para quien mira la agenda — "cada media hora desde
    // las 9".
    //
    // "REAL" es la corrección de A-5 (docs-privados/auditoria-2026-08-29.md (local, no está en GitHub)): antes
    // expandirFranjas recortaba el inicio de la franja al `from` de la
    // consulta, así que la grilla arrancaba donde el cliente preguntó y no
    // donde el recurso abre — dos consultas a distinta hora del mismo día
    // daban grillas corridas, y una reserva hecha desde una tapaba dos turnos
    // de la otra. Ahora la franja llega entera y `desde` se aplica ABAJO, como
    // filtro sobre los turnos generados: la grilla es la misma para todos, y
    // quien pregunta más tarde ve la misma grilla con menos turnos al
    // principio.
    //
    // La alternativa sería una grilla independiente del horario (siempre en
    // punto y media, por ejemplo), que desperdicia el arranque cuando el
    // recurso abre 9:15. Si algún día hace falta, es un parámetro de esta
    // función y no un rediseño.
    //
    // LA ARITMÉTICA DEL PASO VIVE EN generarGrilla (workingHours.ts) desde V-2:
    // es la misma que createBooking usa para ACEPTAR un startsAt (estaEnLaGrilla),
    // así que lo que se ofrece y lo que se acepta no pueden divergir. Este bucle
    // solo filtra.
    for (const turno of generarGrilla(franja, duracionMin)) {
      // El filtro de A-5: descarta lo que empieza antes de `desde` SIN cambiar
      // dónde arranca la grilla. Un turno que empieza antes y termina después
      // de `desde` tampoco se ofrece: ya empezó.
      if (desde && turno.inicio.getTime() < desde.getTime()) {
        continue;
      }
      if (empiezanAntesDe && turno.inicio.getTime() >= empiezanAntesDe.getTime()) {
        continue;
      }

      // Google: cualquier superposición descarta el turno, sin importar la
      // capacidad. Un evento ajeno en el calendario del recurso significa que el
      // recurso no está, y eso no se comparte entre cupos.
      if (ocupadosEnGoogle.some((ocupado) => seSuperponen(turno, ocupado))) {
        continue;
      }

      // Un bloqueo del profesional: no está, igual que un evento ajeno.
      if (bloqueos.some((bloqueo) => seSuperponen(turno, bloqueo))) {
        continue;
      }

      // Reservas propias: acá sí manda la capacidad. Se cuentan las que se
      // superponen —no solo las que coinciden exacto— porque dos turnos que se
      // pisan parcialmente compiten por el mismo recurso.
      const tomados = reservasConfirmadas.filter((reserva) => seSuperponen(turno, reserva)).length;

      if (tomados >= capacidad) {
        continue;
      }

      turnos.push({ ...turno, lugaresDisponibles: capacidad - tomados });
    }
  }

  return turnos;
}

// ---------------------------------------------------------------------------
// La versión con base y con Google.
// ---------------------------------------------------------------------------
//
// `actor` (R20/R6): quien pide desde el panel. A una Recepción de clínica un
// profesional de otra sede le da el mismo 400 que un recurso inexistente; para
// cualquier otro usuario (toda automotora, todo ADMIN) no cambia nada. Sin
// actor (el agente de clientes), como antes.
export async function obtenerDisponibilidad(
  organizationId: string,
  params: ParametrosDeDisponibilidad,
  cliente?: ClienteGoogleCalendar,
  actor?: ActorConSedes,
): Promise<TurnoDisponible[]> {
  const { franjasDeTrabajo, serviceType, resource, hastaDelCalculo } = await resolverContexto(
    organizationId,
    params,
  );
  // Lo ocupado se lee en el mismo rango que las franjas: un turno que empieza
  // antes de `hasta` y termina después tiene que chocar con lo que ya hay.
  const rango = { ...params, hasta: hastaDelCalculo };
  if (actor && !estaEnSusSedes(actor, resource.branchId)) {
    throw new AppError("El recurso indicado no existe o no pertenece a tu organización", 400);
  }

  // ---------------------------------------------------------------------------
  // GOOGLE ES OPCIONAL Y SU FALLA NO ROMPE LA DISPONIBILIDAD.
  //
  // Mismo criterio que §4 impone para las reservas, aplicado acá por coherencia:
  // una sucursal sin Google conectado —o con Google caído— tiene que poder
  // seguir mostrando su agenda. Lo que se pierde es la resta de los eventos
  // ajenos del calendario del negocio, y eso puede hacer que se ofrezca un
  // horario que en Google estaba ocupado.
  //
  // ESE RIESGO ES ACEPTADO Y NO ES SIMÉTRICO CON EL DE ROMPER: mostrar un turno
  // de más se resuelve cuando alguien intenta reservarlo o cuando el negocio lo
  // ve; devolver un 500 deja la agenda entera inutilizable. Queda registrado en
  // el log para que no sea invisible.
  // ---------------------------------------------------------------------------
  const calendarioPropio = resource.googleCalendarId ?? undefined;
  const consultarGoogle = !params.googlePorProfesional || calendarioPropio !== undefined;

  // Google y las dos lecturas locales no dependen entre sí: van JUNTAS, no una
  // detrás de otra (PR "menos viajes en la agenda del agente", 2026-10-31).
  // ocupadosEnGoogleOVacio nunca rechaza (ver arriba), así que no cambia qué
  // error ve nadie.
  const [ocupadosEnGoogle, reservas, bloqueos] = await Promise.all([
    consultarGoogle
      ? ocupadosEnGoogleOVacio(
          organizationId,
          serviceType.branchId,
          rango,
          cliente,
          calendarioPropio,
        )
      : Promise.resolve<Intervalo[]>([]),
    findConfirmedBookingsInRange(organizationId, rango.resourceId, rango.desde, rango.hasta),
    findBloqueosQueSeSuperponen(organizationId, rango.resourceId, rango.desde, rango.hasta),
  ]);

  return calcularTurnos({
    franjasDeTrabajo,
    ocupadosEnGoogle,
    bloqueos: bloqueos.map((b) => ({ inicio: b.startsAt, fin: b.endsAt })),
    reservasConfirmadas: reservas.map((r) => ({ inicio: r.startsAt, fin: r.endsAt })),
    duracionMin: serviceType.durationMin,
    capacidad: serviceType.capacity,
    // A-5: el `from` de la consulta filtra los turnos ya generados; no mueve el
    // borde de la franja (resolverContexto la expande entera).
    desde: params.desde,
    ...(params.hastaCuentaInicios ? { empiezanAntesDe: params.hasta } : {}),
  });
}

/** Lo ocupado en el calendario de Google de la sucursal (o el del profesional),
 *  o [] si no hay Google conectado o Google falla: ver GOOGLE ES OPCIONAL arriba.
 *  Nunca rechaza. */
async function ocupadosEnGoogleOVacio(
  organizationId: string,
  branchId: string,
  params: ParametrosDeDisponibilidad,
  cliente: ClienteGoogleCalendar | undefined,
  calendarioPropio: string | undefined,
): Promise<Intervalo[]> {
  try {
    const intervalos = await consultarDisponibilidad(
      organizationId,
      branchId,
      { timeMin: params.desde.toISOString(), timeMax: params.hasta.toISOString() },
      cliente,
      params.googlePorProfesional ? calendarioPropio : undefined,
    );
    return intervalos.map((intervalo) => ({
      inicio: new Date(intervalo.inicio),
      fin: new Date(intervalo.fin),
    }));
  } catch (err) {
    const esSinConexion =
      err instanceof AppError && (err.statusCode === 404 || err.statusCode === 409);
    if (!esSinConexion) {
      logger.warn(
        { err, organizationId, branchId },
        "No se pudo consultar la disponibilidad en Google; se calcula solo con el horario de trabajo y las reservas locales",
      );
    }
    return [];
  }
}

// ---------------------------------------------------------------------------
// Resolución del contexto — COMPARTIDA con POST /api/bookings.
//
// Que la validación del horario de trabajo se calcule UNA sola vez, acá, es un
// requisito y no una refactorización oportunista: si la disponibilidad y la
// reserva usaran dos códigos distintos para decidir "¿este horario está dentro
// del horario de trabajo?", podrían divergir — y esa divergencia se manifiesta
// como un cliente que reserva un turno que el sistema le ofreció y después le
// rechaza. Es el tipo de inconsistencia que nadie ve hasta que la sufre alguien
// de afuera.
// ---------------------------------------------------------------------------
export async function resolverContexto(
  organizationId: string,
  params: {
    resourceId: string;
    serviceTypeId: string;
    desde: Date;
    hasta: Date;
    // Ver ParametrosDeDisponibilidad. Una consulta más, solo si se pide.
    limitarAlHorarioDeLaSede?: boolean;
    // Ver ParametrosDeDisponibilidad. Sin consultas de más: la duración sale
    // del servicio que ya se lee acá.
    hastaCuentaInicios?: boolean;
  },
) {
  // F6 (PR "menos idas a la base"): el servicio, el recurso y el horario de
  // trabajo se leen EN PARALELO — los tres salen de los ids del pedido, no uno
  // del otro. Los chequeos de abajo corren igual y en el mismo orden; solo la
  // sucursal espera, porque sale del recurso.
  const [serviceType, resource, franjas] = await enParalelo([
    getServiceTypeById(organizationId, params.serviceTypeId),
    findResourceById(params.resourceId, organizationId),
    findWorkingHoursByResource(params.resourceId, organizationId),
  ] as const);
  if (!resource) {
    throw new AppError("El recurso indicado no existe o no pertenece a tu organización", 400);
  }

  // EL SERVICIO TIENE QUE SER PROVISTO POR ESE RECURSO. Sin este chequeo se
  // podría pedir disponibilidad de "corte de pelo" contra la sala de masajes, y
  // el resultado sería un horario que después POST /api/bookings rechaza — o
  // peor, acepta.
  //
  // En una clínica, una prestación la hacen varios profesionales
  // (docs/rubros.md §4.3): además del principal, cualquiera de su tabla. La
  // tabla se mira SOLO si el recurso no es el principal, así que para una
  // automotora (que no tiene filas) el camino que acepta es el de siempre, y el
  // que rechaza da el mismo 400.
  if (
    serviceType.resourceId !== resource.id &&
    !(await esProfesionalDeLaPrestacion(organizationId, serviceType, resource.id))
  ) {
    throw new AppError("El servicio indicado no lo provee ese recurso", 400);
  }

  // La zona horaria sale de la SUCURSAL del recurso, nunca del servidor.
  const branch = await getBranchById(organizationId, resource.branchId);

  // Con hastaCuentaInicios, un turno que empieza antes de `hasta` tiene que
  // entrar entero en las franjas: se expanden una duración más allá.
  const hastaDelCalculo = params.hastaCuentaInicios
    ? new Date(params.hasta.getTime() + serviceType.durationMin * 60 * 1000)
    : params.hasta;

  const trabajo = expandirFranjas({
    franjas,
    zona: branch.timezone,
    desde: params.desde,
    hasta: hastaDelCalculo,
  });

  // El horario de la sede, solo si la sede tiene uno PROPIO: sin cargarlo rige
  // el de por defecto (lunes a sábado de 9 a 20), que sirve para no mandar
  // mensajes de madrugada pero no se eligió para la agenda. Una clínica que
  // nunca cargó su horario no pierde turnos sin enterarse.
  let franjasDeTrabajo = trabajo;
  if (params.limitarAlHorarioDeLaSede === true) {
    const deLaSede = await findBusinessHoursByBranch(branch.id, organizationId);
    if (deLaSede.length > 0) {
      franjasDeTrabajo = recortarAlHorario(
        trabajo,
        expandirFranjas({
          franjas: deLaSede,
          zona: branch.timezone,
          desde: params.desde,
          hasta: hastaDelCalculo,
        }),
      );
    }
  }

  return { serviceType, resource, branch, franjasDeTrabajo, hastaDelCalculo };
}

// Reexportada para que booking.service.ts use LA MISMA función de contención que
// la disponibilidad, y no una copia.
export { estaDentroDelHorario };
