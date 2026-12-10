import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, Navigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../../auth/AuthContext";
import { esMismaContrasena, mensajeDeAuth } from "../../auth/mensajesDeAuth";
import { Button } from "../../design-system/Button";
import { ErrorState } from "../../design-system/ErrorState";
import { FormField } from "../../design-system/FormField";
import { PasswordField } from "../../design-system/PasswordField";
import { LoadingState } from "../../design-system/LoadingState";
import { supabase } from "../../lib/supabase";
import {
  acceptInvitation,
  estadoDeLaInvitacion,
  type EstadoDeInvitacion,
} from "./acceptInvitationApi";
import {
  cumpleLaPoliticaDeContrasena,
  LARGO_MINIMO_DE_CONTRASENA,
  MENSAJE_DE_POLITICA_DE_CONTRASENA,
} from "../../auth/politicaDeContrasena";
import { AuthShell } from "./AuthShell";

// Misma regla real que existe hoy en el proyecto para "elegir una
// contraseña" (onboarding.schema.ts: password mínimo 8 — no existe un
// schema equivalente para accept, porque el password de accept nunca pasa
// por nuestro backend, se setea directo contra Supabase). La autoridad real
// sigue siendo la política de contraseña configurada en el proyecto de
// Supabase — esto es una validación de cortesía, no la defensa real.

// Bookkeeping puramente local: recuerda, DENTRO de esta pestaña, que la
// aceptación backend ya tuvo éxito para un email — nunca una suposición
// sobre el estado del servidor. Sobrevive a un F5 (sessionStorage), se
// pierde si se cierra la pestaña/navegador — limitación real documentada
// en el informe (sección I), no resuelta con una heurística.
const PENDING_PASSWORD_KEY = "m7-invite-accept-pending-password";

function readPendingPasswordMarker(): string | null {
  try {
    return sessionStorage.getItem(PENDING_PASSWORD_KEY);
  } catch {
    return null;
  }
}
function setPendingPasswordMarker(email: string) {
  try {
    sessionStorage.setItem(PENDING_PASSWORD_KEY, email);
  } catch {
    // sessionStorage puede no estar disponible (modo privado estricto) — es
    // una mejora de UX, nunca la fuente de verdad; su ausencia no rompe el
    // flujo principal.
  }
}
function clearPendingPasswordMarker() {
  try {
    sessionStorage.removeItem(PENDING_PASSWORD_KEY);
  } catch {
    // ver arriba.
  }
}

// Máquina de estados explícita, sin librería: cada paso solo puede repetir
// su propia operación, nunca la de un paso anterior ya exitoso — es la
// corrección de diseño pedida sobre la secuencia original (accept SIEMPRE
// antes que updateUser({password}), nunca al revés).
type Step =
  | "form" // fullName + password + confirm, primera vez — submit -> accept
  //          (o solo fullName si la sesión ya se abrió con contraseña, ver yaTieneContrasena)
  | "accepting" // POST /invitations/accept en curso
  | "accept-failed" // accept falló — reintentar es seguro, todavía no se creó nada
  | "password-only" // recuperado tras F5 (accept ya tuvo éxito antes) — solo password + confirm
  | "setting-password" // supabase.auth.updateUser en curso
  | "password-failed" // accept OK, password falló — reintentar SOLO password
  | "resolving-profile" // retryProfile() en curso — esperando que status pase a authenticated
  | "profile-failed" // accept + password OK, la resolución de /api/me falló — reintentar SOLO profile
  | "done";

// B4: lo que se le dice a quien abre una invitación que ya no sirve, en vez
// del formulario (que fallaba recién al enviarlo, con un "Reintentar" inútil).
const AVISO_DE_INVITACION: Partial<Record<EstadoDeInvitacion, string>> = {
  revocada:
    "Esta invitación fue revocada. Si todavía necesitás entrar, pedile a quien te invitó que te mande una nueva.",
  vencida: "Esta invitación venció. Pedile a quien te invitó que te mande una nueva.",
  usada: "Esta invitación ya se aceptó. Entrá con tu email y tu contraseña.",
  no_encontrada:
    "No encontramos una invitación para tu email. Pedile a quien te invitó que te mande una nueva.",
};

// Los 409/410 de aceptar son definitivos (ya aceptada, revocada, vencida):
// reintentar no cambia nada.
function esDefinitivo(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return status === 409 || status === 410;
}

export function AcceptInvitationPage() {
  const { status, me, retryProfile, sesionConContrasena } = useAuth();

  // La sesión se abrió con signInWithPassword (claim amr, ver
  // auth/sesionConContrasena.ts): la persona ya tiene contraseña — por
  // ejemplo, la eligió con "¿Olvidaste tu contraseña?" antes de aceptar. No
  // se le pide ni se le cambia: solo el nombre y "Aceptar invitación". Sin
  // esa señal (abrió el link de la invitación) se pide como siempre.
  const yaTieneContrasena = sesionConContrasena === true;

  const [step, setStep] = useState<Step>("form");
  const [fullName, setFullName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [invitationId, setInvitationId] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [alreadyLoggedInEmail, setAlreadyLoggedInEmail] = useState<string | null>(null);
  const [errorDefinitivo, setErrorDefinitivo] = useState(false);

  // El estado de la invitación, al abrir la pantalla con la sesión del link
  // (todavía sin usuario del CRM). Si la consulta falla, se muestra el
  // formulario como siempre: aceptar informa el error igual.
  const sesionDeInvitacion = status === "account-unavailable";
  const estadoQuery = useQuery({
    queryKey: ["invitacion", "estado"],
    queryFn: async () => {
      const { data } = await supabase.auth.getUser();
      const id = data.user?.user_metadata?.invitationId as string | undefined;
      return (await estadoDeLaInvitacion(id)).estado;
    },
    enabled: sesionDeInvitacion && step === "form",
    retry: false,
    staleTime: Infinity,
  });
  const aviso = estadoQuery.data ? AVISO_DE_INVITACION[estadoQuery.data] : undefined;

  // Se evalúa UNA sola vez, y solo si el flujo propio todavía no arrancó
  // (step === "form"): evita que la propia transición a "authenticated" que
  // provoca ESTE flujo al terminar (ver runSetPassword/resolving-profile)
  // se reinterprete como "sesión ajena preexistente" o como "hay que volver
  // a pedir password".
  const hasCheckedInitialSessionRef = useRef(false);

  // ───────────────────────────────────────────────────────────────────────────
  // LOS DOS EFECTOS DE ESTE ARCHIVO SE QUEDAN COMO ESTÁN, Y LA REGLA SE APAGA
  // ACOTADA. Es la decisión INVERSA a la de las seis páginas de formulario, que
  // en este mismo cambio dejaron de sembrar estado con un efecto (ver
  // lib/useFormDraft.ts). La diferencia no es de criterio, es de mecanismo:
  //
  //   - En un formulario, el efecto SEMBRABA un valor que después se edita. Eso
  //     se puede derivar en render, y encima el efecto tenía un defecto real:
  //     un refetch pisaba lo que el usuario venía escribiendo.
  //   - Acá no hay nada que derivar. Estos efectos OBSERVAN dos sistemas
  //     externos —la sesión de Supabase, que llega asincrónica vía la query de
  //     /api/me, y un marcador en sessionStorage— y avanzan una máquina de
  //     estados. Es literalmente el uso que el propio mensaje de la regla
  //     nombra como válido ("subscribe for updates from some external system"),
  //     solo que la fuente no expone un callback al que suscribirse: la única
  //     señal es la transición de `status`.
  //
  // Tampoco aplica la otra alternativa que la regla sugiere para el caso
  // clásico —remontar con `key`—: no hay ninguna prop sincrónica que cambie.
  //
  // Y hay una razón concreta para no reescribirlos: el ref de baseline del
  // segundo efecto arregla un bug REAL encontrado en testing (ver su comentario
  // más abajo). Reescribir la máquina de estados para esquivar un aviso de lint
  // pondría en riesgo ese arreglo a cambio de nada.
  /* eslint-disable react-hooks/set-state-in-effect -- ver el bloque de arriba: estos dos efectos observan sistemas externos asíncronos, no siembran estado derivable */
  useEffect(() => {
    if (hasCheckedInitialSessionRef.current) return;
    if (step !== "form") return;
    if (status !== "authenticated" || !me) return;
    hasCheckedInitialSessionRef.current = true;

    const pendingEmail = readPendingPasswordMarker();
    if (pendingEmail && pendingEmail === me.email) {
      // Recarga real ocurrida después de un accept exitoso: la fila
      // pública ya existe (por eso status ya es "authenticated"), pero
      // todavía no sabemos si la contraseña llegó a configurarse. No se
      // repite accept — se pide contraseña directamente.
      setStep("password-only");
    } else {
      setAlreadyLoggedInEmail(me.email);
    }
  }, [status, me, step]);

  // retryProfile() no devuelve una promesa útil (AuthContext.tsx: solo hace
  // meQuery.refetch()) — el resultado se observa acá, vía la transición
  // real de `status`. resolvingBaselineStatusRef guarda el status vigente
  // en el instante exacto en que se pide ESTE intento de resolución
  // (primero automático tras password, o el de un retry manual) — sin
  // esto, un reintento manual desde "profile-failed" (status ya en
  // "profile-error" ANTES de que la nueva consulta siquiera empiece) leía
  // ese mismo valor todavía no actualizado y volvía a "profile-failed" de
  // inmediato, ignorando el éxito real que llegaba después (bug real,
  // detectado durante el testing, no solo un artefacto de test).
  // "authenticated" nunca es ambiguo (antes de este efecto el status nunca
  // fue "authenticated"), así que se acepta sin comparar contra la
  // baseline.
  const resolvingBaselineStatusRef = useRef<typeof status | null>(null);

  useEffect(() => {
    if (step !== "resolving-profile") return;
    if (status === "authenticated") {
      setStep("done");
    } else if (status === "profile-error" && status !== resolvingBaselineStatusRef.current) {
      setStep("profile-failed");
    }
    // "account-unavailable" no debería persistir acá (accept ya escribió en
    // la misma Postgres que /api/me lee) — si ocurriera, profile-error lo
    // cubre igual en el siguiente ciclo de la query.
  }, [step, status]);
  /* eslint-enable react-hooks/set-state-in-effect */

  function validatePasswords(): string | null {
    if (password !== confirmPassword) return "Las contraseñas no coinciden";
    if (!cumpleLaPoliticaDeContrasena(password)) return MENSAJE_DE_POLITICA_DE_CONTRASENA;
    return null;
  }

  async function runAccept() {
    setStep("accepting");
    setError(null);
    try {
      const { data } = await supabase.auth.getUser();
      const metadataInvitationId = data.user?.user_metadata?.invitationId as string | undefined;
      const resolvedInvitationId = invitationId ?? metadataInvitationId;
      setInvitationId(resolvedInvitationId);

      await acceptInvitation({ fullName, invitationId: resolvedInvitationId });

      // Punto de no-retorno: Invitation ACCEPTED y User ya creados del lado
      // del backend. A partir de acá ningún camino de error vuelve a llamar
      // a acceptInvitation.
      if (yaTieneContrasena) {
        // Ya tiene contraseña: no hay nada que configurar, y updateUser no se
        // llama nunca (ver yaTieneContrasena).
        resolveProfile();
        return;
      }
      if (data.user?.email) {
        setPendingPasswordMarker(data.user.email);
      }
      await runSetPassword();
    } catch (err) {
      setError(mensajeDeAuth(err, "No pudimos aceptar la invitación"));
      setErrorDefinitivo(esDefinitivo(err));
      setStep("accept-failed");
    }
  }

  async function runSetPassword() {
    setStep("setting-password");
    setError(null);
    try {
      const { error: updateError } = await supabase.auth.updateUser({ password });
      // same_password: la cuenta ya tenía exactamente esta contraseña (la
      // eligió antes, por ejemplo con "¿Olvidaste tu contraseña?"). Lo que
      // este paso busca —que la cuenta quede con esa contraseña— ya está
      // hecho: se sigue como un éxito, no como un error.
      if (updateError && !esMismaContrasena(updateError)) {
        throw updateError;
      }
      clearPendingPasswordMarker();
      resolveProfile();
    } catch (err) {
      setError(mensajeDeAuth(err, "No pudimos configurar la contraseña"));
      setStep("password-failed");
    }
  }

  function resolveProfile() {
    resolvingBaselineStatusRef.current = status;
    setStep("resolving-profile");
    retryProfile();
  }

  function handleRetryProfile() {
    resolvingBaselineStatusRef.current = status;
    setStep("resolving-profile");
    setError(null);
    retryProfile();
  }

  async function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const validationError = yaTieneContrasena ? null : validatePasswords();
    if (validationError) {
      setError(validationError);
      return;
    }
    setError(null);
    await runAccept();
  }

  async function handlePasswordOnlySubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const validationError = validatePasswords();
    if (validationError) {
      setError(validationError);
      return;
    }
    setError(null);
    // Recuperación tras F5: accept ya ocurrió antes de esta pestaña actual
    // — nunca se llama a acceptInvitation acá.
    await runSetPassword();
  }

  // Calculado antes de los early-return: lo necesita también la rama
  // "alreadyLoggedInEmail" de abajo (caso sin marcador de sessionStorage,
  // ver esa rama).
  const isBusy =
    step === "accepting" || step === "setting-password" || step === "resolving-profile";

  // RESTYLE (criterio propio, sin export): de acá hasta el final cada rama de
  // render se envuelve en AuthShell (tarjeta centrada) y cambia los elementos
  // nativos por los del sistema (ErrorState, Button, FormField, LoadingState).
  // Las condiciones, el orden de las ramas, los textos y los handlers son
  // exactamente los de antes: es un cambio de envoltorio, rama por rama.
  if (status === "initializing" || status === "loading-profile") {
    return (
      <AuthShell>
        <LoadingState />
      </AuthShell>
    );
  }

  if (status === "unauthenticated") {
    return (
      <AuthShell>
        <h1>Aceptar invitación</h1>
        <ErrorState>
          Este enlace no es válido o expiró. Pedile a tu administrador que te reinvite.
        </ErrorState>
      </AuthShell>
    );
  }

  if (status === "profile-error" && step === "form") {
    return (
      <AuthShell>
        <h1>Aceptar invitación</h1>
        <ErrorState onRetry={handleRetryProfile}>No pudimos verificar tu sesión.</ErrorState>
      </AuthShell>
    );
  }

  if (alreadyLoggedInEmail && step === "form") {
    // Sesión de Supabase ya autenticada, con public.users, y sin marcador
    // de recuperación en sessionStorage. Desde el ítem 6 de
    // docs/frontend-cambios-pendientes.md la sesión de Supabase también
    // vive en sessionStorage (`storage` explícito en lib/supabase.ts), así
    // que cerrar el navegador la borra igual que al marcador: acá NO puede
    // llegar alguien que "cerró el navegador antes de terminar la
    // contraseña" — en ese escenario ya no habría sesión y caería en la
    // rama "unauthenticated" de arriba (enlace inválido/vencido, pedir
    // reinvitación). Trade-off aceptado explícitamente en ese ítem, no un
    // caso a recuperar. Lo que sí queda es la misma pestaña sin cerrar el
    // navegador: alguien ya logueado (con esta u otra cuenta) que hace
    // click en un enlace de invitación. Se ofrecen las dos salidas reales
    // sin inventar detección: cerrar sesión si no es la cuenta correcta, o
    // (re)configurar la contraseña de la sesión ya autenticada — misma
    // operación segura e idempotente que el resto del flujo
    // (supabase.auth.updateUser), sin nuevo endpoint ni heurística sobre
    // si ya tiene contraseña.
    return (
      <AuthShell>
        <div>
          <h1>Configurá tu contraseña</h1>
          <p className="ds-auth-text">
            Ya iniciaste sesión como {alreadyLoggedInEmail}. Si esta invitación es para otra cuenta,
            cerrá sesión primero.
          </p>
          <form onSubmit={handlePasswordOnlySubmit}>
            <PasswordField
              label="Contraseña"
              value={password}
              onChange={setPassword}
              required
              minLength={LARGO_MINIMO_DE_CONTRASENA}
              autoComplete="new-password"
            />
            <PasswordField
              label="Confirmar contraseña"
              value={confirmPassword}
              onChange={setConfirmPassword}
              required
              autoComplete="new-password"
            />
            {error ? <ErrorState>{error}</ErrorState> : null}
            <Button type="submit" variant="primary" disabled={isBusy} loading={isBusy}>
              {isBusy ? "Procesando…" : "Configurar contraseña"}
            </Button>
          </form>
        </div>
      </AuthShell>
    );
  }

  if (step === "done") {
    return <Navigate to="/" replace />;
  }

  if (step === "accept-failed") {
    return (
      <AuthShell>
        <h1>Aceptar invitación</h1>
        <ErrorState {...(errorDefinitivo ? {} : { onRetry: () => void runAccept() })}>
          {error}
        </ErrorState>
      </AuthShell>
    );
  }

  if (step === "password-failed") {
    return (
      <AuthShell>
        <h1>Configurá tu contraseña</h1>
        <p className="ds-auth-text">
          Tu cuenta ya fue creada. Solo falta configurar tu contraseña.
        </p>
        <ErrorState onRetry={() => void runSetPassword()}>{error}</ErrorState>
      </AuthShell>
    );
  }

  if (step === "profile-failed") {
    return (
      <AuthShell>
        <h1>Aceptar invitación</h1>
        <ErrorState onRetry={handleRetryProfile}>
          No pudimos confirmar tu perfil{error ? `: ${error}` : "."}
        </ErrorState>
      </AuthShell>
    );
  }

  if (step === "password-only") {
    return (
      <AuthShell>
        <form onSubmit={handlePasswordOnlySubmit}>
          <h1>Configurá tu contraseña</h1>
          <p className="ds-auth-text">
            Tu cuenta ya fue creada. Solo falta que definas una contraseña.
          </p>
          <PasswordField
            label="Contraseña"
            value={password}
            onChange={setPassword}
            required
            minLength={LARGO_MINIMO_DE_CONTRASENA}
            autoComplete="new-password"
          />
          <PasswordField
            label="Confirmar contraseña"
            value={confirmPassword}
            onChange={setConfirmPassword}
            required
            autoComplete="new-password"
          />
          {error ? <ErrorState>{error}</ErrorState> : null}
          <Button type="submit" variant="primary" disabled={isBusy} loading={isBusy}>
            {isBusy ? "Procesando…" : "Guardar contraseña"}
          </Button>
        </form>
      </AuthShell>
    );
  }

  // step: "form" | "accepting" | "resolving-profile", con contraseña ya puesta
  if (yaTieneContrasena) {
    return (
      <AuthShell>
        <form onSubmit={handleFormSubmit}>
          <h1>Completá tu cuenta</h1>
          <p className="ds-auth-text">
            Ya tenés una contraseña: vas a seguir ingresando con ella. Solo falta tu nombre.
          </p>
          <FormField label="Nombre completo">
            <input
              type="text"
              value={fullName}
              onChange={(event) => setFullName(event.target.value)}
              required
              maxLength={255}
            />
          </FormField>
          {error ? <ErrorState>{error}</ErrorState> : null}
          <Button type="submit" variant="primary" disabled={isBusy} loading={isBusy}>
            {isBusy ? "Procesando…" : "Aceptar invitación"}
          </Button>
        </form>
      </AuthShell>
    );
  }

  if (aviso && step === "form") {
    return (
      <AuthShell>
        <h1>Aceptar invitación</h1>
        <ErrorState>{aviso}</ErrorState>
        {estadoQuery.data === "usada" ? (
          <p className="ds-auth-text">
            <Link to="/login">Ir a iniciar sesión</Link>
          </p>
        ) : null}
      </AuthShell>
    );
  }

  // step: "form" | "accepting" | "setting-password" | "resolving-profile"
  return (
    <AuthShell>
      <form onSubmit={handleFormSubmit}>
        <h1>Completá tu cuenta</h1>
        <FormField label="Nombre completo">
          <input
            type="text"
            value={fullName}
            onChange={(event) => setFullName(event.target.value)}
            required
            maxLength={255}
          />
        </FormField>
        <PasswordField
          label="Contraseña"
          value={password}
          onChange={setPassword}
          required
          minLength={LARGO_MINIMO_DE_CONTRASENA}
          autoComplete="new-password"
        />
        <PasswordField
          label="Confirmar contraseña"
          value={confirmPassword}
          onChange={setConfirmPassword}
          required
          autoComplete="new-password"
        />
        {error ? <ErrorState>{error}</ErrorState> : null}
        <Button type="submit" variant="primary" disabled={isBusy} loading={isBusy}>
          {isBusy ? "Procesando…" : "Completar registro"}
        </Button>
      </form>
    </AuthShell>
  );
}
