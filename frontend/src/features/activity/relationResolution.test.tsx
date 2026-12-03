import { describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { http, HttpResponse } from "msw";
import { server } from "../../test/msw/server";
import { env } from "../../config/env";
import { makeOpportunity } from "../../test/opportunityFixtures";
import {
  AUTOR_ASISTENTE,
  autorDeLaActividad,
  textoDelAutor,
  useOpportunityNames,
} from "./relationResolution";

vi.mock("../../auth/getAccessToken", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

function wrapperFor(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  };
}

describe("activity/relationResolution — useOpportunityNames", () => {
  it("resuelve varios ids, deduplicados, a título", async () => {
    server.use(
      http.get(`${env.apiUrl}/api/opportunities/op1`, () =>
        HttpResponse.json(makeOpportunity({ id: "op1", title: "Renovación anual" })),
      ),
      http.get(`${env.apiUrl}/api/opportunities/op2`, () =>
        HttpResponse.json(makeOpportunity({ id: "op2", title: "Expansión" })),
      ),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const { result } = renderHook(() => useOpportunityNames(["op1", "op2", "op1"]), {
      wrapper: wrapperFor(queryClient),
    });

    await waitFor(() => expect(result.current.byId.get("op1")).toBe("Renovación anual"));
    expect(result.current.byId.get("op2")).toBe("Expansión");
  });

  it("un id que falla en resolver no rompe el resto, ni aparece en byId", async () => {
    server.use(
      http.get(`${env.apiUrl}/api/opportunities/op1`, () =>
        HttpResponse.json(makeOpportunity({ id: "op1", title: "Renovación anual" })),
      ),
      http.get(`${env.apiUrl}/api/opportunities/op-borrada`, () =>
        HttpResponse.json({ error: { message: "no encontrada" } }, { status: 404 }),
      ),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const { result } = renderHook(() => useOpportunityNames(["op1", "op-borrada"]), {
      wrapper: wrapperFor(queryClient),
    });

    await waitFor(() => expect(result.current.byId.get("op1")).toBe("Renovación anual"));
    expect(result.current.byId.has("op-borrada")).toBe(false);
  });

  it("lista vacía no dispara ningún request", async () => {
    let requestCount = 0;
    server.use(
      http.get(`${env.apiUrl}/api/opportunities/:id`, () => {
        requestCount += 1;
        return HttpResponse.json(makeOpportunity());
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    renderHook(() => useOpportunityNames([]), { wrapper: wrapperFor(queryClient) });

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(requestCount).toBe(0);
  });
});

// El autor sale de origin, no de quien firma la actividad (authorId no admite
// nulos: una tarea del agente o del sistema la firma igual una persona).
describe("activity/relationResolution — autorDeLaActividad", () => {
  const viewer = { meId: "u1", isAdmin: true, names: new Map([["u2", "Persona Ejemplo"]]) };

  it("del agente: su nombre, aunque la firme quien mira u otra persona", () => {
    for (const authorId of ["u1", "u2"]) {
      expect(
        autorDeLaActividad(
          { authorId, origin: "AGENTE", agent: { name: "Asistente Centro" } },
          viewer,
        ),
      ).toBe("Asistente Centro");
    }
  });

  it("del agente sin agente conocido (las de antes): «Asistente»", () => {
    expect(autorDeLaActividad({ authorId: "u1", origin: "AGENTE", agent: null }, viewer)).toBe(
      AUTOR_ASISTENTE,
    );
    expect(autorDeLaActividad({ authorId: "u1", origin: "AGENTE" }, viewer)).toBe(AUTOR_ASISTENTE);
  });

  it("del sistema: «Automática», nunca «Vos» ni el nombre de quien la firma", () => {
    for (const authorId of ["u1", "u2"]) {
      expect(autorDeLaActividad({ authorId, origin: "SISTEMA" }, viewer)).toBe("Automática");
    }
  });

  it("de una persona: la regla de siempre", () => {
    expect(autorDeLaActividad({ authorId: "u2", origin: "PERSONA" }, viewer)).toBe(
      "Persona Ejemplo",
    );
    expect(autorDeLaActividad({ authorId: "u1", origin: "PERSONA" }, viewer)).toBe("Vos");
  });

  it("textoDelAutor: «por» salvo «Automática»", () => {
    expect(textoDelAutor("Asistente Centro")).toBe("por Asistente Centro");
    expect(textoDelAutor("Vos")).toBe("por Vos");
    expect(textoDelAutor("Automática")).toBe("Automática");
  });
});
