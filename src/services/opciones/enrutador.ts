import type { ConversationChannel } from "@prisma/client";
import type { OpcionesDeWhatsapp } from "../../utils/opcionesDeWhatsapp";
import type { ContextoDeLaRegla, DecisionDelRubro } from "../reglasDelRubro";
import type { ConfiguracionDeOpciones } from "./configuracion";
import type { EstadoDelFlujo } from "./estado";
import { leerIdDeOpcion, type IdDeOpcion } from "./idDeOpcion";

// ---------------------------------------------------------------------------
// El enrutador de opciones (docs/mensajes-con-opciones.md §1.5): ¿este turno
// lo resuelve un flujo por código, o va a la IA?
//
// Corre en responderSinMedir DESPUÉS de la urgencia de salud, de una persona
// atendiendo y del agente callado por una regla, y ANTES del nivel de IA (así
// funciona con la IA apagada, D10) y de las reglas de entrada no prioritarias.
// El botón del recordatorio y las respuestas fijas del worker van antes y no
// cambian.
//
// La regla de fondo: ANTE CUALQUIER DUDA, LA IA. Un id que no es nuestro, un
// flujo que no existe, un botón viejo que el flujo no sabe resolver, un texto
// que el flujo no espera o un error del flujo: el turno sigue como hoy.
// ---------------------------------------------------------------------------

/** Lo que el flujo le contesta al contacto. Sin `opciones`, es texto. */
export interface RespuestaDelFlujo {
  cuerpo: string;
  encabezado?: string;
  pie?: string;
  opciones?: OpcionesDeWhatsapp;
  // El paso que quedó, para la marca de auditoría (§6).
  paso: string;
  // El estado después de responder: undefined = no se toca; null = se borra;
  // un estado = se guarda (con el id del mensaje que se manda como menú).
  estado?: Pick<EstadoDelFlujo, "flujo" | "paso" | "datos"> | null;
  // PR4: derivar a una persona ("Hablar con alguien", un turno que ya no se
  // puede cambiar). Una decisión como la de una regla del rubro: la tarea con
  // su aviso fijo (sin brief, sin modelo) y su mensaje. mensaje null = el texto
  // de la derivación pedida, según el horario de la sede. Quien guarda la
  // respuesta llama a la derivación de siempre y suma ese texto al cuerpo.
  derivar?: (contexto: ContextoDeLaRegla) => DerivacionDelFlujo;
}

export type DerivacionDelFlujo = Omit<DecisionDelRubro, "mensaje"> & { mensaje: string | null };

/** Lo que un flujo necesita saber de la conversación. */
export interface ContextoDelFlujo {
  organizationId: string;
  conversationId: string;
  contactId: string;
  agentId: string;
  branchId: string;
  // PR3: el canal, la configuración efectiva del agente y el momento del turno.
  canal: ConversationChannel;
  configuracion: ConfiguracionDeOpciones;
  ahora: Date;
}

interface ContextoDelToque {
  id: IdDeOpcion;
  estado: EstadoDelFlujo | null;
  contexto?: ContextoDelFlujo;
}

export interface FlujoDeOpciones {
  nombre: string;
  /** Las opciones de entrada (las de la bienvenida, "Mis turnos") valen
   *  siempre y reinician su flujo. */
  esEntrada: (paso: string) => boolean;
  resolver: (ctx: ContextoDelToque) => Promise<RespuestaDelFlujo | null>;
  /** Un toque de mitad de flujo sin estado, de otro menú o con el paso ya
   *  avanzado (§7.3). null = no sabe: va a la IA. */
  opcionVieja: (ctx: ContextoDelToque) => Promise<RespuestaDelFlujo | null>;
  /** ¿Este texto es el dato que el paso espera (el apellido)? */
  aceptaTexto: (paso: string, texto: string) => boolean;
  resolverTexto: (ctx: {
    texto: string;
    estado: EstadoDelFlujo;
    contexto?: ContextoDelFlujo;
  }) => Promise<RespuestaDelFlujo | null>;
  /** PR3 (D5): una línea para el prompt cuando la persona escribe texto
   *  libre con este flujo a medias, para que la IA no empiece de cero. */
  lineaParaLaIA?: (estado: EstadoDelFlujo) => string | null;
  /** PR4 (§4.1): un texto sin flujo en curso que el flujo toma como entrada
   *  (la bienvenida ante un saludo). null = no lo toma. */
  entradaPorTexto?: (ctx: {
    texto: string;
    contexto?: ContextoDelFlujo;
  }) => Promise<RespuestaDelFlujo | null>;
  /** El atajo "menú" (decisión de Rocco del 2026-12-04): un texto que el
   *  flujo toma SIEMPRE, antes que el paso a medias de cualquier flujo (lo
   *  corta: la respuesta trae estado null). Es lo único que corre en modo
   *  derivado, donde el flujo contesta sin opciones. null = no lo toma. */
  atajoPorTexto?: (ctx: {
    texto: string;
    modoDerivado: boolean;
    contexto?: ContextoDelFlujo;
  }) => Promise<RespuestaDelFlujo | null>;
}

export interface EntradaDelEnrutador {
  // La configuración efectiva del agente (configuracion.ts).
  activo: boolean;
  canal: ConversationChannel;
  texto: string;
  // La opción tocada en el entrante del turno, y el Message.id del mensaje
  // nuestro al que respondió (buscado por su context.id), si se encontró.
  opcion: { id: string; respondeA?: string | null } | null;
  estado: EstadoDelFlujo | null;
  // Las reglas de entrada del rubro (las consultas clínicas no prioritarias):
  // un texto que el rubro resuelve no lo toma el flujo (ajuste de Rocco,
  // 2026-11-28). Un toque de opción no pasa por acá.
  esConsultaQueResuelveElRubro: (texto: string) => boolean;
  ahora: Date;
  contexto?: ContextoDelFlujo;
  // La conversación sigue derivada por una regla del rubro (docs/rubros.md
  // §5.3): los flujos agendan y mueven turnos, así que no corren; solo el
  // atajo, que contesta sin opciones.
  modoDerivado?: boolean;
}

export type DecisionDelEnrutador =
  | { tipo: "ia"; error?: string }
  | { tipo: "flujo"; flujo: string; opcion: string | null; respuesta: RespuestaDelFlujo };

/** Los flujos de opciones, por nombre. Vacío hasta el PR3 (reserva) y el PR4
 *  (bienvenida); los tests registran uno de prueba. */
export const FLUJOS_DE_OPCIONES = new Map<string, FlujoDeOpciones>();

const IA: DecisionDelEnrutador = { tipo: "ia" };

/** La decisión del turno. No escribe nada: quien llama guarda la respuesta y
 *  el estado (respuestaConOpciones.ts). Nunca lanza. */
export async function decidirConOpciones(
  entrada: EntradaDelEnrutador,
  flujos: ReadonlyMap<string, FlujoDeOpciones> = FLUJOS_DE_OPCIONES,
): Promise<DecisionDelEnrutador> {
  if (!entrada.activo || entrada.canal !== "WHATSAPP") return IA;
  try {
    // El atajo, antes que todo lo demás: corta el flujo en curso. Un toque de
    // opción no es texto y sigue su camino.
    const modoDerivado = entrada.modoDerivado === true;
    if (!entrada.opcion) {
      for (const flujo of flujos.values()) {
        if (!flujo.atajoPorTexto) continue;
        const respuesta = await flujo.atajoPorTexto({
          texto: entrada.texto,
          modoDerivado,
          contexto: entrada.contexto,
        });
        if (respuesta) return { tipo: "flujo", flujo: flujo.nombre, opcion: null, respuesta };
      }
    }
    if (modoDerivado) return IA;
    if (entrada.opcion) {
      const id = leerIdDeOpcion(entrada.opcion.id);
      if (!id) return IA;
      const flujo = flujos.get(id.flujo);
      if (!flujo) return IA;
      const ctx = { id, estado: entrada.estado, contexto: entrada.contexto };
      const enSuMenu =
        entrada.estado !== null &&
        entrada.estado.flujo === id.flujo &&
        entrada.estado.menuMessageId !== undefined &&
        entrada.opcion.respondeA === entrada.estado.menuMessageId;
      const respuesta =
        flujo.esEntrada(id.paso) || enSuMenu
          ? await flujo.resolver(ctx)
          : await flujo.opcionVieja(ctx);
      return respuesta
        ? { tipo: "flujo", flujo: flujo.nombre, opcion: entrada.opcion.id, respuesta }
        : IA;
    }
    const { estado } = entrada;
    if (estado) {
      const flujo = flujos.get(estado.flujo);
      if (
        flujo &&
        flujo.aceptaTexto(estado.paso, entrada.texto) &&
        !entrada.esConsultaQueResuelveElRubro(entrada.texto)
      ) {
        const respuesta = await flujo.resolverTexto({
          texto: entrada.texto.trim(),
          estado,
          contexto: entrada.contexto,
        });
        return respuesta ? { tipo: "flujo", flujo: flujo.nombre, opcion: null, respuesta } : IA;
      }
    }
    // La bienvenida (PR4, §4.1): sin flujo en curso, un flujo puede tomar el
    // texto como entrada. El primero que lo toma, gana.
    if (!estado) {
      for (const flujo of flujos.values()) {
        if (!flujo.entradaPorTexto) continue;
        const respuesta = await flujo.entradaPorTexto({
          texto: entrada.texto,
          contexto: entrada.contexto,
        });
        if (respuesta) return { tipo: "flujo", flujo: flujo.nombre, opcion: null, respuesta };
      }
    }
    return IA;
  } catch (err) {
    return { tipo: "ia", error: err instanceof Error ? err.message : String(err) };
  }
}
