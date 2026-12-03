import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { FechaYHora } from "./FechaYHora";
import { proximoCuartoDeHora } from "./cuartosDeHora";

afterEach(() => cleanup());

const a = (hhmm: string, segundos = 0) => {
  const [h, m] = hhmm.split(":").map(Number);
  return new Date(2026, 11, 3, h, m, segundos);
};

describe("proximoCuartoDeHora", () => {
  it("redondea hacia arriba al cuarto de hora", () => {
    expect(proximoCuartoDeHora(a("16:52"))).toBe("17:00");
    expect(proximoCuartoDeHora(a("17:00"))).toBe("17:00");
    expect(proximoCuartoDeHora(a("17:00", 30))).toBe("17:15");
    expect(proximoCuartoDeHora(a("09:01"))).toBe("09:15");
    expect(proximoCuartoDeHora(a("23:50"))).toBe("00:00");
  });
});

function Controlado({
  inicial = "",
  onChange = () => {},
}: {
  inicial?: string;
  onChange?: (v: string) => void;
}) {
  const [valor, setValor] = useState(inicial);
  return (
    <>
      <FechaYHora
        label="Vencimiento"
        value={valor}
        onChange={(v) => {
          setValor(v);
          onChange(v);
        }}
        ahora={() => a("16:52")}
      />
      <output data-testid="valor">{valor}</output>
    </>
  );
}

describe("FechaYHora", () => {
  it("vacío: la hora está deshabilitada; al elegir la fecha arranca en el próximo cuarto", () => {
    render(<Controlado />);
    expect(screen.getByLabelText("Vencimiento (hora)")).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Vencimiento (fecha)"), {
      target: { value: "2026-12-05" },
    });
    expect(screen.getByTestId("valor")).toHaveTextContent("2026-12-05T17:00");
    expect(screen.getByLabelText("Vencimiento (hora)")).toHaveValue("17:00");
  });

  it("la hora es una lista de 15 en 15 (96 opciones) y cambiarla conserva la fecha", async () => {
    const onChange = vi.fn();
    render(<Controlado inicial="2026-12-05T09:00" onChange={onChange} />);
    const hora = screen.getByLabelText("Vencimiento (hora)");
    expect(hora.querySelectorAll("option")).toHaveLength(96);

    await userEvent.setup().selectOptions(hora, "17:00");
    expect(onChange).toHaveBeenLastCalledWith("2026-12-05T17:00");
  });

  it("cambiar la fecha conserva la hora elegida; borrarla deja el campo vacío", () => {
    const onChange = vi.fn();
    render(<Controlado inicial="2026-12-05T10:30" onChange={onChange} />);
    const fecha = screen.getByLabelText("Vencimiento (fecha)");
    fireEvent.change(fecha, { target: { value: "2026-12-09" } });
    expect(onChange).toHaveBeenLastCalledWith("2026-12-09T10:30");
    fireEvent.change(fecha, { target: { value: "" } });
    expect(onChange).toHaveBeenLastCalledWith("");
  });

  it("una hora que no cae en un cuarto (dato viejo) se muestra y no se pierde", () => {
    render(<Controlado inicial="2026-12-05T17:10" />);
    const hora = screen.getByLabelText("Vencimiento (hora)");
    expect(hora).toHaveValue("17:10");
    expect(hora.querySelectorAll("option")).toHaveLength(97);
  });
});
