import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { http, HttpResponse } from "msw";
import { server } from "../../test/msw/server";
import { env } from "../../config/env";
import { makeAgent } from "../../test/agentFixtures";
import { makeBranch } from "../../test/branchFixtures";
import { chooseSelectOption } from "../../test/chooseSelectOption";
import { AdminRoute } from "../../auth/AdminRoute";
import { ProtectedRoute } from "../../auth/ProtectedRoute";
import type { AuthContextValue } from "../../auth/AuthContext";
import { AgentFormPage } from "./AgentFormPage";

vi.mock("../../auth/getAccessToken", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

// Desde B-05 el formulario también lo usa (isPlatformAdmin decide si el modelo
// es editable). Por defecto, un ADMIN común; el bloque de AdminRoute del
// final pisa el rol.
const useAuthMock = vi.hoisted(() => vi.fn<() => AuthContextValue>());
vi.mock("../../auth/AuthContext", () => ({ useAuth: useAuthMock }));

function mockAuth(role: "ADMIN" | "USER", isPlatformAdmin = false): AuthContextValue {
  return {
    status: "authenticated",
    me: {
      id: "u1",
      email: "a@x.com",
      fullName: "A",
      organizationId: "org-1",
      role,
      isPlatformAdmin,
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

const baseUrl = `${env.apiUrl}/api/agents`;
const translateUrl = `${baseUrl}/guardrails/translate`;
const branchesUrl = `${env.apiUrl}/api/branches`;

function mockBranches() {
  return http.get(branchesUrl, () =>
    HttpResponse.json({
      data: [makeBranch(), makeBranch({ id: "b2", name: "Sucursal Chuy" })],
      pagination: { page: 1, pageSize: 100, total: 2, totalPages: 1 },
    }),
  );
}

// El traductor del ítem 56. Registra los cuerpos que recibe: la mitad de lo
// que hay que probar es CUÁNDO se lo llama y cuándo NO — una traducción de más
// es una llamada paga a un LLM por un campo que nadie tocó.
function mockTranslate(
  respuesta: { guardrails: Record<string, unknown>; descartado?: unknown[] },
  registro?: unknown[],
) {
  return http.post(translateUrl, async ({ request }) => {
    registro?.push(await request.json());
    return HttpResponse.json({ descartado: [], ...respuesta });
  });
}

// Se renderiza dentro de un Routes real para que useParams vea (o no vea) el
// :id — es lo único que distingue el modo creación del de edición.
function renderForm(ruta: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[ruta]}>
        <Routes>
          <Route path="/agents/new" element={<AgentFormPage />} />
          <Route path="/agents/:id/edit" element={<AgentFormPage />} />
          <Route path="/agents" element={<p>listado</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

// Escribe los guardrails en lenguaje natural. Se pega en vez de tipear: es lo
// que una persona hace de verdad con un párrafo, y el test no depende de 200
// eventos de teclado.
async function escribirGuardrails(user: ReturnType<typeof userEvent.setup>, texto: string) {
  const campo = screen.getByLabelText("Reglas del agente");
  await user.clear(campo);
  await user.click(campo);
  await user.paste(texto);
}

// Los tres campos sin los que el POST no puede salir.
async function completarMinimo(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText("Nombre"), "Asistente de ventas");
  await user.type(screen.getByLabelText("Instrucciones"), "Contestá corto.");
  await waitFor(() => expect(screen.getByLabelText("Sucursal")).toBeInTheDocument());
  await chooseSelectOption(user, screen.getByLabelText("Sucursal"), "Sucursal Chuy");
}

describe("AgentFormPage — creación", () => {
  it("manda el POST con los campos del formulario, el texto y el JSON confirmado", async () => {
    const bodies: unknown[] = [];
    const traducciones: unknown[] = [];
    server.use(
      mockBranches(),
      mockTranslate({ guardrails: { accionesProhibidas: ["update_opportunity"] } }, traducciones),
      http.post(baseUrl, async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json(makeAgent(), { status: 201 });
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/new");

    await completarMinimo(user);
    await user.type(screen.getByLabelText("Objetivo"), "Calificar el lead");
    await user.type(screen.getByLabelText("Tono"), "cercano");
    await escribirGuardrails(user, "No modifiques oportunidades.");

    await user.click(screen.getByLabelText("Canales", { selector: "button" }));
    await user.click(screen.getByRole("checkbox", { name: "WhatsApp" }));
    await user.keyboard("{Escape}");
    // El ID del número de WhatsApp ya no se carga acá (ítem 127): de solo
    // lectura, vacío en el alta.
    const numero = screen.getByLabelText("ID del número de WhatsApp");
    expect(numero).toBeDisabled();
    expect(numero).toHaveValue("");
    expect(numero).toHaveAttribute("placeholder", "Sin número asignado");

    await user.click(screen.getByRole("button", { name: "Guardar" }));

    // Primero el panel: nada se guardó todavía.
    await user.click(await screen.findByRole("button", { name: "Confirmar y guardar" }));

    await waitFor(() => expect(screen.getByText("listado")).toBeInTheDocument());
    expect(traducciones).toEqual([{ text: "No modifiques oportunidades." }]);
    expect(bodies).toEqual([
      {
        branchId: "b2",
        name: "Asistente de ventas",
        goal: "Calificar el lead",
        instructions: "Contestá corto.",
        tone: "cercano",
        // El default del formulario, el mismo que el de la base.
        unansweredHandoffNoticeMinutes: 15,
        unansweredHandoffNoticeText: null,
        // Sin modelProvider ni modelName: los elige la plataforma (B-05).
        enabledTools: [],
        channels: ["WHATSAPP"],
        // El objeto que devolvió la traducción, TAL CUAL se mostró.
        guardrails: { accionesProhibidas: ["update_opportunity"] },
        // Y el texto que el ADMIN escribió, para poder volver a editarlo.
        guardrailsText: "No modifiques oportunidades.",
        // Sin whatsappPhoneNumberId: lo asigna la plataforma (ítem 127).
        isActive: true,
      },
    ]);
  });

  it("el panel muestra el resumen en español antes de guardar, y todavía no manda nada", async () => {
    let posts = 0;
    server.use(
      mockBranches(),
      mockTranslate({
        guardrails: {
          accionesProhibidas: ["update_opportunity"],
          infoNoModificable: ["email"],
          datosRequeridosAntesDeAccion: { create_booking: ["serviceTypeId"] },
        },
      }),
      http.post(baseUrl, () => {
        posts += 1;
        return HttpResponse.json(makeAgent(), { status: 201 });
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/new");
    await completarMinimo(user);
    await escribirGuardrails(user, "No modifiques oportunidades ni el mail del contacto.");
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    const panel = await screen.findByRole("dialog");
    // Rótulos en castellano, no nombres de tool crudos.
    expect(
      within(panel).getByText("No puede ejecutar estas acciones: Modificar oportunidad."),
    ).toBeInTheDocument();
    expect(within(panel).getByText("No puede modificar estos datos: email.")).toBeInTheDocument();
    expect(
      within(panel).getByText('Antes de "Reservar turno" tiene que conocer: serviceTypeId.'),
    ).toBeInTheDocument();
    // Y el JSON en crudo, para quien lo quiera revisar.
    expect(within(panel).getByText(/"accionesProhibidas"/)).toBeInTheDocument();

    expect(posts).toBe(0);
  });

  it("lo que no se puede aplicar se muestra como advertencia, no desaparece", async () => {
    server.use(
      mockBranches(),
      mockTranslate({
        guardrails: {},
        descartado: [
          {
            clave: "accionesProhibidas",
            valor: "enviar_email",
            motivo: '"enviar_email" no es ninguna de las acciones del agente',
          },
        ],
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/new");
    await completarMinimo(user);
    await escribirGuardrails(user, "No mandes mails.");
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    const panel = await screen.findByRole("dialog");
    expect(
      within(panel).getByText(
        '"enviar_email": "enviar_email" no es ninguna de las acciones del agente.',
      ),
    ).toBeInTheDocument();
    // Y el resumen dice explícitamente que no quedó nada, en vez de una lista
    // vacía que se lee igual que "no se entendió nada".
    expect(within(panel).getByText(/Sin reglas/)).toBeInTheDocument();
  });

  it('"Volver a editar" cierra el panel sin mandar nada y deja el texto intacto', async () => {
    let posts = 0;
    server.use(
      mockBranches(),
      mockTranslate({ guardrails: { infoNoModificable: ["email"] } }),
      http.post(baseUrl, () => {
        posts += 1;
        return HttpResponse.json(makeAgent(), { status: 201 });
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/new");
    await completarMinimo(user);
    await escribirGuardrails(user, "No hables de política.");
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await user.click(await screen.findByRole("button", { name: "Volver a editar" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(posts).toBe(0);
    expect(screen.getByLabelText("Reglas del agente")).toHaveValue("No hables de política.");
    // Sigue en el formulario: no navegó al listado.
    expect(screen.queryByText("listado")).not.toBeInTheDocument();
  });

  it("sin texto de guardrails no se traduce nada: el POST sale con {} y texto vacío", async () => {
    let traducciones = 0;
    const bodies: Record<string, unknown>[] = [];
    server.use(
      mockBranches(),
      http.post(translateUrl, () => {
        traducciones += 1;
        return HttpResponse.json({ guardrails: {}, descartado: [] });
      }),
      http.post(baseUrl, async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(makeAgent(), { status: 201 });
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/new");
    await completarMinimo(user);
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    // Sin panel de confirmación: no hay nada que confirmar.
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(traducciones).toBe(0);
    expect(bodies[0].guardrails).toEqual({});
    expect(bodies[0].guardrailsText).toBe("");
  });

  it("si la traducción falla no se guarda nada, y Reintentar vuelve a intentarla", async () => {
    let intentos = 0;
    let posts = 0;
    server.use(
      mockBranches(),
      http.post(translateUrl, () => {
        intentos += 1;
        if (intentos === 1) {
          return HttpResponse.json(
            {
              error: { message: "No pudimos interpretar la traducción del modelo, probá de nuevo" },
            },
            { status: 502 },
          );
        }
        return HttpResponse.json({
          guardrails: { infoNoModificable: ["email"] },
          descartado: [],
        });
      }),
      http.post(baseUrl, () => {
        posts += 1;
        return HttpResponse.json(makeAgent(), { status: 201 });
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/new");
    await completarMinimo(user);
    await escribirGuardrails(user, "No hables de política.");
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    // Fail closed: el error se ve y NO se guardó un agente con guardrails
    // vacíos por una falla de red.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /No pudimos interpretar la traducción del modelo/,
    );
    expect(posts).toBe(0);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    // Y lo escrito sigue ahí.
    expect(screen.getByLabelText("Reglas del agente")).toHaveValue("No hables de política.");

    await user.click(screen.getByRole("button", { name: "Reintentar" }));

    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(intentos).toBe(2);
    expect(posts).toBe(0);
  });

  it("volver a guardar sin tocar el texto no vuelve a traducir", async () => {
    // El POST falla la primera vez: el ADMIN ya confirmó, corrige otra cosa y
    // guarda de nuevo. Traducir otra vez sería pagar dos veces por el mismo
    // texto, y además podría dar un objeto distinto del que confirmó.
    let traducciones = 0;
    let posts = 0;
    server.use(
      mockBranches(),
      http.post(translateUrl, () => {
        traducciones += 1;
        return HttpResponse.json({ guardrails: { infoNoModificable: ["email"] }, descartado: [] });
      }),
      http.post(baseUrl, () => {
        posts += 1;
        if (posts === 1) {
          return HttpResponse.json({ error: { message: "Algo salió mal" } }, { status: 500 });
        }
        return HttpResponse.json(makeAgent(), { status: 201 });
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/new");
    await completarMinimo(user);
    await escribirGuardrails(user, "No hables de política.");
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await user.click(await screen.findByRole("button", { name: "Confirmar y guardar" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Algo salió mal");

    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(screen.getByText("listado")).toBeInTheDocument());
    expect(traducciones).toBe(1);
    expect(posts).toBe(2);
  });

  it("el POST sale SIN el modelo: el agente nace con el de la plataforma (B-05)", async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(
      mockBranches(),
      http.post(baseUrl, async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(makeAgent(), { status: 201 });
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/new");
    await completarMinimo(user);
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    // Ausente: lo pone el backend (OPENROUTER_MODEL), y otro valor sería 403.
    expect("modelName" in bodies[0]).toBe(false);
    // Los opcionales vacíos sí viajan, como null.
    expect(bodies[0].goal).toBeNull();
    expect(bodies[0].tone).toBeNull();
    // Y allowedOrigins NO viaja nunca: esta pantalla no configura el widget.
    expect("allowedOrigins" in bodies[0]).toBe(false);
  });

  it("el proveedor viene elegido y hoy ofrece una sola opción", async () => {
    server.use(mockBranches());
    renderForm("/agents/new");

    expect(screen.getByLabelText("Proveedor")).toHaveValue("OpenRouter");
  });

  it("Instrucciones invita a escribir ahí los temas, las promesas y cuándo derivar (ítem 72)", async () => {
    server.use(mockBranches());
    renderForm("/agents/new");

    // El detalle (temas, promesas, cuándo derivar) vive en la guía de uso.
    expect(screen.getByText(/Lo que el agente lee antes de cada conversación/)).toBeInTheDocument();
  });

  it("Reglas del agente: el ejemplo habla solo de los tres candados de código", async () => {
    server.use(mockBranches());
    renderForm("/agents/new");

    // Los tres candados se explican en la guía de uso; la pantalla solo los
    // ejemplifica en el placeholder.

    const placeholder =
      screen.getByLabelText("Reglas del agente").getAttribute("placeholder") ?? "";
    expect(placeholder).toMatch(/sin que un humano lo confirme/);
    expect(placeholder).toMatch(/No modifiques el email/);
    expect(placeholder).toMatch(/Antes de reservar un turno/);
    // Los ejemplos de las tres categorías que se fueron ya no están.
    expect(placeholder).not.toMatch(/diagnósticos médicos/);
    expect(placeholder).not.toMatch(/derivá/);
  });

  it("las tools muestran una línea de descripción, no solo el nombre", async () => {
    server.use(mockBranches());
    const user = userEvent.setup();
    renderForm("/agents/new");

    await user.click(screen.getByLabelText("Acciones habilitadas", { selector: "button" }));

    // El nombre accesible del checkbox es SOLO el rótulo corto (la descripción
    // va como aria-describedby), y la descripción está visible en la lista.
    expect(screen.getByRole("checkbox", { name: "Crear oportunidad" })).toBeInTheDocument();
    expect(
      screen.getByText(/Crea una oportunidad cuando el cliente toma la iniciativa/),
    ).toBeInTheDocument();
  });

  // Decisión de Rocco (08/10/2026): crear una oportunidad o reservar exige el
  // nombre y el apellido, que el agente solo guarda con create_lead o
  // update_lead. Sin una de las dos, la exigencia no tiene cómo cumplirse.
  it("avisa cuando una acción exige el nombre y ninguna lo puede guardar, y deja de avisar al habilitar una", async () => {
    server.use(mockBranches());
    const user = userEvent.setup();
    renderForm("/agents/new");
    const aviso = /exige el nombre del cliente/;

    expect(screen.queryByText(aviso)).not.toBeInTheDocument();
    await user.click(screen.getByLabelText("Acciones habilitadas", { selector: "button" }));
    await user.click(screen.getByRole("checkbox", { name: "Crear oportunidad" }));
    expect(screen.getByText(aviso)).toHaveTextContent(/«Crear oportunidad»/);

    await user.click(screen.getByRole("checkbox", { name: "Guardar los datos del cliente" }));
    expect(screen.queryByText(aviso)).not.toBeInTheDocument();
  });

  it("las tools viajan en el orden del catálogo, no en el de los clicks", async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(
      mockBranches(),
      http.post(baseUrl, async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(makeAgent(), { status: 201 });
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/new");
    await completarMinimo(user);

    await user.click(screen.getByLabelText("Acciones habilitadas", { selector: "button" }));
    await user.click(screen.getByRole("checkbox", { name: "Reservar turno" }));
    await user.click(screen.getByRole("checkbox", { name: "Crear oportunidad" }));
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0].enabledTools).toEqual(["create_opportunity", "create_booking"]);
  });

  it("guardar mientras las sucursales cargan avisa que falta la sucursal, y no manda nada", async () => {
    // Mientras la lista carga, BranchSelect no renderiza ningún input: el
    // `required` no existe todavía y el navegador no tiene qué frenar. Ese es
    // el hueco que cubre validar().
    let llamadas = 0;
    server.use(
      http.get(branchesUrl, () => new Promise(() => undefined)),
      http.post(baseUrl, () => {
        llamadas += 1;
        return HttpResponse.json(makeAgent(), { status: 201 });
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/new");
    await user.type(screen.getByLabelText("Nombre"), "Asistente");
    await user.type(screen.getByLabelText("Instrucciones"), "Contestá corto.");
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Elegí la sucursal a la que pertenece este agente.",
    );
    expect(llamadas).toBe(0);
  });

  it("el error del backend se muestra tal cual", async () => {
    server.use(
      mockBranches(),
      http.post(baseUrl, () =>
        HttpResponse.json(
          { error: { message: "La sucursal indicada no existe o no pertenece a tu organización" } },
          { status: 400 },
        ),
      ),
    );

    const user = userEvent.setup();
    renderForm("/agents/new");
    await completarMinimo(user);
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "La sucursal indicada no existe o no pertenece a tu organización",
    );
  });
});

describe("AgentFormPage — edición", () => {
  function mockAgentDetalle(overrides = {}) {
    return http.get(`${baseUrl}/:id`, () => HttpResponse.json(makeAgent(overrides)));
  }

  it("hidrata los campos, con los guardrails en las palabras del ADMIN", async () => {
    server.use(
      mockBranches(),
      mockAgentDetalle({
        name: "Asistente de ventas",
        goal: "Calificar el lead",
        tone: "cercano",
        modelName: "openai/gpt-4o-mini",
        guardrails: { accionesProhibidas: ["update_opportunity"] },
        guardrailsText: "No modifiques oportunidades.",
      }),
    );

    renderForm("/agents/ag1/edit");

    expect(await screen.findByLabelText("Nombre")).toHaveValue("Asistente de ventas");
    expect(screen.getByLabelText("Objetivo")).toHaveValue("Calificar el lead");
    expect(screen.getByLabelText("Tono")).toHaveValue("cercano");
    expect(screen.getByLabelText("Modelo")).toHaveValue("openai/gpt-4o-mini");
    // El texto, no el JSON: el JSON ya no se muestra en el formulario.
    expect(screen.getByLabelText("Reglas del agente")).toHaveValue("No modifiques oportunidades.");
  });

  it("guardar sin tocar el texto no traduce de nuevo y reenvía el guardrails existente", async () => {
    let traducciones = 0;
    const bodies: Record<string, unknown>[] = [];
    server.use(
      mockBranches(),
      mockAgentDetalle({
        guardrails: { accionesProhibidas: ["update_opportunity"] },
        guardrailsText: "No modifiques oportunidades.",
      }),
      http.post(translateUrl, () => {
        traducciones += 1;
        return HttpResponse.json({ guardrails: {}, descartado: [] });
      }),
      http.patch(`${baseUrl}/:id`, async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(makeAgent());
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/ag1/edit");

    const nombre = await screen.findByLabelText("Nombre");
    await user.clear(nombre);
    await user.type(nombre, "Otro nombre");
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(traducciones).toBe(0);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(bodies[0].guardrails).toEqual({ accionesProhibidas: ["update_opportunity"] });
    expect(bodies[0].guardrailsText).toBe("No modifiques oportunidades.");
  });

  it("cambiar el texto sí dispara la traducción, y el PATCH lleva lo confirmado", async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(
      mockBranches(),
      mockAgentDetalle({
        guardrails: { accionesProhibidas: ["update_opportunity"] },
        guardrailsText: "No modifiques oportunidades.",
      }),
      mockTranslate({ guardrails: { infoNoModificable: ["email"] } }),
      http.patch(`${baseUrl}/:id`, async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(makeAgent());
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/ag1/edit");
    await screen.findByLabelText("Nombre");

    await escribirGuardrails(user, "No hables de política.");
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await user.click(await screen.findByRole("button", { name: "Confirmar y guardar" }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0].guardrails).toEqual({ infoNoModificable: ["email"] });
    expect(bodies[0].guardrailsText).toBe("No hables de política.");
  });

  it("el panel muestra también lo heredado que esta pantalla ya no escribe (ítem 72)", async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(
      mockBranches(),
      // Un agente de los de antes: tiene las tres claves que hoy van en
      // Instrucciones.
      mockAgentDetalle({
        guardrails: {
          accionesProhibidas: ["update_opportunity"],
          temasProhibidos: ["diagnósticos médicos"],
          condicionesDeDerivacion: ["reclamo o queja"],
        },
        guardrailsText: "El texto viejo, con todo mezclado.",
      }),
      mockTranslate({ guardrails: { infoNoModificable: ["email"] } }),
      http.patch(`${baseUrl}/:id`, async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(makeAgent());
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/ag1/edit");
    await screen.findByLabelText("Nombre");

    await escribirGuardrails(user, "No toques el mail del contacto.");
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    const panel = await screen.findByRole("dialog");
    // Lo que se acaba de traducir…
    expect(within(panel).getByText("No puede modificar estos datos: email.")).toBeInTheDocument();
    // …y lo que el agente sigue teniendo aunque desde acá ya no se edite. Si
    // el panel las escondiera, diría menos de lo que el agente hace cumplir.
    expect(within(panel).getByText("No habla de: diagnósticos médicos.")).toBeInTheDocument();
    expect(
      within(panel).getByText("Deriva a una persona si: reclamo o queja."),
    ).toBeInTheDocument();
    // La acción prohibida vieja NO sobrevive: esa clave sí la escribe esta
    // pantalla, y la traducción nueva no la trajo.
    expect(within(panel).queryByText(/No puede ejecutar estas acciones/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Confirmar y guardar" }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    // El PATCH lleva solo lo traducido: preservar lo heredado es tarea del
    // backend (preservarGuardrailsHeredados), no de esta pantalla.
    expect(bodies[0].guardrails).toEqual({ infoNoModificable: ["email"] });
  });

  it("la sucursal se ve, con su nombre, pero no se puede cambiar", async () => {
    server.use(mockBranches(), mockAgentDetalle({ branchId: "b2" }));

    renderForm("/agents/ag1/edit");

    const sucursal = await screen.findByLabelText("Sucursal");
    expect(sucursal).toHaveValue("Sucursal Chuy");
    expect(sucursal).toBeDisabled();
  });

  it("el PATCH manda todos los campos, sin branchId ni allowedOrigins", async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(
      mockBranches(),
      mockAgentDetalle(),
      http.patch(`${baseUrl}/:id`, async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(makeAgent());
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/ag1/edit");

    const nombre = await screen.findByLabelText("Nombre");
    await user.clear(nombre);
    await user.type(nombre, "Asistente renombrado");
    await user.click(screen.getByLabelText("Activo"));

    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(screen.getByText("listado")).toBeInTheDocument());
    expect(bodies).toEqual([
      {
        name: "Asistente renombrado",
        goal: "Atender consultas de la web y calificar el lead",
        instructions: "Sos el asistente de una concesionaria. Contestá corto y ofrecé un turno.",
        tone: "cercano",
        unansweredHandoffNoticeMinutes: 15,
        unansweredHandoffNoticeText: null,
        enabledTools: ["create_lead"],
        channels: ["WEB"],
        // Los dos SIEMPRE juntos: el backend rechaza un PATCH con uno solo.
        guardrails: {},
        guardrailsText: "",
        isActive: false,
      },
    ]);
    // branchId no está en updateAgentSchema: mandarlo sería un 400.
    expect("branchId" in bodies[0]).toBe(false);
    // El número de WhatsApp lo asigna la plataforma (ítem 127): no viaja.
    expect("whatsappPhoneNumberId" in bodies[0]).toBe(false);
    // El modelo tampoco (B-05).
    expect("modelName" in bodies[0]).toBe(false);
    // Omitir allowedOrigins es lo que deja intacta la configuración del widget:
    // mandarlo como [] la borraría.
    expect("allowedOrigins" in bodies[0]).toBe(false);
  });

  it("aviso si nadie responde: hidrata los minutos, y vacío viaja como null (desactivado)", async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(
      mockBranches(),
      mockAgentDetalle({ unansweredHandoffNoticeMinutes: 30 }),
      http.patch(`${baseUrl}/:id`, async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(makeAgent());
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/ag1/edit");

    const minutos = await screen.findByLabelText(
      "Avisar al cliente si nadie responde en (minutos)",
    );
    expect(minutos).toHaveValue(30);
    await user.clear(minutos);
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0].unansweredHandoffNoticeMinutes).toBeNull();
  });

  it("aviso si nadie responde: un agente sin aviso se muestra vacío, y más de un día no se guarda", async () => {
    let patches = 0;
    server.use(
      mockBranches(),
      mockAgentDetalle({ unansweredHandoffNoticeMinutes: null }),
      http.patch(`${baseUrl}/:id`, () => {
        patches++;
        return HttpResponse.json(makeAgent());
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/ag1/edit");

    const minutos = await screen.findByLabelText(
      "Avisar al cliente si nadie responde en (minutos)",
    );
    expect(minutos).toHaveValue(null);
    await user.type(minutos, "2000");
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    // El max del input frena el envío en el navegador, antes que validar().
    expect(minutos).toBeInvalid();
    expect(patches).toBe(0);
  });

  it("mensaje cuando no hay nadie disponible: vacío viaja como null (el de siempre)", async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(
      mockBranches(),
      mockAgentDetalle({ unansweredHandoffNoticeText: "Texto viejo" }),
      http.patch(`${baseUrl}/:id`, async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(makeAgent());
      }),
    );
    const user = userEvent.setup();
    renderForm("/agents/ag1/edit");
    await user.clear(await screen.findByLabelText("Mensaje cuando no hay nadie disponible"));
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0].unansweredHandoffNoticeText).toBeNull();
  });

  it("mensaje cuando no hay nadie disponible: hidrata el texto propio y lo manda", async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(
      mockBranches(),
      mockAgentDetalle({
        unansweredHandoffNoticeText: "Ahora no hay nadie, te escribimos enseguida.",
      }),
      http.patch(`${baseUrl}/:id`, async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(makeAgent());
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/ag1/edit");

    const texto = await screen.findByLabelText("Mensaje cuando no hay nadie disponible");
    expect(texto).toHaveValue("Ahora no hay nadie, te escribimos enseguida.");
    expect(screen.getByText(/No escribas el horario: se agrega solo/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0].unansweredHandoffNoticeText).toBe(
      "Ahora no hay nadie, te escribimos enseguida.",
    );
  });

  it("el ID de WhatsApp se muestra de solo lectura y no viaja en el PATCH (ítem 127)", async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(
      mockBranches(),
      mockAgentDetalle({ whatsappPhoneNumberId: "106540352242922" }),
      http.patch(`${baseUrl}/:id`, async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(makeAgent());
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/ag1/edit");

    const campo = await screen.findByLabelText("ID del número de WhatsApp");
    expect(campo).toHaveValue("106540352242922");
    expect(campo).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(screen.getByText("listado")).toBeInTheDocument());
    expect("whatsappPhoneNumberId" in bodies[0]).toBe(false);
  });

  it("una tool que ya no está en el catálogo se conserva, no la borra el PATCH", async () => {
    // El backend valida la FORMA del nombre, no su pertenencia al catálogo, así
    // que una fila puede traer una tool que esta versión del frontend no
    // conoce. Sin ofrecerla como opción, el MultiSelect la mostraría como no
    // elegida y el PATCH la sacaría sin que nadie lo haya pedido.
    const bodies: Record<string, unknown>[] = [];
    server.use(
      mockBranches(),
      mockAgentDetalle({ enabledTools: ["create_lead", "tool_del_futuro"] }),
      http.patch(`${baseUrl}/:id`, async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(makeAgent());
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/ag1/edit");
    await screen.findByLabelText("Nombre");

    await user.click(screen.getByLabelText("Acciones habilitadas", { selector: "button" }));
    expect(screen.getByRole("checkbox", { name: "tool_del_futuro" })).toBeChecked();
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0].enabledTools).toEqual(["create_lead", "tool_del_futuro"]);
  });

  it("reservar unidad aparece apagada en un agente existente, y el negocio la prende desde acá", async () => {
    // Ítem 175: reserve_vehicle saca una unidad del stock, así que ningún
    // agente la trae; la configurabilidad es la misma casilla que las demás.
    const bodies: Record<string, unknown>[] = [];
    server.use(
      mockBranches(),
      mockAgentDetalle({ enabledTools: ["create_opportunity"] }),
      http.patch(`${baseUrl}/:id`, async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(makeAgent());
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/ag1/edit");
    await screen.findByLabelText("Nombre");

    await user.click(screen.getByLabelText("Acciones habilitadas", { selector: "button" }));
    const reservar = screen.getByRole("checkbox", { name: "Reservar unidad" });
    expect(reservar).not.toBeChecked();
    expect(screen.getByText(/la saca para otros clientes/)).toBeInTheDocument();
    await user.click(reservar);
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0].enabledTools).toEqual(["create_opportunity", "reserve_vehicle"]);
  });

  it("B-05: para un ADMIN común el Modelo es de solo lectura", async () => {
    server.use(mockBranches(), mockAgentDetalle());
    renderForm("/agents/ag1/edit");

    const modelo = await screen.findByLabelText("Modelo");
    expect(modelo).toBeDisabled();
    expect(modelo).toHaveValue("openai/gpt-4o-mini");
  });

  it("B-05: un platform admin cambia el Modelo y se guarda por el endpoint de admin, no por el PATCH", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN", true));
    const patches: Record<string, unknown>[] = [];
    const modelos: unknown[] = [];
    server.use(
      mockBranches(),
      mockAgentDetalle(),
      http.patch(`${baseUrl}/:id`, async ({ request }) => {
        patches.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(makeAgent());
      }),
      http.put(`${env.apiUrl}/api/admin/agents/:id/model`, async ({ request }) => {
        modelos.push(await request.json());
        return HttpResponse.json(makeAgent({ modelName: "anthropic/claude-sonnet-4" }));
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/ag1/edit");

    const modelo = await screen.findByLabelText("Modelo");
    expect(modelo).toBeEnabled();
    await user.clear(modelo);
    await user.type(modelo, "anthropic/claude-sonnet-4");
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(screen.getByText("listado")).toBeInTheDocument());
    expect("modelName" in patches[0]).toBe(false);
    expect(modelos).toEqual([
      { modelProvider: "openrouter", modelName: "anthropic/claude-sonnet-4" },
    ]);
  });

  it("B-05: si el platform admin no cambió el Modelo, no llama al endpoint de admin", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN", true));
    let llamadasDeModelo = 0;
    server.use(
      mockBranches(),
      mockAgentDetalle(),
      http.patch(`${baseUrl}/:id`, () => HttpResponse.json(makeAgent())),
      http.put(`${env.apiUrl}/api/admin/agents/:id/model`, () => {
        llamadasDeModelo += 1;
        return HttpResponse.json(makeAgent());
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/ag1/edit");
    await screen.findByLabelText("Modelo");
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(screen.getByText("listado")).toBeInTheDocument());
    expect(llamadasDeModelo).toBe(0);
  });

  it("vaciar el Modelo se frena en el cliente (platform admin): borrarlo no vuelve al modelo por defecto", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN", true));
    let llamadas = 0;
    server.use(
      mockBranches(),
      mockAgentDetalle(),
      http.patch(`${baseUrl}/:id`, () => {
        llamadas += 1;
        return HttpResponse.json(makeAgent());
      }),
    );

    const user = userEvent.setup();
    renderForm("/agents/ag1/edit");

    await user.clear(await screen.findByLabelText("Modelo"));
    await user.click(screen.getByRole("button", { name: "Guardar" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/El modelo no puede quedar vacío/);
    expect(llamadas).toBe(0);
  });

  it("estado de carga y error del detalle", async () => {
    server.use(
      mockBranches(),
      http.get(`${baseUrl}/:id`, () =>
        HttpResponse.json({ error: { message: "Agente no encontrado" } }, { status: 404 }),
      ),
    );

    renderForm("/agents/ag1/edit");

    expect(await screen.findByRole("alert")).toHaveTextContent("Agente no encontrado");
  });
});

// Misma jerarquía real que app/router.tsx, igual que en AgentListPage.test.tsx.
function renderUnderAdminRoute(initialPath: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route element={<ProtectedRoute />}>
            <Route path="/companies" element={<div>lista de empresas</div>} />
            <Route element={<AdminRoute />}>
              <Route path="/agents/new" element={<AgentFormPage />} />
            </Route>
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("AgentFormPage — bajo AdminRoute", () => {
  it("un USER entrando a /agents/new es redirigido", async () => {
    useAuthMock.mockReturnValue(mockAuth("USER"));
    server.use(mockBranches());

    renderUnderAdminRoute("/agents/new");

    await waitFor(() => expect(screen.getByText("lista de empresas")).toBeInTheDocument());
    expect(screen.queryByRole("heading", { name: "Nuevo agente" })).not.toBeInTheDocument();
  });

  it("un ADMIN sí ve el formulario", async () => {
    useAuthMock.mockReturnValue(mockAuth("ADMIN"));
    server.use(mockBranches());

    renderUnderAdminRoute("/agents/new");

    expect(await screen.findByRole("heading", { name: "Nuevo agente" })).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Nivel de IA (paso C de docs/ediciones.md §10): el bloque "Cuánto hace la
// IA" se muestra SOLO en una organización ESENCIAL. En COMPLETA el formulario
// queda igual y no manda nada nuevo (el agente respeta el nivel recién con D).
// ---------------------------------------------------------------------------

describe("AgentFormPage — cuánto hace la IA", () => {
  function conEdicion(edition: "COMPLETA" | "ESENCIAL") {
    const base = mockAuth("ADMIN");
    useAuthMock.mockReturnValue({ ...base, me: { ...base.me!, edition } });
  }

  function servidor(bodies: Record<string, unknown>[]) {
    server.use(
      mockBranches(),
      http.post(baseUrl, async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(makeAgent(), { status: 201 });
      }),
    );
  }

  it("COMPLETA: no hay selector de nivel, y el POST no lleva participation ni onlyOutsideBusinessHours", async () => {
    conEdicion("COMPLETA");
    const bodies: Record<string, unknown>[] = [];
    servidor(bodies);

    const user = userEvent.setup();
    renderForm("/agents/new");
    await completarMinimo(user);

    expect(screen.queryByText("Cuánto hace la IA")).not.toBeInTheDocument();
    expect(screen.queryByRole("radiogroup", { name: "Cuánto hace la IA" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Activo")).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).not.toHaveProperty("participation");
    expect(bodies[0]).not.toHaveProperty("onlyOutsideBusinessHours");
    expect(bodies[0].isActive).toBe(true);
  });

  it("ESENCIAL, sin elegir: ningún nivel marcado, «Activo» deshabilitado, y se guarda inactivo sin nivel", async () => {
    conEdicion("ESENCIAL");
    const bodies: Record<string, unknown>[] = [];
    servidor(bodies);

    const user = userEvent.setup();
    renderForm("/agents/new");
    await completarMinimo(user);

    const grupo = screen.getByRole("radiogroup", { name: "Cuánto hace la IA" });
    for (const radio of within(grupo).getAllByRole("radio")) expect(radio).not.toBeChecked();
    expect(screen.getByLabelText("Activo")).toBeDisabled();
    expect(screen.getByLabelText("Activo")).not.toBeChecked();
    expect(
      screen.queryByLabelText("Solo fuera del horario de la sucursal"),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0].isActive).toBe(false);
    expect(bodies[0]).not.toHaveProperty("participation");
    expect(bodies[0].onlyOutsideBusinessHours).toBe(false);
  });

  it("ESENCIAL: elegir Primer contacto habilita «Activo» y el interruptor de horario, y manda los dos", async () => {
    conEdicion("ESENCIAL");
    const bodies: Record<string, unknown>[] = [];
    servidor(bodies);

    const user = userEvent.setup();
    renderForm("/agents/new");
    await completarMinimo(user);

    await user.click(screen.getByRole("radio", { name: "Primer contacto" }));
    expect(screen.getByLabelText("Activo")).toBeEnabled();
    expect(screen.getByLabelText("Activo")).toBeChecked();
    await user.click(screen.getByLabelText("Solo fuera del horario de la sucursal"));

    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0].participation).toBe("PRIMER_CONTACTO");
    expect(bodies[0].onlyOutsideBusinessHours).toBe(true);
    expect(bodies[0].isActive).toBe(true);
    expect(bodies[0]).not.toHaveProperty("participationChosenAt");
  });

  it("ESENCIAL: el interruptor de horario no viaja prendido si el nivel no es Primer contacto", async () => {
    conEdicion("ESENCIAL");
    const bodies: Record<string, unknown>[] = [];
    servidor(bodies);

    const user = userEvent.setup();
    renderForm("/agents/new");
    await completarMinimo(user);

    await user.click(screen.getByRole("radio", { name: "Primer contacto" }));
    await user.click(screen.getByLabelText("Solo fuera del horario de la sucursal"));
    await user.click(screen.getByRole("radio", { name: "Solo seguimiento" }));
    expect(
      screen.queryByLabelText("Solo fuera del horario de la sucursal"),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0].participation).toBe("SOLO_SEGUIMIENTO");
    expect(bodies[0].onlyOutsideBusinessHours).toBe(false);
  });
});

// Decisión de Rocco (2026-12-08): un agente nuevo de una clínica nace listo
// para dar turnos, y si al guardar no va a poder darlos, se avisa antes.
describe("AgentFormPage — clínica lista para dar turnos", () => {
  const SIETE = [
    "get_service_types",
    "get_availability",
    "create_booking",
    "get_contact_bookings",
    "reschedule_booking",
    "cancel_booking",
    "update_lead",
  ];

  function enClinica() {
    const base = mockAuth("ADMIN");
    useAuthMock.mockReturnValue({
      ...base,
      me: { ...base.me!, industry: "CLINICA", edition: "COMPLETA" },
    });
  }

  function servidor(bodies: Record<string, unknown>[]) {
    server.use(
      mockBranches(),
      http.post(baseUrl, async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(makeAgent(), { status: 201 });
      }),
    );
  }

  async function completarEnClinica(user: ReturnType<typeof userEvent.setup>) {
    await user.type(screen.getByLabelText("Nombre"), "Recepción");
    await user.type(screen.getByLabelText("Instrucciones"), "Contestá corto.");
    await waitFor(() => expect(screen.getByLabelText("Sede")).toBeInTheDocument());
    await chooseSelectOption(user, screen.getByLabelText("Sede"), "Sucursal Chuy");
  }

  async function tocarCanal(user: ReturnType<typeof userEvent.setup>, canal: string) {
    await user.click(screen.getByLabelText("Canales", { selector: "button" }));
    await user.click(screen.getByRole("checkbox", { name: canal }));
    await user.keyboard("{Escape}");
  }

  async function tocarAccion(user: ReturnType<typeof userEvent.setup>, accion: string) {
    await user.click(screen.getByLabelText("Acciones habilitadas", { selector: "button" }));
    await user.click(screen.getByRole("checkbox", { name: accion }));
    await user.keyboard("{Escape}");
  }

  it("un agente nuevo trae marcadas las 6 acciones de turnos y «Guardar los datos del paciente»", async () => {
    enClinica();
    server.use(mockBranches());
    const user = userEvent.setup();
    renderForm("/agents/new");

    await user.click(screen.getByLabelText("Acciones habilitadas", { selector: "button" }));
    for (const nombre of [
      "Ver prestaciones",
      "Consultar disponibilidad",
      "Dar un turno",
      "Ver turnos del paciente",
      "Reprogramar turno",
      "Cancelar turno",
      "Guardar los datos del paciente",
    ]) {
      expect(screen.getByRole("checkbox", { name: nombre })).toBeChecked();
    }
    expect(screen.getByRole("checkbox", { name: "Calificar el lead" })).not.toBeChecked();
  });

  it("con las acciones de entrada y un canal, guarda sin ventana y el POST lleva las 7", async () => {
    enClinica();
    const bodies: Record<string, unknown>[] = [];
    servidor(bodies);
    const user = userEvent.setup();
    renderForm("/agents/new");
    await completarEnClinica(user);
    await tocarCanal(user, "WhatsApp");

    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect([...(bodies[0].enabledTools as string[])].sort()).toEqual([...SIETE].sort());
    expect(screen.queryByText("Este agente no va a poder dar turnos")).not.toBeInTheDocument();
  });

  it("sin «Guardar los datos del paciente»: la ventana avisa; «Volver a editar» no guarda y «Guardar igual» sí", async () => {
    enClinica();
    const bodies: Record<string, unknown>[] = [];
    servidor(bodies);
    const user = userEvent.setup();
    renderForm("/agents/new");
    await completarEnClinica(user);
    await tocarCanal(user, "WhatsApp");
    await tocarAccion(user, "Guardar los datos del paciente");

    await user.click(screen.getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Este agente no va a poder dar turnos")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Para dar un turno necesita guardar el nombre y el apellido del paciente, y no tiene habilitada «Guardar los datos del paciente». Habilitala en Acciones habilitadas.",
      ),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Volver a editar" }));
    await waitFor(() =>
      expect(screen.queryByText("Este agente no va a poder dar turnos")).not.toBeInTheDocument(),
    );
    expect(bodies).toHaveLength(0);
    expect(screen.queryByText("listado")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await user.click(await screen.findByRole("button", { name: "Guardar igual" }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0].enabledTools).not.toContain("update_lead");
    expect(await screen.findByText("listado")).toBeInTheDocument();
  });

  it("sin «Dar un turno»: la ventana lo nombra", async () => {
    enClinica();
    servidor([]);
    const user = userEvent.setup();
    renderForm("/agents/new");
    await completarEnClinica(user);
    await tocarCanal(user, "WhatsApp");
    await tocarAccion(user, "Dar un turno");

    await user.click(screen.getByRole("button", { name: "Guardar" }));
    expect(
      await screen.findByText(
        "No tiene habilitada «Dar un turno». Si querés que agende, habilitala junto con «Consultar disponibilidad» y «Guardar los datos del paciente».",
      ),
    ).toBeInTheDocument();
  });

  it("sin canales no hay ventana: el agente no atiende a nadie", async () => {
    enClinica();
    const bodies: Record<string, unknown>[] = [];
    servidor(bodies);
    const user = userEvent.setup();
    renderForm("/agents/new");
    await completarEnClinica(user);
    await tocarAccion(user, "Dar un turno");

    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(screen.queryByText("Este agente no va a poder dar turnos")).not.toBeInTheDocument();
  });

  it("al editar se ven las acciones guardadas, no las de entrada", async () => {
    enClinica();
    server.use(
      mockBranches(),
      http.get(`${baseUrl}/ag1`, () =>
        HttpResponse.json(makeAgent({ id: "ag1", enabledTools: ["get_contact_info"] })),
      ),
    );
    const user = userEvent.setup();
    renderForm("/agents/ag1/edit");

    await user.click(await screen.findByLabelText("Acciones habilitadas", { selector: "button" }));
    expect(screen.getByRole("checkbox", { name: "Ver datos del contacto" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Dar un turno" })).not.toBeChecked();
  });

  it("una automotora sigue naciendo sin acciones", async () => {
    server.use(mockBranches());
    renderForm("/agents/new");
    expect(screen.getByLabelText("Acciones habilitadas", { selector: "button" })).toHaveTextContent(
      "Ninguna",
    );
  });
});
