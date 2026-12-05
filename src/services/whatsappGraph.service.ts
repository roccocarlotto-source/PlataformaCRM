import {
  anotarTokenDeWhatsappAceptado,
  anotarTokenDeWhatsappRechazado,
  CODIGO_DE_TOKEN_INVALIDO,
} from "./estadoDelTokenDeWhatsapp";
import { anotarTokenPropioAceptado, anotarTokenPropioRechazado } from "./estadoDeLasAppsPropias";
import { createHmac } from "node:crypto";
import { env } from "../config/env";
import { logger } from "../lib/logger";
import { esTransitorio } from "./llmProvider.service";
import { esBsuid } from "../utils/bsuid";
import { validarOpciones, type MensajeConOpciones } from "../utils/opcionesDeWhatsapp";
// ---------------------------------------------------------------------------
// Cliente mínimo de la Graph API de Meta para el canal WhatsApp: mandar UNA
// respuesta de texto (ítem 81) o UNA plantilla aprobada (ítem 159, el
// seguimiento con el QR al ganar una oportunidad), y dar de alta, consultar y
// borrar la plantilla de un negocio (ítem 160), y bajar un media que mandó el
// cliente (ítem 162, los audios). Estados de lectura están fuera de alcance.
//
// Son tipos de función y no un módulo con estado para que los workers los
// reciban inyectados: producción usa las *Real, los tests un doble que
// registra lo que se habría mandado sin salir a la red.
// ---------------------------------------------------------------------------

export const WHATSAPP_GRAPH_API_BASE_URL = "https://graph.facebook.com/v25.0";

// Tope para no dejar colgado el envío si Meta no contesta. Desde el ítem 125
// el envío lo hace el worker de la cola, no el request del webhook, pero el
// tope sigue haciendo falta: el worker lo espera con el lock de la
// conversación tomado.
const TIMEOUT_MS = 10_000;

export interface SendWhatsappTextInput {
  phoneNumberId: string;
  // El wa_id del destinatario (solo dígitos, sin "+"), tal cual lo mandó Meta,
  // o su BSUID si llegó sin teléfono (PR0): se manda con `recipient`.
  to: string;
  body: string;
  accessToken: string;
}

// Devuelve el wamid que Meta asignó (WA-1): el worker lo guarda en el Message
// para que los statuses del webhook lo encuentren. null si la respuesta no lo
// trae (ver wamidDeLaRespuesta).
export type SendWhatsappText = (input: SendWhatsappTextInput) => Promise<{ wamid: string | null }>;

// La Graph API respondió, y no fue un 2xx. Lleva el status para que el worker
// decida si reintentar con el mismo criterio que el proveedor de LLM
// (esTransitorio: 429 o 5xx). Un 4xx —token vencido, número no registrado,
// fuera de la ventana de 24 h— no se arregla reintentando. Un corte de red o
// un timeout NO llegan como WhatsappGraphError (no hubo respuesta) y el
// worker los trata como transitorios.
//
// OPUS-D-01 (docs-privados/auditoria-2026-10-04-OPUS.md, local): el status
// solo no alcanza. Meta manda los límites de envío de WhatsApp con HTTP 400,
// así que clasificados por status eran "permanentes": una respuesta del
// agente, un seguimiento o un cupón se perdían ante cualquier pico. Ahora el
// error lleva el `error.code` del cuerpo y `transitorio` lo mira.
//
// Los códigos de límite, verificados contra la tabla de errores de la Cloud
// API el 05/10/2026 (todos llegan con HTTP 400):
//   4       demasiadas llamadas de la app
//   80007   la cuenta de WhatsApp Business llegó a su límite
//   130429  se alcanzó el throughput de la Cloud API
//   131056  demasiados mensajes al mismo destinatario en poco tiempo
export const CODIGOS_DE_LIMITE_DE_WHATSAPP: ReadonlySet<number> = new Set([
  4, 80007, 130429, 131056,
]);

function codigoDeMeta(detalle: string): number | null {
  try {
    const cuerpo = JSON.parse(detalle) as { error?: { code?: unknown } };
    return typeof cuerpo.error?.code === "number" ? cuerpo.error.code : null;
  } catch {
    // HTML de un intermediario, cuerpo vacío o recortado: queda solo el status.
    return null;
  }
}

export class WhatsappGraphError extends Error {
  readonly status: number;
  // error.code del cuerpo de Meta, si vino y se pudo leer.
  readonly codigo: number | null;
  // El cuerpo de error de Meta, recortado. Aparte del message para que quien
  // tenga que mostrárselo a una persona (el alta de una plantilla, ítem 160)
  // pueda sacar de ahí el motivo legible; ver mensajeDeMeta.
  readonly detalle: string;

  constructor(status: number, detalle: string) {
    super(`WhatsApp Graph API returned ${status}: ${detalle}`);
    this.name = "WhatsappGraphError";
    this.status = status;
    this.detalle = detalle;
    this.codigo = codigoDeMeta(detalle);
    Object.setPrototypeOf(this, WhatsappGraphError.prototype);
  }

  // 429/5xx, o un límite de envío de los que Meta manda con 400. Reintentar
  // más tarde lo resuelve.
  get transitorio(): boolean {
    return (
      esTransitorio(this.status) ||
      (this.codigo !== null && CODIGOS_DE_LIMITE_DE_WHATSAPP.has(this.codigo))
    );
  }
}

// El motivo que Meta da en su cuerpo de error, para mostrárselo a una persona:
// error_user_msg (el que Meta redacta para el usuario final) si viene, si no
// error.message. Null si el cuerpo no es el JSON de error de Meta.
export function mensajeDeMeta(err: WhatsappGraphError): string | null {
  try {
    const cuerpo = JSON.parse(err.detalle) as {
      error?: { message?: unknown; error_user_msg?: unknown; error_user_title?: unknown };
    };
    const candidatos = [cuerpo.error?.error_user_msg, cuerpo.error?.message];
    const mensaje = candidatos.find((m): m is string => typeof m === "string" && m.trim() !== "");
    return mensaje?.trim() ?? null;
  } catch {
    return null;
  }
}

// El prefijo de las cuentas de la API de QA del monitoreo sintético: lo usa el
// job de un entrante inyectado como phoneNumberId. Vive acá, en la capa que
// envía a Meta, porque acá se descarta (ver postMessage).
export const PREFIJO_DE_CUENTA_DE_QA = "qa:";

export function esCuentaDeQa(phoneNumberId: string): boolean {
  return phoneNumberId.startsWith(PREFIJO_DE_CUENTA_DE_QA);
}

// Un envío a una cuenta de QA: 400 sin código de límite, o sea definitivo.
export class EnvioDeQaDescartado extends WhatsappGraphError {
  constructor() {
    super(
      400,
      JSON.stringify({
        error: { message: "Envío a una cuenta de QA descartado sin llamar a Meta" },
      }),
    );
    this.name = "EnvioDeQaDescartado";
    Object.setPrototypeOf(this, EnvioDeQaDescartado.prototype);
  }
}

export function buildSendMessageUrl(phoneNumberId: string): string {
  return `${WHATSAPP_GRAPH_API_BASE_URL}/${encodeURIComponent(phoneNumberId)}/messages`;
}

// El token global de la plataforma (WHATSAPP_ACCESS_TOKEN), y no el de una
// app propia: solo ese alimenta el aviso de token vencido.
function esElTokenGlobal(accessToken: string): boolean {
  const global = env.WHATSAPP_ACCESS_TOKEN?.trim();
  return global !== undefined && global !== "" && accessToken.trim() === global;
}

// Todo request a la Graph API: la autenticación, el timeout y la
// clasificación del error son los mismos para mandar un mensaje que para
// administrar una plantilla. Devuelve el JSON de la respuesta ({} si no trae).
async function llamarGraph(
  url: string,
  method: "GET" | "POST" | "DELETE",
  accessToken: string,
  cuerpo?: Record<string, unknown>,
): Promise<unknown> {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(cuerpo !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(cuerpo !== undefined ? { body: JSON.stringify(cuerpo) } : {}),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    // El cuerpo de error de Meta ({ error: { message, code, ... } }) es lo que
    // dice POR QUÉ falló (token vencido, número no registrado, fuera de la
    // ventana de 24 h, plantilla inexistente...). Se incluye recortado; nunca
    // lleva el token.
    const detalle = (await res.text().catch(() => "")).slice(0, 500);
    const error = new WhatsappGraphError(res.status, detalle);
    // OPS-03: el estado del token GLOBAL (services/estadoDelTokenDeWhatsapp.ts).
    // Solo cuenta un pedido hecho con ese token: el de la app propia de una
    // organización (whatsappConexion.service.ts) que Meta rechaza no dice nada
    // del global.
    // El de una app propia tiene su propio aviso, por conexión
    // (estadoDeLasAppsPropias.ts).
    if (error.codigo === CODIGO_DE_TOKEN_INVALIDO) {
      if (esElTokenGlobal(accessToken)) anotarTokenDeWhatsappRechazado(detalle);
      else anotarTokenPropioRechazado(accessToken);
    }
    throw error;
  }
  if (esElTokenGlobal(accessToken)) anotarTokenDeWhatsappAceptado();
  else anotarTokenPropioAceptado(accessToken);
  const texto = await res.text().catch(() => "");
  try {
    return texto === "" ? {} : (JSON.parse(texto) as unknown);
  } catch {
    return {};
  }
}

// El POST a /{phone_number_id}/messages, común a los dos tipos de mensaje: el
// cuerpo cambia, la autenticación, el timeout y la clasificación del error no.
async function postMessage(
  phoneNumberId: string,
  accessToken: string,
  cuerpo: Record<string, unknown>,
): Promise<unknown> {
  // Un destino de la API de QA (`qa:<agentId>`, qa/apiDeQa.service.ts) nunca
  // llega a Meta, sea la organización demo o no: es la última barrera si algo
  // se saltea la salida simulada. Falla como un rechazo definitivo (no se
  // reintenta) y el envío queda fallido, no "enviado" sin id.
  if (esCuentaDeQa(phoneNumberId)) {
    logger.error(
      { phoneNumberId },
      "Envío de WhatsApp a una cuenta de QA: descartado sin llamar a Meta",
    );
    throw new EnvioDeQaDescartado();
  }
  return llamarGraph(buildSendMessageUrl(phoneNumberId), "POST", accessToken, {
    messaging_product: "whatsapp",
    ...cuerpo,
  });
}

// El wamid del mensaje que Meta aceptó: `{ messages: [{ id: "wamid.…" }] }`
// (F1 de docs-privados/prueba-en-vivo-2026-09-29.md (local, no está en GitHub), para guardarlo como
// Message.externalMessageId). null si la respuesta no lo trae: un envío que
// Meta aceptó con un 2xx salió igual, y no tener su id no lo convierte en
// fallido. Pura y exportada para probarla sin red.
export function wamidDeLaRespuesta(respuesta: unknown): string | null {
  const mensajes = (respuesta as { messages?: unknown } | null)?.messages;
  const id = Array.isArray(mensajes) ? (mensajes[0] as { id?: unknown } | undefined)?.id : null;
  return typeof id === "string" && id.trim() !== "" ? id : null;
}

// PR0 (docs/mensajes-con-opciones.md §10.1): el destino es el wa_id (dígitos)
// o, para un contacto que llegó sin teléfono, su BSUID. A un BSUID se le manda
// con `recipient` en lugar de `to` (si vinieran los dos, Meta usa `to`).
export function destinoDeMeta(destino: string): { to: string } | { recipient: string } {
  return esBsuid(destino) ? { recipient: destino } : { to: destino };
}

// El cuerpo exacto que viaja, sin messaging_product. Pura, para probar sin red.
export function cuerpoDeTexto(input: { to: string; body: string }) {
  return { ...destinoDeMeta(input.to), type: "text", text: { body: input.body } };
}

export const sendWhatsappTextReal: SendWhatsappText = async (input) => {
  const respuesta = await postMessage(input.phoneNumberId, input.accessToken, cuerpoDeTexto(input));
  return { wamid: wamidDeLaRespuesta(respuesta) };
};

// ---------------------------------------------------------------------------
// Mensajes con opciones: botones de respuesta y listas (PR1 de
// docs/mensajes-con-opciones.md). Son mensajes de servicio: solo con la
// ventana de 24 h abierta, como el texto libre. Lo que toca el contacto vuelve
// en el webhook como `interactive.button_reply` / `list_reply` con el id
// (whatsappWebhook.service.ts). Los ids nunca llevan datos personales: ver
// utils/opcionesDeWhatsapp.ts.
// ---------------------------------------------------------------------------

export interface SendWhatsappInteractiveInput {
  phoneNumberId: string;
  // Como en el texto: el wa_id o el BSUID del destinatario.
  to: string;
  mensaje: MensajeConOpciones;
  accessToken: string;
}

export type SendWhatsappInteractive = (
  input: SendWhatsappInteractiveInput,
) => Promise<{ wamid: string | null }>;

// El cuerpo exacto que viaja, sin messaging_product. Pura, para probar sin red.
export function cuerpoInteractivo(input: { to: string; mensaje: MensajeConOpciones }) {
  const { mensaje } = input;
  const comunes = {
    ...(mensaje.encabezado !== undefined
      ? { header: { type: "text", text: mensaje.encabezado } }
      : {}),
    body: { text: mensaje.cuerpo },
    ...(mensaje.pie !== undefined ? { footer: { text: mensaje.pie } } : {}),
  };
  const interactive =
    mensaje.opciones.tipo === "botones"
      ? {
          type: "button",
          ...comunes,
          action: {
            buttons: mensaje.opciones.botones.map((b) => ({
              type: "reply",
              reply: { id: b.id, title: b.titulo },
            })),
          },
        }
      : {
          type: "list",
          ...comunes,
          action: {
            button: mensaje.opciones.textoDelBoton,
            sections: mensaje.opciones.secciones.map((s) => ({
              ...(s.titulo !== undefined ? { title: s.titulo } : {}),
              rows: s.filas.map((f) => ({
                id: f.id,
                title: f.titulo,
                ...(f.descripcion !== undefined ? { description: f.descripcion } : {}),
              })),
            })),
          },
        };
  return { ...destinoDeMeta(input.to), type: "interactive", interactive };
}

// Un mensaje que no cumple los topes de Meta es un error de quien lo armó, no
// de Meta: falla acá, antes de gastar un envío, con el motivo concreto.
export const sendWhatsappInteractiveReal: SendWhatsappInteractive = async (input) => {
  const errores = validarOpciones(input.mensaje);
  if (errores.length > 0) {
    throw new Error(`Mensaje con opciones inválido: ${errores.join("; ")}`);
  }
  const respuesta = await postMessage(
    input.phoneNumberId,
    input.accessToken,
    cuerpoInteractivo(input),
  );
  return { wamid: wamidDeLaRespuesta(respuesta) };
};

// ---------------------------------------------------------------------------
// Plantillas (ítem 159)
//
// Un mensaje que la EMPRESA inicia —sin que el cliente haya escrito en las
// últimas 24 h— tiene que ser una plantilla aprobada por Meta; texto libre,
// Meta lo rechaza con un 4xx. El seguimiento post-venta es exactamente eso.
//
// PARÁMETROS POSICIONALES ({{1}}, {{2}}...), no nombrados: el orden del array
// es el número de la variable. Del CUERPO, y opcionalmente la IMAGEN del
// encabezado (formatos "solo imagen" y "link e imagen" de la regla): una
// plantilla con header IMAGE recibe la imagen en cada mensaje, como link
// público que Meta baja (utils/qrImage.ts). Botones variables no hay.
// ---------------------------------------------------------------------------

export interface SendWhatsappTemplateInput {
  phoneNumberId: string;
  // Solo dígitos, con código de país, sin "+" (el formato del wa_id), o el
  // BSUID de un contacto sin teléfono (PR0).
  to: string;
  // Nombre y código de idioma exactamente como quedaron aprobados en Meta.
  templateName: string;
  languageCode: string;
  // {{1}}, {{2}}... en ese orden.
  bodyParameters: string[];
  // Solo para una plantilla con encabezado IMAGE: la URL pública del PNG. Sin
  // ella, una plantilla así es un 400 de Meta (#132012) — el worker no la
  // omite nunca.
  headerImageUrl?: string;
  // R13: el payload de cada botón de respuesta rápida, en orden (vuelve en el
  // webhook cuando el cliente lo toca). Sin ellos, el cuerpo de siempre.
  quickReplyPayloads?: string[];
  accessToken: string;
}

// Devuelve el wamid del mensaje que Meta aceptó (F1), o null si la respuesta
// no lo trae.
export type SendWhatsappTemplate = (
  input: SendWhatsappTemplateInput,
) => Promise<{ wamid: string | null }>;

// Meta rechaza (400, código 132000/131008) un parámetro de texto vacío, o con
// saltos de línea, tabs o más de cuatro espacios seguidos. El texto que llega
// acá sale de datos cargados por personas —un nombre, una URL—, así que se
// normaliza en vez de dejar que un salto de línea pegado en un formulario
// termine en un FAILED.
export function normalizarParametroDePlantilla(valor: string): string {
  return valor.replace(/\s+/g, " ").trim();
}

// El cuerpo exacto que viaja, sin messaging_product (lo pone postMessage).
// Pura y exportada para probar el contrato con Meta sin red.
//
// SIN PARÁMETROS, SIN `components`: una plantilla sin variables (la de muestra
// `hello_world` que Meta da con cada número de prueba) se manda con `name` y
// `language` a secas. Mandarle un componente body con cero parámetros —o con
// más de los que tiene— es un 400 (#132000, "number of parameters does not
// match"). Es lo que permite probar el circuito de envío (token, número,
// destinatario) antes de que la plantilla real esté aprobada.
export function cuerpoDePlantilla(
  input: Omit<SendWhatsappTemplateInput, "phoneNumberId" | "accessToken">,
) {
  const components: Record<string, unknown>[] = [];
  if (input.headerImageUrl) {
    components.push({
      type: "header",
      parameters: [{ type: "image", image: { link: input.headerImageUrl } }],
    });
  }
  if (input.bodyParameters.length > 0) {
    components.push({
      type: "body",
      parameters: input.bodyParameters.map((texto) => ({
        type: "text",
        text: normalizarParametroDePlantilla(texto),
      })),
    });
  }
  (input.quickReplyPayloads ?? []).forEach((payload, index) => {
    components.push({
      type: "button",
      sub_type: "quick_reply",
      index: String(index),
      parameters: [{ type: "payload", payload }],
    });
  });
  return {
    ...destinoDeMeta(input.to),
    type: "template",
    template: {
      name: input.templateName,
      language: { code: input.languageCode },
      ...(components.length > 0 ? { components } : {}),
    },
  };
}

export const sendWhatsappTemplateReal: SendWhatsappTemplate = async (input) => ({
  wamid: wamidDeLaRespuesta(
    await postMessage(input.phoneNumberId, input.accessToken, cuerpoDePlantilla(input)),
  ),
});

// ---------------------------------------------------------------------------
// Administración de la plantilla de un negocio (ítem 160)
//
// El negocio arma su plantilla desde el CRM y el backend la da de alta en el
// WABA (WhatsApp Business Account) compartido por todas las organizaciones.
// Mismo criterio que el envío: tipos de función que el service recibe
// inyectados, y cualquier respuesta que no sea 2xx llega como
// WhatsappGraphError con su status.
// ---------------------------------------------------------------------------

export function buildMessageTemplatesUrl(wabaId: string): string {
  return `${WHATSAPP_GRAPH_API_BASE_URL}/${encodeURIComponent(wabaId)}/message_templates`;
}

// Las dos categorías en las que el CRM da de alta plantillas. La elige el
// service según la acción de la regla (categoriaDeLaAccion).
export type CategoriaDePlantilla = "UTILITY" | "MARKETING";

export interface CreateWhatsappTemplateInput {
  wabaId: string;
  accessToken: string;
  name: string;
  language: string;
  category: CategoriaDePlantilla;
  // El cuerpo YA traducido a {{1}}/{{2}} (utils/whatsappTemplateText.ts).
  bodyText: string;
  // Un valor de ejemplo por variable, en orden: Meta los exige en el alta de
  // una plantilla con variables, y los mira quien la revisa.
  bodyExamples: string[];
  // Encabezado IMAGE: el handle de una imagen de ejemplo subida con la
  // Resumable Upload API (uploadTemplateSampleReal). Meta lo exige en el alta
  // y lo mira quien revisa. Sin él, la plantilla es solo texto.
  headerImageHandle?: string;
  // R13: botones de respuesta rápida (QUICK_REPLY), con su texto. Sin ellos,
  // el cuerpo del alta es el de siempre.
  quickReplyButtons?: string[];
}

export interface PlantillaEnMeta {
  id: string;
  // El estado crudo de Meta (PENDING, APPROVED, REJECTED, PAUSED...). La
  // traducción al estado local la hace el service.
  status: string;
}

export type CreateWhatsappTemplate = (
  input: CreateWhatsappTemplateInput,
) => Promise<PlantillaEnMeta>;

// El cuerpo exacto del alta. Pura y exportada para probar el contrato sin red.
//
// SIN allow_category_change: desde el 9/4/2025 Meta ya no admite esa propiedad
// en el alta, porque lo que pedía (que recategorice una UTILITY a MARKETING
// en vez de rechazarla) pasó a ser el comportamiento por defecto. Una
// plantilla recategorizada sigue APPROVED y se puede mandar. Fuente:
// developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-categorization
export function cuerpoDeAltaDePlantilla(
  input: Omit<CreateWhatsappTemplateInput, "wabaId" | "accessToken">,
) {
  return {
    name: input.name,
    language: input.language,
    category: input.category,
    components: [
      ...(input.headerImageHandle
        ? [
            {
              type: "HEADER",
              format: "IMAGE",
              example: { header_handle: [input.headerImageHandle] },
            },
          ]
        : []),
      {
        type: "BODY",
        text: input.bodyText,
        // Sin variables (no pasa hoy: {nombre} es obligatorio), Meta rechaza
        // un example vacío.
        ...(input.bodyExamples.length > 0 ? { example: { body_text: [input.bodyExamples] } } : {}),
      },
      ...(input.quickReplyButtons && input.quickReplyButtons.length > 0
        ? [
            {
              type: "BUTTONS",
              buttons: input.quickReplyButtons.map((text) => ({ type: "QUICK_REPLY", text })),
            },
          ]
        : []),
    ],
  };
}

// ---------------------------------------------------------------------------
// Imagen de ejemplo de una plantilla con encabezado IMAGE: Resumable Upload
// API de la Graph API (graph-api/guides/upload), DOS requests:
//   1. POST /{app-id}/uploads?file_name&file_length&file_type -> { id: "upload:…" }
//   2. POST /{upload-id} con el binario, Authorization: OAuth <token> y
//      file_offset: 0 -> { h: "<handle>" }
// El handle es lo que va en example.header_handle del alta. Es solo para la
// revisión: lo que el cliente recibe es la imagen que se pasa en cada envío.
// La documentación habla de un user access token; con el del sistema de la
// plataforma (WHATSAPP_ACCESS_TOKEN) es lo que se usa en la práctica para
// plantillas de WhatsApp, y si Meta lo rechaza el error llega como cualquier
// otro WhatsappGraphError.
// ---------------------------------------------------------------------------

export interface UploadTemplateSampleInput {
  appId: string;
  accessToken: string;
  fileName: string;
  png: Buffer;
}

export type UploadTemplateSample = (input: UploadTemplateSampleInput) => Promise<string>;

export function buildUploadSessionUrl(
  input: Pick<UploadTemplateSampleInput, "appId" | "fileName" | "png">,
): string {
  const params = new URLSearchParams({
    file_name: input.fileName,
    file_length: String(input.png.length),
    file_type: "image/png",
  });
  return `${WHATSAPP_GRAPH_API_BASE_URL}/${encodeURIComponent(input.appId)}/uploads?${params.toString()}`;
}

export const uploadTemplateSampleReal: UploadTemplateSample = async (input) => {
  const sesion = (await llamarGraph(buildUploadSessionUrl(input), "POST", input.accessToken)) as {
    id?: unknown;
  };
  if (typeof sesion.id !== "string" || sesion.id === "") {
    throw new WhatsappGraphError(502, "Meta no abrió la sesión de subida de la imagen de ejemplo");
  }
  // El id ya trae el prefijo "upload:": va tal cual en el path.
  const res = await fetch(`${WHATSAPP_GRAPH_API_BASE_URL}/${sesion.id}`, {
    method: "POST",
    headers: {
      Authorization: `OAuth ${input.accessToken}`,
      file_offset: "0",
      "Content-Type": "application/octet-stream",
    },
    body: new Uint8Array(input.png),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const detalle = (await res.text().catch(() => "")).slice(0, 500);
    throw new WhatsappGraphError(res.status, detalle);
  }
  const subida = (await res.json().catch(() => ({}))) as { h?: unknown };
  if (typeof subida.h !== "string" || subida.h === "") {
    throw new WhatsappGraphError(502, "Meta no devolvió el handle de la imagen de ejemplo");
  }
  return subida.h;
};

export const createWhatsappTemplateReal: CreateWhatsappTemplate = async (input) => {
  const respuesta = (await llamarGraph(
    buildMessageTemplatesUrl(input.wabaId),
    "POST",
    input.accessToken,
    cuerpoDeAltaDePlantilla(input),
  )) as { id?: unknown; status?: unknown };
  if (typeof respuesta.id !== "string" && typeof respuesta.id !== "number") {
    // Un 2xx sin id: no hay con qué seguirla. Se trata como una respuesta
    // rota de Meta (5xx), no como un rechazo del contenido.
    throw new WhatsappGraphError(502, "Meta aceptó el alta pero no devolvió el id de la plantilla");
  }
  return {
    id: String(respuesta.id),
    status: typeof respuesta.status === "string" ? respuesta.status : "PENDING",
  };
};

export interface DeleteWhatsappTemplateInput {
  wabaId: string;
  accessToken: string;
  name: string;
  // Con el id, Meta borra ESA plantilla y no todos los idiomas del nombre.
  // Puede faltar: la fila reservada cuyo alta no llegó a guardar el id.
  metaTemplateId: string | null;
}

export type DeleteWhatsappTemplate = (input: DeleteWhatsappTemplateInput) => Promise<void>;

export function buildDeleteTemplateUrl(
  input: Pick<DeleteWhatsappTemplateInput, "wabaId" | "name" | "metaTemplateId">,
): string {
  const params = new URLSearchParams({ name: input.name });
  if (input.metaTemplateId) {
    params.set("hsm_id", input.metaTemplateId);
  }
  return `${buildMessageTemplatesUrl(input.wabaId)}?${params.toString()}`;
}

export const deleteWhatsappTemplateReal: DeleteWhatsappTemplate = async (input) => {
  await llamarGraph(buildDeleteTemplateUrl(input), "DELETE", input.accessToken);
};

export interface EstadoDePlantillaEnMeta {
  status: string;
  // El motivo del rechazo tal cual lo da Meta (INVALID_FORMAT, ...), o null.
  rejectedReason: string | null;
}

export type GetWhatsappTemplateStatus = (input: {
  metaTemplateId: string;
  accessToken: string;
}) => Promise<EstadoDePlantillaEnMeta>;

export function buildTemplateStatusUrl(metaTemplateId: string): string {
  return `${WHATSAPP_GRAPH_API_BASE_URL}/${encodeURIComponent(metaTemplateId)}?fields=status,rejected_reason`;
}

export const getWhatsappTemplateStatusReal: GetWhatsappTemplateStatus = async (input) => {
  const respuesta = (await llamarGraph(
    buildTemplateStatusUrl(input.metaTemplateId),
    "GET",
    input.accessToken,
  )) as { status?: unknown; rejected_reason?: unknown };
  if (typeof respuesta.status !== "string") {
    throw new WhatsappGraphError(502, "Meta no devolvió el estado de la plantilla");
  }
  return {
    status: respuesta.status,
    rejectedReason:
      typeof respuesta.rejected_reason === "string" ? respuesta.rejected_reason : null,
  };
};

// ---------------------------------------------------------------------------
// Media entrante (ítem 162)
//
// Un audio (o cualquier media) que manda el cliente llega al webhook como un
// id, no como bytes. Bajarlo son DOS requests, los dos con el Bearer:
//   1. GET /{media-id} -> { url, mime_type }. La url es temporal (~5 minutos).
//   2. GET url -> los bytes.
// El id en sí NO vence mientras Meta conserve el media, así que es lo que se
// persiste (AgentInboundJob.mediaId) y se resuelve de nuevo en cada intento
// del worker; la url nunca se guarda.
// ---------------------------------------------------------------------------

export interface MediaDescargado {
  data: Buffer;
  // El mime_type que da Meta (ej. "audio/ogg; codecs=opus").
  mimeType: string;
}

export type DownloadWhatsappMedia = (input: {
  mediaId: string;
  accessToken: string;
}) => Promise<MediaDescargado>;

export function buildMediaUrl(mediaId: string): string {
  return `${WHATSAPP_GRAPH_API_BASE_URL}/${encodeURIComponent(mediaId)}`;
}

export const downloadWhatsappMediaReal: DownloadWhatsappMedia = async (input) => {
  const media = (await llamarGraph(buildMediaUrl(input.mediaId), "GET", input.accessToken)) as {
    url?: unknown;
    mime_type?: unknown;
  };
  if (typeof media.url !== "string" || media.url === "") {
    // Mismo criterio que el alta sin id: un 2xx sin lo que se pidió es una
    // respuesta rota de Meta, no un rechazo.
    throw new WhatsappGraphError(502, "Meta no devolvió la url del media");
  }
  // La url NO es de la Graph API (es un CDN de Meta), pero exige el mismo
  // Bearer. No pasa por llamarGraph porque la respuesta son bytes, no JSON.
  const res = await fetch(media.url, {
    method: "GET",
    headers: { Authorization: `Bearer ${input.accessToken}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const detalle = (await res.text().catch(() => "")).slice(0, 500);
    throw new WhatsappGraphError(res.status, detalle);
  }
  const data = Buffer.from(await res.arrayBuffer());
  const mimeType =
    typeof media.mime_type === "string" && media.mime_type !== ""
      ? media.mime_type
      : (res.headers.get("content-type") ?? "application/octet-stream");
  return { data, mimeType };
};

// ---------------------------------------------------------------------------
// El WABA propio de una clínica (docs/whatsapp-alta-clinica.md). La clínica
// nos agrega como socio de su WABA y la plataforma lo opera con su token:
//   - GET /{waba-id}/phone_numbers: los números del WABA, para verificar que
//     el número que se le asigna a un agente es de ese WABA;
//   - POST /{waba-id}/subscribed_apps: suscribe la app de la plataforma al
//     WABA, para que sus mensajes y los estados de sus plantillas lleguen al
//     webhook de siempre.
// Solo los llama el platform admin; en los tests van con dobles.
// ---------------------------------------------------------------------------

export type ListWabaPhoneNumbers = (input: {
  wabaId: string;
  accessToken: string;
}) => Promise<string[]>;

export function buildWabaPhoneNumbersUrl(wabaId: string): string {
  return `${WHATSAPP_GRAPH_API_BASE_URL}/${encodeURIComponent(wabaId)}/phone_numbers?fields=id&limit=100`;
}

// Pura y exportada para probarla sin red: los ids de `{ data: [{ id }] }`.
export function idsDeLosNumeros(respuesta: unknown): string[] {
  const data = (respuesta as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  return data
    .map((n) => (n as { id?: unknown } | null)?.id)
    .filter((id): id is string => typeof id === "string");
}

export const listWabaPhoneNumbersReal: ListWabaPhoneNumbers = async (input) =>
  idsDeLosNumeros(
    await llamarGraph(buildWabaPhoneNumbersUrl(input.wabaId), "GET", input.accessToken),
  );

export type SubscribeAppToWaba = (input: { wabaId: string; accessToken: string }) => Promise<void>;

export function buildSubscribedAppsUrl(wabaId: string): string {
  return `${WHATSAPP_GRAPH_API_BASE_URL}/${encodeURIComponent(wabaId)}/subscribed_apps`;
}

export const subscribeAppToWabaReal: SubscribeAppToWaba = async (input) => {
  await llamarGraph(buildSubscribedAppsUrl(input.wabaId), "POST", input.accessToken);
};

// ---------------------------------------------------------------------------
// El alta con APP PROPIA (docs/whatsapp-alta-clinica.md): antes de guardar
// nada, la plataforma confirma con Meta que el token de la clínica es de la
// app que dice y que el App Secret es el de esa app.
//
// GET /app con appsecret_proof (HMAC-SHA256 del token con el App Secret):
// Meta devuelve la app dueña del token, y rechaza el pedido si la prueba no se
// hizo con el App Secret de esa app. Un solo pedido valida las dos cosas.
// ---------------------------------------------------------------------------

export function pruebaDelAppSecret(accessToken: string, appSecret: string): string {
  return createHmac("sha256", appSecret).update(accessToken).digest("hex");
}

export function buildAppDelTokenUrl(accessToken: string, appSecret: string): string {
  const params = new URLSearchParams({
    fields: "id",
    appsecret_proof: pruebaDelAppSecret(accessToken, appSecret),
  });
  return `${WHATSAPP_GRAPH_API_BASE_URL}/app?${params.toString()}`;
}

export type AppDelToken = (input: { accessToken: string; appSecret: string }) => Promise<string>;

export const appDelTokenReal: AppDelToken = async (input) => {
  const respuesta = await llamarGraph(
    buildAppDelTokenUrl(input.accessToken, input.appSecret),
    "GET",
    input.accessToken,
  );
  const id = (respuesta as { id?: unknown } | null)?.id;
  return typeof id === "string" ? id : "";
};
