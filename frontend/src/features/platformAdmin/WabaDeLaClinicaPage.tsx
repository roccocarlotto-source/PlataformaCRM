import { useState, type FormEvent } from "react";
import { PageHeader } from "../../design-system/PageHeader";
import { AYUDA } from "../guia/anclas";
import { Badge } from "../../design-system/Badge";
import { Button } from "../../design-system/Button";
import { Card } from "../../design-system/Card";
import { CopyButton } from "../../design-system/CopyButton";
import { formatDateTime } from "../../design-system/detailFormat";
import { ErrorState } from "../../design-system/ErrorState";
import { FormField } from "../../design-system/FormField";
import { LoadingState } from "../../design-system/LoadingState";
import { Notice } from "../../design-system/Notice";
import { PasswordField } from "../../design-system/PasswordField";
import { Select } from "../../design-system/Select";
import {
  useCambiarTokenDeLaAppPropia,
  useConectarAppPropiaDeLaClinica,
  useConectarWabaDeLaClinica,
  useDesconectarWabaDeLaClinica,
} from "./mutations";
import { useWabaDeLaClinica } from "./queries";
import { OrganizacionSelect } from "./SelectoresDeAgente";
import type { AltaConAppPropia, AltaDeWabaDeLaClinica } from "./types";

// ---------------------------------------------------------------------------
// La cuenta de WhatsApp (WABA) propia de una clínica
// (docs/whatsapp-alta-clinica.md). Alta manual del platform admin, de dos
// formas:
//   - Con la APP PROPIA de la clínica (la de hoy): se cargan el WABA, el ID
//     de su app, el token de su usuario del sistema y el App Secret. La
//     plataforma los valida con Meta, los guarda cifrados y devuelve UNA vez
//     la URL y el token de verificación del webhook, que se cargan en su app.
//   - Como SOCIO: la clínica nos agregó a su WABA y la cuenta está asignada
//     al System User de la plataforma. Queda para cuando la plataforma sea
//     Tech Provider.
// Una automotora no conecta: sigue con el WABA de la plataforma (el backend
// responde 400).
//
// Mismo esqueleto que Número de WhatsApp: selector de organización arriba,
// después el estado y el formulario.
// ---------------------------------------------------------------------------

type Forma = "OWN_APP" | "PARTNER";

const DATOS_VACIOS = { wabaId: "", metaAppId: "", accessToken: "", appSecret: "" };

export function WabaDeLaClinicaPage() {
  const [organizationId, setOrganizationId] = useState("");
  const [forma, setForma] = useState<Forma>("OWN_APP");
  const [datos, setDatos] = useState(DATOS_VACIOS);
  const [tokenNuevo, setTokenNuevo] = useState("");
  const [appSecretNuevo, setAppSecretNuevo] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  const [alta, setAlta] = useState<AltaDeWabaDeLaClinica | null>(null);
  // El webhook recién creado: el token de verificación se ve una sola vez.
  const [webhookNuevo, setWebhookNuevo] = useState<AltaConAppPropia["webhook"] | null>(null);
  const conexionQuery = useWabaDeLaClinica(organizationId);
  const conectar = useConectarWabaDeLaClinica();
  const conectarAppPropia = useConectarAppPropiaDeLaClinica();
  const cambiarToken = useCambiarTokenDeLaAppPropia();
  const desconectar = useDesconectarWabaDeLaClinica();

  function limpiarMensajes() {
    setError(null);
    setAviso(null);
    setAlta(null);
  }

  function elegirOrganizacion(id: string) {
    setOrganizationId(id);
    setDatos(DATOS_VACIOS);
    setTokenNuevo("");
    setAppSecretNuevo("");
    setWebhookNuevo(null);
    limpiarMensajes();
  }

  function cambiar(campo: keyof typeof DATOS_VACIOS, valor: string) {
    setDatos((anterior) => ({ ...anterior, [campo]: valor }));
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    limpiarMensajes();
    setWebhookNuevo(null);
    try {
      if (forma === "OWN_APP") {
        const resultado = await conectarAppPropia.mutateAsync({
          organizationId,
          wabaId: datos.wabaId.trim(),
          metaAppId: datos.metaAppId.trim(),
          accessToken: datos.accessToken.trim(),
          appSecret: datos.appSecret.trim(),
        });
        setAlta(resultado);
        setWebhookNuevo(resultado.webhook);
      } else {
        setAlta(await conectar.mutateAsync({ organizationId, wabaId: datos.wabaId.trim() }));
      }
      setDatos(DATOS_VACIOS);
    } catch (err) {
      setError(err instanceof Error ? err.message : "No pudimos conectar la cuenta de WhatsApp");
    }
  }

  async function handleCambiarToken() {
    limpiarMensajes();
    if (tokenNuevo.trim() === "") {
      setError("Pegá el token nuevo.");
      return;
    }
    try {
      await cambiarToken.mutateAsync({
        organizationId,
        accessToken: tokenNuevo.trim(),
        ...(appSecretNuevo.trim() !== "" ? { appSecret: appSecretNuevo.trim() } : {}),
      });
      setTokenNuevo("");
      setAppSecretNuevo("");
      setAviso("Token cambiado. El webhook sigue igual.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "No pudimos cambiar el token");
    }
  }

  async function handleDesconectar() {
    limpiarMensajes();
    setWebhookNuevo(null);
    try {
      await desconectar.mutateAsync(organizationId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "No pudimos desconectar la cuenta de WhatsApp");
    }
  }

  const conexion = conexionQuery.data ?? null;
  const activa = conexion?.status === "ACTIVE";
  const conAppPropia = activa && conexion.kind === "OWN_APP";
  const enviando = conectar.isPending || conectarAppPropia.isPending;

  return (
    <form onSubmit={handleSubmit} className="ds-form">
      <PageHeader help={AYUDA.wabaDeLaClinica} title="WhatsApp de una clínica" />
      <div className="ds-stack">
        <Card heading="Clínica">
          <div className="ds-field-grid">
            <OrganizacionSelect value={organizationId} onChange={elegirOrganizacion} />
          </div>
        </Card>

        {organizationId !== "" ? (
          <Card heading="Cuenta de WhatsApp (WABA)">
            <div className="ds-stack">
              {conexionQuery.isLoading ? <LoadingState /> : null}
              {conexionQuery.isError ? (
                <ErrorState>
                  {conexionQuery.error instanceof Error
                    ? conexionQuery.error.message
                    : "No pudimos consultar la cuenta de WhatsApp."}
                </ErrorState>
              ) : null}
              {conexionQuery.isSuccess ? (
                activa ? (
                  <p>
                    <Badge variant="success">Conectada</Badge>{" "}
                    {conAppPropia ? "Con la app propia de la clínica" : "Como socio"}. WABA{" "}
                    <code>{conexion.wabaId}</code>.
                  </p>
                ) : (
                  <p>
                    <Badge variant="neutral">Sin conectar</Badge> Usa la cuenta de la plataforma: no
                    puede activar reglas que mandan WhatsApp.
                  </p>
                )
              ) : null}

              {conAppPropia && conexion.tokenRejectedAt ? (
                <Notice tone="danger">
                  Meta rechaza el token de la clínica desde{" "}
                  {formatDateTime(conexion.tokenRejectedAt)}: no sale ningún WhatsApp suyo. Pedile
                  un token nuevo y cambialo abajo.
                </Notice>
              ) : null}

              {conAppPropia ? (
                <div className="ds-stack">
                  <p>
                    Webhook:{" "}
                    {conexion.webhookVerifiedAt ? (
                      <Badge variant="success">Verificado por Meta</Badge>
                    ) : (
                      <Badge variant="info">Sin verificar</Badge>
                    )}
                  </p>
                  {conexion.webhookUrl ? (
                    <div>
                      <label className="ds-field">
                        <span className="ds-field-label">URL del webhook</span>
                        <input
                          type="text"
                          value={conexion.webhookUrl}
                          readOnly
                          onFocus={(event) => event.currentTarget.select()}
                        />
                      </label>
                      <CopyButton text={conexion.webhookUrl} confirmLabel="¡Copiada!" />
                    </div>
                  ) : null}
                </div>
              ) : null}

              {conexionQuery.isSuccess ? (
                <div className="ds-field-grid">
                  <Select<Forma>
                    label="Forma de conectar"
                    value={forma}
                    options={[
                      { value: "OWN_APP", label: "Con la app de Meta de la clínica" },
                      { value: "PARTNER", label: "Como socio (la clínica nos suma a su cuenta)" },
                    ]}
                    onChange={(valor) => setForma(valor === "" ? "OWN_APP" : valor)}
                    required
                  />
                  <FormField label="ID de la cuenta de WhatsApp (WABA)">
                    <input
                      type="text"
                      inputMode="numeric"
                      required
                      maxLength={64}
                      placeholder="111111111111111"
                      value={datos.wabaId}
                      onChange={(event) => cambiar("wabaId", event.target.value)}
                    />
                  </FormField>
                  {forma === "OWN_APP" ? (
                    <>
                      <FormField label="ID de la app de Meta">
                        <input
                          type="text"
                          inputMode="numeric"
                          required
                          maxLength={64}
                          placeholder="222222222222222"
                          value={datos.metaAppId}
                          onChange={(event) => cambiar("metaAppId", event.target.value)}
                        />
                      </FormField>
                      <PasswordField
                        label="Token del usuario del sistema"
                        value={datos.accessToken}
                        onChange={(valor) => cambiar("accessToken", valor)}
                        autoComplete="new-password"
                        required
                      />
                      <PasswordField
                        label="App Secret de la app"
                        value={datos.appSecret}
                        onChange={(valor) => cambiar("appSecret", valor)}
                        autoComplete="new-password"
                        required
                      />
                    </>
                  ) : null}
                </div>
              ) : null}
            </div>
          </Card>
        ) : null}

        {webhookNuevo ? (
          <Card heading="Webhook de la app de la clínica">
            <div className="ds-stack">
              <Notice tone="warning">
                Es la única vez que vas a ver el token de verificación. Cargá los dos datos en la
                app de Meta de la clínica (WhatsApp → Configuración → Webhook) y suscribí los campos{" "}
                <code>messages</code> y <code>message_template_status_update</code>.
              </Notice>
              <div>
                <label className="ds-field">
                  <span className="ds-field-label">URL de devolución de llamada</span>
                  <input
                    type="text"
                    value={webhookNuevo.url}
                    readOnly
                    onFocus={(event) => event.currentTarget.select()}
                  />
                </label>
                <CopyButton text={webhookNuevo.url} confirmLabel="¡Copiada!" />
              </div>
              <div>
                <label className="ds-field">
                  <span className="ds-field-label">Token de verificación</span>
                  <input
                    type="text"
                    className="ds-secret"
                    value={webhookNuevo.verifyToken}
                    readOnly
                    onFocus={(event) => event.currentTarget.select()}
                  />
                </label>
                <CopyButton text={webhookNuevo.verifyToken} confirmLabel="¡Copiado!" />
              </div>
            </div>
          </Card>
        ) : null}

        {alta ? (
          <p>
            Cuenta conectada. Plantillas mandadas de nuevo a aprobación: {alta.reglasSincronizadas}.
            {alta.erroresDeSincronizacion.length > 0
              ? ` No se pudieron mandar ${alta.erroresDeSincronizacion.length}: ${alta.erroresDeSincronizacion
                  .map((e) => e.error)
                  .join(" · ")}`
              : ""}
          </p>
        ) : null}
        {aviso ? <p>{aviso}</p> : null}
        {error ? <ErrorState>{error}</ErrorState> : null}

        {conexionQuery.isSuccess ? (
          <div className="ds-card-actions">
            <Button type="submit" variant="primary" disabled={enviando} loading={enviando}>
              {enviando ? "Conectando…" : activa ? "Cambiar la cuenta" : "Conectar"}
            </Button>
            {activa ? (
              <Button
                type="button"
                variant="secondary"
                disabled={desconectar.isPending}
                loading={desconectar.isPending}
                onClick={() => void handleDesconectar()}
              >
                Desconectar
              </Button>
            ) : null}
          </div>
        ) : null}

        {conAppPropia ? (
          <Card heading="Cambiar el token">
            <div className="ds-stack">
              <p>
                Cuando el token de la clínica vence o se revoca. El webhook (URL y token de
                verificación) sigue igual. El App Secret solo hace falta si la clínica lo cambió.
              </p>
              <div className="ds-field-grid">
                <PasswordField
                  label="Token nuevo"
                  value={tokenNuevo}
                  onChange={setTokenNuevo}
                  autoComplete="new-password"
                />
                <PasswordField
                  label="App Secret nuevo (opcional)"
                  value={appSecretNuevo}
                  onChange={setAppSecretNuevo}
                  autoComplete="new-password"
                />
              </div>
              <div className="ds-card-actions">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={cambiarToken.isPending}
                  loading={cambiarToken.isPending}
                  onClick={() => void handleCambiarToken()}
                >
                  Cambiar el token
                </Button>
              </div>
            </div>
          </Card>
        ) : null}
      </div>
    </form>
  );
}
