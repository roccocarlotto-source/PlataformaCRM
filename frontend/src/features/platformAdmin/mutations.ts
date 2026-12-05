import { useMutation, useQueryClient } from "@tanstack/react-query";
import { agentKeys } from "../agent/queries";
import { internalAgentKeys } from "../internalAgent/queries";
import {
  activarModulo,
  cambiarAsistenteDeAyuda,
  desactivarModulo,
  assignAgentModel,
  assignFacebookPage,
  assignInternalAgentModel,
  assignWhatsappNumber,
  changeOrganizationEdition,
  reenviarInvitacionDelAdministrador,
  reiniciarDatosDeLaDemo,
  completeOrganizationMetaConnection,
  createClinicaDemo,
  createTallerDemo,
  createOrganizacionDeQa,
  createOrganization,
  disconnectOrganizationMetaConnection,
  startOrganizationMetaConnection,
  cambiarTokenDeLaAppPropia,
  conectarAppPropiaDeLaClinica,
  conectarWabaDeLaClinica,
  desconectarWabaDeLaClinica,
} from "./api";
import { platformAdminKeys } from "./queries";
import type {
  AssignAgentModelInput,
  AssignFacebookPageInput,
  AssignInternalAgentModelInput,
  AssignWhatsappNumberInput,
  CreateClinicaDemoInput,
  CreateTallerDemoInput,
  CreateOrganizationInput,
  CreateOrganizacionDeQaInput,
  MetaConnectionPendiente,
  RubroDeQa,
} from "./types";

// Invalida el listado del selector de organizaciones: la nueva tiene que
// aparecer ahí.
export function useCreateOrganization() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateOrganizationInput) => createOrganization(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: platformAdminKeys.organizations() });
    },
  });
}

// R19: la Clínica Demo. Invalida el listado igual que el alta común.
export function useCreateClinicaDemo() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateClinicaDemoInput) => createClinicaDemo(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: platformAdminKeys.organizations() });
    },
  });
}

// El Taller Demo (docs/taller-demo.md). Invalida el listado igual que el alta común.
export function useCreateTallerDemo() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateTallerDemoInput) => createTallerDemo(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: platformAdminKeys.organizations() });
    },
  });
}

// Taller QA o Clínica QA del monitoreo sintético: el listado se recarga para
// que aparezca.
export function useCreateOrganizacionDeQa() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ rubro, input }: { rubro: RubroDeQa; input: CreateOrganizacionDeQaInput }) =>
      createOrganizacionDeQa(rubro, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: platformAdminKeys.organizations() });
    },
  });
}

// Pasar una organización a la edición completa: el listado se recarga para
// mostrar la edición nueva.
export function useChangeOrganizationEdition() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (organizationId: string) => changeOrganizationEdition(organizationId, "COMPLETA"),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: platformAdminKeys.organizations() });
    },
  });
}

// Activar o desactivar un módulo activable (docs/servicios.md §1.5): el
// listado se recarga para mostrar la columna "Módulos" al día.
export function useCambiarAsistenteDeAyuda() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ organizationId, enabled }: { organizationId: string; enabled: boolean }) =>
      cambiarAsistenteDeAyuda(organizationId, enabled),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: platformAdminKeys.organizations() });
    },
  });
}

export function useCambiarModulo() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      organizationId,
      modulo,
      activo,
    }: {
      organizationId: string;
      modulo: string;
      activo: boolean;
    }) =>
      activo ? activarModulo(organizationId, modulo) : desactivarModulo(organizationId, modulo),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: platformAdminKeys.organizations() });
    },
  });
}

// Sin invalidación: el listado no muestra nada del administrador.
export function useReenviarInvitacionDelAdministrador() {
  return useMutation({
    mutationFn: (organizationId: string) => reenviarInvitacionDelAdministrador(organizationId),
  });
}

// El POST responde enseguida con REINICIANDO (corre en segundo plano): se guarda
// como estado de esa demo y se vuelve a pedir en el acto, así el sondeo de
// useEstadoDelReinicioDeLaDemo arranca sin esperar al primer intervalo.
export function useReiniciarDatosDeLaDemo() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (organizationId: string) => reiniciarDatosDeLaDemo(organizationId),
    onSuccess: (estado, organizationId) => {
      const key = platformAdminKeys.reinicioDeLaDemo(organizationId);
      queryClient.setQueryData(key, estado);
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
}

// Sin invalidación, por el mismo motivo: el agente es de OTRA organización y
// no está en ninguna query de la sesión del platform admin.
export function useAssignWhatsappNumber() {
  return useMutation({
    mutationFn: (input: AssignWhatsappNumberInput) => assignWhatsappNumber(input),
  });
}

// Sin invalidación, por el mismo motivo que el número de WhatsApp.
export function useAssignFacebookPage() {
  return useMutation({
    mutationFn: (input: AssignFacebookPageInput) => assignFacebookPage(input),
  });
}

// B-05. Invalidan agentes y agente interno: el platform admin puede estar
// cambiando el de SU organización desde el formulario, y ahí sí hay queries
// que refrescar. Si es de otra organización, invalidar no cuesta nada.
export function useAssignAgentModel() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: AssignAgentModelInput) => assignAgentModel(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: agentKeys.all });
      // El selector de "Modelo de IA" muestra el modelo de cada agente.
      void queryClient.invalidateQueries({ queryKey: platformAdminKeys.agentesDeOrganizaciones() });
    },
  });
}

export function useAssignInternalAgentModel() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: AssignInternalAgentModelInput) => assignInternalAgentModel(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: internalAgentKeys.all });
    },
  });
}

// La conexión con Facebook de una organización elegida (02/10/2026). Iniciar
// no cambia nada todavía (solo firma el state y devuelve la URL de Meta): no
// hay nada que invalidar. El cambio real ocurre al volver, al completar.
export function useStartOrganizationMetaConnection() {
  return useMutation({
    mutationFn: (organizationId: string) => startOrganizationMetaConnection(organizationId),
  });
}

export function useCompleteOrganizationMetaConnection() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { organizationId: string; pendiente: MetaConnectionPendiente }) =>
      completeOrganizationMetaConnection(input.organizationId, input.pendiente),
    onSuccess: (_data, { organizationId }) => {
      void queryClient.invalidateQueries({
        queryKey: platformAdminKeys.metaConnection(organizationId),
      });
    },
  });
}

export function useDisconnectOrganizationMetaConnection() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (organizationId: string) => disconnectOrganizationMetaConnection(organizationId),
    onSuccess: (_data, organizationId) => {
      void queryClient.invalidateQueries({
        queryKey: platformAdminKeys.metaConnection(organizationId),
      });
    },
  });
}

// El WABA propio de una clínica: al conectar o desconectar, se refresca el
// estado de esa organización.
export function useConectarWabaDeLaClinica() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { organizationId: string; wabaId: string }) =>
      conectarWabaDeLaClinica(input),
    onSuccess: (_resultado, input) => {
      void queryClient.invalidateQueries({
        queryKey: platformAdminKeys.wabaDeLaClinica(input.organizationId),
      });
    },
  });
}

export function useConectarAppPropiaDeLaClinica() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: conectarAppPropiaDeLaClinica,
    onSuccess: (_resultado, input) => {
      void queryClient.invalidateQueries({
        queryKey: platformAdminKeys.wabaDeLaClinica(input.organizationId),
      });
    },
  });
}

export function useCambiarTokenDeLaAppPropia() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: cambiarTokenDeLaAppPropia,
    onSuccess: (_resultado, input) => {
      void queryClient.invalidateQueries({
        queryKey: platformAdminKeys.wabaDeLaClinica(input.organizationId),
      });
    },
  });
}

export function useDesconectarWabaDeLaClinica() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (organizationId: string) => desconectarWabaDeLaClinica(organizationId),
    onSuccess: (_resultado, organizationId) => {
      void queryClient.invalidateQueries({
        queryKey: platformAdminKeys.wabaDeLaClinica(organizationId),
      });
    },
  });
}
