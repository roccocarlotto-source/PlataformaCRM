import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { http, HttpResponse } from "msw";
import { server } from "../../test/msw/server";
import { chooseSelectOption } from "../../test/chooseSelectOption";
import { env } from "../../config/env";
import { WabaDeLaClinicaPage } from "./WabaDeLaClinicaPage";
import type { ConexionDeWhatsappDeLaClinica } from "./types";

vi.mock("../../auth/getAccessToken", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

// ---------------------------------------------------------------------------
// La cuenta de WhatsApp (WABA) propia de una clínica
// (docs/whatsapp-alta-clinica.md): elegir la clínica, ver si está conectada,
// conectar como socio (con el id del WABA) o con la app propia de la clínica
// (la forma por defecto), el token de verificación que se ve una sola vez, el
// estado del webhook y del token, el cambio de token, y el error del backend
// tal cual. Valores ficticios.
// ---------------------------------------------------------------------------

const CLINICA = "22222222-2222-4222-8222-222222222222";
const CONEXION_ID = "44444444-4444-4444-8444-444444444444";
const url = `${env.apiUrl}/api/admin/organizations/:organizationId/whatsapp-business`;
const URL_DEL_WEBHOOK = `https://api.example.com/webhooks/whatsapp/c/${CONEXION_ID}`;

function conexion(
  extra: Partial<ConexionDeWhatsappDeLaClinica> = {},
): ConexionDeWhatsappDeLaClinica {
  return {
    id: CONEXION_ID,
    wabaId: "111111111111111",
    kind: "OWN_APP",
    status: "ACTIVE",
    webhookVerifiedAt: null,
    tokenRejectedAt: null,
    webhookUrl: URL_DEL_WEBHOOK,
    createdAt: "2026-12-05T12:00:00.000Z",
    updatedAt: "2026-12-05T12:00:00.000Z",
    ...extra,
  };
}

const DE_SOCIO = conexion({ kind: "PARTNER", webhookUrl: null });

function renderPage() {
  server.use(
    http.get(`${env.apiUrl}/api/admin/organizations`, () =>
      HttpResponse.json([{ id: CLINICA, name: "Clínica Ejemplo", slug: "clinica-ejemplo" }]),
    ),
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/admin/organizations/whatsapp-business"]}>
        <WabaDeLaClinicaPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function elegirClinica(user: ReturnType<typeof userEvent.setup>) {
  await chooseSelectOption(user, await screen.findByLabelText(/Organización/), "Clínica Ejemplo");
}

async function comoSocio(user: ReturnType<typeof userEvent.setup>) {
  await chooseSelectOption(
    user,
    await screen.findByLabelText(/Forma de conectar/),
    "Como socio (la clínica nos suma a su cuenta)",
  );
}

describe("WabaDeLaClinicaPage", () => {
  it("como socio, sin conectar: conecta con el WABA recortado y muestra cuántas plantillas mandó de nuevo", async () => {
    let body: unknown = null;
    let conectada = false;
    server.use(
      http.get(url, () => HttpResponse.json({ conexion: conectada ? DE_SOCIO : null })),
      http.put(url, async ({ request }) => {
        body = await request.json();
        conectada = true;
        return HttpResponse.json({
          conexion: DE_SOCIO,
          reglasSincronizadas: 2,
          erroresDeSincronizacion: [],
        });
      }),
    );
    const user = userEvent.setup();
    renderPage();
    await elegirClinica(user);

    expect(await screen.findByText("Sin conectar")).toBeInTheDocument();
    await comoSocio(user);
    expect(screen.queryByLabelText(/Token del usuario del sistema/)).not.toBeInTheDocument();
    await user.type(screen.getByLabelText(/ID de la cuenta de WhatsApp/), " 111111111111111 ");
    await user.click(screen.getByRole("button", { name: "Conectar" }));

    expect(await screen.findByText(/mandadas de nuevo a aprobación: 2/)).toBeInTheDocument();
    expect(body).toEqual({ wabaId: "111111111111111" });
    expect(await screen.findByText("Conectada")).toBeInTheDocument();
    expect(screen.getByText(/Como socio/, { selector: "p" })).toBeInTheDocument();
  });

  it("muestra el error del backend (una automotora no conecta)", async () => {
    server.use(
      http.get(url, () => HttpResponse.json({ conexion: null })),
      http.put(url, () =>
        HttpResponse.json(
          { error: { message: "Solo una clínica conecta su propio número de WhatsApp." } },
          { status: 400 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderPage();
    await elegirClinica(user);
    await comoSocio(user);
    await user.type(await screen.findByLabelText(/ID de la cuenta de WhatsApp/), "111111111111111");
    await user.click(screen.getByRole("button", { name: "Conectar" }));
    expect(await screen.findByText(/Solo una clínica conecta/)).toBeInTheDocument();
  });

  it("con app propia: manda los cuatro datos recortados a /app-propia, muestra la URL y el token de verificación una vez, y vacía los secretos", async () => {
    let body: unknown = null;
    let conectada = false;
    server.use(
      http.get(url, () => HttpResponse.json({ conexion: conectada ? conexion() : null })),
      http.put(`${url}/app-propia`, async ({ request }) => {
        body = await request.json();
        conectada = true;
        return HttpResponse.json({
          conexion: conexion(),
          webhook: { url: URL_DEL_WEBHOOK, verifyToken: "verify-token-ficticio" },
          reglasSincronizadas: 1,
          erroresDeSincronizacion: [],
        });
      }),
    );
    const user = userEvent.setup();
    renderPage();
    await elegirClinica(user);

    await user.type(
      await screen.findByLabelText(/ID de la cuenta de WhatsApp/),
      " 111111111111111 ",
    );
    await user.type(screen.getByLabelText(/ID de la app de Meta/), "222222222222222");
    await user.type(
      screen.getByLabelText(/Token del usuario del sistema/),
      " EAAG-token-ficticio ",
    );
    await user.type(
      screen.getByLabelText(/App Secret de la app/),
      "0123456789abcdef0123456789abcdef",
    );
    await user.click(screen.getByRole("button", { name: "Conectar" }));

    expect(await screen.findByDisplayValue("verify-token-ficticio")).toBeInTheDocument();
    expect(body).toEqual({
      wabaId: "111111111111111",
      metaAppId: "222222222222222",
      accessToken: "EAAG-token-ficticio",
      appSecret: "0123456789abcdef0123456789abcdef",
    });
    expect(
      screen.getByText(/Es la única vez que vas a ver el token de verificación/),
    ).toBeInTheDocument();
    expect(screen.getAllByDisplayValue(URL_DEL_WEBHOOK).length).toBeGreaterThan(0);
    expect(screen.getByLabelText(/Token del usuario del sistema/)).toHaveValue("");
    expect(screen.getByLabelText(/App Secret de la app/)).toHaveValue("");
  });

  it("con app propia conectada: webhook sin verificar, aviso de token rechazado, y cambio de token sin App Secret", async () => {
    let body: unknown = null;
    server.use(
      http.get(url, () =>
        HttpResponse.json({ conexion: conexion({ tokenRejectedAt: "2026-12-05T15:00:00.000Z" }) }),
      ),
      http.patch(`${url}/app-propia`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ conexion: conexion() });
      }),
    );
    const user = userEvent.setup();
    renderPage();
    await elegirClinica(user);

    expect(await screen.findByText("Sin verificar")).toBeInTheDocument();
    expect(screen.getByText(/Con la app propia de la clínica/)).toBeInTheDocument();
    expect(screen.getByText(/Meta rechaza el token de la clínica desde/)).toBeInTheDocument();
    expect(screen.getByDisplayValue(URL_DEL_WEBHOOK)).toBeInTheDocument();

    await user.type(screen.getByLabelText("Token nuevo"), "EAAG-token-nuevo-ficticio");
    await user.click(screen.getByRole("button", { name: "Cambiar el token" }));
    expect(await screen.findByText("Token cambiado. El webhook sigue igual.")).toBeInTheDocument();
    expect(body).toEqual({ accessToken: "EAAG-token-nuevo-ficticio" });
  });
});
