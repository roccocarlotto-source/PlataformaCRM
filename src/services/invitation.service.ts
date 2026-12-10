import { Prisma, type OrganizationIndustry } from "@prisma/client";
import { exigirInvitacionPermitidaEnDemo } from "./modoDemo.service";
import {
  copiarSedesDeLaInvitacion,
  guardarSedesDeLaInvitacion,
  sedesVigentesPorInvitacion,
} from "../clinicas/repositories/sedesDeUsuarios.repository";
import { resolverSedesDelRol } from "../clinicas/services/sedesDeUsuarios.service";
import { logger } from "../lib/logger";
import { prisma } from "../lib/prisma";
import { getSupabaseAdmin } from "../lib/supabaseAdmin";
import {
  acceptInvitationRowConditional,
  countInvitations,
  createInvitation as createInvitationRepo,
  expireDueInvitations,
  findInvitationById,
  findInvitationByIdUnscoped,
  findInvitationsByEmail,
  findManyInvitations,
  findPendingInvitationByOrgAndEmail,
  hardDeleteInvitation,
  renovarVencimientoConditional,
  identidadEnUso,
  revokeInvitationConditional,
  setInvitationAuthUserId,
  type InvitationSortBy,
  type SortOrder,
} from "../repositories/invitation.repository";
import { findRoleByName } from "../repositories/role.repository";
import { createUser, findUserByEmail } from "../repositories/user.repository";
import type { InvitationAcceptIdentity, RoleName } from "../types/auth";
import { AppError } from "../utils/AppError";
import { esErrorDeEmailDuplicado } from "./authIdentity.service";
import { primaryCorsOrigin } from "./organizationAdmin.service";

// A dónde lleva el mail de la invitación: la pantalla que la acepta
// (AcceptInvitationPage), que es la que crea el usuario y sus sedes. Sin
// redirectTo, Supabase manda al Site URL ("/") y la persona queda con sesión
// pero sin usuario: /api/me responde 403 "no activada". Mismo origen que la
// invitación del primer administrador (el primero de CORS_ORIGIN).
export function urlParaAceptarLaInvitacion(corsOrigin?: string): string {
  return `${primaryCorsOrigin(corsOrigin)}/invite/accept`;
}

const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export interface ListInvitationsParams {
  page: number;
  pageSize: number;
  status?: "PENDING" | "ACCEPTED" | "REVOKED" | "EXPIRED";
  sortBy: InvitationSortBy;
  sortOrder: SortOrder;
}

// `industry` (R20): en una clínica cada invitación viaja con sus sedes
// (`branches`). En una automotora, la respuesta de antes.
export async function listInvitations(
  organizationId: string,
  params: ListInvitationsParams,
  industry?: OrganizationIndustry,
) {
  // Perezoso: antes de listar, cualquier PENDING vencida de esta
  // organización pasa a EXPIRED — así el listado siempre refleja el estado
  // real, no el estado al momento de crearse.
  await expireDueInvitations({ organizationId });

  const { page, pageSize, sortBy, sortOrder, ...filters } = params;
  const skip = (page - 1) * pageSize;

  const [invitaciones, total] = await Promise.all([
    findManyInvitations(organizationId, filters, { skip, take: pageSize }, { sortBy, sortOrder }),
    countInvitations(organizationId, filters),
  ]);
  const data = await conSedesSiEsClinica(
    organizationId,
    invitaciones.map(({ role, ...invitacion }) => ({ ...invitacion, roleName: role.name })),
    industry,
  );

  return {
    data,
    pagination: {
      page,
      pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / pageSize),
    },
  };
}

export interface CreateInvitationInput {
  email: string;
  role: RoleName;
  // Las sedes de una Recepción de clínica (R20): obligatorias para ese rol, se
  // ignoran en una automotora.
  branchIds?: string[];
}

async function conSedesSiEsClinica<T extends { id: string }>(
  organizationId: string,
  invitaciones: T[],
  industry: OrganizationIndustry | undefined,
): Promise<(T | (T & { branches: { id: string; name: string }[] }))[]> {
  if (industry !== "CLINICA") return invitaciones;
  const sedes = await sedesVigentesPorInvitacion(
    organizationId,
    invitaciones.map((i) => i.id),
  );
  return invitaciones.map((i) => ({ ...i, branches: sedes.get(i.id) ?? [] }));
}

// Estrategia de consistencia (no "atómica" — dos sistemas sin transacción
// compartida): se crea la Invitation en Prisma PRIMERO, se llama a Supabase
// DESPUÉS. Si Supabase falla, se hace hard delete de la Invitation que
// acaba de crear esta misma operación — deliberado, no una revocación: esa
// fila nunca llegó a existir funcionalmente. Si el hard delete también
// falla, se loguea como error crítico con el invitationId (mismo criterio
// de riesgo residual que onboarding.service.ts documenta para su propia
// compensación).
//
// findPendingInvitationByOrgAndEmail (abajo) es un pre-check de UX, NO la
// defensa contra la carrera: si dos requests concurrentes pasan ambos el
// pre-check, el índice único parcial invitations_org_email_pending_unique
// (manual_constraints.sql) rechaza el segundo INSERT — eso es lo que
// garantiza que a lo sumo una Invitation PENDING exista por
// (organizationId, email). El catch de P2002 de abajo solo traduce ese
// rechazo a un 409 legible en vez de dejarlo subir como 500 crudo.
export async function createInvitation(
  organizationId: string,
  actorUserId: string,
  input: CreateInvitationInput,
  industry?: OrganizationIndustry,
) {
  const email = normalizeEmail(input.email);
  // Modo demo: solo un platform admin invita (es como se crean sus usuarios).
  await exigirInvitacionPermitidaEnDemo(organizationId, actorUserId);

  await expireDueInvitations({ organizationId, email });

  const existingUser = await findUserByEmail(email);
  if (existingUser) {
    throw new AppError("Ese email ya pertenece a un usuario existente", 409);
  }

  const existingPending = await findPendingInvitationByOrgAndEmail(organizationId, email);
  if (existingPending) {
    throw new AppError("Ya existe una invitación pendiente para ese email", 409);
  }

  const role = await findRoleByName(input.role);
  if (!role) {
    logger.error(
      { roleName: input.role },
      "No se encontró el rol indicado en el catálogo — falta el seed",
    );
    // isOperational: false — falta el seed, error de configuración del
    // servidor; el detalle ya quedó en el logger.error de arriba (M-11 b).
    throw new AppError(
      "No se encontró el rol indicado. Contactá al administrador del sistema.",
      500,
      false,
    );
  }

  // R20: una Recepción de clínica se invita con al menos una sede (400 antes
  // de crear nada ni mandar el mail). null o [] = no se guarda ninguna.
  const sedes = industry
    ? await resolverSedesDelRol(organizationId, industry, input.role, input.branchIds, {
        obligatorias: true,
      })
    : null;

  const datos = {
    organizationId,
    email,
    roleId: role.id,
    invitedById: actorUserId,
    expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
  };
  let invitation;
  try {
    invitation =
      sedes === null || sedes.length === 0
        ? await createInvitationRepo(datos)
        : await prisma.$transaction(async (tx) => {
            const creada = await createInvitationRepo(datos, tx);
            await guardarSedesDeLaInvitacion(organizationId, creada.id, sedes, tx);
            return creada;
          });
  } catch (err) {
    // Invitation tiene un único índice único (el parcial de arriba) — a
    // diferencia de Stage/Contact no hace falta inspeccionar err.meta.target
    // para desambiguar entre varias constraints posibles, cualquier P2002
    // en este insert solo puede ser ese índice.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new AppError("Ya existe una invitación pendiente para ese email", 409);
    }
    throw err;
  }

  const supabaseAdmin = getSupabaseAdmin();
  const { data: authData, error: authError } = await supabaseAdmin.auth.admin.inviteUserByEmail(
    email,
    {
      data: { invitationId: invitation.id },
      redirectTo: urlParaAceptarLaInvitacion(),
    },
  );

  if (authError || !authData.user) {
    try {
      await hardDeleteInvitation(invitation.id, organizationId);
    } catch (cleanupErr) {
      logger.error(
        { err: cleanupErr, orphanedInvitationId: invitation.id },
        "No se pudo revertir la Invitation tras un fallo en inviteUserByEmail — requiere limpieza manual",
      );
    }

    // Límite real de la plataforma: el email de auth.users es único en todo
    // el proyecto de Supabase, no por organización. Lo que falla acá — y no
    // antes — es invitar un email que ya es identidad CONFIRMADA sin fila en
    // public.users (quedó de un registro compensado, o de un usuario borrado
    // de public.users; un miembro vivo de otra organización lo ataja
    // findUserByEmail más arriba). Una identidad SIN confirmar con otra
    // invitación en curso no falla: GoTrue reenvía el invite y devuelve
    // éxito — verificado contra GoTrue real (B-22).
    //
    // B-22: cómo se reconoce el duplicado (error.code "email_exists", con el
    // regex sobre message como señal secundaria) vive en
    // authIdentity.service.ts, compartido con el alta de organizaciones por
    // platform admin, que invita exactamente igual.
    if (esErrorDeEmailDuplicado(authError)) {
      throw new AppError("Ese email ya está registrado en la plataforma", 409);
    }

    logger.error({ err: authError }, "Error invitando usuario en Supabase Auth");
    throw new AppError("No se pudo enviar la invitación", 500);
  }

  // CB-4: se guarda qué identidad creó el invite, para poder borrarla si se
  // revoca. Best-effort: sin esto la invitación anda igual, solo que revocarla
  // no libera el email.
  try {
    await setInvitationAuthUserId(invitation.id, organizationId, authData.user.id);
  } catch (err) {
    logger.error(
      { err, invitationId: invitation.id },
      "No se pudo guardar la identidad de la invitación",
    );
  }

  const [conSedes] = await conSedesSiEsClinica(organizationId, [invitation], industry);
  return conSedes;
}

// CB-4 (prueba general, 08/12/2026): al revocar, la identidad que creó el
// invite se borra si nadie la usa. Si no, quien abrió el enlace queda con una
// identidad confirmada sin cuenta en el CRM, y volver a invitarlo daba "Ese
// email ya está registrado en la plataforma". Best-effort y nunca lanza: la
// revocación ya está hecha.
async function liberarIdentidadDeLaInvitacion(invitation: {
  id: string;
  email: string;
  authUserId: string | null;
}): Promise<void> {
  if (!invitation.authUserId) return;
  try {
    if (await identidadEnUso(invitation.authUserId, invitation.email)) return;
    const { error } = await getSupabaseAdmin().auth.admin.deleteUser(invitation.authUserId);
    if (error) throw error;
  } catch (err) {
    logger.error(
      { err, invitationId: invitation.id },
      "Invitación revocada, pero no se pudo borrar su identidad de Supabase Auth — requiere limpieza manual",
    );
  }
}

// Traduce un estado terminal (no PENDING) de Invitation al AppError
// específico para el ADMIN que está revocando — wording distinto de
// acceptConflictError (más abajo) porque la audiencia es distinta (el
// propio ADMIN, no el invitado). Reutilizada tanto por el chequeo
// determinístico como por la traducción post-CAS: misma semántica en los
// dos casos, sin duplicar el mapeo. REVOKED da 409, no un no-op
// idempotente — DELETE /invitations/:id representa la transición
// PENDING -> REVOKED, y una transición ya consumada no se finge como una
// operación nueva exitosa.
function revokeConflictError(status: string): AppError {
  switch (status) {
    case "ACCEPTED":
      return new AppError("Esta invitación ya fue aceptada, no se puede revocar", 409);
    case "REVOKED":
      return new AppError("Esta invitación ya fue revocada", 409);
    case "EXPIRED":
      return new AppError("Esta invitación ya venció, no se puede revocar", 410);
    default:
      // No debería poder pasar nunca (PENDING acá sería una contradicción
      // real tras perder el CAS; cualquier otro valor está fuera del
      // enum) — fallback seguro y genérico, nunca un 500 crudo.
      return new AppError("Esta invitación ya no está disponible para revocar", 409);
  }
}

export async function revokeInvitation(organizationId: string, id: string) {
  await expireDueInvitations({ organizationId, id });

  const invitation = await findInvitationById(id, organizationId);
  if (!invitation) {
    throw new AppError("Invitación no encontrada", 404);
  }

  // Chequeo rápido de UX (mensaje específico en el caso común, no
  // concurrente) — NO es la defensa real. La defensa es la escritura
  // condicional de abajo: revokeInvitationConditional solo transiciona si
  // status sigue siendo PENDING en el momento exacto del UPDATE, sin
  // importar lo que este SELECT haya visto un instante antes.
  if (invitation.status !== "PENDING") {
    throw revokeConflictError(invitation.status);
  }

  const result = await revokeInvitationConditional(id, organizationId);
  if (result.count === 0) {
    // El CAS ya decidió — count === 0 es la única fuente de verdad sobre
    // si la operación tuvo éxito, este re-read NUNCA participa de esa
    // decisión. Perdió la carrera real: otra transición (accept, u otro
    // revoke) ganó entre el SELECT de arriba y esta escritura. El re-read
    // es solo para reportar la razón específica en vez del mensaje
    // genérico que había antes.
    const current = await findInvitationById(id, organizationId);
    if (!current) {
      throw new AppError("Invitación no encontrada", 404);
    }
    throw revokeConflictError(current.status);
  }

  await liberarIdentidadDeLaInvitacion(invitation);

  const updated = await findInvitationById(id, organizationId);
  if (!updated) {
    throw new AppError("Invitación no encontrada tras revocar", 500);
  }
  return updated;
}

// Reenviar una invitación (prueba de la Clínica Demo, 2026-10-11): el mail
// puede no llegar, perderse o tardar. Mismo wording por estado que revocar,
// para el ADMIN.
function resendConflictError(status: string): AppError {
  switch (status) {
    case "ACCEPTED":
      return new AppError("Esta invitación ya fue aceptada", 409);
    case "REVOKED":
      return new AppError("Esta invitación fue revocada: si hace falta, creá una nueva", 409);
    case "EXPIRED":
      return new AppError("Esta invitación venció: creá una nueva", 410);
    default:
      return new AppError("Esta invitación ya no está disponible para reenviar", 409);
  }
}

export const MENSAJE_YA_ABRIO_EL_ENLACE =
  "Esa persona ya abrió el enlace de la invitación, así que no hay un mail nuevo que mandarle. Pedile que entre con «¿Olvidaste tu contraseña?» usando ese email: después de elegir la contraseña, la app la lleva a completar su cuenta.";

// Vuelve a mandar el mail de una invitación PENDING vigente, con el mismo
// redirectTo que al crearla, y el vencimiento vuelve a contar desde ahora.
// Supabase reenvía el invite a una identidad sin confirmar y devuelve éxito
// (B-22). Si la persona ya abrió el enlace, la identidad está confirmada y
// GoTrue no manda nada (email_exists): 409 con qué hacer — con la red de
// seguridad de ProtectedRoute, entrar con la contraseña recuperada la lleva a
// aceptar la invitación.
export async function resendInvitation(organizationId: string, id: string, actorUserId?: string) {
  await exigirInvitacionPermitidaEnDemo(organizationId, actorUserId);
  await expireDueInvitations({ organizationId, id });

  const invitation = await findInvitationById(id, organizationId);
  if (!invitation) {
    throw new AppError("Invitación no encontrada", 404);
  }
  if (invitation.status !== "PENDING") {
    throw resendConflictError(invitation.status);
  }

  const { error: authError } = await getSupabaseAdmin().auth.admin.inviteUserByEmail(
    invitation.email,
    { data: { invitationId: invitation.id }, redirectTo: urlParaAceptarLaInvitacion() },
  );
  if (authError) {
    if (esErrorDeEmailDuplicado(authError)) {
      throw new AppError(MENSAJE_YA_ABRIO_EL_ENLACE, 409);
    }
    logger.error({ err: authError }, "Error reenviando la invitación en Supabase Auth");
    throw new AppError("No se pudo reenviar la invitación", 502);
  }

  const result = await renovarVencimientoConditional(
    id,
    organizationId,
    new Date(Date.now() + INVITATION_TTL_MS),
  );
  if (result.count === 0) {
    const current = await findInvitationById(id, organizationId);
    if (!current) {
      throw new AppError("Invitación no encontrada", 404);
    }
    throw resendConflictError(current.status);
  }

  const updated = await findInvitationById(id, organizationId);
  if (!updated) {
    throw new AppError("Invitación no encontrada tras reenviar", 500);
  }
  return updated;
}

export interface AcceptInvitationInput {
  fullName: string;
  invitationId?: string;
}

// Traduce un estado terminal (no PENDING) de Invitation al AppError
// específico para quien está aceptando. Reutilizada tanto por el chequeo
// determinístico (assertPending) como por la traducción post-CAS cuando
// una escritura condicional pierde una carrera real — misma semántica en
// los dos casos, sin duplicar el mapeo.
function acceptConflictError(status: string): AppError {
  switch (status) {
    case "ACCEPTED":
      return new AppError("Esta invitación ya fue aceptada", 409);
    case "REVOKED":
      return new AppError(
        "Esta invitación fue revocada, pedile a tu administrador que te reinvite",
        410,
      );
    case "EXPIRED":
      return new AppError("Esta invitación venció, pedile a tu administrador que te reinvite", 410);
    default:
      // No debería poder pasar nunca (PENDING acá sería una contradicción
      // real tras perder el CAS; cualquier otro valor está fuera del
      // enum) — fallback seguro y genérico, nunca un 500 crudo.
      return new AppError("Invitación inválida", 400);
  }
}

function assertPending(status: string): void {
  if (status !== "PENDING") {
    throw acceptConflictError(status);
  }
}

// Qué invitación corresponde a este email: la del id (si coincide el email) o
// la única PENDING, o la más reciente para informar su estado real. La usan
// aceptar y el estado al abrir la pantalla (B4).
async function resolverInvitacionDelEmail(email: string, invitationId: string | undefined) {
  if (invitationId) {
    const invitation = await findInvitationByIdUnscoped(invitationId);
    // Defensa en profundidad: el id no alcanza, el email del JWT (probado
    // por Supabase) tiene que coincidir con el de la invitación — nunca se
    // confía en que un invitationId ajeno no se cuele acá.
    if (!invitation || invitation.email !== email) {
      throw new AppError("Invitación no encontrada", 404);
    }
    return invitation;
  }

  // Todas las invitaciones de este email, sin filtrar por status,
  // ordenadas createdAt DESC por el repository (nunca se depende del
  // orden implícito de Postgres) — a diferencia del filtro anterior
  // (solo PENDING), esto permite reportar el estado real cuando ninguna
  // está PENDING, en vez de tratarlas como si nunca hubieran existido.
  const candidates = await findInvitationsByEmail(email);
  if (candidates.length === 0) {
    throw new AppError("No se encontró ninguna invitación para tu email", 404);
  }

  const pending = candidates.filter((c) => c.status === "PENDING");
  if (pending.length > 1) {
    throw new AppError(
      "Hay más de una invitación pendiente para tu email — especificá invitationId",
      409,
    );
  }

  // Exactamente una PENDING: esa es la que se acepta, sin importar si
  // hay históricas más recientes o más antiguas. Ninguna PENDING:
  // candidates[0] es la más reciente (createdAt DESC) — se reporta su
  // estado real vía assertPending más abajo, no un 404 genérico.
  return pending.length === 1 ? pending[0] : candidates[0];
}

export type EstadoDeInvitacion = "vigente" | "revocada" | "vencida" | "usada" | "no_encontrada";

// B4: el estado de la invitación de esta identidad, para avisar al abrir la
// pantalla de aceptar en vez de mostrar un formulario que va a fallar. Solo
// dice el estado: ni la organización, ni el rol, ni otro email.
export async function estadoDeLaInvitacion(
  identity: InvitationAcceptIdentity,
  invitationId: string | undefined,
): Promise<EstadoDeInvitacion> {
  await expireDueInvitations({ email: identity.email });
  let invitation;
  try {
    invitation = await resolverInvitacionDelEmail(identity.email, invitationId);
  } catch (err) {
    if (err instanceof AppError && err.statusCode === 404) return "no_encontrada";
    // Más de una PENDING: hay al menos una vigente (aceptar pide elegir).
    if (err instanceof AppError && err.statusCode === 409) return "vigente";
    throw err;
  }
  switch (invitation.status) {
    case "PENDING":
      return invitation.expiresAt.getTime() <= Date.now() ? "vencida" : "vigente";
    case "REVOKED":
      return "revocada";
    case "EXPIRED":
      return "vencida";
    case "ACCEPTED":
      return "usada";
    default:
      return "no_encontrada";
  }
}

// identity ya viene verificada (M1): la cadena de verifyInvitationAcceptIdentity.ts
// (middlewares) es ahora el único punto que verifica el JWT — este service
// no vuelve a hacerlo, ni le hace falta el token crudo.
export async function acceptInvitation(
  identity: InvitationAcceptIdentity,
  input: AcceptInvitationInput,
) {
  const { userId, email } = identity;

  // Perezoso, sin scope de organización (todavía no la conocemos): expira
  // cualquier PENDING vencida de este email antes de decidir cuál aceptar.
  await expireDueInvitations({ email });

  const invitation = await resolverInvitacionDelEmail(email, input.invitationId);

  // Chequeos rápidos de UX (mensajes específicos en el caso común, no
  // concurrente) — NO son la defensa real contra la carrera. La defensa es
  // la escritura condicional dentro de la transacción, más abajo.
  assertPending(invitation.status);

  if (invitation.expiresAt.getTime() <= Date.now()) {
    await expireDueInvitations({ id: invitation.id });
    throw new AppError("Esta invitación venció, pedile a tu administrador que te reinvite", 410);
  }

  const fullName = input.fullName.trim();

  try {
    const resultado = await prisma.$transaction(async (tx) => {
      // Compare-and-swap: primer paso de la transacción, antes de crear el
      // User. Solo transiciona si status sigue siendo PENDING en el
      // momento exacto de la escritura — así se resuelve tanto "accept vs
      // accept" (mismo userId, la PK/email de User respaldan como defensa
      // secundaria) como "accept vs revoke" (dos UPDATE distintos sobre la
      // misma fila de Invitation, sin ninguna colisión de User que los
      // arbitre). Si count === 0, ni siquiera se intenta crear el User —
      // nunca puede quedar un User huérfano de una aceptación que perdió
      // la carrera.
      const transition = await acceptInvitationRowConditional(invitation.id, tx);
      if (transition.count === 0) {
        // El CAS ya decidió — count === 0 es la única fuente de verdad
        // sobre si la operación tuvo éxito, este re-read NUNCA participa
        // de esa decisión. Perdió la carrera real: otra transición ganó
        // entre el chequeo de arriba y esta escritura. El re-read es solo
        // para reportar la razón específica en vez del mensaje genérico
        // que había antes.
        const current = await findInvitationByIdUnscoped(invitation.id, tx);
        if (!current) {
          throw new AppError("Invitación no encontrada", 404);
        }
        // B-18: con expires_at en el WHERE del CAS, hay un caso nuevo en que
        // el CAS falla con la fila TODAVÍA en PENDING — venció entre el
        // pre-check de arriba y la escritura, y nadie la expiró aún. Sin esta
        // rama caería en el default de acceptConflictError ("Invitación
        // inválida", 400) en vez del 410 de vencimiento. Se expira acá mismo
        // para no dejar un PENDING zombie, pero el 410 NO se lanza adentro:
        // un throw revertiría la transacción y desharía esta misma
        // expiración. Se devuelve un sentinela y el throw ocurre después del
        // commit, abajo.
        if (current.status === "PENDING" && current.expiresAt.getTime() <= Date.now()) {
          await expireDueInvitations({ id: current.id }, tx);
          return { vencidaTrasElCas: true as const };
        }
        throw acceptConflictError(current.status);
      }

      const usuario = await createUser(
        {
          id: userId,
          organizationId: invitation.organizationId,
          roleId: invitation.roleId,
          email,
          fullName,
        },
        tx,
      );
      // R20: las sedes de la invitación (solo una Recepción de clínica tiene)
      // pasan a ser las del usuario, en esta misma transacción.
      await copiarSedesDeLaInvitacion(invitation.organizationId, invitation.id, userId, tx);
      return usuario;
    });

    // B-18: el 410 de "venció tras el CAS" se lanza DESPUÉS del commit — así
    // la expiración de arriba persiste (ver el comentario en la rama).
    if ("vencidaTrasElCas" in resultado) {
      throw new AppError("Esta invitación venció, pedile a tu administrador que te reinvite", 410);
    }

    return resultado;
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    // Backstop de defensa en profundidad: si por algún motivo ajeno a la
    // transición de Invitation el create de User choca contra su propia
    // unicidad (id/email), no debería alcanzarse nunca dado el orden de
    // arriba, pero se traduce igual en vez de dejarlo subir como 500 crudo.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new AppError("Esta invitación ya fue aceptada", 409);
    }
    throw err;
  }
}
