import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { http, HttpResponse } from "msw";
import { MemoryRouter } from "react-router-dom";
import { server } from "../../test/msw/server";
import { env } from "../../config/env";
import { makeUser } from "../../test/userFixtures";
import { openActionsMenu } from "../../test/openActionsMenu";
import { UserListPage } from "./UserListPage";
import type { AuthContextValue } from "../../auth/AuthContext";
import type { UserListResponse } from "./types";
import { chooseSelectOption } from "../../test/chooseSelectOption";

vi.mock("../../auth/getAccessToken", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

const useAuthMock = vi.hoisted(() => vi.fn<() => AuthContextValue>());
vi.mock("../../auth/AuthContext", () => ({ useAuth: useAuthMock }));

function mockAuth(meId = "self1"): AuthContextValue {
  return {
    status: "authenticated",
    me: {
      id: meId,
      email: "a@x.com",
      fullName: "A",
      organizationId: "org-1",
      role: "ADMIN",
      isPlatformAdmin: false,
      canUseInternalAgent: false,
    },
    accountUnavailableReason: null,
    profileError: null,
    login: vi.fn(),
    logout: vi.fn(),
    retryProfile: vi.fn(),
  };
}

const usersUrl = `${env.apiUrl}/api/users`;

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // MemoryRouter: el "?" del encabezado (PageHeader.help) es un <Link>.
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <UserListPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return queryClient;
}

describe("UserListPage", () => {
  it("loading, éxito, error y empty state", async () => {
    useAuthMock.mockReturnValue(mockAuth());
    const listResponse: UserListResponse = {
      data: [makeUser({ id: "u1", fullName: "Ana Pérez" })],
      pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
    };
    server.use(http.get(usersUrl, () => HttpResponse.json(listResponse)));

    renderPage();

    expect(screen.getByText("Cargando…")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("Ana Pérez")).toBeInTheDocument());
  });

  it("error de listado se muestra como estado de error real", async () => {
    useAuthMock.mockReturnValue(mockAuth());
    server.use(
      http.get(usersUrl, () => HttpResponse.json({ error: { message: "boom" } }, { status: 500 })),
    );

    renderPage();

    await waitFor(() =>
      expect(screen.getByText(/No pudimos cargar los usuarios/)).toBeInTheDocument(),
    );
  });

  it("empty state cuando data está vacía", async () => {
    useAuthMock.mockReturnValue(mockAuth());
    server.use(
      http.get(usersUrl, () =>
        HttpResponse.json({
          data: [],
          pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
        }),
      ),
    );

    renderPage();

    await waitFor(() =>
      expect(screen.getByText("No hay usuarios para mostrar")).toBeInTheDocument(),
    );
  });

  it("filtros reales (role/isActive) producen la query esperada, y paginación avanza", async () => {
    useAuthMock.mockReturnValue(mockAuth());
    const captured: URL[] = [];
    server.use(
      http.get(usersUrl, ({ request }) => {
        captured.push(new URL(request.url));
        return HttpResponse.json({
          data: [makeUser({ fullName: "Ana Pérez" })],
          pagination: { page: 1, pageSize: 20, total: 40, totalPages: 2 },
        });
      }),
    );
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(screen.getByText("Ana Pérez")).toBeInTheDocument());

    await chooseSelectOption(user, screen.getByLabelText("Rol"), "Administrador");
    await chooseSelectOption(user, screen.getByLabelText("Estado"), "Activo");
    await user.click(screen.getByText("Siguiente"));

    await waitFor(() =>
      expect(captured.some((u) => u.searchParams.get("page") === "2")).toBe(true),
    );
    const withFilters = captured.find(
      (u) => u.searchParams.get("role") === "ADMIN" && u.searchParams.get("isActive") === "true",
    );
    expect(withFilters).toBeDefined();
  });

  it("cambiar el rol de otro usuario hace PATCH con el payload correcto", async () => {
    useAuthMock.mockReturnValue(mockAuth("self1"));
    let patchedBody: Record<string, unknown> | undefined;
    server.use(
      http.get(usersUrl, () =>
        // role default de makeUser() es ADMIN — se parte de ADMIN para
        // poder seleccionar USER y ejercitar un cambio real (el <select>
        // no dispara la mutation si el valor elegido es el mismo que ya
        // tiene la fila, ver UserListPage.tsx).
        HttpResponse.json({
          data: [makeUser({ id: "u2", fullName: "Beto Gómez" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      http.patch(`${usersUrl}/u2`, async ({ request }) => {
        patchedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeUser({ id: "u2", fullName: "Beto Gómez" }));
      }),
    );
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(screen.getByText("Beto Gómez")).toBeInTheDocument());
    await chooseSelectOption(user, screen.getByLabelText("Rol de Beto Gómez"), "Usuario");

    await waitFor(() => expect(patchedBody).toEqual({ role: "USER" }));
  });

  it("desactivar/activar hace PATCH con isActive", async () => {
    useAuthMock.mockReturnValue(mockAuth("self1"));
    let patchedBody: Record<string, unknown> | undefined;
    server.use(
      http.get(usersUrl, () =>
        HttpResponse.json({
          data: [makeUser({ id: "u2", fullName: "Beto Gómez", isActive: true })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      http.patch(`${usersUrl}/u2`, async ({ request }) => {
        patchedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeUser({ id: "u2" }));
      }),
    );
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(screen.getByText("Beto Gómez")).toBeInTheDocument());
    await openActionsMenu(user);
    // B4-b: pide confirmación; cancelar no manda nada.
    const confirmSpy = vi
      .spyOn(window, "confirm")
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    await user.click(screen.getByText("Desactivar"));
    expect(confirmSpy).toHaveBeenCalledWith(
      expect.stringContaining("Beto Gómez pierde el acceso al instante"),
    );
    expect(patchedBody).toBeUndefined();

    await openActionsMenu(user);
    await user.click(screen.getByText("Desactivar"));
    await waitFor(() => expect(patchedBody).toEqual({ isActive: false }));
    confirmSpy.mockRestore();
  });

  it("⋮ → Editar nombre: PATCH con fullName sin espacios en los bordes; vacío no se puede guardar", async () => {
    useAuthMock.mockReturnValue(mockAuth("self1"));
    let patchedBody: Record<string, unknown> | undefined;
    server.use(
      http.get(usersUrl, () =>
        HttpResponse.json({
          data: [makeUser({ id: "u2", fullName: "Rocco", isActive: true })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      http.patch(`${usersUrl}/u2`, async ({ request }) => {
        patchedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeUser({ id: "u2", fullName: "Rocco (Recepción)" }));
      }),
    );
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(screen.getByText("Rocco")).toBeInTheDocument());
    await openActionsMenu(user);
    await user.click(screen.getByRole("menuitem", { name: "Editar nombre" }));

    const dialogo = await screen.findByRole("dialog", { name: "Editar el nombre de Rocco" });
    const campo = within(dialogo).getByLabelText("Nombre");
    await user.clear(campo);
    await user.type(campo, "   ");
    expect(within(dialogo).getByRole("button", { name: "Guardar" })).toBeDisabled();

    await user.clear(campo);
    await user.type(campo, "  Rocco (Recepción) ");
    await user.click(within(dialogo).getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(patchedBody).toEqual({ fullName: "Rocco (Recepción)" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("la casilla 'Acceso al agente interno' de un USER viaja en el PATCH como canUseInternalAgent", async () => {
    useAuthMock.mockReturnValue(mockAuth("self1"));
    let patchedBody: Record<string, unknown> | undefined;
    const usuario = makeUser({
      id: "u2",
      fullName: "Beto Gómez",
      role: { ...makeUser().role, id: "role-user", name: "USER" },
    });
    server.use(
      http.get(usersUrl, () =>
        HttpResponse.json({
          data: [usuario],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      http.patch(`${usersUrl}/u2`, async ({ request }) => {
        patchedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ ...usuario, canUseInternalAgent: true });
      }),
    );
    const user = userEvent.setup();

    renderPage();
    const casilla = await screen.findByRole("checkbox", {
      name: "Acceso al agente interno de Beto Gómez",
    });
    expect(casilla).not.toBeChecked();
    await user.click(casilla);

    await waitFor(() => expect(patchedBody).toEqual({ canUseInternalAgent: true }));
  });

  it("a un ADMIN la casilla del agente interno se le muestra marcada y deshabilitada", async () => {
    useAuthMock.mockReturnValue(mockAuth("self1"));
    server.use(
      http.get(usersUrl, () =>
        HttpResponse.json({
          data: [makeUser({ id: "u2", fullName: "Beto Gómez" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
    );

    renderPage();
    const casilla = await screen.findByRole("checkbox", {
      name: "Acceso al agente interno de Beto Gómez",
    });
    expect(casilla).toBeChecked();
    expect(casilla).toBeDisabled();
  });

  it("eliminar: confirma, ejecuta la mutation y muestra error real si falla", async () => {
    useAuthMock.mockReturnValue(mockAuth("self1"));
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    server.use(
      http.get(usersUrl, () =>
        HttpResponse.json({
          data: [makeUser({ id: "u2", fullName: "Beto Gómez" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      http.delete(`${usersUrl}/u2`, () =>
        HttpResponse.json(
          { error: { message: "No se puede eliminar al último ADMIN activo de la organización" } },
          { status: 400 },
        ),
      ),
    );
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(screen.getByText("Beto Gómez")).toBeInTheDocument());
    await openActionsMenu(user);
    await user.click(screen.getByText("Eliminar"));

    expect(confirmSpy).toHaveBeenCalled();
    await waitFor(() =>
      expect(
        screen.getByText("No se puede eliminar al último ADMIN activo de la organización"),
      ).toBeInTheDocument(),
    );
    confirmSpy.mockRestore();
  });

  it("eliminar: cancelar el confirm no dispara ningún request", async () => {
    useAuthMock.mockReturnValue(mockAuth("self1"));
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    let deleteRequested = false;
    server.use(
      http.get(usersUrl, () =>
        HttpResponse.json({
          data: [makeUser({ id: "u2", fullName: "Beto Gómez" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      http.delete(`${usersUrl}/u2`, () => {
        deleteRequested = true;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(screen.getByText("Beto Gómez")).toBeInTheDocument());
    await openActionsMenu(user);
    await user.click(screen.getByText("Eliminar"));

    expect(confirmSpy).toHaveBeenCalled();
    expect(deleteRequested).toBe(false);
    confirmSpy.mockRestore();
  });

  it("la fila del usuario autenticado no muestra controles de modificación, solo su rol como texto", async () => {
    useAuthMock.mockReturnValue(mockAuth("self1"));
    server.use(
      http.get(usersUrl, () =>
        HttpResponse.json({
          data: [makeUser({ id: "self1", fullName: "Yo Mismo" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
    );

    renderPage();
    await waitFor(() => expect(screen.getByText("Yo Mismo")).toBeInTheDocument());
    const row = screen.getByText("Yo Mismo").closest("tr") as HTMLElement;

    expect(screen.queryByLabelText("Rol de Yo Mismo")).not.toBeInTheDocument();
    expect(within(row).queryByText("Desactivar")).not.toBeInTheDocument();
    expect(within(row).queryByText("Activar")).not.toBeInTheDocument();
    expect(within(row).queryByText("Eliminar")).not.toBeInTheDocument();
    // Ni siquiera el menú de 3 puntos: no hay acciones que agrupar.
    expect(within(row).queryByRole("button", { name: /Más acciones/ })).not.toBeInTheDocument();
    expect(within(row).getByText("Administrador")).toBeInTheDocument();
  });

  it("nunca muestra el UUID crudo del usuario en ninguna celda", async () => {
    useAuthMock.mockReturnValue(mockAuth("self1"));
    server.use(
      http.get(usersUrl, () =>
        HttpResponse.json({
          data: [makeUser({ id: "11111111-2222-3333-4444-555555555555", fullName: "Ana Pérez" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
    );

    renderPage();
    await waitFor(() => expect(screen.getByText("Ana Pérez")).toBeInTheDocument());
    expect(screen.queryByText("11111111-2222-3333-4444-555555555555")).not.toBeInTheDocument();
  });

  // -------------------------------------------------------------------------
  // "Ver detalle" (docs/frontend-cambios-pendientes.md §28): pop up de solo
  // lectura con los datos del usuario, desde la fila ya cargada. La fila
  // propia sigue sin menú (ni Ver detalle).
  // -------------------------------------------------------------------------

  it("§28 Ver detalle abre el pop up con nombre, email, rol, estado y fechas; cierra con × y con Escape", async () => {
    useAuthMock.mockReturnValue(mockAuth());
    const lastLoginAt = "2026-02-01T12:00:00.000Z";
    server.use(
      http.get(usersUrl, () =>
        HttpResponse.json({
          data: [
            makeUser({
              id: "u2",
              fullName: "Beto Gómez",
              email: "beto@example.com",
              isActive: false,
              lastLoginAt,
            }),
          ],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
    );
    const user = userEvent.setup();
    renderPage();

    await waitFor(() => expect(screen.getByText("Beto Gómez")).toBeInTheDocument());
    await openActionsMenu(user);
    expect(screen.getAllByRole("menuitem")[0]).toHaveTextContent("Ver detalle");
    await user.click(screen.getByRole("menuitem", { name: "Ver detalle" }));

    const dialog = await screen.findByRole("dialog", { name: "Detalle del usuario" });
    expect(dialog).toHaveTextContent("Beto Gómez");
    expect(dialog).toHaveTextContent("beto@example.com");
    expect(dialog).toHaveTextContent("Administrador");
    expect(within(dialog).getByText("Inactivo")).toHaveClass("ds-badge");
    expect(dialog).toHaveTextContent(new Date(lastLoginAt).toLocaleString());
    expect(dialog).not.toHaveTextContent("u2");
    // Solo lectura: ni el <select> de rol de la fila ni ningún otro control.
    expect(dialog.querySelectorAll("input, select, textarea")).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Cerrar diálogo" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await openActionsMenu(user);
    await user.click(screen.getByRole("menuitem", { name: "Ver detalle" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  // R12 (docs/rubros.md §11.1): en una clínica los roles son ADMIN y Recepción
  // (los manda /api/me); Usuario no se ofrece.
  it("en una clínica, el rol de un usuario se elige entre Administrador y Recepción", async () => {
    const auth = mockAuth("self1");
    useAuthMock.mockReturnValue({
      ...auth,
      me: auth.me ? { ...auth.me, rolesAsignables: ["ADMIN", "RECEPCION"] } : null,
    });
    let patchedBody: Record<string, unknown> | undefined;
    server.use(
      http.get(usersUrl, () =>
        HttpResponse.json({
          data: [makeUser({ id: "u2", fullName: "Beto Gómez" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      http.patch(`${usersUrl}/u2`, async ({ request }) => {
        patchedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeUser({ id: "u2", fullName: "Beto Gómez" }));
      }),
    );
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(screen.getByText("Beto Gómez")).toBeInTheDocument());
    const selector = screen.getByLabelText("Rol de Beto Gómez");
    await user.click(selector);
    expect(screen.queryByRole("option", { name: "Usuario" })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    await chooseSelectOption(user, selector, "Recepción");

    await waitFor(() => expect(patchedBody).toEqual({ role: "RECEPCION" }));
  });
});
