import { Prisma } from "@prisma/client";
import { prisma, type Db } from "../lib/prisma";

// ---------------------------------------------------------------------------
// LOS CONTEOS DE LA ALERTA DE ENVÍOS (GET /health/envios, ver
// services/alertaDeEnvios.service.ts y docs/deployment.md, "Alertas").
//
// UNA SOLA CONSULTA, una sola ida a la base, y solo números: ningún id,
// nombre, teléfono ni texto de un mensaje sale de acá. Los motivos de error se
// leen dentro de la consulta para descartar las fallas esperables y nunca se
// devuelven.
//
// LA HORA ES LA DE POSTGRES (now()), no la de Node: las colas comparan
// next_attempt_at y updated_at contra now(), y un desfasaje de reloj entre los
// dos daría vencidos que no existen.
//
// Fuera quedan las organizaciones de QA (is_qa): sus envíos fallan a propósito
// (no tienen número de WhatsApp).
// ---------------------------------------------------------------------------

export interface ConteosDeEnvios {
  // Mensajes de los últimos `ventanaMin` minutos que intentaron salir.
  salientes: { fallas: number; intentos: number };
  entrantes: {
    // Mensajes entrantes que el agente dio por perdidos en la ventana.
    fallidos: number;
    // Cuántos esperan hace más de `entranteAtascadoMin` minutos y, de esos,
    // los minutos del más viejo (null si no hay ninguno).
    atascados: number;
    minutosDelMasViejo: number | null;
  };
  // Envíos programados cuyo momento pasó hace más de `vencidoMin` minutos y
  // ningún worker tomó.
  vencidos: { cantidad: number; minutosDelMasViejo: number | null };
}

export interface VentanasDeLaAlerta {
  ventanaMin: number;
  entranteAtascadoMin: number;
  vencidoMin: number;
}

// La ventana de 24 h de WhatsApp cerrada (131047, "re-engagement message") es
// una falla esperable: el cliente no escribe hace más de un día y el mensaje
// libre no puede salir. Le pasa a un cliente, no a la plataforma.
export const FALLA_ESPERABLE = "131047|re-engagement";

interface FilaDeConteos {
  fallas: number;
  intentos: number;
  entrantes_fallidos: number;
  entrantes_atascados: number;
  entrante_mas_viejo_min: number | null;
  vencidos: number;
  vencido_mas_viejo_min: number | null;
}

export async function contarEnvios(
  ventanas: VentanasDeLaAlerta,
  // Acota el conteo a estas organizaciones. Producción no lo usa: es para que
  // los tests de integración no cuenten lo que dejaron otros archivos.
  opciones: { soloOrganizaciones?: string[] } = {},
  db: Db = prisma,
): Promise<ConteosDeEnvios> {
  const filtro = (alias: string) => {
    const columna = Prisma.raw(`${alias}.organization_id`);
    const deEstas =
      opciones.soloOrganizaciones === undefined
        ? Prisma.empty
        : Prisma.sql`AND ${columna} = ANY(${opciones.soloOrganizaciones}::uuid[])`;
    return Prisma.sql`${columna} NOT IN (SELECT id FROM organizations WHERE is_qa) ${deEstas}`;
  };
  const desde = Prisma.sql`now() - make_interval(mins => ${ventanas.ventanaMin}::int)`;
  const atascadoDesde = Prisma.sql`now() - make_interval(mins => ${ventanas.entranteAtascadoMin}::int)`;
  const vencidoDesde = Prisma.sql`now() - make_interval(mins => ${ventanas.vencidoMin}::int)`;

  // Las colas de envíos programados: recordatorio, reseña y control
  // (booking_messages), QR, seguimiento de consultas, cupón y los mensajes del
  // taller. Todas tienen la misma forma (status, last_error, next_attempt_at).
  // FAILED es "agotó sus reintentos"; CANCELLED es una decisión (turno
  // cancelado, sin teléfono) y no cuenta.
  const colas = [
    "booking_messages",
    "qr_follow_ups",
    "inquiry_follow_ups",
    "discount_voucher_follow_ups",
    "service_messages",
  ] as const;

  const intentosDeColas = colas.map(
    (tabla) => Prisma.sql`
      SELECT (t.status::text = 'FAILED') AS falla, t.last_error AS error
      FROM ${Prisma.raw(tabla)} t
      WHERE t.status::text IN ('SENT', 'FAILED') AND t.updated_at > ${desde} AND ${filtro("t")}`,
  );
  const vencidosDeColas = colas.map(
    (tabla) => Prisma.sql`
      SELECT t.next_attempt_at AS momento
      FROM ${Prisma.raw(tabla)} t
      WHERE t.status::text = 'PENDING' AND t.next_attempt_at < ${vencidoDesde} AND ${filtro("t")}`,
  );

  const [fila] = await db.$queryRaw<FilaDeConteos[]>`
    WITH intentos AS (
      ${Prisma.join(intentosDeColas, " UNION ALL ")}
      UNION ALL
      -- Las respuestas del agente y de las personas del negocio. Las
      -- automatizaciones (AUTOMATION) quedan afuera: los avisos automáticos
      -- que no se pueden mandar nacen FAILED con su motivo sin haber
      -- intentado salir, y las automatizaciones que fallan de verdad ya
      -- cuentan por su cola.
      SELECT (m.delivery_status = 'FAILED') AS falla, m.delivery_error AS error
      FROM messages m
      WHERE m.direction = 'OUTBOUND'
        AND m.sender_type IN ('AGENT', 'HUMAN')
        AND m.delivery_status IN ('SENT', 'DELIVERED', 'READ', 'FAILED')
        AND m.created_at > ${desde}
        AND ${filtro("m")}
    ),
    vencidos AS (
      ${Prisma.join(vencidosDeColas, " UNION ALL ")}
    ),
    atascados AS (
      -- PENDING cuyo turno llegó hace rato, o PROCESSING cuyo lease venció
      -- hace rato: nadie está procesando la cola.
      SELECT coalesce(j.next_attempt_at, j.created_at) AS momento
      FROM agent_inbound_jobs j
      WHERE ${filtro("j")}
        AND (
          (j.status = 'PENDING' AND coalesce(j.next_attempt_at, j.created_at) < ${atascadoDesde})
          OR (j.status = 'PROCESSING' AND j.locked_until < ${atascadoDesde})
        )
    )
    SELECT
      (SELECT count(*) FROM intentos
        WHERE falla AND NOT coalesce(error ~* ${FALLA_ESPERABLE}, false))::int AS fallas,
      (SELECT count(*) FROM intentos)::int AS intentos,
      (SELECT count(*) FROM agent_inbound_jobs j
        WHERE j.status = 'FAILED' AND j.updated_at > ${desde} AND ${filtro("j")})::int
        AS entrantes_fallidos,
      (SELECT count(*) FROM atascados)::int AS entrantes_atascados,
      (SELECT floor(extract(epoch FROM now() - min(momento)) / 60) FROM atascados)::int
        AS entrante_mas_viejo_min,
      (SELECT count(*) FROM vencidos)::int AS vencidos,
      (SELECT floor(extract(epoch FROM now() - min(momento)) / 60) FROM vencidos)::int
        AS vencido_mas_viejo_min
  `;

  return {
    salientes: { fallas: fila.fallas, intentos: fila.intentos },
    entrantes: {
      fallidos: fila.entrantes_fallidos,
      atascados: fila.entrantes_atascados,
      minutosDelMasViejo: fila.entrante_mas_viejo_min,
    },
    vencidos: { cantidad: fila.vencidos, minutosDelMasViejo: fila.vencido_mas_viejo_min },
  };
}
