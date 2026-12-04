import type { Conversation, Prisma } from "@prisma/client";
import { logger } from "../../lib/logger";
import {
  guardarEstadoDelFlujo,
  updateConversation,
} from "../../repositories/conversation.repository";
import { createMessage, findMessageByExternalId } from "../../repositories/message.repository";
import { validarOpciones } from "../../utils/opcionesDeWhatsapp";
import { conLeaseVigente } from "../leaseDelTurno";
import {
  AUDITORIA_DE_REGLA_DEL_RUBRO,
  primeraDecisionDeEntrada,
  type AvisoFijo,
  type ContextoDeLaRegla,
  type ReglasDelRubro,
} from "../reglasDelRubro";
import { configuracionEfectiva } from "./configuracion";
import { decidirConOpciones, FLUJOS_DE_OPCIONES, type FlujoDeOpciones } from "./enrutador";
import { leerEstadoDelFlujo, nuevoEstadoDelFlujo } from "./estado";

// ---------------------------------------------------------------------------
// El enrutador de opciones dentro del turno (docs/mensajes-con-opciones.md
// §1.5 y §6): lee la configuración y el estado, decide (enrutador.ts) y, si
// un flujo responde, guarda la respuesta como mensaje AUTOMATION (con sus
// opciones y la marca de auditoría), registra el aviso de privacidad y
// escribe el estado con compare-and-swap. Corre bajo el lock de la
// conversación (lo toma quien llama: el worker o runAgentTurn). null = el
// turno sigue a la IA, como hoy.
// ---------------------------------------------------------------------------

export const AUDITORIA_DE_OPCIONES = "opciones_por_codigo";

/** Los flujos que valen para el rubro (ReglasDelRubro.flujosDeOpciones; en
 *  una clínica, la reserva), más los que registren los tests. */
export function flujosDelRubro(reglas: ReglasDelRubro): ReadonlyMap<string, FlujoDeOpciones> {
  return new Map([...reglas.flujosDeOpciones, ...FLUJOS_DE_OPCIONES]);
}

/** La línea de contexto para la IA (D5): solo con un flujo vigente. */
export function lineaDelFlujoParaLaIA(
  reglas: ReglasDelRubro,
  flowState: Prisma.JsonValue | null,
  ahora: Date,
): string[] {
  const estado = leerEstadoDelFlujo(flowState, ahora);
  if (!estado) return [];
  const linea = flujosDelRubro(reglas).get(estado.flujo)?.lineaParaLaIA?.(estado);
  return linea ? [linea] : [];
}

export interface RespuestaPorOpciones {
  salienteId: string;
  respuesta: string;
  marca: {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
    allowed: true;
  };
  // PR4: si la respuesta derivó a una persona ("Hablar con alguien"), y las
  // marcas que quedaron en el saliente (con la de la regla, si derivó).
  handoff: boolean;
  handoffActivityId: string | null;
  marcas: RespuestaPorOpciones["marca"][];
}

export async function resolverConOpciones(args: {
  agent: { id: string; branchId: string; optionsConfig: Prisma.JsonValue | null };
  reglas: ReglasDelRubro;
  // El registro del aviso de privacidad del rubro (en una clínica,
  // registrarAvisoDePrivacidad; §4.3). Lo pasa el orquestador: el núcleo no
  // importa de un producto (docs/ordenamiento-productos.md §0.2).
  registrarAvisoDePrivacidad: () => Promise<unknown>;
  // PR4: la derivación de siempre (ejecutarHandoff) y el texto para el
  // contacto según el horario de la sede. La pasa el orquestador, como el
  // aviso de privacidad.
  derivar: (d: {
    motivo: string;
    aviso: AvisoFijo;
  }) => Promise<{ texto: string; activityId: string | null }>;
  contactId: string;
  conversation: Conversation;
  texto: string;
  // La opción tocada en el entrante del job (messages.option_id y
  // reply_to_external_id). Solo WhatsApp.
  opcion?: { id: string; replyToExternalId: string | null } | null;
  contextoDeLaRegla: ContextoDeLaRegla;
  flujos?: ReadonlyMap<string, FlujoDeOpciones>;
  ahora?: Date;
  // La conversación sigue derivada por una regla del rubro: solo corre el
  // atajo "menú" (enrutador.ts, atajoPorTexto).
  modoDerivado?: boolean;
}): Promise<RespuestaPorOpciones | null> {
  const { conversation, reglas } = args;
  const organizationId = conversation.organizationId;
  const config = configuracionEfectiva(reglas.opcionesPorDefecto, args.agent.optionsConfig, {
    agentId: args.agent.id,
  });
  // Apagado (lo normal hasta que se prenda por organización): ni una consulta.
  if (!config.activo || conversation.channel !== "WHATSAPP") return null;

  const ahora = args.ahora ?? new Date();
  const estado = leerEstadoDelFlujo(conversation.flowState, ahora);
  let respondeA: string | null = null;
  // En modo derivado un toque va a la IA sin mirar a qué menú respondió.
  if (args.opcion?.replyToExternalId && !args.modoDerivado) {
    const menu = await findMessageByExternalId(organizationId, args.opcion.replyToExternalId);
    respondeA = menu && menu.conversationId === conversation.id ? menu.id : null;
  }

  const decision = await decidirConOpciones(
    {
      activo: true,
      canal: conversation.channel,
      texto: args.texto,
      opcion: args.opcion ? { id: args.opcion.id, respondeA } : null,
      modoDerivado: args.modoDerivado === true,
      estado,
      esConsultaQueResuelveElRubro: (texto) =>
        primeraDecisionDeEntrada(reglas.entrada, [texto], args.contextoDeLaRegla) !== null,
      ahora,
      contexto: {
        organizationId,
        conversationId: conversation.id,
        contactId: args.contactId,
        agentId: args.agent.id,
        branchId: args.agent.branchId,
        canal: conversation.channel,
        configuracion: config,
        ahora,
      },
    },
    args.flujos ?? flujosDelRubro(reglas),
  );
  if (decision.tipo === "ia") {
    if (decision.error) {
      logger.error(
        { organizationId, conversationId: conversation.id, err: decision.error },
        "Mensajes con opciones: el flujo falló; el turno sigue a la IA",
      );
    }
    return null;
  }

  const { respuesta } = decision;
  // Review #2 del #671: un mensaje con opciones que no cumple los topes de
  // Meta (una lista vacía, un título largo) fallaría recién al mandarlo, con
  // el saliente ya guardado. Se controla ANTES: si no pasa, el turno va a la IA.
  if (respuesta.opciones) {
    const errores = validarOpciones({
      cuerpo: respuesta.cuerpo,
      ...(respuesta.encabezado !== undefined ? { encabezado: respuesta.encabezado } : {}),
      ...(respuesta.pie !== undefined ? { pie: respuesta.pie } : {}),
      opciones: respuesta.opciones,
    });
    if (errores.length > 0) {
      logger.error(
        { organizationId, conversationId: conversation.id, flujo: decision.flujo, errores },
        "Mensajes con opciones: el flujo armó un mensaje inválido; el turno sigue a la IA",
      );
      return null;
    }
  }
  // El aviso de privacidad antes de la respuesta, como en el camino de la IA
  // (§4.3): la respuesta por código puede ser el primer contacto.
  await args.registrarAvisoDePrivacidad();

  // "Hablar con alguien": la derivación de siempre, y su texto después del
  // cuerpo (si el flujo puso uno).
  let cuerpo = respuesta.cuerpo;
  let handoffActivityId: string | null = null;
  const decisionDeDerivar = respuesta.derivar?.(args.contextoDeLaRegla) ?? null;
  if (decisionDeDerivar) {
    const derivacion = await args.derivar({
      motivo: decisionDeDerivar.motivo,
      aviso: decisionDeDerivar.aviso,
    });
    handoffActivityId = derivacion.activityId;
    cuerpo = [respuesta.cuerpo, decisionDeDerivar.mensaje ?? derivacion.texto]
      .filter((t) => t.trim() !== "")
      .join("\n\n");
  }

  const marca = {
    id: AUDITORIA_DE_OPCIONES,
    name: AUDITORIA_DE_OPCIONES,
    arguments: {
      flujo: decision.flujo,
      paso: respuesta.paso,
      opcion: decision.opcion,
      resultado: "respondido",
    },
    allowed: true as const,
  };
  const opciones = respuesta.opciones
    ? {
        ...(respuesta.encabezado !== undefined ? { encabezado: respuesta.encabezado } : {}),
        ...(respuesta.pie !== undefined ? { pie: respuesta.pie } : {}),
        opciones: respuesta.opciones,
      }
    : null;

  // Una derivación del flujo calla al agente como la de una regla del rubro
  // (callaDespuesDeDerivar, en una clínica): el silencio se lee en el último
  // saliente del AGENTE con la marca de la regla (calladoPorUnaReglaDelRubro),
  // así que ese mensaje se guarda como del agente y con las dos marcas.
  const marcaDeLaDerivacion = decisionDeDerivar
    ? {
        id: `${AUDITORIA_DE_REGLA_DEL_RUBRO}-opciones`,
        name: AUDITORIA_DE_REGLA_DEL_RUBRO,
        arguments: {
          regla: decisionDeDerivar.regla,
          capa: "opciones",
          motivo: decisionDeDerivar.motivo,
        },
        allowed: true as const,
      }
    : null;

  const saliente = await conLeaseVigente(async (db) => {
    const creado = await createMessage(
      {
        organizationId,
        conversationId: conversation.id,
        direction: "OUTBOUND",
        senderType: marcaDeLaDerivacion ? "AGENT" : "AUTOMATION",
        content: cuerpo,
        ...(opciones ? { options: opciones as unknown as Prisma.InputJsonValue } : {}),
        toolCalls: (marcaDeLaDerivacion
          ? [marca, marcaDeLaDerivacion]
          : [marca]) as unknown as Prisma.InputJsonValue,
      },
      db,
    );
    if (respuesta.estado !== undefined) {
      const nuevo =
        respuesta.estado === null
          ? null
          : nuevoEstadoDelFlujo(
              { ...respuesta.estado, ...(opciones ? { menuMessageId: creado.id } : {}) },
              ahora,
            );
      const { count } = await guardarEstadoDelFlujo(
        conversation.id,
        organizationId,
        conversation.flowState,
        nuevo as Prisma.InputJsonValue | null,
        db,
      );
      if (count === 0) {
        logger.warn(
          { organizationId, conversationId: conversation.id, flujo: decision.flujo },
          "Mensajes con opciones: el estado cambió mientras tanto; no se pisa",
        );
      }
    }
    return creado;
  });
  await updateConversation(conversation.id, organizationId, {
    lastMessageAt: saliente.createdAt,
  });
  logger.info(
    {
      organizationId,
      conversationId: conversation.id,
      flujo: decision.flujo,
      paso: respuesta.paso,
    },
    "Mensajes con opciones: respuesta por código, sin llamar al modelo",
  );
  return {
    salienteId: saliente.id,
    respuesta: cuerpo,
    marca,
    handoff: decisionDeDerivar !== null,
    handoffActivityId,
    marcas: marcaDeLaDerivacion ? [marca, marcaDeLaDerivacion] : [marca],
  };
}
