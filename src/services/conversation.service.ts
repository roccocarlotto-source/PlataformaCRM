import type { Conversation, Message } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { cancelPendingInboundJobsOfConversation } from "../repositories/agentInboundJob.repository";
import {
  closeConversation as closeConversationRepo,
  countConversations,
  findCandidatasPendientes,
  findConversationWithMessages,
  findManyConversations,
  updateConversation,
  type ConversationFilters,
  type ConversationSortBy,
  type SortOrder,
} from "../repositories/conversation.repository";
import { AppError } from "../utils/AppError";
import { exigirSedeDelActor, filtroDeSedes, sedesDelActor, type ActorConSedes } from "./permisos";
import {
  conversacionesConPedidoSinResponder,
  pedidoSinResponderDelHilo,
} from "./avisoSinRespuesta.service";
import { finDeLaVentanaDeWhatsapp } from "../utils/ventanaDeWhatsapp";
import { generarBriefDeConversacion } from "./conversationBrief.service";
import { whereTareaDelPedido } from "./tareaDelPedido";

// ---------------------------------------------------------------------------
// Bandeja de conversaciones (ítem 66 de docs/frontend-cambios-pendientes.md):
// la lectura de las conversaciones que el módulo de Agentes de IA ya venía
// escribiendo (docs/ai-agent-architecture.md §3). Mismo molde exacto que
// automation.service.ts / knowledgeBaseEntry.service.ts: scopeado por
// organizationId en cada operación, paginación con la misma forma de
// respuesta, 404 con AppError.
//
// RESPONDER vive aparte, en conversationReply.service.ts (I-03 de
// docs-privados/auditoria-2026-09-24-punta-a-punta.md, local): hasta ese PR
// no existía porque un Message saliente no es una fila más en `messages` —hay
// que ENTREGARLO por el canal—, y guardar uno que nadie entrega le mostraría
// al vendedor que contestó cuando el contacto no recibió nada. Por eso
// responder existe solo para WhatsApp, que sí tiene entrega.
//
// LAS ESCRITURAS DE ESTE ARCHIVO son las dos del brief (ítem 73) y el cierre
// (ítem 168). Ninguna crea un Message: el brief es una anotación INTERNA sobre
// la conversación —vive en dos columnas de `conversations` y no lo ve el
// contacto— y cerrar es un cambio de status.
//
// LA OTRA COSA QUE NO HAY: aislamiento por usuario. A diferencia de
// activity.service.ts —que acota a un USER a lo que tiene asignado (ítem
// 25)—, acá cualquier usuario autenticado de la organización ve todas las
// conversaciones. Una conversación no tiene dueño mientras el agente la
// atiende (assignedUserId se completa recién en el handoff, y puede quedar en
// NULL si el contacto no tenía vendedor), así que filtrar por usuario dejaría
// la bandeja vacía justo en el caso normal.
// ---------------------------------------------------------------------------

export interface ListConversationsParams {
  page: number;
  pageSize: number;
  search?: string;
  branchId?: string;
  agentId?: string;
  contactId?: string;
  status?: ConversationFilters["status"];
  channel?: ConversationFilters["channel"];
  // "Mis pendientes" (UX-02): solo las que esperan a una persona y le tocan
  // a quien pregunta (pendientesDelActor). Es la lista a la que lleva el
  // contador del menú.
  pendientes?: boolean;
  sortBy: ConversationSortBy;
  sortOrder: SortOrder;
}

// Quien mira la bandeja: sus sedes (R20) y, para "Mis pendientes", quién es.
export type ActorDeLaBandeja = ActorConSedes & { userId?: string };

// `actor` (R20): una Recepción de clínica ve solo las conversaciones de sus
// sedes (filtroDeSedes); para cualquier otro usuario, la bandeja de antes.
export async function listConversations(
  organizationId: string,
  params: ListConversationsParams,
  actor?: ActorDeLaBandeja,
) {
  const { page, pageSize, sortBy, sortOrder, pendientes, ...pedidos } = params;
  const filters: ConversationFilters = actor
    ? { ...pedidos, branchId: undefined, ...filtroDeSedes(actor, pedidos.branchId) }
    : pedidos;
  if (pendientes) {
    filters.ids = await pendientesDelActor(organizationId, actor);
  }
  const skip = (page - 1) * pageSize;

  const [data, total] = await Promise.all([
    findManyConversations(organizationId, filters, { skip, take: pageSize }, { sortBy, sortOrder }),
    countConversations(organizationId, filters),
  ]);
  // La marca "pidió hablar con una persona · sin responder" (ver
  // avisoSinRespuesta.service.ts), para toda la página de una vez.
  const conMarca = await conversacionesConPedidoSinResponder(organizationId, data);

  return {
    data: data.map((conversation) => ({
      ...conversation,
      humanRequestUnanswered: conMarca.has(conversation.id),
    })),
    pagination: {
      page,
      pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / pageSize),
    },
  };
}

// ---------------------------------------------------------------------------
// UX-02 (docs-privados/auditoria-2026-10-21/informe-etapa-2.md, local): lo que
// le espera a quien mira la bandeja. UNA función para el contador del menú y
// para el filtro "Mis pendientes" de la lista: los dos parten de estos ids,
// así que no pueden dar distinto (lo fija conversationPendientes.integration-test.ts).
//
// Pendiente = derivada esperando respuesta de una persona, o con la marca
// "pidió hablar con una persona · sin responder" (la misma función que pinta
// la marca en la lista: conversacionesConPedidoSinResponder).
//
// Alcance (decisión de Rocco, 26/10), dentro de lo que la bandeja ya le deja
// ver a cada uno:
//   - ADMIN: toda la organización;
//   - RECEPCION de clínica: sus sedes, con el mismo filtro de la bandeja (R20);
//   - USER: las asignadas a él más las que no tienen a nadie asignado, de toda
//     la organización (un USER no tiene sucursal; la bandeja le muestra todas).
// ---------------------------------------------------------------------------

export async function pendientesDelActor(
  organizationId: string,
  actor?: ActorDeLaBandeja,
): Promise<string[]> {
  const sedes = actor ? sedesDelActor(actor) : "todas";
  const candidatas = await findCandidatasPendientes(organizationId, {
    ...(sedes === "todas" ? {} : { sedes }),
    ...(actor?.role === "USER" && actor.userId ? { usuarioId: actor.userId } : {}),
  });
  const esperando = candidatas.filter((c) => c.esperando).map((c) => c.id);
  const conMarca = await conversacionesConPedidoSinResponder(
    organizationId,
    candidatas.filter((c) => !c.esperando),
  );
  return [...esperando, ...conMarca];
}

export async function contarPendientes(
  organizationId: string,
  actor?: ActorDeLaBandeja,
): Promise<number> {
  return (await pendientesDelActor(organizationId, actor)).length;
}

// 404 y no 403 cuando la conversación es de otra organización, mismo criterio
// que todo el resto del CRUD: el WHERE ya lleva organizationId, así que la
// fila simplemente no existe para quien pregunta — y responder 403 confirmaría
// que ese id existe en algún lado.
// Una conversación de otra sede, para una Recepción de clínica, es el mismo
// 404 (R20).
export async function getConversationById(
  organizationId: string,
  id: string,
  actor?: ActorConSedes,
) {
  const conversation = await findConversationWithMessages(id, organizationId);
  if (!conversation) {
    throw new AppError("Conversación no encontrada", 404);
  }
  if (actor) exigirSedeDelActor(actor, conversation.branchId, "Conversación no encontrada");
  return { ...conversation, ...(await estadoDeAtencion(conversation)) };
}

// Lo que la pantalla necesita para el cuadro de respuesta (I-03 de
// docs-privados/auditoria-2026-09-24-punta-a-punta.md, local), calculado acá
// y no en el frontend para que la regla viva en un solo lugar:
//   - agentPaused: una persona atiende y el agente no contesta (la MISMA
//     función que usa el gate del loop, humanoAtiendeLaConversacion).
//   - replyWindowEndsAt: hasta cuándo WhatsApp, Messenger o Instagram aceptan
//     texto libre (24 h desde el último mensaje del cliente). null si el
//     cliente nunca escribió, y siempre null en la web, que no tiene ventana.
//   - humanRequestUnanswered: se la devolvió al agente sin que nadie le
//     escribiera al cliente, y sigue sin respuesta (avisoSinRespuesta.service.ts).
// El hilo ya viene entero en la conversación, así que salen de ahí sin otra
// ida a la base.
export async function estadoDeAtencion(
  conversation: Pick<Conversation, "id" | "organizationId" | "status" | "contactId" | "channel"> & {
    messages: Pick<Message, "direction" | "senderType" | "noticeType" | "createdAt">[];
  },
) {
  const ultimoEntrante = conversation.messages
    .filter((m) => m.direction === "INBOUND" && m.senderType === "CONTACT")
    .at(-1);
  // F6 / FABLE-I-03 (docs-privados, local): humanoAtiendeLaConversacion iba a
  // la base por el último mensaje del negocio, que acá ya está: el hilo viene
  // entero. Esta pantalla se vuelve a pedir cada 5 segundos. La regla es la
  // misma (derivada, y el último entre HUMAN y AGENT fue una persona).
  const ultimoDelNegocio = conversation.messages
    .filter((m) => m.senderType === "HUMAN" || m.senderType === "AGENT")
    .at(-1);
  return {
    agentPaused:
      conversation.status === "TRANSFERRED_TO_HUMAN" && ultimoDelNegocio?.senderType === "HUMAN",
    replyWindowEndsAt:
      conversation.channel === "WEB"
        ? null
        : finDeLaVentanaDeWhatsapp(ultimoEntrante?.createdAt ?? null),
    humanRequestUnanswered: await pedidoSinResponderDelHilo(conversation),
  };
}

// ---------------------------------------------------------------------------
// El brief (ítem 73). Las dos operaciones devuelven la conversación ENTERA con
// su hilo, y no solo el brief: es la misma forma que ya devuelve el GET del
// detalle, así que la pantalla puede meter la respuesta en la cache de
// react-query sin una segunda lectura ni un merge a mano.
//
// LAS DOS EMPIEZAN POR getConversationById, y no es una lectura de más: es lo
// que hace que una conversación de otra organización —o un id inexistente— sea
// 404 ANTES de escribir nada o de gastar una llamada al proveedor de LLM. Un
// updateMany con organizationId en el WHERE también aislaría, pero devolvería
// `{ count: 0 }` en silencio y habría que traducirlo igual; acá el 404 sale de
// un solo lugar para las tres operaciones.
// ---------------------------------------------------------------------------

// La edición A MANO. Es la única operación que completa briefEditedByUserId,
// porque es la única en la que el texto lo escribió una persona.
//
// `null` vacía el brief y lo devuelve al estado "todavía no se generó", con la
// pantalla ofreciendo generarlo de nuevo. Se vacían LOS DOS campos: un editor
// registrado sobre un brief inexistente no querría decir nada.
export async function updateConversationBrief(
  organizationId: string,
  id: string,
  userId: string,
  brief: string | null,
  actor?: ActorConSedes,
) {
  await getConversationById(organizationId, id, actor);

  const texto = brief?.trim() ? brief.trim() : null;
  await updateConversation(id, organizationId, {
    brief: texto,
    briefEditedByUserId: texto === null ? null : userId,
  });

  return getConversationById(organizationId, id);
}

// La generación A PEDIDO desde la pantalla. A diferencia del disparador
// automático dentro de ejecutarHandoff, acá el error SÍ sube: no hay ningún
// handoff que proteger, es una acción explícita de una persona que apretó un
// botón, y tiene que poder ver que falló en vez de quedarse mirando un brief
// que no cambió. El errorHandler traduce solo: LlmProviderError ya es 502 y el
// proveedor sin configurar ya es 500.
export async function generateConversationBrief(
  organizationId: string,
  id: string,
  actor?: ActorConSedes,
) {
  await getConversationById(organizationId, id, actor);
  await generarBriefDeConversacion(organizationId, id);
  return getConversationById(organizationId, id);
}

// ---------------------------------------------------------------------------
// El cierre manual (ítem 168). Mismo molde que las dos del brief: 404 antes de
// escribir y la conversación ENTERA de vuelta, para que la pantalla actualice
// la cache sin una segunda lectura.
//
// Tampoco escribe en `messages`: cerrar es un cambio de status, no un mensaje
// que se le entregue al contacto. La barrera del ítem 66 sigue intacta.
//
// IDEMPOTENTE: cerrar una conversación ya cerrada no es un error. El CAS del
// repositorio deja 0 filas afectadas y esto devuelve el estado actual, que es
// justo lo que pidió quien apretó el botón (con dos pestañas abiertas, la
// segunda no tiene por qué ver un error).
// ---------------------------------------------------------------------------
//
// B-16 (docs-privados/auditoria-2026-09-30-corta.md, local): en la misma
// transacción se cancelan los jobs del agente que todavía no corrieron sobre
// esta conversación. El que ya estaba corriendo lo corta el worker al releer la
// conversación bajo el lock, y derivar ya no reabre una CLOSED.
//
// CB-6 (prueba general, 08/12/2026): cuando la cierra una persona, la tarea de
// la derivación que sigue abierta para ese contacto se completa también, con
// una nota. Si no, quedaba pendiente en "Mis tareas" algo que ya se resolvió.
// Un ADMIN la deja confirmada, igual que cuando completa una tarea a mano (§29).
export const NOTA_TAREA_COMPLETADA_AL_CERRAR = "Completada al cerrar la conversación.";

export async function closeConversation(
  organizationId: string,
  id: string,
  actor?: ActorConSedes & { userId?: string },
) {
  const conversacion = await getConversationById(organizationId, id, actor);
  await prisma.$transaction(async (tx) => {
    const cierre = await closeConversationRepo(id, organizationId, tx);
    if (cierre.count === 1) {
      await cancelPendingInboundJobsOfConversation(organizationId, id, tx);
      if (actor?.userId) {
        const tarea = await tx.activity.findFirst({
          where: {
            ...whereTareaDelPedido(organizationId, conversacion.contactId),
            completedAt: null,
          },
          orderBy: { createdAt: "desc" },
          select: { id: true, body: true },
        });
        if (tarea) {
          const ahora = new Date();
          await tx.activity.updateMany({
            where: { id: tarea.id, organizationId, completedAt: null },
            data: {
              completedAt: ahora,
              body: tarea.body
                ? `${tarea.body}

${NOTA_TAREA_COMPLETADA_AL_CERRAR}`
                : NOTA_TAREA_COMPLETADA_AL_CERRAR,
              ...(actor.role === "ADMIN"
                ? { confirmedAt: ahora, confirmedById: actor.userId }
                : {}),
            },
          });
        }
      }
    }
  });
  return getConversationById(organizationId, id);
}
