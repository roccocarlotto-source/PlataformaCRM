import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { http, HttpResponse } from "msw";
import { server } from "../../test/msw/server";
import { env } from "../../config/env";
import { ConfirmProvider } from "../../design-system/ConfirmDialog";
import { CrearOrganizacionesDeQa } from "./CrearOrganizacionesDeQa";

vi.mock("../../auth/getAccessToken", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

const tallerUrl = `${env.apiUrl}/api/admin/organizations/taller-qa`;
const clinicaUrl = `${env.apiUrl}/api/admin/organizations/clinica-qa`;

function respuesta(name: string, slug: string, industry: string) {
  return {
    organization: { id: `id-${slug}`, name, slug, edition: "COMPLETA", industry },
    admin: { id: "a", email: `qa.admin.${slug}@example.com`, fullName: "QA", role: "ADMIN" },
  };
}

function renderCard() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <ConfirmProvider>
        <CrearOrganizacionesDeQa />
      </ConfirmProvider>
    </QueryClientProvider>,
  );
}

describe("CrearOrganizacionesDeQa", () => {
  it("pide confirmación y, si se cancela, no crea nada", async () => {
    const pedido = vi.fn();
    server.use(
      http.post(tallerUrl, () => {
        pedido();
        return HttpResponse.json(respuesta("Taller QA", "taller-qa", "AUTOMOTORA"), {
          status: 201,
        });
      }),
    );
    const user = userEvent.setup();
    renderCard();

    await user.click(screen.getByRole("button", { name: "Crear Taller QA" }));
    const dialogo = await screen.findByRole("dialog");
    expect(dialogo).toHaveTextContent("¿Crear «Taller QA»?");
    expect(dialogo).toHaveTextContent("marcada de QA para siempre");
    await user.click(screen.getByRole("button", { name: "Cancelar" }));

    expect(pedido).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("con la confirmación crea la Clínica QA, sin body propio, y avisa", async () => {
    let body: unknown;
    server.use(
      http.post(clinicaUrl, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json(respuesta("Clínica QA", "clinica-qa", "CLINICA"), {
          status: 201,
        });
      }),
    );
    const user = userEvent.setup();
    renderCard();

    await user.click(screen.getByRole("button", { name: "Crear Clínica QA" }));
    await screen.findByRole("dialog");
    await user.click(screen.getByRole("button", { name: "Confirmar" }));

    expect(await screen.findByRole("status")).toHaveTextContent(
      "Se creó «Clínica QA» (clinica-qa), en modo demo y de QA.",
    );
    expect(body).toEqual({});
  });

  it("si ya existe, muestra el motivo del backend", async () => {
    server.use(
      http.post(tallerUrl, () =>
        HttpResponse.json(
          { error: { message: "Ya existe una organización con ese nombre" } },
          { status: 409 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderCard();

    await user.click(screen.getByRole("button", { name: "Crear Taller QA" }));
    await screen.findByRole("dialog");
    await user.click(screen.getByRole("button", { name: "Confirmar" }));

    expect(
      await screen.findByText("Ya existe una organización con ese nombre"),
    ).toBeInTheDocument();
  });
});
