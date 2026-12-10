import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getAccessToken } from "../../auth/getAccessToken";
import type { VocabularioCompleto } from "../../auth/vocabulario";
import { request } from "../../lib/api";
import { conversationKeys } from "../conversation/queries";
import { LIFECYCLE_STAGE_LABELS } from "./labels";
import { contactKeys } from "./queries";
import type { Contact, LifecycleStage } from "./types";

// ---------------------------------------------------------------------------
// Unir contactos duplicados (contactMerge.service.ts del backend). Solo ADMIN.
//   GET  /api/contacts/:id/merge-preview?with=<otro>
//   POST /api/contacts/:id/merge  { absorbedId, fields }
// :id es el contacto que QUEDA.
// ---------------------------------------------------------------------------

export const CAMPOS_DE_LA_UNION = [
  "firstName",
  "lastName",
  "email",
  "phone",
  "jobTitle",
  "companyId",
  "ownerId",
  "lifecycleStage",
  "source",
  "leadScore",
  "leadIntent",
  "leadServiceOfInterest",
  "leadUrgency",
  "leadBudget",
  "leadLocation",
] as const;

export type CampoDeLaUnion = (typeof CAMPOS_DE_LA_UNION)[number];
export type Lado = "kept" | "absorbed";
export type Elecciones = Record<CampoDeLaUnion, Lado>;

export const ETIQUETA_DEL_CAMPO: Record<CampoDeLaUnion, string> = {
  firstName: "Nombre",
  lastName: "Apellido",
  email: "Email",
  phone: "Teléfono",
  jobTitle: "Puesto",
  companyId: "Empresa",
  ownerId: "Asignado",
  lifecycleStage: "Etapa",
  source: "Fuente",
  leadScore: "Puntaje",
  leadIntent: "Intención",
  leadServiceOfInterest: "Servicio de interés",
  leadUrgency: "Urgencia",
  leadBudget: "Presupuesto",
  leadLocation: "Zona",
};

export interface ContactoDeLaUnion extends Contact {
  company: { name: string } | null;
  owner: { fullName: string } | null;
  leadScore: number | null;
  leadIntent: string | null;
  leadServiceOfInterest: string | null;
  leadUrgency: string | null;
  leadBudgetAmount: string | number | null;
  leadBudgetCurrency: string | null;
  leadLocation: string | null;
}

export interface VistaPreviaDeLaUnion {
  kept: ContactoDeLaUnion;
  absorbed: ContactoDeLaUnion;
  defaults: Elecciones;
  aMover: Record<string, number>;
  // Los chats del sitio web del duplicado que la unión va a cortar: ese
  // navegador deja de estar atado a un contacto.
  chatsWebACortar?: number;
}

export interface ResultadoDeLaUnion {
  contactId: string;
  absorbedId: string;
  movidos: Record<string, number>;
  conversacionesCerradas: number;
  chatsWebCortados?: number;
}

/** Los textos de la unión que cambian con el rubro (docs/rubros.md §3). Sin
 *  pasarlos, los de siempre. */
export interface TextosDeLaUnion {
  // "contacto" en una automotora; en una clínica, el término de la
  // organización ("paciente" o "cliente").
  contacto: string;
  // Cómo se llaman las reservas que pasan al que queda.
  reservas: string;
  // Una clínica no tiene empresas (§2.1): la fila no se ofrece.
  conEmpresa: boolean;
}

export const TEXTOS_DE_LA_UNION: TextosDeLaUnion = {
  contacto: "contacto",
  reservas: "reservas",
  conEmpresa: true,
};

export function textosDeLaUnionDeClinica(v: VocabularioCompleto): TextosDeLaUnion {
  return { contacto: v.contacto.singular, reservas: v.reserva.plural, conEmpresa: false };
}

// Lo que una clínica no usa (§2.1 y B2-d): ni empresa, ni puesto, ni el
// puntaje y la intención del lead. La fila no se ofrece y queda el valor por
// defecto de la vista previa.
const CAMPOS_QUE_UNA_CLINICA_NO_USA: ReadonlySet<CampoDeLaUnion> = new Set([
  "companyId",
  "jobTitle",
  "leadScore",
  "leadIntent",
]);

export function camposDeLaUnion(textos: TextosDeLaUnion): readonly CampoDeLaUnion[] {
  return textos.conEmpresa
    ? CAMPOS_DE_LA_UNION
    : CAMPOS_DE_LA_UNION.filter((campo) => !CAMPOS_QUE_UNA_CLINICA_NO_USA.has(campo));
}

export function etiquetaDeLoQueSeMueve(clave: string, textos: TextosDeLaUnion): string {
  if (clave === "reservas") return textos.reservas;
  return ETIQUETA_DE_LO_QUE_SE_MUEVE[clave] ?? clave;
}

// Lo que se le advierte a la persona ANTES de confirmar la unión: qué pasa al
// contacto que queda, con sus cantidades, y qué se corta. Pura, para probarla
// sin montar el diálogo.
export function advertenciaDeLaUnion(
  nombreDelDuplicado: string,
  vista: VistaPreviaDeLaUnion,
  textos: TextosDeLaUnion = TEXTOS_DE_LA_UNION,
): string {
  const seMueve = Object.entries(vista.aMover)
    .filter(([, cantidad]) => cantidad > 0)
    .map(([clave, cantidad]) => `${String(cantidad)} ${etiquetaDeLoQueSeMueve(clave, textos)}`);
  const partes = [
    `Se va a unir "${nombreDelDuplicado}" a este ${textos.contacto} y "${nombreDelDuplicado}" se da de baja.`,
    seMueve.length > 0
      ? `Pasan a este ${textos.contacto}: ${seMueve.join(", ")}.`
      : "El duplicado no tiene registros asociados.",
  ];
  if ((vista.chatsWebACortar ?? 0) > 0) {
    partes.push(
      "El chat del sitio web del duplicado se corta: quien escribía desde ese navegador no va a ver esta conversación, y si vuelve a escribir entra como un visitante nuevo.",
    );
  }
  partes.push(
    "Asegurate de que los dos son la misma persona. No se puede deshacer desde la pantalla.",
  );
  return partes.join("\n\n");
}

export const ETIQUETA_DE_LO_QUE_SE_MUEVE: Record<string, string> = {
  conversaciones: "conversaciones (con sus mensajes)",
  oportunidades: "oportunidades (con cotizaciones, pagos y entregas)",
  actividades: "actividades y tareas",
  reservas: "reservas",
  cupones: "cupones",
  cuponesAgendados: "cupones agendados",
  seguimientosQr: "seguimientos con QR",
  seguimientosDeConsultas: "seguimientos de consultas",
  recordatorios: "recordatorios de turno",
  vehiculosDeCliente: "vehículos del taller",
  ordenesDeServicio: "órdenes de servicio",
  mensajesDelTaller: "mensajes del taller",
  cambiosDeDueno: "cambios de dueño de vehículos",
  eventos: "eventos de ingesta",
  identidades: "identidades de Messenger e Instagram",
  unidos: "contactos unidos antes",
};

const URGENCIA: Record<string, string> = { LOW: "Baja", MEDIUM: "Media", HIGH: "Alta" };

// Pura: el valor de un campo para mostrar en la comparación.
export function valorParaMostrar(
  c: ContactoDeLaUnion,
  campo: CampoDeLaUnion,
  etiquetasDeEtapa: Record<LifecycleStage, string> = LIFECYCLE_STAGE_LABELS,
): string {
  switch (campo) {
    case "companyId":
      return c.company?.name ?? "";
    case "ownerId":
      return c.owner?.fullName ?? "";
    case "lifecycleStage":
      return etiquetasDeEtapa[c.lifecycleStage] ?? c.lifecycleStage;
    case "leadUrgency":
      return c.leadUrgency ? (URGENCIA[c.leadUrgency] ?? c.leadUrgency) : "";
    case "leadBudget":
      return c.leadBudgetAmount === null
        ? ""
        : `${c.leadBudgetAmount} ${c.leadBudgetCurrency ?? ""}`.trim();
    default: {
      const valor = c[campo];
      return valor === null || valor === undefined ? "" : String(valor);
    }
  }
}

export function useMergePreview(keptId: string, absorbedId: string | undefined) {
  return useQuery({
    queryKey: [...contactKeys.detail(keptId), "merge-preview", absorbedId] as const,
    queryFn: ({ signal }) =>
      request<VistaPreviaDeLaUnion>(
        `/contacts/${encodeURIComponent(keptId)}/merge-preview?with=${encodeURIComponent(absorbedId ?? "")}`,
        { getAccessToken, signal },
      ),
    enabled: absorbedId !== undefined && absorbedId !== keptId,
    // Lo que se va a mover cambia: siempre fresco.
    staleTime: 0,
  });
}

export function useMergeContacts(keptId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { absorbedId: string; fields: Elecciones }) =>
      request<ResultadoDeLaUnion>(`/contacts/${encodeURIComponent(keptId)}/merge`, {
        method: "POST",
        body: input,
        getAccessToken,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: contactKeys.all });
      void queryClient.invalidateQueries({ queryKey: conversationKeys.all });
    },
  });
}
