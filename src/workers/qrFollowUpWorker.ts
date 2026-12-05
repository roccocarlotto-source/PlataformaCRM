import { OpportunityStatus, WhatsappTemplateHeaderFormat } from "@prisma/client";
import { salidasPara } from "../services/modoDemo.service";
import { env } from "../config/env";
import { logger } from "../lib/logger";
import { findBranchWhatsappPhoneNumberId } from "../repositories/agent.repository";
import { findApprovedWhatsappTemplate } from "../repositories/whatsappTemplate.repository";
import {
  claimNextQrFollowUp,
  findQrFollowUpParaEnviar,
  markQrFollowUpCancelled,
  markQrFollowUpFailed,
  markQrFollowUpSent,
  posponerQrFollowUpHasta,
  rescheduleQrFollowUp,
  type QrFollowUpParaEnviar,
  type QrFollowUpReclamado,
} from "../repositories/qrFollowUp.repository";
import {
  anotarEnvioEnConversacion,
  type EnvioDePlantilla,
} from "../services/automationWhatsappConversation.service";
import { proximaAperturaDeLaSucursal } from "../services/branchBusinessHours.service";
import {
  sendWhatsappTemplateReal,
  WhatsappGraphError,
  type SendWhatsappTemplate,
} from "../services/whatsappGraph.service";
import { describirError, resolverFalloDelJob, type ClaseDeFallo } from "../utils/backoff";
import { baseDeLaApiPublica, buildQrImageUrl, type TipoDeQr } from "../utils/qrImage";
import { parametrosDelCuerpo } from "../utils/whatsappTemplateText";
import { anotarSiLaBaseNoResponde, laBaseEstaCaida } from "./esperaDeLaBase";
import { avisarColaFallida, CUERPO_DE_WHATSAPP_FALLIDO } from "../services/tareaPorColaFallida";
import { prisma } from "../lib/prisma";
import { bsuidDelContacto, destinoDeWhatsapp } from "../services/whatsappContact.service";
import {
  credencialesPropiasDeWhatsappReal,
  tokenDeWhatsappDe,
  type CredencialesPropiasDeWhatsapp,
} from "../services/whatsappConexion.service";

// ---------------------------------------------------------------------------
// El worker de seguimientos por WhatsApp con el QR (ítem 159 de
// docs/frontend-cambios-pendientes.md). La acción
// opportunity.send_qr_followup agenda una fila en qr_follow_ups cuando una
// oportunidad pasa a ganada; esto la manda cuando vence.
//
// MISMO PATRÓN QUE agentInboundWorker.ts —polling in-process, setTimeout
// encadenado, arranque en server.ts detrás de workersHabilitados(), stop que
// espera la pasada en curso, reclamo con lease, backoff y tope de intentos—
// con una cadencia de minutos y no de un segundo: es un agradecimiento
// post-venta que la regla demora horas, no una respuesta que alguien espera.
//
// ANTES DE MANDAR SE RELEE TODO. Entre el agendado y el envío pueden pasar
// días: la oportunidad pudo volver a abierta o perderse, el QR o el contacto
// borrarse, la regla desactivarse. Cualquiera de esos casos CANCELA la fila
// sin mandar nada (CANCELLED con el motivo en lastError): no es un error, es
// que ya no corresponde. El estado de la oportunidad se LEE; el único que lo
// escribe sigue siendo opportunity.service.ts.
//
// QUÉ SE REINTENTA, con el criterio de siempre: lo que puede salir bien la
// próxima vez. Un 429/5xx de Meta, la red o la base: backoff hasta el tope.
// Un 4xx de Meta (plantilla inexistente o no aprobada, número inválido, token
// vencido) y los datos que faltan (contacto sin teléfono, sucursal sin número
// de WhatsApp) son permanentes: FAILED en el primer intento, con el motivo.
//
// VENTANA ACEPTADA: si el proceso muere DESPUÉS de que Meta aceptó el envío y
// ANTES de marcar SENT, el lease vence y el mensaje sale dos veces. Es la
// misma ventana que el outbox y el dispatcher documentan, y no se puede
// cerrar: un WhatsApp enviado no se revierte.
// ---------------------------------------------------------------------------

export interface PlantillaDeSeguimiento {
  name: string;
  languageCode: string;
  // El cuerpo con {{1}}, {{2}}… (F1: el texto que queda en la conversación).
  // Opcional: sin él se anota una línea descriptiva (textoDePlantilla).
  bodyText?: string | null;
  // IMAGE: la plantilla lleva la imagen del QR de encabezado, y cada envío le
  // pasa su URL pública. Ausente o NONE: solo texto (toda plantilla anterior
  // al formato elegible).
  headerFormat?: WhatsappTemplateHeaderFormat;
}

// Lo que va en cada envío según la plantilla CON LA QUE SALE: los parámetros
// del cuerpo ([nombre, link], o [nombre] si su texto no lleva link) y, si
// tiene encabezado IMAGE, la URL de la imagen del QR. Se decide por la
// plantilla y no por el formato de la regla: mientras una versión nueva
// espera a Meta, sale la aprobada anterior con su propia forma. Compartida
// con el worker del cupón; exportada para probarla sin red.
export function armarEnvioDeLaPlantilla(
  plantilla: PlantillaDeSeguimiento,
  nombre: string,
  link: string,
  qr: { tipo: TipoDeQr; id: string },
  // Un objeto y no un parámetro suelto: "sin base" (undefined) es un caso que
  // los tests prueban, y un default lo taparía.
  opciones: { baseDeLaApi: string | undefined } = { baseDeLaApi: baseDeLaApiPublica() },
): { bodyParameters: string[]; headerImageUrl?: string } {
  const bodyParameters = plantilla.bodyText
    ? parametrosDelCuerpo(plantilla.bodyText, nombre, link)
    : [nombre, link];
  if (plantilla.headerFormat !== WhatsappTemplateHeaderFormat.IMAGE) {
    return { bodyParameters };
  }
  const headerImageUrl = buildQrImageUrl(qr.tipo, qr.id, opciones.baseDeLaApi);
  if (!headerImageUrl) {
    throw new ErrorPermanenteDelSeguimiento(
      "La plantilla lleva la imagen del QR, pero el backend no conoce su URL pública (PUBLIC_API_BASE_URL)",
    );
  }
  return { bodyParameters, headerImageUrl };
}

export interface DepsDelSeguimiento {
  // B (PR0): el BSUID de un contacto sin teléfono, para mandarle la plantilla.
  // Opcional: sin ella (los dobles de los tests unitarios), solo el teléfono.
  bsuidDelContacto?: (organizationId: string, contactId: string) => Promise<string | null>;
  // El token global; con una app propia, la organización usa el suyo
  // (whatsappConexion.service.ts).
  accessToken: () => string | undefined;
  credencialesPropias?: CredencialesPropiasDeWhatsapp;
  // La plantilla APROBADA y activa de la REGLA que agendó el envío, o null
  // (ítem 160; por regla desde el 181).
  plantillaDeLaRegla: (
    organizationId: string,
    automationId: string,
  ) => Promise<PlantillaDeSeguimiento | null>;
  numeroDeLaSucursal: (organizationId: string, branchId: string) => Promise<string | null>;
  // G-07: cuándo puede salir un mensaje que inicia el negocio desde esta
  // sucursal (`ahora` si está abierta, si no su próxima apertura). El real es
  // proximaAperturaDeLaSucursal (horario propio o el default 9–20 lun–sáb).
  proximaApertura: (organizationId: string, branchId: string, ahora: Date) => Promise<Date>;
  sendTemplate: SendWhatsappTemplate;
  // El origen público del backend, para la URL de la imagen del QR de una
  // plantilla con encabezado IMAGE (utils/qrImage.ts). Opcional para los
  // dobles de los tests; el real es baseDeLaApiPublica.
  baseDeLaApi?: () => string | undefined;
  // F1: anota el envío en la conversación del contacto. Opcional para los
  // dobles de los tests; el real es registrarPlantillaEnConversacion.
  registrarEnConversacion?: (envio: EnvioDePlantilla) => Promise<void>;
}

export const depsDelSeguimientoReales: DepsDelSeguimiento = {
  bsuidDelContacto: (organizationId, contactId) => bsuidDelContacto(organizationId, contactId),
  accessToken: () => env.WHATSAPP_ACCESS_TOKEN,
  credencialesPropias: credencialesPropiasDeWhatsappReal,
  plantillaDeLaRegla: async (organizationId, automationId) => {
    const plantilla = await findApprovedWhatsappTemplate(organizationId, automationId);
    return plantilla
      ? {
          name: plantilla.name,
          languageCode: plantilla.language,
          bodyText: plantilla.bodyText,
          headerFormat: plantilla.headerFormat,
        }
      : null;
  },
  numeroDeLaSucursal: findBranchWhatsappPhoneNumberId,
  proximaApertura: proximaAperturaDeLaSucursal,
  sendTemplate: sendWhatsappTemplateReal,
};

// Lo único GLOBAL que el envío necesita. Hasta el ítem 160 incluía la
// plantilla (dos variables de Render, una para toda la plataforma); ahora la
// plantilla es de cada regla (ítem 181) y se lee al mandar.
export interface ConfiguracionDeEnvio {
  accessToken: string;
}

// Pura: la configuración completa, o los nombres de las variables que faltan.
// El string vacío cuenta como ausente (una línea `X=` en el .env).
export function leerConfiguracion(
  deps: Pick<DepsDelSeguimiento, "accessToken">,
): { ok: true; config: ConfiguracionDeEnvio } | { ok: false; faltan: string[] } {
  const accessToken = deps.accessToken()?.trim();
  if (!accessToken) {
    return { ok: false, faltan: ["WHATSAPP_ACCESS_TOKEN"] };
  }
  return { ok: true, config: { accessToken } };
}

// Un fallo que no se arregla reintentando y no viene de Meta: un dato que falta.
export class ErrorPermanenteDelSeguimiento extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ErrorPermanenteDelSeguimiento";
    Object.setPrototypeOf(this, ErrorPermanenteDelSeguimiento.prototype);
  }
}

// Pura, para probarla sin base: qué errores vale la pena reintentar. Mismo
// corte que la cola de turnos para la Graph API: 429, 5xx o un límite de envío
// de los que Meta manda con 400 (WhatsappGraphError.transitorio, OPUS-D-01).
export function clasificarFallo(err: unknown): ClaseDeFallo {
  if (err instanceof ErrorPermanenteDelSeguimiento) {
    return "PERMANENTE";
  }
  if (err instanceof WhatsappGraphError) {
    return err.transitorio ? "TRANSITORIO" : "PERMANENTE";
  }
  // Red, timeout, la base que no responde, un bug: se reintenta, y el tope de
  // intentos es lo que evita que uno determinístico gire para siempre.
  return "TRANSITORIO";
}

// Pura: por qué el envío ya no corresponde, o null si sigue correspondiendo.
// El orden va de lo más general a lo más puntual, para que el motivo que queda
// en lastError sea el que explica más.
export function motivoDeCancelacion(
  fila: Pick<QrFollowUpParaEnviar, "automation" | "opportunity" | "contact" | "qrCode">,
): string | null {
  if (fila.automation.deletedAt !== null) {
    return "Se borró la automatización que lo agendó";
  }
  if (!fila.automation.isActive) {
    return "La automatización que lo agendó está desactivada";
  }
  if (fila.opportunity.deletedAt !== null) {
    return "Se borró la oportunidad";
  }
  if (fila.opportunity.status !== OpportunityStatus.WON) {
    return `La oportunidad ya no está ganada (estado actual: ${fila.opportunity.status})`;
  }
  if (fila.contact.deletedAt !== null) {
    return "Se borró el contacto";
  }
  if (fila.qrCode.deletedAt !== null) {
    return "Se borró el QR";
  }
  return null;
}

// {{1}} de la plantilla. Meta rechaza un parámetro vacío; firstName es NOT
// NULL, pero un nombre en blanco no tiene por qué costar el envío.
export function nombreParaElSaludo(firstName: string): string {
  return firstName.trim() || "cliente";
}

// ENVIADO lleva lo que salió, para anotarlo en la conversación (F1) DESPUÉS de
// marcar la fila: ver anotarEnvioEnConversacion.
export type ResultadoDelEnvio =
  | { resultado: "ENVIADO"; envio: EnvioDePlantilla }
  | { resultado: "CANCELADO"; motivo: string }
  // G-07: la sucursal está cerrada; se corre a `hasta` sin gastar el intento.
  | { resultado: "FUERA_DE_HORARIO"; hasta: Date };

// Un envío reclamado: relee, decide y manda. Lanza ante cualquier fallo; el
// que llama lo clasifica. No escribe ninguna marca: eso lo hace el drenado.
export async function procesarSeguimiento(
  reclamo: QrFollowUpReclamado,
  config: ConfiguracionDeEnvio,
  deps: Pick<
    DepsDelSeguimiento,
    | "plantillaDeLaRegla"
    | "numeroDeLaSucursal"
    | "proximaApertura"
    | "sendTemplate"
    | "baseDeLaApi"
    | "bsuidDelContacto"
    | "credencialesPropias"
  >,
  leer: (id: string, organizationId: string) => Promise<QrFollowUpParaEnviar | null> = (
    id,
    organizationId,
  ) => findQrFollowUpParaEnviar(id, organizationId),
): Promise<ResultadoDelEnvio> {
  const fila = await leer(reclamo.id, reclamo.organizationId);
  if (!fila) {
    throw new ErrorPermanenteDelSeguimiento("La fila del seguimiento ya no existe");
  }

  const motivo = motivoDeCancelacion(fila);
  if (motivo !== null) {
    return { resultado: "CANCELADO", motivo };
  }

  // G-07 de docs-privados/auditoria-2026-09-30-corta.md (local, no está en
  // GitHub): un mensaje que inicia el negocio sale dentro del horario de
  // atención de la sucursal. Fuera de él —de madrugada, o en la ráfaga de
  // cuando Render despierta— se corre a la próxima apertura. Después de la
  // cancelación (lo que ya no corresponde se cancela ya, a cualquier hora) y
  // antes de todo lo demás.
  const ahora = new Date();
  const apertura = await deps.proximaApertura(fila.organizationId, fila.qrCode.branchId, ahora);
  if (apertura.getTime() > ahora.getTime()) {
    return { resultado: "FUERA_DE_HORARIO", hasta: apertura };
  }

  // El wa_id de Meta: solo dígitos, con código de país. Contact.phone es texto
  // libre; si se cargó sin código de país Meta lo rechaza con un 4xx, que
  // queda en lastError tal cual lo explica Meta.
  // B (PR0): el teléfono o, si no tiene, el BSUID del contacto.
  const destino = await destinoDeWhatsapp(
    fila.contact.phone,
    deps.bsuidDelContacto && (() => deps.bsuidDelContacto!(fila.organizationId, fila.contactId)),
  );
  if (destino === "") {
    throw new ErrorPermanenteDelSeguimiento("El contacto no tiene un teléfono cargado");
  }

  const phoneNumberId = await deps.numeroDeLaSucursal(fila.organizationId, fila.qrCode.branchId);
  if (!phoneNumberId) {
    throw new ErrorPermanenteDelSeguimiento(
      "La sucursal del QR no tiene un número de WhatsApp conectado (ningún agente de la sucursal tiene número)",
    );
  }

  // La plantilla se relee acá, justo antes de mandar, igual que todo lo demás:
  // el reclamo solo toma filas cuya regla tiene plantilla aprobada, pero
  // entre el reclamo y este punto el negocio pudo borrarla, o Meta pausarla.
  // Sin plantilla no hay con qué mandar, y no es algo que un reintento
  // arregle: FAILED con el motivo. (Si la regla carga otra plantilla, las
  // filas que siguen en PENDING salen con ella.) Es la de ESTA regla, nunca
  // la de otra de la misma organización (ítem 181).
  const plantilla = await deps.plantillaDeLaRegla(fila.organizationId, fila.automationId);
  if (!plantilla) {
    throw new ErrorPermanenteDelSeguimiento(
      "La automatización ya no tiene una plantilla de WhatsApp aprobada (se borró o Meta dejó de aprobarla antes del envío)",
    );
  }

  // Posicionales: {{1}} el nombre del contacto, {{2}} el link del QR.
  const { bodyParameters: parametros, headerImageUrl } = armarEnvioDeLaPlantilla(
    plantilla,
    nombreParaElSaludo(fila.contact.firstName),
    fila.qrCode.destinationUrl,
    { tipo: "r", id: fila.qrCodeId },
    { baseDeLaApi: (deps.baseDeLaApi ?? baseDeLaApiPublica)() },
  );
  const salidas = await salidasPara(fila.organizationId, deps);
  const { wamid } = await salidas.sendTemplate({
    phoneNumberId,
    to: destino,
    templateName: plantilla.name,
    languageCode: plantilla.languageCode,
    bodyParameters: parametros,
    ...(headerImageUrl ? { headerImageUrl } : {}),
    accessToken: await tokenDeWhatsappDe(
      fila.organizationId,
      config.accessToken,
      deps.credencialesPropias,
    ),
  });
  return {
    resultado: "ENVIADO",
    envio: {
      organizationId: fila.organizationId,
      contactId: fila.contactId,
      phoneNumberId,
      destino,
      plantilla,
      parametros,
      wamid,
    },
  };
}

export interface ResumenDrenado {
  enviados: number;
  cancelados: number;
  // Fallaron con un error transitorio y quedaron en PENDING con su próximo
  // intento programado por backoff.
  pospuestos: number;
  // Pasaron a FAILED: error permanente o reintentos agotados.
  fallidos: number;
  // Falta configuración: la pasada no reclamó nada.
  // G-07: la sucursal estaba cerrada; se corrieron a su próxima apertura
  // sin gastar el intento.
  fueraDeHorario: number;
  sinConfiguracion: boolean;
}

export interface OpcionesDrenado {
  limite?: number;
  // Acota el drenado a una organización. Producción no lo usa; los tests de
  // integración sí, para no depender de que el resto de la tabla esté vacía.
  organizationId?: string;
  deps?: DepsDelSeguimiento;
  leaseMs?: number;
  // Consultado antes de cada reclamo: el stop del worker lo pone en false.
  debeSeguir?: () => boolean;
}

async function registrarFallo(reclamo: QrFollowUpReclamado, err: unknown, resumen: ResumenDrenado) {
  const lastError = describirError(err);
  const resolucion = resolverFalloDelJob(reclamo.attempts, clasificarFallo(err), new Date(), {
    maxIntentos: env.QR_FOLLOWUP_MAX_ATTEMPTS,
    backoff: { baseMs: env.QR_FOLLOWUP_BACKOFF_BASE_MS, topeMs: env.QR_FOLLOWUP_BACKOFF_MAX_MS },
  });

  try {
    if (resolucion.estado === "FAILED") {
      const marcado = await markQrFollowUpFailed(reclamo, lastError);
      resumen.fallidos++;
      logger.error(
        { err, qrFollowUpId: reclamo.id, attempts: reclamo.attempts },
        "Seguimiento con QR en FAILED: el cliente no recibió el WhatsApp",
      );
      if (marcado.count > 0) await avisarSeguimientoFallido(reclamo);
      return;
    }
    await rescheduleQrFollowUp(reclamo, { nextAttemptAt: resolucion.nextAttemptAt, lastError });
    resumen.pospuestos++;
    logger.warn(
      {
        err,
        qrFollowUpId: reclamo.id,
        attempts: reclamo.attempts,
        nextAttemptAt: resolucion.nextAttemptAt,
      },
      "Seguimiento con QR fallido: queda en PENDING para reintentar con backoff",
    );
  } catch (errContable) {
    // La base es justamente lo que falló: la fila queda en PENDING con el
    // lease corrido y se retoma cuando venza, con el intento ya contado.
    logger.error(
      { err: errContable, qrFollowUpId: reclamo.id },
      "No se pudo registrar el fallo del seguimiento con QR; se retoma cuando venza el lease",
    );
  }
}

async function registrarResultado(
  reclamo: QrFollowUpReclamado,
  resultado: ResultadoDelEnvio,
  resumen: ResumenDrenado,
  deps: DepsDelSeguimiento,
) {
  try {
    if (resultado.resultado === "ENVIADO") {
      await markQrFollowUpSent(reclamo, new Date());
      resumen.enviados++;
      // F1: recién con la fila marcada. Nunca lanza, así que no puede caer en
      // el catch de abajo ni cambiar el resultado del envío.
      await anotarEnvioEnConversacion(resultado.envio, deps.registrarEnConversacion);
      return;
    }
    if (resultado.resultado === "FUERA_DE_HORARIO") {
      await posponerQrFollowUpHasta(reclamo, resultado.hasta);
      resumen.fueraDeHorario++;
      logger.info(
        { qrFollowUpId: reclamo.id, hasta: resultado.hasta },
        "Seguimiento con QR fuera del horario de la sucursal: se corre a su próxima apertura",
      );
      return;
    }
    await markQrFollowUpCancelled(reclamo, resultado.motivo);
    resumen.cancelados++;
    logger.info(
      { qrFollowUpId: reclamo.id, motivo: resultado.motivo },
      "Seguimiento con QR cancelado: ya no correspondía mandarlo",
    );
  } catch (err) {
    // El WhatsApp YA SALIÓ (o ya se decidió no mandarlo) y no se pudo anotar.
    // Es la ventana del encabezado: al vencer el lease la fila se vuelve a
    // reclamar y, si era un envío, sale de nuevo. No se registra como fallo:
    // eso reprogramaría con backoff un envío que funcionó.
    logger.error(
      { err, qrFollowUpId: reclamo.id, resultado: resultado.resultado },
      "No se pudo marcar el seguimiento con QR; se vuelve a tomar cuando venza el lease",
    );
  }
}

export async function drenarSeguimientosQr(
  opciones: OpcionesDrenado = {},
): Promise<ResumenDrenado> {
  const limite = opciones.limite ?? env.QR_FOLLOWUP_WORKER_BATCH_SIZE;
  const deps = opciones.deps ?? depsDelSeguimientoReales;
  const leaseMs = opciones.leaseMs ?? env.QR_FOLLOWUP_LEASE_MS;
  const resumen: ResumenDrenado = {
    enviados: 0,
    cancelados: 0,
    pospuestos: 0,
    fallidos: 0,
    fueraDeHorario: 0,
    sinConfiguracion: false,
  };

  // SIN TOKEN NO SE RECLAMA NADA: reclamar gastaría intentos de filas que no
  // pueden salir por un motivo que no es suyo. Quedan en PENDING y salen solas
  // en la primera pasada después de configurar la variable. Error en el log en
  // CADA pasada, no una vez al arrancar: si alguien creó una regla y nada
  // sale, el motivo tiene que estar donde mire. La plantilla ya no es parte de
  // esto (ítem 160): es de cada organización, y la que no tiene una aprobada
  // simplemente no se reclama (ver claimNextQrFollowUp).
  const configuracion = leerConfiguracion(deps);
  if (!configuracion.ok) {
    logger.error(
      { faltan: configuracion.faltan },
      "Seguimientos con QR: falta el token de WhatsApp, no se manda ninguno (quedan en PENDING)",
    );
    resumen.sinConfiguracion = true;
    return resumen;
  }

  // Mismo rol que en la cola de turnos: que la pasada no vuelva a elegir la
  // fila que acaba de fallar si el backoff configurado fuera muy corto.
  const pospuestos: string[] = [];

  for (let i = 0; i < limite; i++) {
    if (opciones.debeSeguir && !opciones.debeSeguir()) {
      break;
    }

    let reclamo: QrFollowUpReclamado | null;
    try {
      reclamo = await claimNextQrFollowUp(leaseMs, {
        organizationId: opciones.organizationId,
        excluir: pospuestos,
      });
    } catch (err) {
      if (!anotarSiLaBaseNoResponde(err)) {
        logger.error({ err }, "No se pudo reclamar un seguimiento con QR de la cola");
      }
      break;
    }
    if (!reclamo) {
      break;
    }

    // Una fila que volvió por lease vencido una y otra vez: el proceso muere
    // cada vez que la toma. attempts subió en cada reclamo, así que esto corta
    // el ciclo sin haber pasado por ningún catch.
    if (reclamo.attempts > env.QR_FOLLOWUP_MAX_ATTEMPTS) {
      const agotado = reclamo;
      const marcado = await markQrFollowUpFailed(
        agotado,
        `Agotó sus ${String(env.QR_FOLLOWUP_MAX_ATTEMPTS)} intentos sin terminar (el proceso que lo tomaba no llegó a cerrarlo)`,
      ).catch((err: unknown) => {
        logger.error(
          { err, qrFollowUpId: agotado.id },
          "No se pudo marcar FAILED un seguimiento con QR",
        );
        return null;
      });
      resumen.fallidos++;
      if (marcado && marcado.count > 0) await avisarSeguimientoFallido(agotado);
      continue;
    }

    let resultado: ResultadoDelEnvio;
    try {
      resultado = await procesarSeguimiento(reclamo, configuracion.config, deps);
    } catch (err) {
      await registrarFallo(reclamo, err, resumen);
      pospuestos.push(reclamo.id);
      continue;
    }
    await registrarResultado(reclamo, resultado, resumen, deps);
  }

  return resumen;
}

// SOLO PARA TESTS, mismo contrato que los otros workers (detenerWorker.test.ts).
export interface OpcionesDelWorker {
  pollMs?: number;
  drenar?: (debeSeguir: () => boolean) => Promise<ResumenDrenado>;
}

export function iniciarWorkerDeSeguimientosQr(
  opciones: OpcionesDelWorker = {},
): () => Promise<void> {
  if (!env.QR_FOLLOWUP_WORKER_ENABLED) {
    logger.info(
      "Worker de seguimientos con QR deshabilitado por QR_FOLLOWUP_WORKER_ENABLED: los envíos agendados quedan en la cola",
    );
    return () => Promise.resolve();
  }

  const pollMs = opciones.pollMs ?? env.QR_FOLLOWUP_WORKER_POLL_MS;
  const drenar =
    opciones.drenar ?? ((debeSeguir: () => boolean) => drenarSeguimientosQr({ debeSeguir }));

  let detenido = false;
  let timer: NodeJS.Timeout | undefined;
  let tickEnCurso: Promise<void> | undefined;

  const tick = async () => {
    if (detenido) {
      return;
    }

    tickEnCurso = (async () => {
      try {
        if (laBaseEstaCaida()) return;
        const resumen = await drenar(() => !detenido);
        if (resumen.enviados + resumen.cancelados + resumen.pospuestos + resumen.fallidos > 0) {
          logger.info(resumen, "Drenado de seguimientos con QR");
        }
      } catch (err) {
        // Red de seguridad del bucle: si muere, los seguimientos dejan de
        // salir en silencio.
        if (!anotarSiLaBaseNoResponde(err)) {
          logger.error({ err }, "Fallo inesperado en el drenado de seguimientos con QR");
        }
      }
    })();

    await tickEnCurso;

    if (!detenido) {
      timer = setTimeout(() => void tick(), pollMs);
    }
  };

  logger.info(
    { pollMs, batchSize: env.QR_FOLLOWUP_WORKER_BATCH_SIZE },
    "Worker de seguimientos con QR iniciado",
  );

  // Primera pasada inmediata, mismo criterio que el worker de oportunidades
  // estancadas: un deploy no tiene por qué correr cinco minutos los envíos que
  // ya vencieron. Una pasada de más no duplica nada: el reclamo es exclusivo.
  timer = setTimeout(() => void tick(), 0);

  return async () => {
    detenido = true;
    if (timer) {
      clearTimeout(timer);
    }
    await tickEnCurso;
  };
}

// El cliente se quedó sin el WhatsApp con el QR: una persona lo tiene que contactar
// (ver services/tareaPorColaFallida.ts).
function avisarSeguimientoFallido(reclamo: QrFollowUpReclamado): Promise<void> {
  return avisarColaFallida("seguimiento con QR", async () => {
    const fila = await prisma.qrFollowUp.findFirst({
      where: { id: reclamo.id, organizationId: reclamo.organizationId },
      select: { contactId: true, opportunityId: true },
    });
    if (!fila) return null;
    return {
      organizationId: reclamo.organizationId,
      contactId: fila.contactId,
      opportunityId: fila.opportunityId,
      asunto: (cliente) => `Contactar a ${cliente}: no le llegó el WhatsApp con el QR`,
      cuerpo: CUERPO_DE_WHATSAPP_FALLIDO,
      grupo: {
        etiqueta: "seguimientos con QR",
        contarFallidosDesde: (desde) =>
          prisma.qrFollowUp.count({
            where: {
              organizationId: reclamo.organizationId,
              status: "FAILED",
              updatedAt: { gte: desde },
            },
          }),
      },
    };
  });
}
