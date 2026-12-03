import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { http, HttpResponse } from "msw";
import { server } from "../../test/msw/server";
import { env } from "../../config/env";
import { makeActivityListItem } from "../../test/activityFixtures";
import { makeCompany } from "../../test/companyFixtures";
import { makeContact } from "../../test/contactFixtures";
import { makeOpportunity } from "../../test/opportunityFixtures";
import { makeUser } from "../../test/userFixtures";
import { openActionsMenu } from "../../test/openActionsMenu";
import { ActivityListPage } from "./ActivityListPage";
import type { AuthContextValue } from "../../auth/AuthContext";
import type { ActivityListResponse } from "./types";
import { chooseSelectOption } from "../../test/chooseSelectOption";
import { automotoraDeMe, clinicaDeMe } from "../../test/rubroFixtures";

vi.mock("../../auth/getAccessToken", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

const useAuthMock = vi.hoisted(() => vi.fn<() => AuthContextValue>());
vi.mock("../../auth/AuthContext", () => ({ useAuth: useAuthMock }));

function mockAuth(role: "ADMIN" | "USER", meId = "u1"): AuthContextValue {
  return {
    status: "authenticated",
    me: {
      id: meId,
      email: "a@x.com",
      fullName: "A",
      organizationId: "org-1",
      role,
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

const activitiesUrl = `${env.apiUrl}/api/activities`;
const companiesUrl = `${env.apiUrl}/api/companies`;
const contactsUrl = `${env.apiUrl}/api/contacts`;
const opportunitiesUrl = `${env.apiUrl}/api/opportunities`;
const usersUrl = `${env.apiUrl}/api/users`;

// CompanySelect (filtro de la lista) no busca por default (enabled solo con
// término) — no dispara GET /companies al montar. Los handlers de detail
// son para la resolución de relaciones de cada fila.
function relationHandlers() {
  return [
    http.get(`${companiesUrl}/:id`, ({ params }) =>
      HttpResponse.json(makeCompany({ id: params.id as string, name: "Acme Corp" })),
    ),
    http.get(`${contactsUrl}/:id`, ({ params }) =>
      HttpResponse.json(
        makeContact({ id: params.id as string, firstName: "Ana", lastName: "Pérez" }),
      ),
    ),
    http.get(`${opportunitiesUrl}/:id`, ({ params }) =>
      HttpResponse.json(makeOpportunity({ id: params.id as string, title: "Renovación anual" })),
    ),
  ];
}

function usersHandler() {
  return http.get(usersUrl, () =>
    HttpResponse.json({
      data: [makeUser({ id: "u2", fullName: "Beto Gómez" })],
      pagination: { page: 1, pageSize: 100, total: 1, totalPages: 1 },
    }),
  );
}

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ActivityListPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return queryClient;
}

describe("ActivityListPage", () => {
  it("loading, éxito, error y empty state", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    const listResponse: ActivityListResponse = {
      data: [makeActivityListItem()],
      pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
    };
    server.use(
      http.get(activitiesUrl, () => HttpResponse.json(listResponse)),
      ...relationHandlers(),
      usersHandler(),
    );

    renderPage();

    expect(screen.getByText("Cargando…")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("Llamar para renovación")).toBeInTheDocument());
  });

  it("error de listado se muestra como estado de error real", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({ error: { message: "boom" } }, { status: 500 }),
      ),
    );

    renderPage();

    await waitFor(() =>
      expect(screen.getByText(/No pudimos cargar las actividades/)).toBeInTheDocument(),
    );
  });

  it("empty state cuando data está vacía", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: [],
          pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
        }),
      ),
    );

    renderPage();

    await waitFor(() =>
      expect(screen.getByText("No hay actividades para mostrar")).toBeInTheDocument(),
    );
  });

  it("filtros reales (search/type/company) producen la query esperada, y paginación avanza", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    const captured: URL[] = [];
    server.use(
      http.get(activitiesUrl, ({ request }) => {
        captured.push(new URL(request.url));
        return HttpResponse.json({
          data: [makeActivityListItem()],
          pagination: { page: 1, pageSize: 20, total: 40, totalPages: 2 },
        });
      }),
      ...relationHandlers(),
      usersHandler(),
    );
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(screen.getByText("Llamar para renovación")).toBeInTheDocument());

    await user.type(screen.getByPlaceholderText("Buscar por asunto o notas"), "renov");
    await chooseSelectOption(user, screen.getByLabelText("Tipo"), "Llamada");
    await user.click(screen.getByText("Siguiente"));

    await waitFor(() =>
      expect(captured.some((u) => u.searchParams.get("page") === "2")).toBe(true),
    );
    const withFilters = captured.find(
      (u) => u.searchParams.get("search") === "renov" && u.searchParams.get("type") === "CALL",
    );
    expect(withFilters).toBeDefined();
  });

  it("resuelve Company/Contact/Opportunity a nombre humano, nunca UUID crudo", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: [
            makeActivityListItem({
              companyId: "co1",
              contactId: "ct1",
              opportunityId: "op1",
            }),
          ],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      ...relationHandlers(),
      usersHandler(),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Acme Corp")).toBeInTheDocument());
    expect(screen.getByText("Ana Pérez")).toBeInTheDocument();
    expect(screen.getByText("Renovación anual")).toBeInTheDocument();
    expect(screen.queryByText("co1")).not.toBeInTheDocument();
    expect(screen.queryByText("ct1")).not.toBeInTheDocument();
    expect(screen.queryByText("op1")).not.toBeInTheDocument();
  });

  it("mientras el nombre del contacto se está pidiendo muestra '…', no '—' (#22)", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    let responder: (() => void) | undefined;
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: [makeActivityListItem({ contactId: "ct-lento" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      http.get(`${contactsUrl}/ct-lento`, async () => {
        await new Promise<void>((resolve) => {
          responder = resolve;
        });
        return HttpResponse.json(
          makeContact({ id: "ct-lento", firstName: "Ana", lastName: "Pérez" }),
        );
      }),
      usersHandler(),
    );

    renderPage();

    const row = (await screen.findByText("Llamar para renovación")).closest("tr") as HTMLElement;
    const columnas = screen.getAllByRole("columnheader").map((th) => th.textContent);
    const celdaContacto = () => row.querySelectorAll("td")[columnas.indexOf("Contacto")];
    await waitFor(() => expect(responder).toBeDefined());
    expect(celdaContacto()).toHaveTextContent("…");
    expect(celdaContacto()).not.toHaveTextContent("—");
    responder?.();
    await waitFor(() => expect(celdaContacto()).toHaveTextContent("Ana Pérez"));
  });

  it("fallback '—' cuando una relación falla al resolver", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: [makeActivityListItem({ companyId: "co-borrada" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      http.get(`${companiesUrl}/co-borrada`, () =>
        HttpResponse.json({ error: { message: "no encontrada" } }, { status: 404 }),
      ),
      usersHandler(),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Llamar para renovación")).toBeInTheDocument());
    const row = screen.getByText("Llamar para renovación").closest("tr") as HTMLElement;
    // La celda Empresa (3.ª columna). La columna "Confirmación" también
    // muestra "—" para una no completada (§29), así que se mira la celda.
    expect(row.querySelectorAll("td")[2]).toHaveTextContent("—");
  });

  it("ADMIN ve autor y asignado resueltos vía GET /api/users; el propio id se muestra como 'Vos'", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN", "u1"));
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: [makeActivityListItem({ authorId: "u1", assigneeId: "u2" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      ...relationHandlers(),
      usersHandler(),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Llamar para renovación")).toBeInTheDocument());
    const row = screen.getByText("Llamar para renovación").closest("tr") as HTMLElement;
    expect(within(row).getByText("Vos")).toBeInTheDocument();
    expect(within(row).getByText("Beto Gómez")).toBeInTheDocument();
  });

  it("USER: montar la página NO dispara ningún request a /api/users", async () => {
    useAuthMock.mockReturnValue(mockAuth("USER", "u1"));
    let usersRequestCount = 0;
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: [makeActivityListItem({ authorId: "u1", assigneeId: "u2" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      http.get(usersUrl, () => {
        usersRequestCount += 1;
        return HttpResponse.json({
          data: [makeUser({ id: "u2" })],
          pagination: { page: 1, pageSize: 100, total: 1, totalPages: 1 },
        });
      }),
      ...relationHandlers(),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Llamar para renovación")).toBeInTheDocument());
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(usersRequestCount).toBe(0);
  });

  it("USER: authorId/assigneeId propios se muestran como 'Vos', sin request a /api/users", async () => {
    useAuthMock.mockReturnValue(mockAuth("USER", "u1"));
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: [makeActivityListItem({ authorId: "u1", assigneeId: "u1" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      ...relationHandlers(),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Llamar para renovación")).toBeInTheDocument());
    const row = screen.getByText("Llamar para renovación").closest("tr") as HTMLElement;
    const votCells = within(row).getAllByText("Vos");
    expect(votCells).toHaveLength(2);
  });

  it("USER: un id ajeno no resoluble se muestra como '—', nunca el UUID crudo", async () => {
    useAuthMock.mockReturnValue(mockAuth("USER", "u1"));
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: [makeActivityListItem({ authorId: "u-ajeno", assigneeId: null })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      ...relationHandlers(),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Llamar para renovación")).toBeInTheDocument());
    const row = screen.getByText("Llamar para renovación").closest("tr") as HTMLElement;
    // La celda Autor (6.ª columna); "Confirmación" también muestra "—" (§29).
    expect(row.querySelectorAll("td")[5]).toHaveTextContent("—");
    expect(within(row).queryByText("u-ajeno")).not.toBeInTheDocument();
  });

  it("la celda Autor de una tarea del agente o del sistema no es quien la firma", async () => {
    useAuthMock.mockReturnValue(mockAuth("USER", "u1"));
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: [
            makeActivityListItem({
              id: "a1",
              subject: "Derivada por el agente",
              authorId: "u1",
              origin: "AGENTE",
              agentId: "ag1",
              agent: { id: "ag1", name: "Asistente Centro" },
            }),
            makeActivityListItem({
              id: "a2",
              subject: "Recordatorio automático",
              authorId: "u1",
              origin: "SISTEMA",
            }),
          ],
          pagination: { page: 1, pageSize: 20, total: 2, totalPages: 1 },
        }),
      ),
      ...relationHandlers(),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Derivada por el agente")).toBeInTheDocument());
    const autor = (asunto: string) =>
      (screen.getByText(asunto).closest("tr") as HTMLElement).querySelectorAll("td")[5];
    expect(autor("Derivada por el agente")).toHaveTextContent("Asistente Centro");
    expect(autor("Recordatorio automático")).toHaveTextContent("Automática");
  });

  it("acciones de escritura (Nueva/Editar/Eliminar) visibles solo para ADMIN", async () => {
    useAuthMock.mockReturnValue(mockAuth("USER"));
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: [makeActivityListItem()],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      ...relationHandlers(),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Llamar para renovación")).toBeInTheDocument());
    expect(screen.queryByText("Nueva actividad")).not.toBeInTheDocument();
    expect(screen.queryByText("Editar")).not.toBeInTheDocument();
    expect(screen.queryByText("Eliminar")).not.toBeInTheDocument();
  });

  it("ADMIN ve Nueva/Editar/Eliminar", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: [makeActivityListItem()],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      ...relationHandlers(),
      usersHandler(),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Llamar para renovación")).toBeInTheDocument());
    expect(screen.getByText("Nueva actividad")).toBeInTheDocument();
    // Editar/Eliminar viven en el menú de 3 puntos de la fila (§8).
    await openActionsMenu(userEvent.setup());
    expect(screen.getByText("Editar")).toBeInTheDocument();
    expect(screen.getByText("Eliminar")).toBeInTheDocument();
  });

  it("delete: confirma, ejecuta la mutation y muestra error si falla", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: [makeActivityListItem({ id: "act-del" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      http.delete(`${activitiesUrl}/act-del`, () =>
        HttpResponse.json({ error: { message: "no se pudo eliminar" } }, { status: 500 }),
      ),
      ...relationHandlers(),
      usersHandler(),
    );
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(screen.getByText("Llamar para renovación")).toBeInTheDocument());
    await openActionsMenu(user);
    await user.click(screen.getByText("Eliminar"));

    expect(confirmSpy).toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByText(/No pudimos eliminar la actividad/)).toBeInTheDocument(),
    );
    confirmSpy.mockRestore();
  });

  it("'Vencida' aparece solo con dueDate en el pasado y sin completedAt", async () => {
    // Hecho derivado de dos campos reales (dueDate pasado + completedAt
    // null), no un estado del modelo: se muestra como badge al lado de la
    // fecha de vencimiento, y nada más.
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: [
            makeActivityListItem({
              id: "act-vencida",
              subject: "Vencida sin completar",
              dueDate: "2020-01-01T10:00:00.000Z",
              completedAt: null,
            }),
            makeActivityListItem({
              id: "act-futura",
              subject: "Todavía no vence",
              dueDate: "2999-01-01T10:00:00.000Z",
              completedAt: null,
            }),
            makeActivityListItem({
              id: "act-hecha",
              subject: "Vencida pero completada",
              dueDate: "2020-01-01T10:00:00.000Z",
              completedAt: "2020-01-02T10:00:00.000Z",
            }),
            makeActivityListItem({
              id: "act-sin-fecha",
              subject: "Sin vencimiento",
              dueDate: null,
              completedAt: null,
            }),
          ],
          pagination: { page: 1, pageSize: 20, total: 4, totalPages: 1 },
        }),
      ),
      ...relationHandlers(),
      usersHandler(),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Vencida sin completar")).toBeInTheDocument());
    // Un único badge en toda la tabla, y está en la fila vencida sin completar.
    expect(screen.getAllByText("Vencida")).toHaveLength(1);
    const overdueRow = screen.getByText("Vencida sin completar").closest("tr") as HTMLElement;
    expect(within(overdueRow).getByText("Vencida")).toBeInTheDocument();
    for (const subject of ["Todavía no vence", "Vencida pero completada", "Sin vencimiento"]) {
      const row = screen.getByText(subject).closest("tr") as HTMLElement;
      expect(within(row).queryByText("Vencida")).not.toBeInTheDocument();
    }
  });

  it("tipo se muestra con label humano, no el valor crudo del enum", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: [makeActivityListItem({ type: "MEETING" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      ...relationHandlers(),
      usersHandler(),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Reunión")).toBeInTheDocument());
  });

  // -------------------------------------------------------------------------
  // "Ver detalle" (docs/frontend-cambios-pendientes.md §28): pop up de solo
  // lectura con los mismos campos que el formulario, desde la fila ya cargada.
  // -------------------------------------------------------------------------

  it("§28 Ver detalle abre el pop up con los campos del formulario y las relaciones resueltas; cierra con × y con Escape", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    const dueDate = "2026-02-01T12:00:00.000Z";
    server.use(
      ...relationHandlers(),
      usersHandler(),
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: [
            makeActivityListItem({
              type: "CALL",
              body: "Confirmar la renovación",
              assigneeId: "u2",
              contactId: "ct1",
              dueDate,
            }),
          ],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
    );
    const user = userEvent.setup();
    renderPage();

    await waitFor(() => expect(screen.getByText("Llamar para renovación")).toBeInTheDocument());
    await openActionsMenu(user);
    expect(screen.getAllByRole("menuitem")[0]).toHaveTextContent("Ver detalle");
    await user.click(screen.getByRole("menuitem", { name: "Ver detalle" }));

    const dialog = await screen.findByRole("dialog", { name: "Detalle de la actividad" });
    expect(within(dialog).getByText("Llamada")).toHaveClass("ds-badge");
    expect(dialog).toHaveTextContent("Confirmar la renovación");
    expect(dialog).toHaveTextContent("Acme Corp");
    expect(dialog).toHaveTextContent("Ana Pérez");
    // Autor = quien está logueado ("Vos"); asignado resuelto por nombre.
    expect(dialog).toHaveTextContent("Vos");
    expect(dialog).toHaveTextContent("Beto Gómez");
    expect(dialog).toHaveTextContent(new Date(dueDate).toLocaleString());
    expect(dialog.querySelectorAll("input, select, textarea")).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Cerrar diálogo" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await openActionsMenu(user);
    await user.click(screen.getByRole("menuitem", { name: "Ver detalle" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  // -------------------------------------------------------------------------
  // Confirmación del ADMIN (docs/frontend-cambios-pendientes.md §29): columna
  // "Confirmación", acciones Confirmar/Rechazar solo mientras espera, filtro
  // y campos nuevos del detalle.
  // -------------------------------------------------------------------------

  const COMPLETED_AT = "2026-09-10T12:00:00.000Z";
  const CONFIRMED_AT = "2026-09-11T09:30:00.000Z";

  function threeStates() {
    return [
      makeActivityListItem({ id: "act-pendiente", subject: "Sin completar" }),
      makeActivityListItem({
        id: "act-espera",
        subject: "Espera confirmación",
        completedAt: COMPLETED_AT,
      }),
      makeActivityListItem({
        id: "act-ok",
        subject: "Ya confirmada",
        completedAt: COMPLETED_AT,
        confirmedAt: CONFIRMED_AT,
        confirmedById: "u2",
      }),
    ];
  }

  function rowOf(subject: string): HTMLElement {
    return screen.getByText(subject).closest("tr") as HTMLElement;
  }

  it("§29 columna 'Confirmación': '—' neutral sin completar, 'Pendiente de confirmar' info, 'Confirmada' success", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: threeStates(),
          pagination: { page: 1, pageSize: 20, total: 3, totalPages: 1 },
        }),
      ),
      ...relationHandlers(),
      usersHandler(),
    );

    renderPage();
    await waitFor(() => expect(screen.getByText("Ya confirmada")).toBeInTheDocument());

    expect(screen.getByRole("columnheader", { name: "Confirmación" })).toBeInTheDocument();
    const pendiente = rowOf("Sin completar").querySelectorAll("td")[9] as HTMLElement;
    expect(within(pendiente).getByText("—")).toHaveClass("ds-badge", "ds-badge--neutral");
    expect(within(rowOf("Espera confirmación")).getByText("Pendiente de confirmar")).toHaveClass(
      "ds-badge",
      "ds-badge--info",
    );
    expect(within(rowOf("Ya confirmada")).getByText("Confirmada")).toHaveClass(
      "ds-badge",
      "ds-badge--success",
    );
  });

  it("§29 'Confirmar' y 'Rechazar' están SOLO en la fila que espera confirmación, entre 'Ver detalle' y 'Editar', y mandan PATCH { confirmed }", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    const patches: { id: string; body: unknown }[] = [];
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: threeStates(),
          pagination: { page: 1, pageSize: 20, total: 3, totalPages: 1 },
        }),
      ),
      http.patch(`${activitiesUrl}/:id`, async ({ params, request }) => {
        const body = await request.json();
        patches.push({ id: params.id as string, body });
        return HttpResponse.json(makeActivityListItem({ id: params.id as string }));
      }),
      ...relationHandlers(),
      usersHandler(),
    );
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(screen.getByText("Ya confirmada")).toBeInTheDocument());

    await openActionsMenu(user, rowOf("Espera confirmación"));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Ver detalle",
      "Confirmar",
      "Rechazar",
      "Editar",
      "Eliminar",
    ]);
    await user.click(screen.getByRole("menuitem", { name: "Confirmar" }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ id: "act-espera", body: { confirmed: true } });

    await openActionsMenu(user, rowOf("Espera confirmación"));
    await user.click(screen.getByRole("menuitem", { name: "Rechazar" }));
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]).toEqual({ id: "act-espera", body: { confirmed: false } });

    // Ni en la que no está completada ni en la ya confirmada.
    for (const subject of ["Sin completar", "Ya confirmada"]) {
      await openActionsMenu(user, rowOf(subject));
      expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
        "Ver detalle",
        "Editar",
        "Eliminar",
      ]);
      await user.keyboard("{Escape}");
    }
  });

  it("§29 si Confirmar falla se muestra el error con la acción que falló", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: [threeStates()[1]],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      http.patch(`${activitiesUrl}/:id`, () =>
        HttpResponse.json(
          { error: { message: "La actividad ya está confirmada" } },
          { status: 400 },
        ),
      ),
      ...relationHandlers(),
      usersHandler(),
    );
    const user = userEvent.setup();

    renderPage();
    await openActionsMenu(user);
    await user.click(screen.getByRole("menuitem", { name: "Confirmar" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "No pudimos confirmar la actividad: La actividad ya está confirmada",
      ),
    );
  });

  it("§29 filtro 'Confirmación': 'Pendiente de confirmar' pide completed=true&confirmed=false, 'Confirmada' completed=true&confirmed=true, 'Todas' ninguno", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    const captured: URL[] = [];
    server.use(
      http.get(activitiesUrl, ({ request }) => {
        captured.push(new URL(request.url));
        return HttpResponse.json({
          data: [makeActivityListItem()],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        });
      }),
      ...relationHandlers(),
      usersHandler(),
    );
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(screen.getByText("Llamar para renovación")).toBeInTheDocument());
    const initial = captured[0];
    expect(initial?.searchParams.has("completed")).toBe(false);
    expect(initial?.searchParams.has("confirmed")).toBe(false);

    const select = screen.getByLabelText("Confirmación");
    await chooseSelectOption(user, select, "Pendiente de confirmar");
    await waitFor(() =>
      expect(
        captured.some(
          (u) =>
            u.searchParams.get("completed") === "true" &&
            u.searchParams.get("confirmed") === "false",
        ),
      ).toBe(true),
    );

    await chooseSelectOption(user, select, "Confirmada");
    await waitFor(() =>
      expect(
        captured.some(
          (u) =>
            u.searchParams.get("completed") === "true" &&
            u.searchParams.get("confirmed") === "true",
        ),
      ).toBe(true),
    );

    const before = captured.length;
    await chooseSelectOption(user, select, "Todas");
    await waitFor(() => expect(captured.length).toBeGreaterThan(before));
    const last = captured.at(-1);
    expect(last?.searchParams.has("completed")).toBe(false);
    expect(last?.searchParams.has("confirmed")).toBe(false);
  });

  it("§29 'Ver detalle' muestra Confirmación y, solo si está confirmada, 'Confirmada por' (nombre, no UUID) y 'Fecha de confirmación'", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(
      http.get(activitiesUrl, () =>
        HttpResponse.json({
          data: threeStates(),
          pagination: { page: 1, pageSize: 20, total: 3, totalPages: 1 },
        }),
      ),
      ...relationHandlers(),
      usersHandler(),
    );
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(screen.getByText("Ya confirmada")).toBeInTheDocument());

    await openActionsMenu(user, rowOf("Ya confirmada"));
    await user.click(screen.getByRole("menuitem", { name: "Ver detalle" }));
    let dialog = await screen.findByRole("dialog", { name: "Detalle de la actividad" });
    expect(within(dialog).getByText("Confirmada")).toHaveClass("ds-badge--success");
    expect(within(dialog).getByText("Confirmada por")).toBeInTheDocument();
    expect(dialog).toHaveTextContent("Beto Gómez");
    expect(dialog).not.toHaveTextContent("u2");
    expect(within(dialog).getByText("Fecha de confirmación")).toBeInTheDocument();
    expect(dialog).toHaveTextContent(new Date(CONFIRMED_AT).toLocaleString());
    await user.keyboard("{Escape}");

    await openActionsMenu(user, rowOf("Espera confirmación"));
    await user.click(screen.getByRole("menuitem", { name: "Ver detalle" }));
    dialog = await screen.findByRole("dialog", { name: "Detalle de la actividad" });
    expect(within(dialog).getByText("Pendiente de confirmar")).toHaveClass("ds-badge--info");
    expect(within(dialog).queryByText("Confirmada por")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("Fecha de confirmación")).not.toBeInTheDocument();
  });
});

// docs/rubros.md §2.1 (D3): una clínica no tiene empresas ni oportunidades.
describe("ActivityListPage por rubro", () => {
  const unaTarea: ActivityListResponse = {
    data: [makeActivityListItem({ companyId: null, contactId: "ct1" })],
    pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
  };

  it("una clínica no ve Empresa ni Oportunidad (filtro, columnas ni detalle)", async () => {
    const base = mockAuth("ADMIN");
    useAuthMock.mockReturnValue({ ...base, me: { ...base.me!, ...clinicaDeMe("COMPLETA") } });
    server.use(
      http.get(activitiesUrl, () => HttpResponse.json(unaTarea)),
      ...relationHandlers(),
      usersHandler(),
    );
    const user = userEvent.setup();
    renderPage();

    await screen.findByText("Llamar para renovación");
    const encabezados = screen.getAllByRole("columnheader").map((th) => th.textContent);
    expect(encabezados).not.toContain("Empresa");
    expect(encabezados).not.toContain("Oportunidad");
    expect(screen.queryByLabelText("Empresa")).not.toBeInTheDocument();

    await openActionsMenu(user);
    await user.click(screen.getByRole("menuitem", { name: "Ver detalle" }));
    const detalle = await screen.findByRole("dialog", { name: "Detalle de la tarea" });
    expect(within(detalle).queryByText("Empresa")).not.toBeInTheDocument();
    expect(within(detalle).queryByText("Oportunidad")).not.toBeInTheDocument();
  });

  it("una clínica: 'Tareas', la urgente con su marca y, arriba, Urgentes sin completar", async () => {
    const base = mockAuth("ADMIN");
    useAuthMock.mockReturnValue({ ...base, me: { ...base.me!, ...clinicaDeMe("COMPLETA") } });
    const pedidos: URL[] = [];
    const urgente = makeActivityListItem({
      id: "t-urg",
      subject: "Conversación derivada por el agente Asistente: Ana",
      priority: "URGENTE",
      companyId: null,
      contactId: "ct1",
    });
    const comun = makeActivityListItem({ id: "t-comun", subject: "Llamar", companyId: null });
    server.use(
      http.get(activitiesUrl, ({ request }) => {
        const url = new URL(request.url);
        pedidos.push(url);
        const data = url.searchParams.get("priority") === "URGENTE" ? [urgente] : [comun, urgente];
        return HttpResponse.json({
          data,
          pagination: { page: 1, pageSize: 20, total: data.length, totalPages: 1 },
        });
      }),
      ...relationHandlers(),
      usersHandler(),
    );
    renderPage();

    expect(screen.getByRole("heading", { level: 1, name: "Tareas" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Nueva tarea/ })).toBeInTheDocument();

    const bloque = await screen.findByRole("region", { name: "Urgentes sin completar" });
    expect(within(bloque).getByText("Urgente")).toBeInTheDocument();
    expect(
      within(bloque).getByRole("link", {
        name: "Conversación derivada por el agente Asistente: Ana",
      }),
    ).toHaveAttribute("href", "/activities/t-urg/edit");
    const pedidoDeUrgentes = pedidos.find((u) => u.searchParams.get("priority") === "URGENTE")!;
    expect(pedidoDeUrgentes.searchParams.get("completed")).toBe("false");

    // En la tabla, la urgente lleva la marca y la común no.
    const filaUrgente = (await screen.findAllByText(urgente.subject))
      .map((el) => el.closest("tr"))
      .find((tr): tr is HTMLTableRowElement => tr !== null)!;
    expect(within(filaUrgente).getByText("Urgente")).toHaveClass("ds-badge--danger");
    const filaComun = screen.getByText("Llamar").closest("tr")!;
    expect(within(filaComun).queryByText("Urgente")).not.toBeInTheDocument();
  });

  it("automotora sin cambios: 'Actividades' y sin el pedido de urgentes", async () => {
    const base = mockAuth("ADMIN");
    useAuthMock.mockReturnValue({ ...base, me: { ...base.me!, ...automotoraDeMe("COMPLETA") } });
    const pedidos: URL[] = [];
    server.use(
      http.get(activitiesUrl, ({ request }) => {
        pedidos.push(new URL(request.url));
        return HttpResponse.json(unaTarea);
      }),
      ...relationHandlers(),
      usersHandler(),
    );
    renderPage();

    await screen.findByText("Llamar para renovación");
    expect(screen.getByRole("heading", { level: 1, name: "Actividades" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Nueva actividad/ })).toBeInTheDocument();
    expect(
      screen.queryByRole("region", { name: "Urgentes sin completar" }),
    ).not.toBeInTheDocument();
    expect(pedidos.some((u) => u.searchParams.has("priority"))).toBe(false);
  });

  it("automotora sin cambios: las dos ediciones siguen con Empresa y Oportunidad", async () => {
    for (const edition of ["COMPLETA", "ESENCIAL"] as const) {
      const base = mockAuth("ADMIN");
      useAuthMock.mockReturnValue({ ...base, me: { ...base.me!, ...automotoraDeMe(edition) } });
      server.use(
        http.get(activitiesUrl, () => HttpResponse.json(unaTarea)),
        ...relationHandlers(),
        usersHandler(),
      );
      const { unmount } = renderPageConUnmount();

      await screen.findByText("Llamar para renovación");
      const encabezados = screen.getAllByRole("columnheader").map((th) => th.textContent);
      expect(encabezados).toContain("Empresa");
      expect(encabezados).toContain("Oportunidad");
      expect(screen.getByLabelText("Empresa")).toBeInTheDocument();
      unmount();
    }
  });
});

function renderPageConUnmount() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ActivityListPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
