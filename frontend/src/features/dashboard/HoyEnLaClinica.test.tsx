import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { http, HttpResponse } from "msw";
import { server } from "../../test/msw/server";
import { env } from "../../config/env";
import { makeActivity } from "../../test/activityFixtures";
import { makeBooking } from "../../test/bookingFixtures";
import { makeBranch } from "../../test/branchFixtures";
import { makeContact } from "../../test/contactFixtures";
import { makeResource } from "../../test/resourceFixtures";
import { makeServiceType } from "../../test/serviceTypeFixtures";
import { automotoraDeMe, clinicaDeMe } from "../../test/rubroFixtures";
import { DashboardPage } from "./DashboardPage";
import type { AuthContextValue } from "../../auth/AuthContext";

vi.mock("../../auth/getAccessToken", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

const useAuthMock = vi.hoisted(() => vi.fn<() => AuthContextValue>());
vi.mock("../../auth/AuthContext", () => ({ useAuth: useAuthMock }));

// ---------------------------------------------------------------------------
// UX-03: "Hoy" en el inicio de una clínica, para ADMIN y Recepción.
// ---------------------------------------------------------------------------

type Rol = "ADMIN" | "USER" | "RECEPCION";

function auth(rol: Rol, rubro: "clinica" | "automotora"): AuthContextValue {
  const me = {
    id: "u1",
    email: "a@x.com",
    fullName: "Ana",
    organizationId: "org-1",
    role: rol,
    isPlatformAdmin: false,
    canUseInternalAgent: false,
  };
  return {
    status: "authenticated",
    me: { ...me, ...(rubro === "clinica" ? clinicaDeMe("COMPLETA") : automotoraDeMe("COMPLETA")) },
    accountUnavailableReason: null,
    profileError: null,
    login: vi.fn(),
    logout: vi.fn(),
    retryProfile: vi.fn(),
  };
}

const api = (path: string) => `${env.apiUrl}/api${path}`;
const pagina = <T,>(data: T[]) => ({
  data,
  pagination: { page: 1, pageSize: 100, total: data.length, totalPages: 1 },
});

const AHORA = new Date();
const enHoras = (h: number) => new Date(AHORA.getTime() + h * 60 * 60 * 1000).toISOString();

function handlers(captura: { bookings: URL[] }) {
  return [
    http.get(api("/activities"), () =>
      HttpResponse.json(
        pagina([
          makeActivity({
            id: "t-urg",
            subject: "Conversación derivada por el agente Asistente: Ana Pérez",
            priority: "URGENTE",
            dueDate: enHoras(-0.01),
            assigneeId: "u1",
            contactId: "ct1",
          }),
          makeActivity({
            id: "t-vieja",
            subject: "Llamar",
            dueDate: enHoras(-30),
            assigneeId: "u1",
          }),
          makeActivity({ id: "t-sin", subject: "Sin fecha", assigneeId: "u1" }),
        ]),
      ),
    ),
    // La actividad reciente del ADMIN resuelve autores.
    http.get(api("/users"), () => HttpResponse.json(pagina([]))),
    http.get(api("/branches"), () =>
      HttpResponse.json(pagina([makeBranch({ id: "b1", timezone: "America/Montevideo" })])),
    ),
    http.get(api("/bookings"), ({ request }) => {
      captura.bookings.push(new URL(request.url));
      return HttpResponse.json(
        pagina([
          makeBooking({
            id: "bk1",
            contactId: "ct2",
            serviceTypeId: "st1",
            resourceId: "r1",
            startsAt: enHoras(1),
            endsAt: enHoras(1.5),
            status: "CONFIRMED",
          }),
          makeBooking({
            id: "bk2",
            contactId: "ct3",
            startsAt: enHoras(2),
            endsAt: enHoras(2.5),
            status: "CANCELLED",
          }),
        ]),
      );
    }),
    http.get(api("/contacts/:id"), ({ params }) =>
      HttpResponse.json(
        makeContact({
          id: params.id as string,
          firstName: params.id === "ct1" ? "Ana" : "Bruno",
          lastName: params.id === "ct1" ? "Pérez" : "Díaz",
        }),
      ),
    ),
    http.get(api("/resources"), () =>
      HttpResponse.json(pagina([makeResource({ id: "r1", name: "Lucía" })])),
    ),
    http.get(api("/service-types"), () =>
      HttpResponse.json(pagina([makeServiceType({ id: "st1", name: "Limpieza facial" })])),
    ),
    http.get(api("/dashboard/atencion"), () =>
      HttpResponse.json({
        periodo: { label: "diciembre 2026", start: "", end: "" },
        conversacionesNuevas: {
          total: 0,
          porCanal: { WHATSAPP: 0, WEB: 0, INSTAGRAM: 0, MESSENGER: 0, VOICE: 0 },
        },
        derivaciones: 0,
        derivacionesSinRespuesta: 0,
        consultasPendientes: { esperandoRespuesta: 0, seguimientosAgendados: 0 },
        tareasVencidas: 0,
      }),
    ),
  ];
}

function renderInicio() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => cleanup());

describe("Inicio de una clínica — Hoy (UX-03)", () => {
  for (const rol of ["ADMIN", "RECEPCION"] as const) {
    it(`${rol}: "Inicio", y Hoy con la urgente, los turnos y las tareas del día`, async () => {
      useAuthMock.mockReturnValue(auth(rol, "clinica"));
      const captura = { bookings: [] as URL[] };
      server.use(...handlers(captura));

      renderInicio();

      expect(screen.getByRole("heading", { level: 1, name: "Inicio" })).toBeInTheDocument();
      const hoy = await screen.findByRole("region", { name: "Hoy" });

      // La urgente, con su marca y el paciente.
      const urgentes = await within(hoy).findByRole("region", { name: "Urgentes" });
      expect(within(urgentes).getByText("Urgente")).toBeInTheDocument();
      expect(
        within(urgentes).getByText("Conversación derivada por el agente Asistente: Ana Pérez"),
      ).toBeInTheDocument();
      expect(await within(urgentes).findByText("Ana Pérez")).toBeInTheDocument();

      // Los números: 1 turno (el cancelado no cuenta) y 2 tareas vencidas.
      const valor = (label: string) =>
        within(hoy).getByText(label).closest("div")!.querySelector("dd")!.textContent;
      await within(hoy).findByText("Bruno Díaz");
      expect(valor("Turnos de hoy")).toBe("1");
      expect(valor("Tus tareas vencidas")).toBe("2");
      // El resumen de abajo dice su alcance: la clínica entera.
      expect(await screen.findByText("Tareas vencidas de la clínica")).toBeInTheDocument();

      // El próximo turno, con la prestación y el profesional.
      const proximos = within(hoy).getByRole("region", { name: "Próximos turnos" });
      expect(within(proximos).getByText("Limpieza facial · Lucía")).toBeInTheDocument();

      // El día va en la zona de la sede.
      const pedido = captura.bookings[0]!;
      expect(pedido.searchParams.get("from")).toBeTruthy();
      expect(pedido.searchParams.get("to")).toBeTruthy();

      expect(within(hoy).getByRole("link", { name: "Ver la agenda" })).toHaveAttribute(
        "href",
        "/agenda",
      );
      expect(within(hoy).getByRole("link", { name: "Ver mis tareas" })).toHaveAttribute(
        "href",
        "/tasks",
      );
    });
  }

  it("un USER de clínica ve Inicio sin Hoy", async () => {
    useAuthMock.mockReturnValue(auth("USER", "clinica"));
    server.use(...handlers({ bookings: [] }));
    renderInicio();
    expect(screen.getByRole("heading", { level: 1, name: "Inicio" })).toBeInTheDocument();
    await screen.findByRole("region", { name: "Resumen de atención" });
    expect(screen.queryByRole("region", { name: "Hoy" })).not.toBeInTheDocument();
  });

  it("una automotora no cambia: Dashboard y sin Hoy", async () => {
    useAuthMock.mockReturnValue(auth("ADMIN", "automotora"));
    // El resto del dashboard de la automotora no importa acá: que sus pedidos
    // respondan 404 en vez de quedar sin handler (onUnhandledRequest: error).
    server.use(http.get(api("/*"), () => new HttpResponse(null, { status: 404 })));
    renderInicio();
    expect(screen.getByRole("heading", { level: 1, name: "Dashboard" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Hoy" })).not.toBeInTheDocument();
  });
});
