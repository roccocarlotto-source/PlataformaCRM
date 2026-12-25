import { useState, type FormEvent } from "react";
import { useConfirm } from "../../design-system/useConfirm";
import { EmptyState } from "../../design-system/EmptyState";
import { Button } from "../../design-system/Button";
import { Card } from "../../design-system/Card";
import { CurrencyInput } from "../../design-system/CurrencyInput";
import { ErrorState } from "../../design-system/ErrorState";
import { FormField } from "../../design-system/FormField";
import { Select } from "../../design-system/Select";
import { formatDate } from "../opportunity/format";
import type { Opportunity } from "../opportunity/types";
import { formatMoney } from "../../design-system/currencyFormat";
import { PAYMENT_METHOD_LABEL } from "./labels";
import { useCreatePayment, useDeletePayment, useUpdatePayment } from "./mutations";
import {
  formValuesForEdit,
  formValuesForNew,
  toPaymentInput,
  validatePaymentForm,
  type PaymentFormValues,
} from "./paymentForm";
import { describirCambio } from "./historial";
import { useOpportunityPaymentChanges, useOpportunityPayments } from "./queries";
import { paymentTotals } from "./totals";
import type { Payment, PaymentMethod } from "./types";
import { LoadingState } from "../../design-system/LoadingState";
import { formatDateTime } from "../../design-system/detailFormat";

export interface PaymentSectionProps {
  opportunity: Pick<Opportunity, "id" | "amount" | "currency">;
  // PR-17: registrar y corregir un pago es de ADMIN, o del vendedor en una
  // oportunidad que tiene asignada (PR-17b: cada corrección queda en el
  // historial). Borrar, solo ADMIN.
  puedeAgregar: boolean;
  puedeCorregir: boolean;
  puedeBorrar: boolean;
}

const METHODS = Object.keys(PAYMENT_METHOD_LABEL) as PaymentMethod[];

// Qué formulario está abierto: ninguno, el de alta, o la edición de un pago.
// Uno a la vez, para que no haya dos borradores compitiendo. El alta lleva su
// clave de idempotencia: una por formulario abierto, así reintentar después de
// un corte no registra el pago dos veces, y dos pagos iguales cargados a
// propósito sí son dos.
type Editing =
  null | { mode: "create"; idempotencyKey: string } | { mode: "edit"; paymentId: string };

// ---------------------------------------------------------------------------
// Tarjeta "Pagos" de la ficha de la oportunidad (§43 de
// docs/frontend-cambios-pendientes.md), la última: el cobro cierra el proceso
// comercial, después de cotización, entrega y permuta.
//
// Se muestra SIEMPRE en edición, sin gating por estado, como Permuta: se cobra
// una seña con la oportunidad abierta y cuotas con la ganada. Es informativa:
// nada de lo que se carga acá bloquea la entrega ni el cierre.
//
// El historial se pide aparte (GET /payments?opportunityId=), más nuevo
// primero. Alta y edición en un formulario inline; borrar pide
// window.confirm. El total "Pagado / Saldo" se calcula en el cliente
// (totals.ts) y solo suma los pagos en la moneda ACTUAL de la oportunidad.
//
// PR-17: quién escribe lo decide OpportunityFormPage (puedeAgregar,
// puedeCorregir, puedeBorrar), con la misma regla que el backend. Sin
// permiso, el botón no está.
// ---------------------------------------------------------------------------
export function PaymentSection({
  opportunity,
  puedeAgregar,
  puedeCorregir,
  puedeBorrar,
}: PaymentSectionProps) {
  const confirm = useConfirm();
  const paymentsQuery = useOpportunityPayments(opportunity.id);
  const createMutation = useCreatePayment(opportunity.id);
  const updateMutation = useUpdatePayment(opportunity.id);
  const deleteMutation = useDeletePayment(opportunity.id);

  const [editing, setEditing] = useState<Editing>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const payments = paymentsQuery.data?.data ?? [];
  const truncated =
    paymentsQuery.data !== undefined && paymentsQuery.data.pagination.total > payments.length;
  const isBusy = createMutation.isPending || updateMutation.isPending || deleteMutation.isPending;

  async function handleCreate(values: PaymentFormValues, idempotencyKey: string) {
    setActionError(null);
    try {
      await createMutation.mutateAsync({ input: toPaymentInput(values), idempotencyKey });
      setEditing(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "No pudimos guardar el pago");
    }
  }

  async function handleUpdate(payment: Payment, values: PaymentFormValues) {
    setActionError(null);
    try {
      await updateMutation.mutateAsync({ id: payment.id, input: toPaymentInput(values) });
      setEditing(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "No pudimos guardar el pago");
    }
  }

  async function handleDelete(payment: Payment) {
    if (
      !(await confirm(`¿Eliminar este pago de ${formatMoney(payment.amount, payment.currency)}?`, {
        confirmLabel: "Eliminar",
        danger: true,
      }))
    ) {
      return;
    }
    setActionError(null);
    try {
      await deleteMutation.mutateAsync(payment.id);
      if (editing?.mode === "edit" && editing.paymentId === payment.id) setEditing(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "No pudimos borrar el pago");
    }
  }

  function openForm(next: Editing) {
    setActionError(null);
    setEditing(next);
  }

  const totals = paymentTotals(payments, opportunity);

  return (
    <div className="ds-form ds-stack ds-payment-section">
      <Card heading="Pagos" aria-label="Pagos">
        <div className="ds-payment">
          {paymentsQuery.isError ? (
            <ErrorState>
              No pudimos cargar los pagos
              {paymentsQuery.error instanceof Error ? `: ${paymentsQuery.error.message}` : "."}
            </ErrorState>
          ) : paymentsQuery.isLoading ? (
            <LoadingState variant="lines" count={2} />
          ) : (
            <>
              {payments.length === 0 ? (
                <EmptyState>Todavía no se registraron pagos.</EmptyState>
              ) : (
                <ul className="ds-payment-list" aria-label="Pagos registrados">
                  {payments.map((payment) =>
                    editing?.mode === "edit" && editing.paymentId === payment.id ? (
                      <li key={payment.id}>
                        <PaymentForm
                          initialValues={formValuesForEdit(payment)}
                          submitLabel="Guardar"
                          isSubmitting={updateMutation.isPending}
                          onSubmit={(values) => handleUpdate(payment, values)}
                          onCancel={() => openForm(null)}
                        />
                      </li>
                    ) : (
                      <li key={payment.id} className="ds-payment-row">
                        <span className="ds-payment-data">
                          {formatDate(payment.paidAt)} ·{" "}
                          {formatMoney(payment.amount, payment.currency)} ·{" "}
                          {PAYMENT_METHOD_LABEL[payment.method]}
                        </span>
                        <span className="ds-payment-row-actions">
                          {puedeCorregir ? (
                            <Button
                              disabled={isBusy}
                              aria-label={`Editar el pago de ${formatMoney(payment.amount, payment.currency)} del ${formatDate(payment.paidAt)}`}
                              onClick={() => openForm({ mode: "edit", paymentId: payment.id })}
                            >
                              Editar
                            </Button>
                          ) : null}
                          {puedeBorrar ? (
                            <Button
                              variant="danger"
                              disabled={isBusy}
                              loading={
                                deleteMutation.isPending && deleteMutation.variables === payment.id
                              }
                              aria-label={`Eliminar el pago de ${formatMoney(payment.amount, payment.currency)} del ${formatDate(payment.paidAt)}`}
                              onClick={() => handleDelete(payment)}
                            >
                              Eliminar
                            </Button>
                          ) : null}
                        </span>
                      </li>
                    ),
                  )}
                </ul>
              )}

              <p className="ds-payment-total">
                Pagado: {formatMoney(totals.paid, opportunity.currency)} de{" "}
                {formatMoney(opportunity.amount, opportunity.currency)} · Saldo:{" "}
                {formatMoney(totals.balance, opportunity.currency)}
              </p>
              {totals.excludedCount > 0 ? (
                <p className="ds-hint">
                  {totals.excludedCount === 1
                    ? "1 pago en otra moneda no incluido en el total."
                    : `${totals.excludedCount} pagos en otra moneda no incluidos en el total.`}
                </p>
              ) : null}
              {truncated ? (
                <p className="ds-hint">
                  Se muestran los {payments.length} pagos más recientes: el total solo suma esos.
                </p>
              ) : null}
            </>
          )}

          {editing?.mode === "create" ? (
            <PaymentForm
              initialValues={formValuesForNew()}
              submitLabel="Agregar"
              isSubmitting={createMutation.isPending}
              onSubmit={(values) => handleCreate(values, editing.idempotencyKey)}
              onCancel={() => openForm(null)}
            />
          ) : puedeAgregar ? (
            <div>
              <Button
                variant="primary"
                disabled={isBusy || paymentsQuery.isError}
                onClick={() => openForm({ mode: "create", idempotencyKey: crypto.randomUUID() })}
              >
                Agregar pago
              </Button>
            </div>
          ) : null}
        </div>
        {actionError ? <ErrorState>{actionError}</ErrorState> : null}
        <PaymentHistory opportunityId={opportunity.id} />
      </Card>
    </div>
  );
}

// Historial de pagos (PR-17b): quién registró, corrigió o eliminó cada pago,
// cuándo, y el valor de antes. <details> nativo, como el historial de
// cotizaciones: cerrado no pide nada al backend.
function PaymentHistory({ opportunityId }: { opportunityId: string }) {
  const [abierto, setAbierto] = useState(false);
  const changesQuery = useOpportunityPaymentChanges(opportunityId, abierto);
  const changes = changesQuery.data?.data ?? [];

  return (
    <details onToggle={(event) => setAbierto(event.currentTarget.open)}>
      <summary>Historial de cambios</summary>
      {changesQuery.isError ? (
        <ErrorState>
          No pudimos cargar el historial
          {changesQuery.error instanceof Error ? `: ${changesQuery.error.message}` : "."}
        </ErrorState>
      ) : changesQuery.isLoading ? (
        <LoadingState variant="lines" count={2} />
      ) : changes.length === 0 ? (
        <p className="ds-hint">Todavía no hay cambios registrados.</p>
      ) : (
        <ul aria-label="Historial de cambios de los pagos">
          {changes.map((change) => (
            <li key={change.id}>
              {formatDateTime(change.changedAt)} · {change.changedBy.fullName} ·{" "}
              {describirCambio(change)}
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

interface PaymentFormProps {
  initialValues: PaymentFormValues;
  submitLabel: string;
  isSubmitting: boolean;
  onSubmit: (values: PaymentFormValues) => Promise<void>;
  onCancel: () => void;
}

// <form> propio para que Enter guarde. No está anidado: la sección vive fuera
// del <form> de la oportunidad.
function PaymentForm({
  initialValues,
  submitLabel,
  isSubmitting,
  onSubmit,
  onCancel,
}: PaymentFormProps) {
  const [values, setValues] = useState(initialValues);
  const [validationError, setValidationError] = useState<string | null>(null);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const error = validatePaymentForm(values);
    setValidationError(error);
    if (error) return;
    void onSubmit(values);
  }

  return (
    <form className="ds-payment-form" aria-label="Pago" onSubmit={handleSubmit}>
      <div className="ds-payment-fields">
        <FormField label={<span className="ds-required">Monto</span>}>
          <CurrencyInput
            value={values.amount}
            onChange={(amount) => setValues((current) => ({ ...current, amount }))}
          />
        </FormField>
        {/* Suelto, sin FormField: Select trae su propio <label htmlFor> y
            FormField ES un <label> (mismo trato que UserSelect y compañía en
            los formularios). */}
        <Select
          label="Método"
          required
          value={values.method}
          options={METHODS.map((method) => ({
            value: method,
            label: PAYMENT_METHOD_LABEL[method],
          }))}
          onChange={(method) => {
            if (method) setValues((current) => ({ ...current, method }));
          }}
        />
        <FormField label={<span className="ds-required">Fecha</span>}>
          <input
            type="date"
            value={values.paidAt}
            onChange={(event) =>
              setValues((current) => ({ ...current, paidAt: event.target.value }))
            }
          />
        </FormField>
      </div>
      {validationError ? <ErrorState>{validationError}</ErrorState> : null}
      <div className="ds-payment-form-actions">
        <Button type="submit" variant="primary" disabled={isSubmitting} loading={isSubmitting}>
          {isSubmitting ? "Guardando…" : submitLabel}
        </Button>
        <Button disabled={isSubmitting} onClick={onCancel}>
          Cancelar
        </Button>
      </div>
    </form>
  );
}
