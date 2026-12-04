import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { http, HttpResponse } from "msw";
import { server } from "../../test/msw/server";
import { env } from "../../config/env";
import { makeExchangeRate, makeOrganizationSettings } from "../../test/organizationFixtures";
import { ToastProvider } from "../../design-system/Toast";
import { OrganizationSettingsPage } from "./OrganizationSettingsPage";
import type { OrganizationSettings } from "./types";
import { chooseSelectOption, listSelectOptions } from "../../test/chooseSelectOption";

vi.mock("../../auth/getAccessToken", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

const baseUrl = `${env.apiUrl}/api/organization`;

// ToastProvider como en App.tsx: la página llama a useToast() y sin el
// provider falla ruidosamente (ver design-system/useToast.ts). La sección de
// Facebook consulta GET /integrations/meta; el default es "nunca se conectó"
// (404). Sus estados los cubre MetaConnectionSection.test.tsx.
function renderPage(initialEntry = "/organization") {
  server.use(
    http.get(`${env.apiUrl}/api/integrations/meta`, () =>
      HttpResponse.json({ error: { message: "Sin conexión" } }, { status: 404 }),
    ),
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <OrganizationSettingsPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

function mockSettings(settings: OrganizationSettings) {
  let patchedBody: Record<string, unknown> | undefined;
  server.use(
    http.get(baseUrl, () => HttpResponse.json(settings)),
    // La sección de mensajes de salud de una clínica (MensajesDeSaludSection,
    // con su propio test): acá solo hace falta que cargue.
    http.get(`${env.apiUrl}/api/clinica/mensajes-de-salud`, () =>
      HttpResponse.json({
        urgencyMessageText: null,
        clinicalMessageText: null,
        extraUrgencyTerms: [],
        extraClinicalTerms: [],
        porDefecto: {
          urgencyMessageText: "Llamá al 911.",
          clinicalMessageText: "Lo ve un profesional.",
          urgencyTerms: [],
          clinicalTerms: [],
        },
        ultimoCambio: null,
      }),
    ),
    http.patch(baseUrl, async ({ request }) => {
      patchedBody = (await request.json()) as Record<string, unknown>;
      return HttpResponse.json({ ...settings, ...patchedBody });
    }),
  );
  return { getPatchedBody: () => patchedBody };
}

// Desde §46 los dos controles son el combobox del design system: sus filas
// solo están en el DOM con el panel abierto, así que leerlas es abrirlo
// (listSelectOptions). El panel se cierra solo al abrir el del otro control.
const optionsOf = (user: UserEvent, label: string) =>
  listSelectOptions(user, screen.getByRole("combobox", { name: label }));

describe("OrganizationSettingsPage — carga", () => {
  it("hidrata los dos selects con lo persistido y muestra la cotización vigente con su fecha", async () => {
    const user = userEvent.setup();
    mockSettings(
      makeOrganizationSettings({
        name: "Automotora Demo",
        preferredCurrency: "USD",
        alternateCurrency: "UYU",
        exchangeRates: [makeExchangeRate({ rate: "40.123456", rateDate: "2026-09-10" })],
      }),
    );
    renderPage();

    await waitFor(() => expect(screen.getByLabelText("Moneda de preferencia")).toHaveValue("USD"));
    expect(screen.getByLabelText("Moneda alternativa")).toHaveValue("UYU");
    // Ambos selects: "Sin configurar" + las dos monedas de la operación, sin "Otra".
    expect(await optionsOf(user, "Moneda de preferencia")).toEqual([
      "Sin configurar",
      "USD",
      "UYU",
    ]);
    expect(await optionsOf(user, "Moneda alternativa")).toEqual(["Sin configurar", "USD", "UYU"]);

    // Cotización de solo lectura: es-UY (coma decimal), hasta 4 decimales, y
    // la fecha del dato. No es un input.
    const rates = screen.getByRole("list", { name: "Cotizaciones vigentes" });
    expect(rates).toHaveTextContent("1 USD = 40,1235 UYU");
    expect(rates).toHaveTextContent(/cotización del 10 .*2026/);
    expect(within(rates).queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("sin moneda alternativa ni cotización: selects en 'Sin configurar' y aviso de que no hay cotización", async () => {
    mockSettings(
      makeOrganizationSettings({
        preferredCurrency: null,
        alternateCurrency: null,
        exchangeRates: [],
      }),
    );
    renderPage();

    await waitFor(() => expect(screen.getByLabelText("Moneda de preferencia")).toHaveValue(""));
    expect(screen.getByLabelText("Moneda alternativa")).toHaveValue("");
    expect(screen.getByText(/Todavía no hay cotización cargada/)).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Cotizaciones vigentes" })).not.toBeInTheDocument();
    // Automotora sin moneda local: el agente no da precios en pesos.
    expect(screen.getByText("Falta la moneda local")).toBeInTheDocument();
  });

  it("con moneda local configurada no aparece el aviso de la moneda local", async () => {
    mockSettings(
      makeOrganizationSettings({
        alternateCurrency: "UYU",
        monedaLocal: { codigo: "UYU", simbolo: "$U", nombre: "pesos uruguayos" },
      }),
    );
    renderPage();
    await waitFor(() => expect(screen.getByLabelText("Moneda alternativa")).toHaveValue("UYU"));
    expect(screen.queryByText("Falta la moneda local")).not.toBeInTheDocument();
  });

  it("una moneda persistida fuera de la lista se muestra como opción extra mientras sea la vigente", async () => {
    const user = userEvent.setup();
    // Mismo criterio que Moneda en Oportunidad (ítem 18.B): "ARS" no está en
    // USD/UYU, pero es lo persistido — el select no puede decir "Sin
    // configurar" mientras el PATCH mandaría "ARS".
    mockSettings(makeOrganizationSettings({ preferredCurrency: "ARS", alternateCurrency: "USD" }));
    renderPage();

    await waitFor(() => expect(screen.getByLabelText("Moneda de preferencia")).toHaveValue("ARS"));
    expect(await optionsOf(user, "Moneda de preferencia")).toEqual([
      "Sin configurar",
      "ARS",
      "USD",
      "UYU",
    ]);
    // El otro control no se contamina con la opción extra.
    expect(await optionsOf(user, "Moneda alternativa")).toEqual(["Sin configurar", "USD", "UYU"]);
  });

  it("un error del GET muestra el mensaje y no presenta el formulario", async () => {
    server.use(
      http.get(baseUrl, () =>
        HttpResponse.json({ error: { message: "Organización no encontrada" } }, { status: 404 }),
      ),
    );
    renderPage();

    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByRole("alert")).toHaveTextContent("Organización no encontrada");
    expect(screen.queryByLabelText("Moneda de preferencia")).not.toBeInTheDocument();
  });
});

describe("OrganizationSettingsPage — guardado", () => {
  it("guardar manda el PATCH con los dos campos y muestra el toast", async () => {
    const { getPatchedBody } = mockSettings(
      makeOrganizationSettings({ preferredCurrency: "USD", alternateCurrency: null }),
    );
    const user = userEvent.setup();
    renderPage();

    await waitFor(() => expect(screen.getByLabelText("Moneda de preferencia")).toHaveValue("USD"));
    await chooseSelectOption(user, screen.getByLabelText("Moneda alternativa"), "UYU");
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() =>
      expect(getPatchedBody()).toEqual({
        preferredCurrency: "USD",
        alternateCurrency: "UYU",
        defaultPhoneCountryCode: null,
        timezone: "UTC",
      }),
    );
    expect(screen.getByRole("status")).toHaveTextContent("Configuración guardada");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("'Sin configurar' viaja como null explícito (desconfigura), no se omite", async () => {
    const { getPatchedBody } = mockSettings(
      makeOrganizationSettings({ preferredCurrency: "USD", alternateCurrency: "UYU" }),
    );
    const user = userEvent.setup();
    renderPage();

    await waitFor(() => expect(screen.getByLabelText("Moneda alternativa")).toHaveValue("UYU"));
    await chooseSelectOption(user, screen.getByLabelText("Moneda alternativa"), "Sin configurar");
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() =>
      expect(getPatchedBody()).toEqual({
        preferredCurrency: "USD",
        alternateCurrency: null,
        defaultPhoneCountryCode: null,
        timezone: "UTC",
      }),
    );
  });

  // F5-b (docs-privados/prueba-en-vivo-2026-09-29.md (local, no está en GitHub)).
  it("el código de país por defecto se hidrata, se edita y viaja en el PATCH; vacío viaja como null", async () => {
    const { getPatchedBody } = mockSettings(
      makeOrganizationSettings({ defaultPhoneCountryCode: "54" }),
    );
    const user = userEvent.setup();
    renderPage();

    const campo = await screen.findByLabelText("Código de país por defecto");
    await waitFor(() => expect(campo).toHaveValue("54"));

    await user.clear(campo);
    await user.type(campo, "598");
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(getPatchedBody()?.defaultPhoneCountryCode).toBe("598"));

    await user.clear(campo);
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(getPatchedBody()?.defaultPhoneCountryCode).toBeNull());
  });

  it("el 400 de monedas iguales se muestra tal cual llega del backend, sin toast", async () => {
    server.use(
      http.get(baseUrl, () =>
        HttpResponse.json(
          makeOrganizationSettings({ preferredCurrency: "USD", alternateCurrency: "UYU" }),
        ),
      ),
      http.patch(baseUrl, () =>
        HttpResponse.json(
          {
            error: {
              message: "La moneda de preferencia y la alternativa no pueden ser la misma",
            },
          },
          { status: 400 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderPage();

    await waitFor(() => expect(screen.getByLabelText("Moneda alternativa")).toHaveValue("UYU"));
    await chooseSelectOption(user, screen.getByLabelText("Moneda alternativa"), "USD");
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByRole("alert")).toHaveTextContent(
      "La moneda de preferencia y la alternativa no pueden ser la misma",
    );
    expect(screen.getByRole("status")).toHaveTextContent("");
    // El formulario sigue editable con lo elegido: no se pierde nada.
    expect(screen.getByLabelText("Moneda alternativa")).toHaveValue("USD");
  });
});

// 02/10/2026: la tarjeta queda solo informativa para todos los roles; conectar
// y desconectar es de Plataforma → Página de Facebook. Esta pantalla es de
// ADMIN (AdminRoute): si un ADMIN no ve los botones, nadie los ve acá.
describe("OrganizationSettingsPage — Facebook e Instagram", () => {
  it("la tarjeta de Facebook no tiene botones de conectar ni de desconectar, conectada o no", async () => {
    mockSettings(makeOrganizationSettings());
    renderPage();

    expect(
      await screen.findByRole("heading", { name: "Facebook e Instagram" }),
    ).toBeInTheDocument();
    expect(await screen.findByText(/la configura el equipo de la plataforma/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Conectar con Facebook/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Desconectar" })).not.toBeInTheDocument();
  });

  it("conectada: muestra el estado, sin Desconectar", async () => {
    mockSettings(makeOrganizationSettings());
    renderPage();
    server.use(
      http.get(`${env.apiUrl}/api/integrations/meta`, () =>
        HttpResponse.json({
          id: "mc1",
          organizationId: "org-1",
          pageId: "104857600000001",
          instagramBusinessAccountId: null,
          status: "ACTIVE",
          lastErrorAt: null,
          lastErrorMessage: null,
          connectedAt: "2026-09-01T00:00:00.000Z",
          createdAt: "2026-09-01T00:00:00.000Z",
          updatedAt: "2026-09-01T00:00:00.000Z",
        }),
      ),
    );

    // renderPage registra el 404 por defecto; el server.use de después gana
    // en el primer fetch, que ocurre al montar.
    expect(await screen.findByText("Conectada")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Desconectar" })).not.toBeInTheDocument();
  });

  it("una vuelta vieja del callback (#metaCode, #metaState) en esta URL ya no manda nada", async () => {
    mockSettings(makeOrganizationSettings());
    let posts = 0;
    server.use(
      http.post(`${env.apiUrl}/api/integrations/meta/complete`, () => {
        posts += 1;
        return HttpResponse.json({});
      }),
    );
    renderPage("/organization#metaCode=el-code&metaState=el-state");

    expect(
      await screen.findByRole("heading", { name: "Facebook e Instagram" }),
    ).toBeInTheDocument();
    expect(await screen.findByText(/la configura el equipo de la plataforma/)).toBeInTheDocument();
    expect(posts).toBe(0);
  });
});

// Seguimiento de T-01: la zona horaria de la organización.
describe("OrganizationSettingsPage — zona horaria", () => {
  it("una organización en UTC muestra UTC como opción extra y las ciudades de la región", async () => {
    mockSettings(makeOrganizationSettings({ timezone: "UTC" }));
    const user = userEvent.setup();
    renderPage();

    await waitFor(() => expect(screen.getByLabelText("Zona horaria")).toHaveValue("UTC"));
    const opciones = await optionsOf(user, "Zona horaria");
    expect(opciones[0]).toBe("UTC");
    expect(opciones).toEqual(
      expect.arrayContaining([
        "Montevideo (America/Montevideo)",
        "Buenos Aires (America/Argentina/Buenos_Aires)",
        "Santiago (America/Santiago)",
        "São Paulo (America/Sao_Paulo)",
      ]),
    );
  });

  it("una zona de la lista no agrega opción extra, y elegir otra viaja en el PATCH", async () => {
    const { getPatchedBody } = mockSettings(
      makeOrganizationSettings({ timezone: "America/Montevideo" }),
    );
    const user = userEvent.setup();
    renderPage();

    await waitFor(() =>
      expect(screen.getByLabelText("Zona horaria")).toHaveValue("Montevideo (America/Montevideo)"),
    );
    expect(await optionsOf(user, "Zona horaria")).not.toContain("UTC");

    await chooseSelectOption(
      user,
      screen.getByRole("combobox", { name: "Zona horaria" }),
      "Buenos Aires (America/Argentina/Buenos_Aires)",
    );
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(getPatchedBody()?.timezone).toBe("America/Argentina/Buenos_Aires"));
  });
});

// Rubros (docs/rubros.md §1.1 y §3): el rubro y la edición, de solo lectura; el
// término del contacto, solo en una clínica.
describe("OrganizationSettingsPage — rubro, edición y término del contacto", () => {
  it("automotora: rubro y edición de solo lectura, sin término, y el guardado no lo manda", async () => {
    const { getPatchedBody } = mockSettings(makeOrganizationSettings());
    const user = userEvent.setup();
    renderPage();

    await waitFor(() => expect(screen.getByText("Automotora")).toBeInTheDocument());
    expect(screen.getByText("Completa")).toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "Cómo llamar a los contactos" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(getPatchedBody()).toBeDefined());
    expect(getPatchedBody()).not.toHaveProperty("contactTerm");
  });

  it("clínica: elige paciente o cliente y lo manda al guardar", async () => {
    const { getPatchedBody } = mockSettings(
      makeOrganizationSettings({
        name: "Clínica Demo",
        edition: "ESENCIAL",
        industry: "CLINICA",
        contactTerm: "PACIENTE",
      }),
    );
    const user = userEvent.setup();
    renderPage();

    const selector = await screen.findByRole("combobox", { name: "Cómo llamar a los contactos" });
    expect(screen.getByText("Clínica")).toBeInTheDocument();
    expect(screen.getByText("Esencial")).toBeInTheDocument();
    expect(await listSelectOptions(user, selector)).toEqual(["Paciente", "Cliente"]);

    await chooseSelectOption(user, selector, "Cliente");
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(getPatchedBody()).toMatchObject({ contactTerm: "CLIENTE" }));
  });
});

// R16 (docs/rubros.md §8.1): el aviso de privacidad de una clínica.
describe("OrganizationSettingsPage — aviso de privacidad", () => {
  it("automotora: no ve la tarjeta y el guardado no manda el aviso", async () => {
    const { getPatchedBody } = mockSettings(makeOrganizationSettings());
    const user = userEvent.setup();
    renderPage();

    await waitFor(() => expect(screen.getByText("Automotora")).toBeInTheDocument());
    expect(screen.queryByText("Aviso de privacidad")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(getPatchedBody()).toBeDefined());
    expect(getPatchedBody()).not.toHaveProperty("privacyNoticeText");
    expect(getPatchedBody()).not.toHaveProperty("privacyPolicyUrl");
  });

  it("clínica: el texto de ejemplo es un borrador que no se guarda solo; cargado, viaja con el link", async () => {
    const { getPatchedBody } = mockSettings(
      makeOrganizationSettings({
        industry: "CLINICA",
        contactTerm: "PACIENTE",
        privacyNoticeText: null,
        privacyPolicyUrl: null,
      }),
    );
    const user = userEvent.setup();
    renderPage();

    const texto = await screen.findByLabelText("Texto del aviso");
    expect(texto).toHaveValue("");
    expect(screen.getByText(/no es asesoramiento legal/)).toBeInTheDocument();

    // Guardar sin tocar el aviso no lo manda.
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(getPatchedBody()).toBeDefined());
    expect(getPatchedBody()).not.toHaveProperty("privacyNoticeText");

    await user.click(screen.getByRole("button", { name: "Usar el texto de ejemplo" }));
    expect((texto as HTMLTextAreaElement).value).toMatch(/política de privacidad/);
    await user.type(
      screen.getByLabelText("Link a la política de privacidad"),
      "https://example.com/privacidad",
    );
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() =>
      expect(getPatchedBody()).toMatchObject({
        privacyNoticeText: expect.stringMatching(/política de privacidad/) as unknown,
        privacyPolicyUrl: "https://example.com/privacidad",
      }),
    );
  });
});

// D11 revisada (docs/rubros.md §5.3): la sección de mensajes de salud, solo en
// una clínica y con su propio guardado.
describe("OrganizationSettingsPage — mensajes de salud", () => {
  it("automotora: no ve la sección", async () => {
    mockSettings(makeOrganizationSettings());
    renderPage();
    await waitFor(() => expect(screen.getByText("Automotora")).toBeInTheDocument());
    expect(screen.queryByText("Mensajes de salud")).not.toBeInTheDocument();
  });

  it("clínica: ve la sección con su botón aparte del Guardar de la página", async () => {
    mockSettings(makeOrganizationSettings({ industry: "CLINICA", contactTerm: "PACIENTE" }));
    renderPage();
    expect(await screen.findByLabelText("Mensaje de urgencia")).toHaveValue("Llamá al 911.");
    expect(screen.getByRole("button", { name: "Guardar mensajes de salud" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Guardar" })).toBeInTheDocument();
  });
});

describe("OrganizationSettingsPage — cotización (ISSUE-025)", () => {
  it("clínica: no ve la cotización, que es de la automotora", async () => {
    mockSettings(makeOrganizationSettings({ industry: "CLINICA", contactTerm: "CLIENTE" }));
    renderPage();
    await screen.findByLabelText("Mensaje de urgencia");
    expect(screen.queryByText("Cotización vigente")).not.toBeInTheDocument();
  });

  it("automotora: la sigue viendo", async () => {
    mockSettings(makeOrganizationSettings());
    renderPage();
    expect(await screen.findByText("Cotización vigente")).toBeInTheDocument();
  });
});

describe("OrganizationSettingsPage — aviso de WhatsApp (OPS-03)", () => {
  it("con el token de la plataforma rechazado, muestra la tarjeta WhatsApp con el aviso", async () => {
    mockSettings(
      makeOrganizationSettings({ whatsappTokenInvalidoDesde: "2026-10-30T15:00:00.000Z" }),
    );
    renderPage();
    expect(await screen.findByRole("heading", { name: "WhatsApp" })).toBeInTheDocument();
    expect(screen.getByText(/los mensajes de WhatsApp\s+no están saliendo/)).toBeInTheDocument();
  });

  it("sin nada que avisar (o en una organización con número propio), no hay tarjeta WhatsApp", async () => {
    mockSettings(makeOrganizationSettings());
    renderPage();
    await waitFor(() => expect(screen.getByLabelText("Moneda de preferencia")).toBeInTheDocument());
    expect(screen.queryByRole("heading", { name: "WhatsApp" })).not.toBeInTheDocument();
  });
});
