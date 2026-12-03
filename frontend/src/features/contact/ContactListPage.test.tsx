import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { http, HttpResponse } from "msw";
import { server } from "../../test/msw/server";
import { env } from "../../config/env";
import { makeCompany } from "../../test/companyFixtures";
import { makeContact } from "../../test/contactFixtures";
import { edicionDeMe } from "../../test/edicionFixtures";
import { makeUser } from "../../test/userFixtures";
import { cellByHeader } from "../../test/cellByHeader";
import { openActionsMenu } from "../../test/openActionsMenu";
import { automotoraDeMe, clinicaDeMe } from "../../test/rubroFixtures";
import { ContactListPage } from "./ContactListPage";
import type { AuthContextValue } from "../../auth/AuthContext";
import type { ContactListResponse } from "./types";
import { chooseSelectOption, listSelectOptions } from "../../test/chooseSelectOption";

vi.mock("../../auth/getAccessToken", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

const useAuthMock = vi.hoisted(() => vi.fn<() => AuthContextValue>());
vi.mock("../../auth/AuthContext", () => ({ useAuth: useAuthMock }));

function mockAuth(role: "ADMIN" | "USER"): AuthContextValue {
  return {
    status: "authenticated",
    me: {
      id: "u1",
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

const contactsUrl = `${env.apiUrl}/api/contacts`;
const companiesUrl = `${env.apiUrl}/api/companies`;
const usersUrl = `${env.apiUrl}/api/users`;

// Solo para tests con rol ADMIN: useOwnerNames(isAdmin) dispara GET /api/users
// cuando isAdmin es true (ver relationResolution.ts). Los tests con rol USER
// deliberadamente NO incluyen este handler — que la request no exista es parte
// de lo que prueban. Mismo criterio que OpportunityListPage.test.tsx.
function usersHandler() {
  return http.get(usersUrl, () =>
    HttpResponse.json({
      data: [makeUser({ id: "u1", fullName: "Ana Pérez" })],
      pagination: { page: 1, pageSize: 100, total: 1, totalPages: 1 },
    }),
  );
}

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ContactListPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

// Las celdas se ubican por cabecera (test/cellByHeader.ts), no por índice: el
// orden de columnas cambió al migrar al design system (Nombre | Empresa |
// Email | Teléfono | Etapa | Origen | Asignado | Acciones) y puede volver a
// cambiar sin que estas aserciones se rompan.
describe("ContactListPage", () => {
  it("loading, éxito, error y empty state", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    const listResponse: ContactListResponse = {
      data: [makeContact({ firstName: "Juana", lastName: "Pérez" })],
      pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
    };
    server.use(
      usersHandler(),
      http.get(contactsUrl, () => HttpResponse.json(listResponse)),
    );

    renderPage();

    expect(screen.getByText("Cargando…")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("Juana Pérez")).toBeInTheDocument());
  });

  it("error de listado se muestra como estado de error real", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(
      usersHandler(),
      http.get(contactsUrl, () =>
        HttpResponse.json({ error: { message: "boom" } }, { status: 500 }),
      ),
    );

    renderPage();

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("boom"));
  });

  it("empty state cuando data está vacía", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(
      usersHandler(),
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [],
          pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
        }),
      ),
    );

    renderPage();

    await waitFor(() =>
      expect(screen.getByText("No hay contactos para mostrar")).toBeInTheDocument(),
    );
  });

  it("la etapa se muestra traducida (columna y filtro) y el valor interno del enum viaja intacto a la API", async () => {
    // Ítem 9 de docs/frontend-cambios-pendientes.md: la UI muestra el rótulo
    // en español (labels.ts), pero el value de cada <option> y lo que se manda
    // como lifecycleStage siguen siendo los valores crudos del enum.
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    const captured: URL[] = [];
    const listResponse: ContactListResponse = {
      data: [makeContact({ lifecycleStage: "CHURNED" })],
      pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
    };
    server.use(
      usersHandler(),
      http.get(contactsUrl, ({ request }) => {
        captured.push(new URL(request.url));
        return HttpResponse.json(listResponse);
      }),
    );
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(screen.getByText("Juana Pérez")).toBeInTheDocument());

    const row = screen.getByText("Juana Pérez").closest("tr");
    expect(cellByHeader(row, "Etapa")).toHaveTextContent("Perdido");
    expect(cellByHeader(row, "Etapa")).not.toHaveTextContent("CHURNED");

    // El valor interno del enum ya no es observable en la fila (§46): que
    // viaja intacto lo verifica el assert de la query, justo abajo.
    expect(await listSelectOptions(user, screen.getByLabelText("Etapa"))).toEqual([
      "Todas",
      "Nuevo",
      "Calificado (Marketing)",
      "Calificado (Ventas)",
      "Cliente",
      "Perdido",
    ]);

    // getByRole y no getByLabelText: listSelectOptions dejó el panel abierto y
    // el listbox comparte el rótulo con el input (aria-labelledby), así que
    // getByLabelText encontraría los dos.
    await chooseSelectOption(
      user,
      screen.getByRole("combobox", { name: "Etapa" }),
      "Calificado (Ventas)",
    );
    await waitFor(() => expect(captured.at(-1)?.searchParams.get("lifecycleStage")).toBe("SQL"));
  });

  it("search/lifecycleStage/orden/paginación producen la query esperada", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    const captured: URL[] = [];
    const listResponse: ContactListResponse = {
      data: [makeContact()],
      pagination: { page: 1, pageSize: 20, total: 100, totalPages: 5 },
    };
    server.use(
      usersHandler(),
      http.get(contactsUrl, ({ request }) => {
        captured.push(new URL(request.url));
        return HttpResponse.json(listResponse);
      }),
    );
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(captured.length).toBeGreaterThan(0));

    await user.type(screen.getByPlaceholderText("Buscar por nombre, email o teléfono"), "juana");
    await waitFor(() => expect(captured.at(-1)?.searchParams.get("search")).toBe("juana"));

    await chooseSelectOption(user, screen.getByLabelText("Etapa"), "Calificado (Marketing)");
    await waitFor(() => expect(captured.at(-1)?.searchParams.get("lifecycleStage")).toBe("MQL"));

    await chooseSelectOption(user, screen.getByLabelText("Ordenar por"), "Nombre");
    await waitFor(() => expect(captured.at(-1)?.searchParams.get("sortBy")).toBe("firstName"));

    await user.click(screen.getByText("Siguiente"));
    await waitFor(() => expect(captured.at(-1)?.searchParams.get("page")).toBe("2"));
  });

  it("el filtro companyId (vía CompanySelect) produce la query esperada y puede limpiarse", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    const capturedContacts: URL[] = [];
    server.use(
      usersHandler(),
      http.get(contactsUrl, ({ request }) => {
        capturedContacts.push(new URL(request.url));
        return HttpResponse.json({
          data: [],
          pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
        });
      }),
      http.get(companiesUrl, () =>
        HttpResponse.json({
          data: [makeCompany({ id: "co-1", name: "Acme Corp" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
    );
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(capturedContacts.length).toBeGreaterThan(0));

    await user.type(screen.getByPlaceholderText("Buscar por nombre…"), "acme");
    await waitFor(() => expect(screen.getByText("Acme Corp")).toBeInTheDocument());
    await user.click(screen.getByText("Acme Corp"));

    await waitFor(() =>
      expect(capturedContacts.at(-1)?.searchParams.get("companyId")).toBe("co-1"),
    );

    // La empresa elegida queda en la píldora, en una sola línea, con su ✕.
    expect(screen.getByRole("group", { name: "Empresa" })).toHaveTextContent("Acme Corp");
    await user.click(screen.getByRole("button", { name: "Quitar filtro de empresa" }));
    await waitFor(() => expect(capturedContacts.at(-1)?.searchParams.get("companyId")).toBeNull());
  });

  // D2 (OPUS-I-03, docs-privados, local): un USER crea, y edita lo que tiene
  // asignado. Eliminar sigue siendo de ADMIN.
  it("USER ve Nuevo contacto; en el de otro solo Ver detalle, y nunca Eliminar", async () => {
    useAuthMock.mockReturnValue(mockAuth("USER"));
    server.use(
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [makeContact({ ownerId: "otro-vendedor" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Juana Pérez")).toBeInTheDocument());
    expect(screen.getByText("Nuevo contacto")).toBeInTheDocument();
    await openActionsMenu(userEvent.setup());
    expect(screen.getByText("Ver detalle")).toBeInTheDocument();
    expect(screen.queryByText("Editar")).not.toBeInTheDocument();
    expect(screen.queryByText("Eliminar")).not.toBeInTheDocument();
  });

  it("el nombre abre la ficha del contacto, también para un USER que no lo tiene asignado (la ve en solo lectura)", async () => {
    useAuthMock.mockReturnValue(mockAuth("USER"));
    server.use(
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [
            makeContact({ id: "c-ajeno", ownerId: "otro-vendedor" }),
            makeContact({ id: "c-propio", firstName: "Luis", lastName: "Gómez", ownerId: "u1" }),
          ],
          pagination: { page: 1, pageSize: 20, total: 2, totalPages: 1 },
        }),
      ),
    );

    renderPage();

    // Un link de verdad (se tabula, se abre en otra pestaña), no un click en la fila.
    expect(await screen.findByRole("link", { name: "Juana Pérez" })).toHaveAttribute(
      "href",
      "/contacts/c-ajeno/edit",
    );
    expect(screen.getByRole("link", { name: "Luis Gómez" })).toHaveAttribute(
      "href",
      "/contacts/c-propio/edit",
    );
  });

  it("USER ve Editar en el contacto que tiene asignado, pero no Eliminar", async () => {
    useAuthMock.mockReturnValue(mockAuth("USER"));
    server.use(
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [makeContact({ id: "c-propio", ownerId: "u1" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Juana Pérez")).toBeInTheDocument());
    await openActionsMenu(userEvent.setup());
    expect(screen.getByRole("menuitem", { name: "Editar" })).toHaveAttribute(
      "href",
      "/contacts/c-propio/edit",
    );
    expect(screen.queryByText("Eliminar")).not.toBeInTheDocument();
  });

  it("ADMIN sí ve Nuevo contacto / Editar / Eliminar", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(
      usersHandler(),
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [makeContact()],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Juana Pérez")).toBeInTheDocument());
    expect(screen.getByText("Nuevo contacto")).toBeInTheDocument();
    // Editar/Eliminar viven en el menú de 3 puntos de la fila (§8).
    await openActionsMenu(userEvent.setup());
    expect(screen.getByText("Editar")).toBeInTheDocument();
    expect(screen.getByText("Eliminar")).toBeInTheDocument();
  });

  it("cancelar window.confirm no envía DELETE", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    let deleteCalled = false;
    server.use(
      usersHandler(),
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [makeContact()],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      http.delete(`${contactsUrl}/:id`, () => {
        deleteCalled = true;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    vi.spyOn(window, "confirm").mockReturnValue(false);
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(screen.getByText("Juana Pérez")).toBeInTheDocument());
    await openActionsMenu(user);
    await user.click(screen.getByText("Eliminar"));

    expect(window.confirm).toHaveBeenCalled();
    expect(deleteCalled).toBe(false);
  });

  it("confirmar window.confirm envía DELETE al id correcto", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    let deletedId: string | undefined;
    server.use(
      usersHandler(),
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [makeContact({ id: "ct-target" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      http.delete(`${contactsUrl}/:id`, ({ params }) => {
        deletedId = params.id as string;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(screen.getByText("Juana Pérez")).toBeInTheDocument());
    await openActionsMenu(user);
    await user.click(screen.getByText("Eliminar"));

    await waitFor(() => expect(deletedId).toBe("ct-target"));
    expect(screen.queryByText(/no pudimos eliminar/i)).not.toBeInTheDocument();
  });

  it("DELETE fallido muestra un error visible y accesible", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(
      usersHandler(),
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [makeContact()],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      http.delete(`${contactsUrl}/:id`, () =>
        HttpResponse.json({ error: { message: "no se pudo eliminar" } }, { status: 500 }),
      ),
    );
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(screen.getByText("Juana Pérez")).toBeInTheDocument());
    await openActionsMenu(user);
    await user.click(screen.getByText("Eliminar"));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("no se pudo eliminar"));
  });

  it("resuelve el nombre de una Company que NO está en la primera página de Companies (bug corregido)", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    let companiesListCalled = false;
    server.use(
      usersHandler(),
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [makeContact({ companyId: "co-99" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      // La lista de Companies (paginada, primeras N) NUNCA incluye co-99 —
      // simula una organización con más Companies de las que trae una página.
      http.get(companiesUrl, () => {
        companiesListCalled = true;
        return HttpResponse.json({
          data: [makeCompany({ id: "co-1", name: "Otra SA" })],
          pagination: { page: 1, pageSize: 20, total: 200, totalPages: 10 },
        });
      }),
      // Resolución puntual: SÍ conoce a co-99.
      http.get(`${companiesUrl}/:id`, ({ params }) => {
        if (params.id === "co-99") {
          return HttpResponse.json(makeCompany({ id: "co-99", name: "Acme Fuera de Página" }));
        }
        return HttpResponse.json({ error: { message: "no encontrada" } }, { status: 404 });
      }),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Acme Fuera de Página")).toBeInTheDocument());
    // La corrección depende de la resolución puntual, no de la lista paginada.
    expect(companiesListCalled).toBe(false);
  });

  it("IDs de Company duplicados entre Contacts no generan resolución duplicada", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    let detailRequestCount = 0;
    server.use(
      usersHandler(),
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [
            makeContact({ id: "ct-1", companyId: "co-1" }),
            makeContact({ id: "ct-2", firstName: "Otro", companyId: "co-1" }),
          ],
          pagination: { page: 1, pageSize: 20, total: 2, totalPages: 1 },
        }),
      ),
      http.get(`${companiesUrl}/:id`, () => {
        detailRequestCount += 1;
        return HttpResponse.json(makeCompany({ id: "co-1", name: "Acme Corp" }));
      }),
    );

    renderPage();

    await waitFor(() => expect(screen.getAllByText("Acme Corp")).toHaveLength(2));
    expect(detailRequestCount).toBe(1);
  });

  it("un fallo de resolución puntual de una Company no rompe el resto del listado", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(
      usersHandler(),
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [
            makeContact({ id: "ct-1", firstName: "Con", companyId: "co-rota" }),
            makeContact({ id: "ct-2", firstName: "Sin", companyId: null }),
          ],
          pagination: { page: 1, pageSize: 20, total: 2, totalPages: 1 },
        }),
      ),
      http.get(`${companiesUrl}/:id`, () =>
        HttpResponse.json({ error: { message: "no encontrada" } }, { status: 404 }),
      ),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Con Pérez")).toBeInTheDocument());
    expect(screen.getByText("Sin Pérez")).toBeInTheDocument();
    // Fallback explícito, nunca el UUID crudo ("co-rota").
    expect(screen.queryByText("co-rota")).not.toBeInTheDocument();
    // Se afirma sobre LA CELDA de Empresa, no con un getByText("—") suelto:
    // desde que existe la columna Asignado hay más de un "—" en la fila
    // (estas fixtures traen ownerId null), así que el assert viejo pasó a ser
    // ambiguo. La celda se ubica por su cabecera, no por índice.
    const filaRota = screen.getByText("Con Pérez").closest("tr");
    expect(cellByHeader(filaRota, "Empresa")).toHaveTextContent("—");
  });

  // -------------------------------------------------------------------------
  // Columna Asignado (owner) — el gap de M3 cerrado (ver ContactListPage.tsx).
  // -------------------------------------------------------------------------

  it("ADMIN ve la columna Asignado resuelta a fullName", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(
      usersHandler(),
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [makeContact({ ownerId: "u1" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Asignado")).toBeInTheDocument());
    await waitFor(() => {
      const fila = screen.getByText("Juana Pérez").closest("tr");
      expect(fila).toHaveTextContent("Ana Pérez");
    });
  });

  it("un contacto SIN asignado muestra el guion, no un ownerId crudo ni un nombre ajeno", async () => {
    // Caso que Opportunity no tiene y por eso no esta cubierto alla:
    // Contact.ownerId es nullable. La celda se ubica por su cabecera, no por
    // índice.
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(
      usersHandler(),
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [makeContact({ ownerId: null })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Asignado")).toBeInTheDocument());
    const fila = screen.getByText("Juana Pérez").closest("tr");
    expect(cellByHeader(fila, "Asignado")).toHaveTextContent("—");
    expect(fila).not.toHaveTextContent("Ana Pérez");
  });

  it("USER: no ve la columna Asignado ni el ownerId crudo", async () => {
    useAuthMock.mockReturnValue(mockAuth("USER"));
    server.use(
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [makeContact({ ownerId: "u1" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Juana Pérez")).toBeInTheDocument());
    expect(screen.queryByText("Asignado")).not.toBeInTheDocument();
    expect(screen.queryByText("u1")).not.toBeInTheDocument();
  });

  it("USER: montar la pagina NO dispara ningun request a /api/users", async () => {
    useAuthMock.mockReturnValue(mockAuth("USER"));
    // Contador explicito, no solo ausencia de handler: con
    // onUnhandledRequest:"error" una request no manejada deja la query en
    // error en silencio, sin fallar el test por si sola. Mismo criterio que
    // OpportunityListPage.test.tsx.
    let usersRequestCount = 0;
    server.use(
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [makeContact({ ownerId: "u1" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      http.get(usersUrl, () => {
        usersRequestCount += 1;
        return HttpResponse.json({
          data: [makeUser({ id: "u1" })],
          pagination: { page: 1, pageSize: 100, total: 1, totalPages: 1 },
        });
      }),
    );

    renderPage();

    await waitFor(() => expect(screen.getByText("Juana Pérez")).toBeInTheDocument());
    // Margen para que un fetch indebido, si lo hubiera, alcance a dispararse.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(usersRequestCount).toBe(0);
  });

  // -------------------------------------------------------------------------
  // "Ver detalle" (docs/frontend-cambios-pendientes.md §28): pop up de solo
  // lectura con los mismos campos que el formulario, desde la fila ya cargada.
  // -------------------------------------------------------------------------

  it("§28 Ver detalle abre el pop up con los campos del formulario, empresa/etapa/asignado resueltos; cierra con × y con Escape", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(
      usersHandler(),
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [
            makeContact({
              companyId: "co-1",
              ownerId: "u1",
              jobTitle: "Gerenta",
              lifecycleStage: "SQL",
              source: "Web",
            }),
          ],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      http.get(`${companiesUrl}/:id`, () =>
        HttpResponse.json(makeCompany({ id: "co-1", name: "Acme" })),
      ),
    );
    const user = userEvent.setup();
    renderPage();

    await waitFor(() => expect(screen.getByText("Juana Pérez")).toBeInTheDocument());
    await openActionsMenu(user);
    expect(screen.getAllByRole("menuitem")[0]).toHaveTextContent("Ver detalle");
    await user.click(screen.getByRole("menuitem", { name: "Ver detalle" }));

    const dialog = await screen.findByRole("dialog", { name: "Detalle del contacto" });
    expect(dialog).toHaveTextContent("Gerenta");
    expect(dialog).toHaveTextContent("Web");
    expect(dialog).toHaveTextContent("Acme");
    expect(dialog).toHaveTextContent("Ana Pérez");
    // La etapa va como Badge traducido, igual que en la columna.
    expect(within(dialog).getByText("Calificado (Ventas)")).toHaveClass("ds-badge");
    expect(dialog.querySelectorAll("input, select, textarea")).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Cerrar diálogo" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await openActionsMenu(user);
    await user.click(screen.getByRole("menuitem", { name: "Ver detalle" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

// Ítem 184: las dos pestañas. Clientes pide vista=clientes; la otra pestaña
// va en la URL (?vista=consultas) y monta el listado de consultas.
describe("ContactListPage — pestañas", () => {
  it("Clientes pide vista=clientes y la pestaña de consultas cambia la URL y pide vista=consultas", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    const captured: URL[] = [];
    server.use(
      usersHandler(),
      http.get(contactsUrl, ({ request }) => {
        const url = new URL(request.url);
        captured.push(url);
        return HttpResponse.json(
          url.searchParams.get("vista") === "consultas"
            ? { data: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } }
            : {
                data: [makeContact({ firstName: "Juana", lastName: "Pérez" })],
                pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
              },
        );
      }),
    );
    const user = userEvent.setup();

    renderPage();
    await waitFor(() => expect(screen.getByText("Juana Pérez")).toBeInTheDocument());
    expect(captured[0]?.searchParams.get("vista")).toBe("clientes");
    expect(screen.getByRole("tab", { name: "Clientes" })).toHaveAttribute("aria-selected", "true");

    await user.click(screen.getByRole("tab", { name: "Consultas sin identificar" }));
    expect(await screen.findByText("No hay consultas sin identificar")).toBeInTheDocument();
    expect(captured.at(-1)?.searchParams.get("vista")).toBe("consultas");
    expect(screen.queryByText("Juana Pérez")).toBeNull();
    expect(screen.getByRole("tab", { name: "Consultas sin identificar" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("con ?vista=consultas en la URL abre directamente esa pestaña", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    const captured: URL[] = [];
    server.use(
      usersHandler(),
      http.get(contactsUrl, ({ request }) => {
        captured.push(new URL(request.url));
        return HttpResponse.json({
          data: [],
          pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
        });
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/contacts?vista=consultas"]}>
          <ContactListPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("No hay consultas sin identificar")).toBeInTheDocument();
    expect(captured.every((url) => url.searchParams.get("vista") === "consultas")).toBe(true);
  });
});

// Ediciones (docs/ediciones.md §2.2, paso E1): ESENCIAL no tiene empresas.
describe("ContactListPage — por edición", () => {
  function conEdicion(edition: "COMPLETA" | "ESENCIAL") {
    const base = mockAuth("ADMIN");
    useAuthMock.mockReturnValue({ ...base, me: { ...base.me!, ...edicionDeMe(edition) } });
  }

  function handlers(pedidasDeEmpresas: { n: number }) {
    return [
      usersHandler(),
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [makeContact({ id: "ct-1", firstName: "Juana", companyId: "co-1" })],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        }),
      ),
      http.get(`${companiesUrl}/:id`, () => {
        pedidasDeEmpresas.n += 1;
        return HttpResponse.json(makeCompany({ id: "co-1", name: "Acme SA" }));
      }),
    ];
  }

  it("ESENCIAL: sin filtro ni columna de empresa, y sin pedir empresas", async () => {
    conEdicion("ESENCIAL");
    const pedidas = { n: 0 };
    server.use(...handlers(pedidas));
    renderPage();

    await waitFor(() => expect(screen.getByText(/Juana/)).toBeInTheDocument());
    expect(screen.queryByRole("columnheader", { name: "Empresa" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Empresa")).not.toBeInTheDocument();
    expect(screen.queryByText("Acme SA")).not.toBeInTheDocument();
    expect(pedidas.n).toBe(0);
  });

  it("COMPLETA: filtro y columna de empresa como siempre", async () => {
    conEdicion("COMPLETA");
    const pedidas = { n: 0 };
    server.use(...handlers(pedidas));
    renderPage();

    await waitFor(() => expect(screen.getByText("Acme SA")).toBeInTheDocument());
    expect(screen.getByRole("columnheader", { name: "Empresa" })).toBeInTheDocument();
    expect(screen.getByLabelText("Empresa")).toBeInTheDocument();
    expect(pedidas.n).toBe(1);
  });
});

// UX-01: en una clínica la pantalla habla de pacientes, como el menú.
describe("ContactListPage por rubro", () => {
  it("una clínica dice Pacientes en el título, el botón y el estado vacío", async () => {
    const base = mockAuth("ADMIN");
    useAuthMock.mockReturnValue({ ...base, me: { ...base.me!, ...clinicaDeMe("COMPLETA") } });
    server.use(
      usersHandler(),
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [],
          pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
        }),
      ),
    );

    renderPage();

    expect(screen.getByRole("heading", { level: 1, name: "Pacientes" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Nuevo paciente" })).toBeInTheDocument();
    expect(await screen.findByText("No hay pacientes para mostrar")).toBeInTheDocument();
    expect(screen.queryByText(/contacto/i)).not.toBeInTheDocument();
  });

  it("una automotora sigue diciendo Contactos", async () => {
    const base = mockAuth("ADMIN");
    useAuthMock.mockReturnValue({ ...base, me: { ...base.me!, ...automotoraDeMe("COMPLETA") } });
    server.use(
      usersHandler(),
      http.get(contactsUrl, () =>
        HttpResponse.json({
          data: [],
          pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
        }),
      ),
    );

    renderPage();

    expect(screen.getByRole("heading", { level: 1, name: "Contactos" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Nuevo contacto" })).toBeInTheDocument();
  });
});
