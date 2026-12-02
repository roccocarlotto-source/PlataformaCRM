import { useState } from "react";
import { Button } from "../../design-system/Button";
import { Card } from "../../design-system/Card";
import { ErrorState } from "../../design-system/ErrorState";
import { useConfirm } from "../../design-system/useConfirm";
import { useCreateOrganizacionDeQa } from "./mutations";
import type { RubroDeQa } from "./types";

// ---------------------------------------------------------------------------
// Taller QA y Clínica QA del monitoreo sintético (docs/monitoreo-sintetico.md
// §4.1). Vive en Organizaciones, que solo ve un platform admin
// (PlatformAdminRoute). Cada botón pide confirmación antes de crear: la
// organización queda para siempre marcada de QA (la base no deja cambiarlo).
// Se crean una vez, al lanzar el monitoreo; si ya existe una con ese nombre,
// el backend contesta 409 y se muestra el motivo.
// ---------------------------------------------------------------------------

const NOMBRE: Record<RubroDeQa, string> = {
  AUTOMOTORA: "Taller QA",
  CLINICA: "Clínica QA",
};

export const CONFIRMACION_DE_QA =
  "Nace en modo demo, con los datos de ejemplo de la demo y marcada de QA para siempre: esa marca no se puede sacar después. No se manda ningún mail.";

export function CrearOrganizacionesDeQa() {
  const confirm = useConfirm();
  const crear = useCreateOrganizacionDeQa();
  const [creando, setCreando] = useState<RubroDeQa | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function crearDe(rubro: RubroDeQa) {
    setAviso(null);
    setError(null);
    const ok = await confirm(`¿Crear «${NOMBRE[rubro]}»? ${CONFIRMACION_DE_QA}`);
    if (!ok) return;
    setCreando(rubro);
    try {
      const creada = await crear.mutateAsync({ rubro, input: {} });
      setAviso(
        `Se creó «${creada.organization.name}» (${creada.organization.slug}), en modo demo y de QA.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : `No pudimos crear «${NOMBRE[rubro]}».`);
    } finally {
      setCreando(null);
    }
  }

  return (
    <Card heading="Organizaciones de QA">
      <p>
        Las organizaciones contra las que conversa el monitoreo sintético. Se crean una vez, al
        lanzarlo.
      </p>
      {error ? <ErrorState>{error}</ErrorState> : null}
      {aviso ? <p role="status">{aviso}</p> : null}
      <div>
        {(["AUTOMOTORA", "CLINICA"] as const).map((rubro) => (
          <Button
            key={rubro}
            type="button"
            onClick={() => void crearDe(rubro)}
            disabled={creando !== null}
            loading={creando === rubro}
          >
            {creando === rubro ? "Creando…" : `Crear ${NOMBRE[rubro]}`}
          </Button>
        ))}
      </div>
    </Card>
  );
}
