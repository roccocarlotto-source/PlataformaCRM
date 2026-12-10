import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { http, HttpResponse } from "msw";
import { AuthApiError } from "@supabase/supabase-js";
import { server } from "../../test/msw/server";
import { env } from "../../config/env";
import { AuthProvider } from "../../auth/AuthContext";
import { AcceptInvitationPage } from "./AcceptInvitationPage";

// Mismo criterio que auth/AuthContext.test.tsx: se mockea únicamente la
// frontera externa real (supabase.auth) — AuthProvider, TanStack Query y el
// QueryClient real corren sin mockear, contra MSW interceptando /api/me y
// /api/invitations/accept. Esto ejercita el flujo completo con la máquina
// de estados real de AuthContext, no una simulación aparte.
interface MockUser {
  id: string;
  email: string;
  user_metadata?: { invitationId?: string };
}
interface MockSession {
  user: MockUser;
  access_token: string;
}

const mock = vi.hoisted(() => {
  let callback: ((event: string, session: MockSession | null) => void) | null = null;
  let currentSession: MockSession | null = null;

  const onAuthStateChange = vi.fn((cb: (event: string, session: MockSession | null) => void) => {
    callback = cb;
    return { data: { subscription: { unsubscribe: vi.fn() } } };
  });
  const getSession = vi.fn(async () => ({ data: { session: currentSession } }));
  const getUser = vi.fn(async () => ({
    data: { user: currentSession?.user ?? null },
    error: null,
  }));
  const updateUser = vi.fn(async (): Promise<{ data: unknown; error: Error | null }> => ({
    data: {},
    error: null,
  }));

  return {
    onAuthStateChange,
    getSession,
    getUser,
    updateUser,
    emit: (event: string, session: MockSession | null) => {
      currentSession = session;
      callback?.(event, session);
    },
    // Un evento que llega por el BroadcastChannel de supabase-js desde otra
    // pestaña: trae la sesión de esa pestaña y no toca el storage de esta.
    emitDesdeOtraPestana: (event: string, session: MockSession | null) => {
      callback?.(event, session);
    },
    reset: () => {
      callback = null;
      currentSession = null;
      updateUser.mockReset();
      updateUser.mockResolvedValue({ data: {}, error: null });
    },
  };
});

vi.mock("../../lib/supabase", () => ({
  supabase: {
    auth: {
      onAuthStateChange: mock.onAuthStateChange,
      getSession: mock.getSession,
      getUser: mock.getUser,
      updateUser: mock.updateUser,
      signInWithPassword: vi.fn(),
      signOut: vi.fn(),
    },
  },
}));

const meUrl = `${env.apiUrl}/api/me`;
const acceptUrl = `${env.apiUrl}/api/invitations/accept`;
const estadoUrl = `${env.apiUrl}/api/invitations/estado`;

function estadoHandler(estado: string) {
  return http.post(estadoUrl, () => HttpResponse.json({ estado }));
}

function invitedSession(overrides: Partial<MockUser> = {}): MockSession {
  return {
    user: { id: "invited-1", email: "invitado@example.com", ...overrides },
    access_token: "invite-session-token",
  };
}

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <MemoryRouter initialEntries={["/invite/accept"]}>
          <Routes>
            <Route path="/invite/accept" element={<AcceptInvitationPage />} />
            <Route path="/" element={<div>home-after-accept</div>} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>,
  );
}

// El backend real: antes de aceptar, GET /api/me da 403 ("account-unavailable");
// después de un accept exitoso, la misma fila ya existe y da 200. Se simula
// ese comportamiento real con un flag mutable, no con un mock ciego.
let profileExists = false;

function meHandler(status: 200 | 500 = 200) {
  return http.get(meUrl, () => {
    if (profileExists) {
      if (status === 500) {
        return HttpResponse.json({ error: { message: "boom" } }, { status: 500 });
      }
      return HttpResponse.json({
        id: "invited-1",
        email: "invitado@example.com",
        fullName: "Nueva Persona",
        organizationId: "org-1",
        role: "USER",
      });
    }
    return HttpResponse.json(
      { error: { message: "Tu cuenta todavía no está activada. Contactá a tu administrador." } },
      { status: 403 },
    );
  });
}

function acceptSuccessHandler(onCalled?: () => void) {
  return http.post(acceptUrl, async () => {
    profileExists = true;
    onCalled?.();
    return HttpResponse.json(
      {
        id: "invited-1",
        organizationId: "org-1",
        roleId: "role-user",
        email: "invitado@example.com",
        fullName: "Nueva Persona",
      },
      { status: 201 },
    );
  });
}

beforeEach(() => {
  profileExists = false;
  sessionStorage.clear();
  mock.reset();
  // Por defecto la invitación está vigente (B4); cada test que necesita otra
  // cosa la pisa con server.use.
  server.use(estadoHandler("vigente"));
});

afterEach(() => {
  sessionStorage.clear();
});

describe("AcceptInvitationPage", () => {
  it("loading: sin sesión resuelta todavía muestra Cargando…", () => {
    server.use(meHandler());
    renderPage();
    expect(screen.getByText("Cargando…")).toBeInTheDocument();
  });

  it("unauthenticated: enlace inválido/vencido", async () => {
    server.use(meHandler());
    renderPage();

    await act(async () => {
      mock.emit("SIGNED_OUT", null);
    });

    await waitFor(() =>
      expect(
        screen.getByText(
          "Este enlace no es válido o expiró. Pedile a tu administrador que te reinvite.",
        ),
      ).toBeInTheDocument(),
    );
  });

  it("authenticated existente (sesión ajena, sin marca de aceptación pendiente): mensaje de ya-logueado", async () => {
    profileExists = true; // esta identidad YA tiene public.users, sin relación con este flujo
    server.use(meHandler());
    renderPage();

    await act(async () => {
      mock.emit("SIGNED_IN", invitedSession());
    });

    await waitFor(() =>
      expect(screen.getByText(/Ya iniciaste sesión como invitado@example.com/)).toBeInTheDocument(),
    );
  });

  // Esta rama nació como remediación post-informe para quien cerraba el
  // navegador antes de terminar de configurar su contraseña, cuando la
  // sesión de Supabase vivía en localStorage y sobrevivía a ese cierre.
  // Desde el ítem 6 de docs/frontend-cambios-pendientes.md la sesión vive
  // en sessionStorage y ese escenario ya no llega acá (cae en
  // "unauthenticated"). La rama sigue existiendo para quien, en la misma
  // pestaña y sin cerrar el navegador, abre un enlace de invitación ya
  // logueado — y configurar la contraseña ahí tiene que seguir funcionando
  // sin repetir accept, que es lo que verifica este test.
  it("authenticated existente sin marca: además del mensaje, ofrece configurar contraseña — y funciona sin repetir accept", async () => {
    profileExists = true;
    let acceptCalls = 0;
    server.use(
      meHandler(),
      acceptSuccessHandler(() => acceptCalls++),
    );
    const user = userEvent.setup();
    renderPage();

    await act(async () => {
      mock.emit("SIGNED_IN", invitedSession());
    });

    await waitFor(() =>
      expect(screen.getByText(/Ya iniciaste sesión como invitado@example.com/)).toBeInTheDocument(),
    );
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /configurar contraseña/i }));

    await waitFor(() => expect(screen.getByText("home-after-accept")).toBeInTheDocument());
    expect(mock.updateUser).toHaveBeenCalledWith({ password: "password123" });
    expect(acceptCalls).toBe(0);
  });

  it("account-unavailable esperado: muestra el formulario real", async () => {
    server.use(meHandler());
    renderPage();

    await act(async () => {
      mock.emit("SIGNED_IN", invitedSession());
    });

    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());
    expect(screen.getByLabelText("Contraseña")).toBeInTheDocument();
    expect(screen.getByLabelText("Confirmar contraseña")).toBeInTheDocument();
  });

  it("fullName requerido: submit sin nombre no dispara accept", async () => {
    let acceptCalls = 0;
    server.use(
      meHandler(),
      acceptSuccessHandler(() => acceptCalls++),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());

    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    expect(acceptCalls).toBe(0);
  });

  it("password: menor al mínimo real (8) bloquea el submit con mensaje explícito", async () => {
    let acceptCalls = 0;
    server.use(
      meHandler(),
      acceptSuccessHandler(() => acceptCalls++),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());

    await user.type(screen.getByLabelText("Nombre completo"), "Nueva Persona");
    await user.type(screen.getByLabelText("Contraseña"), "short1");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "short1");
    // minLength HTML5 bloquea el submit en jsdom; se fuerza igual el submit
    // para probar también la validación explícita del handler.
    const form = screen.getByRole("button", { name: /completar registro/i }).closest("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(acceptCalls).toBe(0);
  });

  it("password: 8 o más caracteres sin números (la política de Supabase pide letras y números) bloquea el submit y lo dice", async () => {
    let acceptCalls = 0;
    server.use(
      meHandler(),
      acceptSuccessHandler(() => acceptCalls++),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());

    await user.type(screen.getByLabelText("Nombre completo"), "Nueva Persona");
    await user.type(screen.getByLabelText("Contraseña"), "solamenteletras");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "solamenteletras");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "La contraseña tiene que tener al menos 8 caracteres, con letras y números",
    );
    expect(acceptCalls).toBe(0);
  });

  it("confirmación: passwords que no coinciden bloquean el submit", async () => {
    let acceptCalls = 0;
    server.use(
      meHandler(),
      acceptSuccessHandler(() => acceptCalls++),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());

    await user.type(screen.getByLabelText("Nombre completo"), "Nueva Persona");
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password456");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    await waitFor(() =>
      expect(screen.getByText("Las contraseñas no coinciden")).toBeInTheDocument(),
    );
    expect(acceptCalls).toBe(0);
  });

  it("invitationId desde user_metadata viaja en el body de accept", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    server.use(
      meHandler(),
      http.post(acceptUrl, async ({ request }) => {
        capturedBody = (await request.json()) as Record<string, unknown>;
        profileExists = true;
        return HttpResponse.json({ id: "invited-1" }, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () =>
      mock.emit("SIGNED_IN", invitedSession({ user_metadata: { invitationId: "meta-inv-1" } })),
    );
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());

    await user.type(screen.getByLabelText("Nombre completo"), "Nueva Persona");
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    await waitFor(() => expect(capturedBody).toBeDefined());
    expect(capturedBody?.invitationId).toBe("meta-inv-1");
    expect(capturedBody?.fullName).toBe("Nueva Persona");
  });

  it("accept sin invitationId en metadata: el body lo omite", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    server.use(
      meHandler(),
      http.post(acceptUrl, async ({ request }) => {
        capturedBody = (await request.json()) as Record<string, unknown>;
        profileExists = true;
        return HttpResponse.json({ id: "invited-1" }, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());

    await user.type(screen.getByLabelText("Nombre completo"), "Nueva Persona");
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    await waitFor(() => expect(capturedBody).toBeDefined());
    expect(capturedBody).not.toHaveProperty("invitationId");
  });

  it("accept se ejecuta ANTES que updateUser({password}) — orden verificado", async () => {
    const callOrder: string[] = [];
    mock.updateUser.mockImplementation(async () => {
      callOrder.push("updateUser");
      return { data: {}, error: null };
    });
    server.use(
      meHandler(),
      http.post(acceptUrl, async () => {
        callOrder.push("accept");
        profileExists = true;
        return HttpResponse.json({ id: "invited-1" }, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());

    await user.type(screen.getByLabelText("Nombre completo"), "Nueva Persona");
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    await waitFor(() => expect(callOrder).toEqual(["accept", "updateUser"]));
  });

  it("accept falla: updateUser NO se ejecuta, se muestra el error real y permite reintentar", async () => {
    server.use(
      meHandler(),
      http.post(acceptUrl, () =>
        HttpResponse.json({ error: { message: "Error temporal del servidor" } }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());

    await user.type(screen.getByLabelText("Nombre completo"), "Nueva Persona");
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    await waitFor(() =>
      expect(screen.getByText("Error temporal del servidor")).toBeInTheDocument(),
    );
    expect(mock.updateUser).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /reintentar/i })).toBeInTheDocument();
  });

  it("accept exitoso: updateUser se ejecuta con la contraseña ingresada", async () => {
    server.use(meHandler(), acceptSuccessHandler());
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());

    await user.type(screen.getByLabelText("Nombre completo"), "Nueva Persona");
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    await waitFor(() => expect(mock.updateUser).toHaveBeenCalledWith({ password: "password123" }));
  });

  it("password update falla tras accept exitoso: NO repite accept, muestra error específico con retry", async () => {
    let acceptCalls = 0;
    mock.updateUser.mockResolvedValueOnce({
      data: null,
      error: new Error("Password muy débil para Supabase"),
    });
    server.use(
      meHandler(),
      acceptSuccessHandler(() => acceptCalls++),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());

    await user.type(screen.getByLabelText("Nombre completo"), "Nueva Persona");
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    await waitFor(() =>
      expect(screen.getByText("Password muy débil para Supabase")).toBeInTheDocument(),
    );
    expect(
      screen.getByText("Tu cuenta ya fue creada. Solo falta configurar tu contraseña."),
    ).toBeInTheDocument();
    expect(acceptCalls).toBe(1);
  });

  it("retry de password tras fallo ejecuta SOLO updateUser, no repite accept", async () => {
    let acceptCalls = 0;
    mock.updateUser.mockResolvedValueOnce({ data: null, error: new Error("boom") });
    server.use(
      meHandler(),
      acceptSuccessHandler(() => acceptCalls++),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());

    await user.type(screen.getByLabelText("Nombre completo"), "Nueva Persona");
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /reintentar/i })).toBeInTheDocument(),
    );

    await user.click(screen.getByRole("button", { name: /reintentar/i }));

    await waitFor(() => expect(mock.updateUser).toHaveBeenCalledTimes(2));
    expect(acceptCalls).toBe(1);
  });

  it("password exitoso dispara retryProfile (nueva consulta a /api/me) y redirige cuando resuelve", async () => {
    server.use(meHandler(), acceptSuccessHandler());
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());

    await user.type(screen.getByLabelText("Nombre completo"), "Nueva Persona");
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    await waitFor(() => expect(screen.getByText("home-after-accept")).toBeInTheDocument());
  });

  it("retryProfile falla (500) tras accept+password exitosos: NO repite accept ni password, permite reintentar solo el perfil", async () => {
    let acceptCalls = 0;
    server.use(
      meHandler(500),
      acceptSuccessHandler(() => acceptCalls++),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());

    await user.type(screen.getByLabelText("Nombre completo"), "Nueva Persona");
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    await waitFor(() =>
      expect(screen.getByText(/No pudimos confirmar tu perfil/)).toBeInTheDocument(),
    );
    expect(acceptCalls).toBe(1);
    expect(mock.updateUser).toHaveBeenCalledTimes(1);
  });

  it("retry de perfil ejecuta solo retryProfile, sin repetir accept ni password, y redirige si ahora resuelve", async () => {
    let acceptCalls = 0;
    let meCallCount = 0;
    server.use(
      http.get(meUrl, () => {
        meCallCount++;
        if (!profileExists) {
          return HttpResponse.json({ error: { message: "no activada" } }, { status: 403 });
        }
        // Primera vez que profileExists es true: falla (simula el error
        // transitorio de retryProfile); las siguientes, resuelve bien.
        if (meCallCount <= 2) {
          return HttpResponse.json({ error: { message: "boom" } }, { status: 500 });
        }
        return HttpResponse.json({
          id: "invited-1",
          email: "invitado@example.com",
          fullName: "Nueva Persona",
          organizationId: "org-1",
          role: "USER",
        });
      }),
      acceptSuccessHandler(() => acceptCalls++),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());

    await user.type(screen.getByLabelText("Nombre completo"), "Nueva Persona");
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    await waitFor(() =>
      expect(screen.getByText(/No pudimos confirmar tu perfil/)).toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: /reintentar/i }));

    await waitFor(() => expect(screen.getByText("home-after-accept")).toBeInTheDocument());
    expect(acceptCalls).toBe(1);
    expect(mock.updateUser).toHaveBeenCalledTimes(1);
  });

  it("404: invitación no encontrada se muestra tal cual", async () => {
    server.use(
      meHandler(),
      http.post(acceptUrl, () =>
        HttpResponse.json(
          { error: { message: "No se encontró ninguna invitación para tu email" } },
          { status: 404 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());
    await user.type(screen.getByLabelText("Nombre completo"), "X");
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    await waitFor(() =>
      expect(
        screen.getByText("No se encontró ninguna invitación para tu email"),
      ).toBeInTheDocument(),
    );
  });

  it("409: ya aceptada se muestra tal cual", async () => {
    server.use(
      meHandler(),
      http.post(acceptUrl, () =>
        HttpResponse.json(
          { error: { message: "Esta invitación ya fue aceptada" } },
          { status: 409 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());
    await user.type(screen.getByLabelText("Nombre completo"), "X");
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    await waitFor(() =>
      expect(screen.getByText("Esta invitación ya fue aceptada")).toBeInTheDocument(),
    );
  });

  it("410: revocada/vencida se muestra tal cual", async () => {
    server.use(
      meHandler(),
      http.post(acceptUrl, () =>
        HttpResponse.json(
          {
            error: {
              message: "Esta invitación fue revocada, pedile a tu administrador que te reinvite",
            },
          },
          { status: 410 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());
    await user.type(screen.getByLabelText("Nombre completo"), "X");
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    await waitFor(() =>
      expect(
        screen.getByText("Esta invitación fue revocada, pedile a tu administrador que te reinvite"),
      ).toBeInTheDocument(),
    );
    // B4: es definitivo, reintentar no cambia nada.
    expect(screen.queryByRole("button", { name: /reintentar/i })).not.toBeInTheDocument();
  });

  it("B4: al abrir una invitación revocada avisa de entrada, sin formulario", async () => {
    server.use(meHandler(), estadoHandler("revocada"));
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));

    await waitFor(() =>
      expect(screen.getByText(/Esta invitación fue revocada./)).toBeInTheDocument(),
    );
    expect(screen.queryByLabelText("Nombre completo")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /reintentar/i })).not.toBeInTheDocument();
  });

  it("B4: una invitación ya aceptada lleva a iniciar sesión", async () => {
    server.use(meHandler(), estadoHandler("usada"));
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));

    await waitFor(() =>
      expect(screen.getByText(/Esta invitación ya se aceptó/)).toBeInTheDocument(),
    );
    expect(screen.getByRole("link", { name: "Ir a iniciar sesión" })).toHaveAttribute(
      "href",
      "/login",
    );
  });

  it("B4: si no se puede leer el estado, muestra el formulario como siempre", async () => {
    server.use(
      meHandler(),
      http.post(estadoUrl, () => HttpResponse.json({ error: { message: "x" } }, { status: 429 })),
    );
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());
  });

  it("429: demasiados intentos se muestra tal cual", async () => {
    server.use(
      meHandler(),
      http.post(acceptUrl, () =>
        HttpResponse.json(
          { error: { message: "Demasiados intentos. Probá de nuevo más tarde." } },
          { status: 429 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());
    await user.type(screen.getByLabelText("Nombre completo"), "X");
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    await waitFor(() =>
      expect(
        screen.getByText("Demasiados intentos. Probá de nuevo más tarde."),
      ).toBeInTheDocument(),
    );
  });

  it("recarga tras accept exitoso (marca sessionStorage): pide contraseña directamente, sin repetir accept", async () => {
    let acceptCalls = 0;
    // Simula que un ciclo previo (antes del F5) ya llamó a accept con éxito.
    profileExists = true;
    sessionStorage.setItem("m7-invite-accept-pending-password", "invitado@example.com");
    server.use(
      meHandler(),
      acceptSuccessHandler(() => acceptCalls++),
    );

    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));

    await waitFor(() => expect(screen.getByText("Configurá tu contraseña")).toBeInTheDocument());
    expect(screen.queryByLabelText("Nombre completo")).not.toBeInTheDocument();
    expect(acceptCalls).toBe(0);
  });
});

// Un access token con el claim amr que deja signInWithPassword (ver
// auth/sesionConContrasena.ts). La firma no importa: el frontend no la valida.
function tokenConAmr(method: string): string {
  const base64url = (valor: object) =>
    btoa(JSON.stringify(valor)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${base64url({ alg: "ES256" })}.${base64url({ sub: "invited-1", amr: [{ method, timestamp: 1 }] })}.firma`;
}

function sesionIniciadaConContrasena(): MockSession {
  return {
    ...invitedSession({ user_metadata: { invitationId: "inv-1" } }),
    access_token: tokenConAmr("password"),
  };
}

// La persona ya eligió una contraseña (por ejemplo con "¿Olvidaste tu
// contraseña?") y entró por /login: LoginPage la trae acá. Antes se le volvía a
// pedir la contraseña, y si escribía la misma Supabase contestaba 422
// same_password en inglés.
describe("AcceptInvitationPage — con la contraseña ya puesta", () => {
  it("sesión abierta con contraseña: pide solo el nombre, acepta y nunca llama a updateUser", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    server.use(
      meHandler(),
      http.post(acceptUrl, async ({ request }) => {
        capturedBody = (await request.json()) as Record<string, unknown>;
        profileExists = true;
        return HttpResponse.json({ id: "invited-1" }, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", sesionIniciadaConContrasena()));

    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());
    expect(screen.queryByLabelText("Contraseña")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Confirmar contraseña")).not.toBeInTheDocument();

    await user.type(screen.getByLabelText("Nombre completo"), "Nueva Persona");
    await user.click(screen.getByRole("button", { name: "Aceptar invitación" }));

    await waitFor(() => expect(screen.getByText("home-after-accept")).toBeInTheDocument());
    expect(capturedBody).toEqual({ fullName: "Nueva Persona", invitationId: "inv-1" });
    expect(mock.updateUser).not.toHaveBeenCalled();
    expect(sessionStorage.getItem("m7-invite-accept-pending-password")).toBeNull();
  });

  it("sesión abierta con contraseña y accept que falla: muestra el error y reintenta solo accept", async () => {
    let acceptCalls = 0;
    server.use(
      meHandler(),
      http.post(acceptUrl, () => {
        acceptCalls++;
        if (acceptCalls === 1) {
          return HttpResponse.json(
            { error: { message: "Demasiados intentos. Probá de nuevo más tarde." } },
            { status: 429 },
          );
        }
        profileExists = true;
        return HttpResponse.json({ id: "invited-1" }, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", sesionIniciadaConContrasena()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());

    await user.type(screen.getByLabelText("Nombre completo"), "Nueva Persona");
    await user.click(screen.getByRole("button", { name: "Aceptar invitación" }));
    await waitFor(() =>
      expect(
        screen.getByText("Demasiados intentos. Probá de nuevo más tarde."),
      ).toBeInTheDocument(),
    );

    await user.click(screen.getByRole("button", { name: /reintentar/i }));
    await waitFor(() => expect(screen.getByText("home-after-accept")).toBeInTheDocument());
    expect(acceptCalls).toBe(2);
    expect(mock.updateUser).not.toHaveBeenCalled();
  });

  it("sesión del link de la invitación (amr invite): sigue pidiendo la contraseña", async () => {
    server.use(meHandler());
    renderPage();
    await act(async () =>
      mock.emit("SIGNED_IN", { ...invitedSession(), access_token: tokenConAmr("invite") }),
    );

    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());
    expect(screen.getByLabelText("Contraseña")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /completar registro/i })).toBeInTheDocument();
  });

  it("same_password después de un accept exitoso: es un éxito, no un error", async () => {
    let acceptCalls = 0;
    mock.updateUser.mockResolvedValueOnce({
      data: null,
      error: new AuthApiError(
        "New password should be different from the old password.",
        422,
        "same_password",
      ),
    });
    server.use(
      meHandler(),
      acceptSuccessHandler(() => acceptCalls++),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());

    await user.type(screen.getByLabelText("Nombre completo"), "Nueva Persona");
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    await waitFor(() => expect(screen.getByText("home-after-accept")).toBeInTheDocument());
    expect(acceptCalls).toBe(1);
    expect(screen.queryByText(/New password should be different/)).not.toBeInTheDocument();
  });

  it("contraseña débil según Supabase: el error se muestra en castellano", async () => {
    mock.updateUser.mockResolvedValueOnce({
      data: null,
      error: new AuthApiError("Password should be at least 10 characters.", 422, "weak_password"),
    });
    server.use(meHandler(), acceptSuccessHandler());
    const user = userEvent.setup();
    renderPage();
    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());

    await user.type(screen.getByLabelText("Nombre completo"), "Nueva Persona");
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(/La contraseña es demasiado débil/),
    );
    expect(screen.queryByText(/Password should be/)).not.toBeInTheDocument();
  });

  it("automotora sin cambios: un USER invitado a una automotora, sin contraseña, completa el flujo de siempre", async () => {
    server.use(
      http.get(meUrl, () => {
        if (!profileExists) {
          return HttpResponse.json(
            {
              error: {
                message: "Tu cuenta todavía no está activada. Contactá a tu administrador.",
                code: "CUENTA_NO_ACTIVADA",
              },
            },
            { status: 403 },
          );
        }
        return HttpResponse.json({
          id: "invited-1",
          email: "invitado@example.com",
          fullName: "Nueva Persona",
          organizationId: "org-1",
          role: "USER",
          isPlatformAdmin: false,
          canUseInternalAgent: false,
          industry: "AUTOMOTORA",
        });
      }),
      acceptSuccessHandler(),
    );
    const user = userEvent.setup();
    renderPage();
    await act(async () =>
      mock.emit("SIGNED_IN", invitedSession({ user_metadata: { invitationId: "inv-auto" } })),
    );
    await waitFor(() => expect(screen.getByText("Completá tu cuenta")).toBeInTheDocument());

    await user.type(screen.getByLabelText("Nombre completo"), "Nueva Persona");
    await user.type(screen.getByLabelText("Contraseña"), "password123");
    await user.type(screen.getByLabelText("Confirmar contraseña"), "password123");
    await user.click(screen.getByRole("button", { name: /completar registro/i }));

    await waitFor(() => expect(screen.getByText("home-after-accept")).toBeInTheDocument());
    expect(mock.updateUser).toHaveBeenCalledWith({ password: "password123" });
  });
});

// Sesión por pestaña (ver AuthContext, onAuthStateChange): el link de la
// invitación deja la sesión en el sessionStorage de SU pestaña. Bug real: otra
// pestaña de la app abierta (sin sesión) recibía ese evento, pedía /api/me sin
// token, el 401 hacía signOut y el SIGNED_OUT volvía a esta pestaña, que
// mostraba "Este enlace no es válido o expiró".
describe("AcceptInvitationPage — sesión por pestaña", () => {
  it("con la sesión del link en esta pestaña y otra pestaña emitiendo eventos: muestra el formulario", async () => {
    server.use(meHandler());
    renderPage();

    await act(async () => mock.emit("SIGNED_IN", invitedSession()));
    await waitFor(() => expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument());

    // Lo que hacía la otra pestaña: repetir el SIGNED_IN y después cerrar
    // "su" sesión tras el 401.
    await act(async () => {
      mock.emitDesdeOtraPestana("SIGNED_IN", invitedSession());
      mock.emitDesdeOtraPestana("SIGNED_OUT", null);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(screen.getByText("Completá tu cuenta")).toBeInTheDocument();
    expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument();
    expect(screen.queryByText(/no es válido o expiró/)).not.toBeInTheDocument();
  });

  it("link abierto en un navegador o dispositivo limpio (solo la sesión propia): muestra el formulario", async () => {
    server.use(meHandler());
    renderPage();

    await act(async () => mock.emit("SIGNED_IN", invitedSession()));

    await waitFor(() => expect(screen.getByText("Completá tu cuenta")).toBeInTheDocument());
    expect(screen.getByLabelText("Nombre completo")).toBeInTheDocument();
    expect(screen.queryByText(/no es válido o expiró/)).not.toBeInTheDocument();
  });
});
