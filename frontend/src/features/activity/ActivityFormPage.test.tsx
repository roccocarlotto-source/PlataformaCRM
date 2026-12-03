import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { http, HttpResponse } from "msw";
import { server } from "../../test/msw/server";
import { env } from "../../config/env";
import { makeActivity } from "../../test/activityFixtures";
import { makeCompany } from "../../test/companyFixtures";
import { makeContact } from "../../test/contactFixtures";
import { makeUser } from "../../test/userFixtures";
import { ActivityFormPage } from "./ActivityFormPage";
import { chooseSelectOption, listSelectOptions } from "../../test/chooseSelectOption";
import type { AuthContextValue } from "../../auth/AuthContext";
import { automotoraDeMe, clinicaDeMe } from "../../test/rubroFixtures";

vi.mock("../../auth/getAccessToken", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

// B-18: el formulario se adapta al rol. Por defecto ADMIN (lo que probaban
// todos los tests de antes); los de USER lo cambian.
const useAuthMock = vi.hoisted(() => vi.fn<() => AuthContextValue>());
vi.mock("../../auth/AuthContext", () => ({ useAuth: useAuthMock }));

function mockAuth(role: "ADMIN" | "USER"): AuthContextValue {
  return {
    status: "authenticated",
    me: {
      id: "me-1",
      email: "yo@example.com",
      fullName: "Vera Vendedora",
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

beforeEach(() => {
  useAuthMock.mockReturnValue(mockAuth("ADMIN"));
});

// Ver datetimeLocal.test.ts: sin @types/node en este paquete, se accede a
// process vía globalThis con un cast puntual en vez de agregar una
// dependencia nueva.
const nodeProcess = (
  globalThis as unknown as { process: { env: Record<string, string | undefined> } }
).process;

const activitiesUrl = `${env.apiUrl}/api/activities`;
const companiesUrl = `${env.apiUrl}/api/companies`;
const contactsUrl = `${env.apiUrl}/api/contacts`;
const usersUrl = `${env.apiUrl}/api/users`;

// UserSelect (assignee) se monta siempre en este form, sin `enabled`
// gating por texto — todo test necesita este handler como mínimo.
function baseHandlers() {
  return [
    http.get(usersUrl, () =>
      HttpResponse.json({
        data: [makeUser({ id: "u2", fullName: "Beto Gómez" })],
        pagination: { page: 1, pageSize: 100, total: 1, totalPages: 1 },
      }),
    ),
  ];
}

function renderForm(initialPath: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route path="/activities/new" element={<ActivityFormPage />} />
          <Route path="/activities/:id/edit" element={<ActivityFormPage />} />
          <Route path="/activities" element={<div>lista de actividades</div>} />
          <Route path="/tasks" element={<div>mis tareas</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function selectCompany(user: ReturnType<typeof userEvent.setup>, name: string, id: string) {
  server.use(
    http.get(companiesUrl, () =>
      HttpResponse.json({
        data: [makeCompany({ id, name })],
        pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
      }),
    ),
  );
  await user.type(screen.getByPlaceholderText("Buscar por nombre…"), name);
  await waitFor(() => expect(screen.getByText(name)).toBeInTheDocument());
  await user.click(screen.getByText(name));
}

async function selectContact(
  user: ReturnType<typeof userEvent.setup>,
  id: string,
  firstName: string,
  lastName: string,
) {
  const fullName = `${firstName} ${lastName}`;
  server.use(
    http.get(contactsUrl, () =>
      HttpResponse.json({
        data: [makeContact({ id, firstName, lastName })],
        pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
      }),
    ),
  );
  await user.type(screen.getByPlaceholderText("Buscar por nombre o email…"), firstName);
  await waitFor(() => expect(screen.getByText(fullName)).toBeInTheDocument());
  await user.click(screen.getByText(fullName));
}

describe("ActivityFormPage — create", () => {
  it("32. Tipo ofrece los 5 ActivityType reales con labels humanos", async () => {
    server.use(...baseHandlers());
    const user = userEvent.setup();
    renderForm("/activities/new");

    // Desde §46 las filas solo están en el DOM con el panel abierto y lo que
    // se lee de ellas es el rótulo: el valor interno del enum ya no es
    // observable acá, lo cubre el payload del POST en los tests de guardado.
    expect(await listSelectOptions(user, await screen.findByLabelText("Tipo"))).toEqual([
      "Llamada",
      "Reunión",
      "Email",
      "Tarea",
      "Nota",
    ]);
  });

  // "Nueva tarea" de "Mis tareas" llega con ?assigneeId=<yo>: el
  // formulario lo toma como valor inicial de "Asignado a" en creación.
  it("create: ?assigneeId preselecciona 'Asignado a' y viaja en el payload", async () => {
    server.use(...baseHandlers());
    let postedBody: Record<string, unknown> | undefined;
    server.use(
      http.post(activitiesUrl, async ({ request }) => {
        postedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeActivity(), { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderForm("/activities/new?assigneeId=u2");

    await waitFor(() => expect(screen.getByLabelText("Asignado a")).toHaveValue("Beto Gómez"));

    await user.type(screen.getByLabelText("Asunto"), "Desde Mis tareas");
    await selectCompany(user, "Acme Corp", "co1");
    await user.click(screen.getByRole("button", { name: /guardar/i }));

    await waitFor(() => expect(screen.getByText("lista de actividades")).toBeInTheDocument());
    expect(postedBody).toMatchObject({ subject: "Desde Mis tareas", assigneeId: "u2" });
  });

  // B-18: un USER crea tareas asignadas solo a sí mismo. No hay selector
  // (ni GET /api/users, que es ADMIN-only): el campo es fijo, y aunque la
  // URL traiga el assigneeId de otro, viaja el propio.
  it("B-18 USER: 'Asignado a' fijo en sí mismo, sin pedir usuarios; el POST lleva su id y vuelve a Mis tareas", async () => {
    useAuthMock.mockReturnValue(mockAuth("USER"));
    let usersRequests = 0;
    let postedBody: Record<string, unknown> | undefined;
    server.use(
      http.get(usersUrl, () => {
        usersRequests += 1;
        return HttpResponse.json({ data: [], pagination: {} });
      }),
      http.post(activitiesUrl, async ({ request }) => {
        postedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeActivity(), { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderForm("/activities/new?assigneeId=u2");

    const assignee = screen.getByLabelText("Asignado a");
    expect(assignee).toHaveValue("Vera Vendedora");
    expect(assignee).toBeDisabled();

    await user.type(screen.getByLabelText("Asunto"), "Tarea del vendedor");
    await selectCompany(user, "Acme Corp", "co1");
    await user.click(screen.getByRole("button", { name: /guardar/i }));

    await waitFor(() => expect(screen.getByText("mis tareas")).toBeInTheDocument());
    expect(postedBody).toMatchObject({ subject: "Tarea del vendedor", assigneeId: "me-1" });
    expect(usersRequests).toBe(0);
  });

  it("B-18 USER: editar una que le asignó otro muestra un aviso en vez del formulario", async () => {
    useAuthMock.mockReturnValue(mockAuth("USER"));
    server.use(
      http.get(`${activitiesUrl}/:id`, () =>
        HttpResponse.json(makeActivity({ id: "a1", authorId: "admin-9", assigneeId: "me-1" })),
      ),
    );
    renderForm("/activities/a1/edit");

    expect(
      await screen.findByText(/Solo podés editar las tareas que creaste vos/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /guardar/i })).not.toBeInTheDocument();
  });

  it("B-18 USER: edita la que creó él y vuelve a Mis tareas", async () => {
    useAuthMock.mockReturnValue(mockAuth("USER"));
    let patchedBody: Record<string, unknown> | undefined;
    server.use(
      http.get(companiesUrl + "/:id", () =>
        HttpResponse.json(makeCompany({ id: "co1", name: "Acme Corp" })),
      ),
      http.get(`${activitiesUrl}/:id`, () =>
        HttpResponse.json(
          makeActivity({
            id: "a1",
            subject: "Mía",
            authorId: "me-1",
            assigneeId: "me-1",
            companyId: "co1",
          }),
        ),
      ),
      http.patch(`${activitiesUrl}/:id`, async ({ request }) => {
        patchedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeActivity({ id: "a1" }));
      }),
    );
    const user = userEvent.setup();
    renderForm("/activities/a1/edit");

    const subject = await screen.findByDisplayValue("Mía");
    await user.clear(subject);
    await user.type(subject, "Mía editada");
    await user.click(screen.getByRole("button", { name: /guardar/i }));

    await waitFor(() => expect(screen.getByText("mis tareas")).toBeInTheDocument());
    expect(patchedBody).toMatchObject({ subject: "Mía editada", assigneeId: "me-1" });
  });

  it("41. create con una relación (Company): payload correcto, navega tras éxito", async () => {
    server.use(...baseHandlers());
    let postedBody: Record<string, unknown> | undefined;
    server.use(
      http.post(activitiesUrl, async ({ request }) => {
        postedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeActivity(), { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderForm("/activities/new");

    await user.type(screen.getByLabelText("Asunto"), "Llamar a cliente");
    await selectCompany(user, "Acme Corp", "co1");
    await user.click(screen.getByRole("button", { name: /guardar/i }));

    await waitFor(() => expect(screen.getByText("lista de actividades")).toBeInTheDocument());
    expect(postedBody).toMatchObject({
      type: "CALL",
      subject: "Llamar a cliente",
      companyId: "co1",
    });
    expect(postedBody).not.toHaveProperty("contactId");
    expect(postedBody).not.toHaveProperty("opportunityId");
  });

  it("42. create con múltiples relaciones (Company + Contact): ambas viajan, sin exclusividad", async () => {
    server.use(...baseHandlers());
    let postedBody: Record<string, unknown> | undefined;
    server.use(
      http.post(activitiesUrl, async ({ request }) => {
        postedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeActivity(), { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderForm("/activities/new");

    await user.type(screen.getByLabelText("Asunto"), "Reunión de seguimiento");
    await selectCompany(user, "Acme Corp", "co1");
    await selectContact(user, "ct1", "Ana", "Pérez");
    await user.click(screen.getByRole("button", { name: /guardar/i }));

    await waitFor(() => expect(screen.getByText("lista de actividades")).toBeInTheDocument());
    expect(postedBody).toMatchObject({ companyId: "co1", contactId: "ct1" });
  });

  it("43. create sin relaciones: submit bloqueado client-side, sin request", async () => {
    server.use(...baseHandlers());
    let postRequested = false;
    server.use(
      http.post(activitiesUrl, () => {
        postRequested = true;
        return HttpResponse.json(makeActivity(), { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderForm("/activities/new");

    await user.type(screen.getByLabelText("Asunto"), "Sin relación");
    await user.click(screen.getByRole("button", { name: /guardar/i }));

    await waitFor(() =>
      expect(
        screen.getByText("Debe indicar Empresa, Contacto, Oportunidad, o una combinación de estos"),
      ).toBeInTheDocument(),
    );
    expect(postRequested).toBe(false);
  });

  it("dejar body/dueDate/completedAt/assigneeId vacíos en creación los omite del payload", async () => {
    server.use(...baseHandlers());
    let postedBody: Record<string, unknown> | undefined;
    server.use(
      http.post(activitiesUrl, async ({ request }) => {
        postedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeActivity(), { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderForm("/activities/new");

    await user.type(screen.getByLabelText("Asunto"), "Nota rápida");
    await selectCompany(user, "Acme Corp", "co1");
    await user.click(screen.getByRole("button", { name: /guardar/i }));

    await waitFor(() => expect(screen.getByText("lista de actividades")).toBeInTheDocument());
    expect(postedBody).not.toHaveProperty("body");
    expect(postedBody).not.toHaveProperty("dueDate");
    expect(postedBody).not.toHaveProperty("completedAt");
    expect(postedBody).not.toHaveProperty("assigneeId");
  });

  it("organizationId y authorId nunca viajan en el payload de create", async () => {
    server.use(...baseHandlers());
    let postedBody: Record<string, unknown> | undefined;
    server.use(
      http.post(activitiesUrl, async ({ request }) => {
        postedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeActivity(), { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderForm("/activities/new");

    await user.type(screen.getByLabelText("Asunto"), "Nueva");
    await selectCompany(user, "Acme Corp", "co1");
    await user.click(screen.getByRole("button", { name: /guardar/i }));

    await waitFor(() => expect(postedBody).toBeDefined());
    expect(postedBody).not.toHaveProperty("organizationId");
    expect(postedBody).not.toHaveProperty("authorId");
  });

  it("datetime-local -> ISO: dueDate se serializa como instante UTC correcto", async () => {
    server.use(...baseHandlers());
    let postedBody: Record<string, unknown> | undefined;
    server.use(
      http.post(activitiesUrl, async ({ request }) => {
        postedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeActivity(), { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderForm("/activities/new");

    await user.type(screen.getByLabelText("Asunto"), "Con vencimiento");
    await selectCompany(user, "Acme Corp", "co1");
    fireEvent.change(screen.getByLabelText("Vencimiento"), {
      target: { value: "2026-03-01T14:30" },
    });
    await user.click(screen.getByRole("button", { name: /guardar/i }));

    await waitFor(() => expect(postedBody).toBeDefined());
    expect(postedBody?.dueDate).toBe(new Date("2026-03-01T14:30").toISOString());
  });

  it("error backend real (400) se muestra tal cual, sin traducir", async () => {
    server.use(...baseHandlers());
    server.use(
      http.post(activitiesUrl, () =>
        HttpResponse.json({ error: { message: "subject es requerido" } }, { status: 400 }),
      ),
    );
    const user = userEvent.setup();
    renderForm("/activities/new");

    // subject vacío se bloquea por `required` del input en un navegador
    // real, pero jsdom no impide el submit programático — se fuerza el
    // envío para ejercitar el manejo de error real del backend.
    await selectCompany(user, "Acme Corp", "co1");
    const form = screen
      .getByRole("button", { name: /guardar/i })
      .closest("form") as HTMLFormElement;
    fireEvent.submit(form);

    await waitFor(() => expect(screen.getByText("subject es requerido")).toBeInTheDocument());
  });
});

describe("ActivityFormPage — edit", () => {
  it("31. hidrata type/subject/body/companyId desde GET /activities/:id", async () => {
    server.use(
      ...baseHandlers(),
      http.get(`${activitiesUrl}/act1`, () =>
        HttpResponse.json(
          makeActivity({
            id: "act1",
            type: "MEETING",
            subject: "Reunión de cierre",
            body: "Notas previas",
            companyId: "co1",
          }),
        ),
      ),
      http.get(`${companiesUrl}/co1`, () =>
        HttpResponse.json(makeCompany({ id: "co1", name: "Acme Corp" })),
      ),
    );
    renderForm("/activities/act1/edit");

    await waitFor(() => expect(screen.getByLabelText("Asunto")).toHaveValue("Reunión de cierre"));
    expect(screen.getByLabelText("Tipo")).toHaveValue("Reunión");
    expect(screen.getByLabelText("Notas")).toHaveValue("Notas previas");
    await waitFor(() => expect(screen.getByText(/Seleccionada:.*Acme Corp/)).toBeInTheDocument());
  });

  it("33. datetime-local hydration: dueDate/completedAt ISO se muestran en hora local, no en UTC crudo", async () => {
    const originalTz = nodeProcess.env.TZ;
    nodeProcess.env.TZ = "America/Argentina/Buenos_Aires";
    try {
      server.use(
        ...baseHandlers(),
        http.get(`${activitiesUrl}/act1`, () =>
          HttpResponse.json(
            makeActivity({
              id: "act1",
              companyId: "co1",
              dueDate: "2026-03-01T15:30:00.000Z",
              completedAt: "2026-03-02T18:00:00.000Z",
            }),
          ),
        ),
        http.get(`${companiesUrl}/co1`, () =>
          HttpResponse.json(makeCompany({ id: "co1", name: "Acme Corp" })),
        ),
      );
      renderForm("/activities/act1/edit");

      // 15:30 UTC - 3h = 12:30 local (Argentina) — nunca "15:30" (slice
      // directo del ISO UTC).
      await waitFor(() =>
        expect(screen.getByLabelText("Vencimiento")).toHaveValue("2026-03-01T12:30"),
      );
      expect(screen.getByLabelText("Completada")).toHaveValue("2026-03-02T15:00");
    } finally {
      nodeProcess.env.TZ = originalTz;
    }
  });

  it("35. timezone no UTC: round-trip completo (hidratar y volver a enviar) conserva el instante", async () => {
    const originalTz = nodeProcess.env.TZ;
    nodeProcess.env.TZ = "America/Argentina/Buenos_Aires";
    try {
      let patchedBody: Record<string, unknown> | undefined;
      server.use(
        ...baseHandlers(),
        http.get(`${activitiesUrl}/act1`, () =>
          HttpResponse.json(
            makeActivity({ id: "act1", companyId: "co1", dueDate: "2026-03-01T15:30:00.000Z" }),
          ),
        ),
        http.get(`${companiesUrl}/co1`, () =>
          HttpResponse.json(makeCompany({ id: "co1", name: "Acme Corp" })),
        ),
        http.patch(`${activitiesUrl}/act1`, async ({ request }) => {
          patchedBody = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json(makeActivity());
        }),
      );
      const user = userEvent.setup();
      renderForm("/activities/act1/edit");

      await waitFor(() =>
        expect(screen.getByLabelText("Vencimiento")).toHaveValue("2026-03-01T12:30"),
      );
      await user.click(screen.getByRole("button", { name: /guardar/i }));

      await waitFor(() => expect(patchedBody).toBeDefined());
      expect(patchedBody?.dueDate).toBe("2026-03-01T15:30:00.000Z");
    } finally {
      nodeProcess.env.TZ = originalTz;
    }
  });

  it("36/37/38/39. limpiar body/dueDate/completedAt/assigneeId envía null explícito", async () => {
    let patchedBody: Record<string, unknown> | undefined;
    server.use(
      ...baseHandlers(),
      http.get(`${activitiesUrl}/act1`, () =>
        HttpResponse.json(
          makeActivity({
            id: "act1",
            companyId: "co1",
            body: "Notas previas",
            dueDate: "2026-03-01T15:30:00.000Z",
            completedAt: "2026-03-02T15:30:00.000Z",
            assigneeId: "u2",
          }),
        ),
      ),
      http.get(`${companiesUrl}/co1`, () =>
        HttpResponse.json(makeCompany({ id: "co1", name: "Acme Corp" })),
      ),
      http.patch(`${activitiesUrl}/act1`, async ({ request }) => {
        patchedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeActivity());
      }),
    );
    const user = userEvent.setup();
    renderForm("/activities/act1/edit");

    await waitFor(() => expect(screen.getByLabelText("Notas")).toHaveValue("Notas previas"));
    await user.clear(screen.getByLabelText("Notas"));
    await user.clear(screen.getByLabelText("Vencimiento"));
    await user.clear(screen.getByLabelText("Completada"));
    await chooseSelectOption(user, screen.getByLabelText("Asignado a"), "Sin asignar");
    await user.click(screen.getByRole("button", { name: /guardar/i }));

    await waitFor(() => expect(patchedBody).toBeDefined());
    expect(patchedBody?.body).toBeNull();
    expect(patchedBody?.dueDate).toBeNull();
    expect(patchedBody?.completedAt).toBeNull();
    expect(patchedBody?.assigneeId).toBeNull();
  });

  it("44. update sin tocar relaciones: companyId/contactId/opportunityId no viajan en el PATCH", async () => {
    let patchedBody: Record<string, unknown> | undefined;
    server.use(
      ...baseHandlers(),
      http.get(`${activitiesUrl}/act1`, () =>
        HttpResponse.json(makeActivity({ id: "act1", companyId: "co1", subject: "Original" })),
      ),
      http.get(`${companiesUrl}/co1`, () =>
        HttpResponse.json(makeCompany({ id: "co1", name: "Acme Corp" })),
      ),
      http.patch(`${activitiesUrl}/act1`, async ({ request }) => {
        patchedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeActivity());
      }),
    );
    const user = userEvent.setup();
    renderForm("/activities/act1/edit");

    await waitFor(() => expect(screen.getByLabelText("Asunto")).toHaveValue("Original"));
    await user.clear(screen.getByLabelText("Asunto"));
    await user.type(screen.getByLabelText("Asunto"), "Editado");
    await user.click(screen.getByRole("button", { name: /guardar/i }));

    await waitFor(() => expect(patchedBody).toBeDefined());
    expect(patchedBody).not.toHaveProperty("companyId");
    expect(patchedBody).not.toHaveProperty("contactId");
    expect(patchedBody).not.toHaveProperty("opportunityId");
    expect(patchedBody?.subject).toBe("Editado");
  });

  it("45. agregar Contact sin tocar Company ya seleccionada: patch = { contactId }, sin companyId", async () => {
    let patchedBody: Record<string, unknown> | undefined;
    server.use(
      ...baseHandlers(),
      http.get(`${activitiesUrl}/act1`, () =>
        HttpResponse.json(makeActivity({ id: "act1", companyId: "co1" })),
      ),
      http.get(`${companiesUrl}/co1`, () =>
        HttpResponse.json(makeCompany({ id: "co1", name: "Acme Corp" })),
      ),
      http.patch(`${activitiesUrl}/act1`, async ({ request }) => {
        patchedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeActivity());
      }),
    );
    const user = userEvent.setup();
    renderForm("/activities/act1/edit");

    await waitFor(() => expect(screen.getByText(/Seleccionada:.*Acme Corp/)).toBeInTheDocument());
    await selectContact(user, "ct1", "Ana", "Pérez");
    await user.click(screen.getByRole("button", { name: /guardar/i }));

    await waitFor(() => expect(patchedBody).toBeDefined());
    expect(patchedBody).toEqual(expect.objectContaining({ contactId: "ct1" }));
    expect(patchedBody).not.toHaveProperty("companyId");
  });

  it("46. limpiar Company manteniendo Contact: patch = { companyId: null } solamente", async () => {
    let patchedBody: Record<string, unknown> | undefined;
    server.use(
      ...baseHandlers(),
      http.get(`${activitiesUrl}/act1`, () =>
        HttpResponse.json(makeActivity({ id: "act1", companyId: "co1", contactId: "ct1" })),
      ),
      http.get(`${companiesUrl}/co1`, () =>
        HttpResponse.json(makeCompany({ id: "co1", name: "Acme Corp" })),
      ),
      http.get(`${contactsUrl}/ct1`, () => HttpResponse.json(makeContact({ id: "ct1" }))),
      http.patch(`${activitiesUrl}/act1`, async ({ request }) => {
        patchedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeActivity());
      }),
    );
    const user = userEvent.setup();
    renderForm("/activities/act1/edit");

    await waitFor(() => expect(screen.getByText("Quitar empresa")).toBeInTheDocument());
    await user.click(screen.getByText("Quitar empresa"));
    await user.click(screen.getByRole("button", { name: /guardar/i }));

    await waitFor(() => expect(patchedBody).toBeDefined());
    expect(patchedBody).not.toHaveProperty("contactId");
    expect(patchedBody?.companyId).toBeNull();
  });

  it("47. limpiar Company y establecer Contact en el mismo PATCH", async () => {
    let patchedBody: Record<string, unknown> | undefined;
    server.use(
      ...baseHandlers(),
      http.get(`${activitiesUrl}/act1`, () =>
        HttpResponse.json(makeActivity({ id: "act1", companyId: "co1" })),
      ),
      http.get(`${companiesUrl}/co1`, () =>
        HttpResponse.json(makeCompany({ id: "co1", name: "Acme Corp" })),
      ),
      http.patch(`${activitiesUrl}/act1`, async ({ request }) => {
        patchedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeActivity());
      }),
    );
    const user = userEvent.setup();
    renderForm("/activities/act1/edit");

    await waitFor(() => expect(screen.getByText("Quitar empresa")).toBeInTheDocument());
    await user.click(screen.getByText("Quitar empresa"));
    await selectContact(user, "ct1", "Ana", "Pérez");
    await user.click(screen.getByRole("button", { name: /guardar/i }));

    await waitFor(() => expect(patchedBody).toBeDefined());
    expect(patchedBody).toEqual(expect.objectContaining({ companyId: null, contactId: "ct1" }));
  });

  it("48. intentar limpiar la última relación restante: submit bloqueado, sin PATCH", async () => {
    let patchRequested = false;
    server.use(
      ...baseHandlers(),
      http.get(`${activitiesUrl}/act1`, () =>
        HttpResponse.json(makeActivity({ id: "act1", companyId: "co1" })),
      ),
      http.get(`${companiesUrl}/co1`, () =>
        HttpResponse.json(makeCompany({ id: "co1", name: "Acme Corp" })),
      ),
      http.patch(`${activitiesUrl}/act1`, () => {
        patchRequested = true;
        return HttpResponse.json(makeActivity());
      }),
    );
    const user = userEvent.setup();
    renderForm("/activities/act1/edit");

    await waitFor(() => expect(screen.getByText("Quitar empresa")).toBeInTheDocument());
    await user.click(screen.getByText("Quitar empresa"));
    await user.click(screen.getByRole("button", { name: /guardar/i }));

    await waitFor(() =>
      expect(
        screen.getByText("Debe indicar Empresa, Contacto, Oportunidad, o una combinación de estos"),
      ).toBeInTheDocument(),
    );
    expect(patchRequested).toBe(false);
  });

  it("49. 400 real de activities_related_entity_check (carrera T-1) se muestra tal cual", async () => {
    server.use(
      ...baseHandlers(),
      http.get(`${activitiesUrl}/act1`, () =>
        HttpResponse.json(makeActivity({ id: "act1", companyId: "co1" })),
      ),
      http.get(`${companiesUrl}/co1`, () =>
        HttpResponse.json(makeCompany({ id: "co1", name: "Acme Corp" })),
      ),
      http.patch(`${activitiesUrl}/act1`, () =>
        HttpResponse.json(
          {
            error: {
              message:
                "La actividad debe estar relacionada a una Company, un Contact, o una Opportunity",
            },
          },
          { status: 400 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderForm("/activities/act1/edit");

    await waitFor(() => expect(screen.getByText(/Seleccionada:.*Acme Corp/)).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: /guardar/i }));

    await waitFor(() =>
      expect(
        screen.getByText(
          "La actividad debe estar relacionada a una Company, un Contact, o una Opportunity",
        ),
      ).toBeInTheDocument(),
    );
  });

  it("60. CompanySelect/ContactSelect reutilizados sin modificación funcionan dentro de ActivityFormPage", async () => {
    server.use(...baseHandlers());
    const user = userEvent.setup();
    renderForm("/activities/new");

    await user.type(screen.getByLabelText("Asunto"), "Integración");
    await selectCompany(user, "Acme Corp", "co1");
    await selectContact(user, "ct1", "Ana", "Pérez");

    expect(screen.getByText(/Seleccionada:.*Acme Corp/)).toBeInTheDocument();
    expect(screen.getByText(/Seleccionado:.*Ana Pérez/)).toBeInTheDocument();
  });

  it("emptyOptionLabel de UserSelect en Activity es 'Sin asignar', no el texto de Opportunity", async () => {
    server.use(...baseHandlers());
    renderForm("/activities/new");

    // Sin valor, la fila vacía es el placeholder del combobox (§44).
    const assignee = await screen.findByRole("combobox", { name: "Asignado a" });
    expect(assignee).toHaveAttribute("placeholder", "Sin asignar");
  });
});

// Ítem 10 de docs/frontend-cambios-pendientes.md.
describe("ActivityFormPage — campos obligatorios", () => {
  it("Asunto lleva la marca de obligatorio y la referencia del asterisco va una sola vez, junto a Guardar", async () => {
    server.use(...baseHandlers());
    renderForm("/activities/new");

    expect(await screen.findByLabelText("Asunto")).toBeRequired();
    expect(screen.getByText("Asunto")).toHaveClass("ds-required");
    expect(screen.getAllByText("Los campos con asterisco (*) son obligatorios.")).toHaveLength(1);
  });
});

// Ítem 184: "Crear tarea de seguimiento" desde Consultas sin identificar
// llega con ?contactId=: la tarea nace como Tarea y colgada de ese contacto.
describe("ActivityFormPage — ?contactId", () => {
  it("create: ?contactId preselecciona el contacto y el tipo Tarea, y viajan en el payload", async () => {
    server.use(
      ...baseHandlers(),
      http.get(`${contactsUrl}/ct9`, () =>
        HttpResponse.json(makeContact({ id: "ct9", firstName: "WhatsApp", lastName: "+598991" })),
      ),
    );
    let postedBody: Record<string, unknown> | undefined;
    server.use(
      http.post(activitiesUrl, async ({ request }) => {
        postedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeActivity(), { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderForm("/activities/new?contactId=ct9");

    expect(await screen.findByLabelText("Tipo")).toHaveValue("Tarea");
    expect(await screen.findByText(/Seleccionado: WhatsApp \+598991/)).toBeInTheDocument();
    expect(screen.getByText("Quitar contacto")).toBeInTheDocument();

    await user.type(screen.getByLabelText("Asunto"), "Llamar por la Hilux");
    await user.click(screen.getByRole("button", { name: /guardar/i }));

    await waitFor(() => expect(screen.getByText("lista de actividades")).toBeInTheDocument());
    expect(postedBody).toMatchObject({
      type: "TASK",
      subject: "Llamar por la Hilux",
      contactId: "ct9",
    });
  });
});

// docs/rubros.md §2.1 (D3): en una clínica la tarea se relaciona solo con el
// paciente.
describe("ActivityFormPage por rubro", () => {
  it("una clínica no ve Empresa ni Oportunidad, y sin paciente pide el paciente", async () => {
    const base = mockAuth("ADMIN");
    useAuthMock.mockReturnValue({ ...base, me: { ...base.me!, ...clinicaDeMe("COMPLETA") } });
    let postRequested = false;
    server.use(
      ...baseHandlers(),
      http.post(activitiesUrl, () => {
        postRequested = true;
        return HttpResponse.json(makeActivity(), { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderForm("/activities/new");

    await user.type(await screen.findByLabelText("Asunto"), "Llamar");
    expect(screen.queryByLabelText("Empresa")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Oportunidad")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/una empresa, un contacto o una oportunidad/),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /guardar/i }));
    expect(await screen.findByText("Debe indicar un paciente")).toBeInTheDocument();
    expect(postRequested).toBe(false);
  });

  it("QA-P-01: una clínica marca la tarea urgente y la prioridad viaja en el POST", async () => {
    const base = mockAuth("ADMIN");
    useAuthMock.mockReturnValue({ ...base, me: { ...base.me!, ...clinicaDeMe("COMPLETA") } });
    let postedBody: Record<string, unknown> | undefined;
    server.use(
      ...baseHandlers(),
      http.get(`${contactsUrl}/ct9`, () =>
        HttpResponse.json(makeContact({ id: "ct9", firstName: "Ana", lastName: "Paciente" })),
      ),
      http.post(activitiesUrl, async ({ request }) => {
        postedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeActivity(), { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderForm("/activities/new?contactId=ct9");

    await user.type(await screen.findByLabelText("Asunto"), "Llamar ya");
    expect(screen.getByRole("heading", { level: 1, name: "Nueva tarea" })).toBeInTheDocument();
    const urgente = screen.getByLabelText("Urgente");
    expect(urgente).not.toBeChecked();
    await user.click(urgente);
    await user.click(screen.getByRole("button", { name: /guardar/i }));

    await waitFor(() =>
      expect(postedBody).toMatchObject({ subject: "Llamar ya", priority: "URGENTE" }),
    );
  });

  it("QA-P-01: una automotora no ve el control Urgente", async () => {
    const base = mockAuth("ADMIN");
    useAuthMock.mockReturnValue({ ...base, me: { ...base.me!, ...automotoraDeMe("COMPLETA") } });
    server.use(...baseHandlers());
    renderForm("/activities/new");
    expect(await screen.findByLabelText("Asunto")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Nueva actividad" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Urgente")).not.toBeInTheDocument();
  });

  it("automotora sin cambios: las dos ediciones siguen con Empresa y Oportunidad", async () => {
    for (const edition of ["COMPLETA", "ESENCIAL"] as const) {
      const base = mockAuth("ADMIN");
      useAuthMock.mockReturnValue({ ...base, me: { ...base.me!, ...automotoraDeMe(edition) } });
      server.use(...baseHandlers());
      const { unmount } = renderForm("/activities/new");

      expect(await screen.findByLabelText("Empresa")).toBeInTheDocument();
      expect(screen.getByLabelText("Oportunidad")).toBeInTheDocument();
      unmount();
    }
  });
});
