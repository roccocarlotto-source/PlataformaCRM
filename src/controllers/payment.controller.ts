import type { Response } from "express";
import { z } from "zod";
import { estricto, mensajesDeTipo } from "../utils/erroresDeZod";
import {
  createPayment,
  deletePayment,
  getPaymentById,
  listPaymentChangesByOpportunity,
  listPaymentsByOpportunity,
  updatePayment,
} from "../services/payment.service";
import { assertPuedeOperarLaOportunidad } from "../services/permisosEnLaOportunidad";
import type { AuthenticatedRequest } from "../types/auth";
import { AppError } from "../utils/AppError";
import { asyncHandler } from "../utils/asyncHandler";
import { MAX_AMOUNT, RANGO_DE_FECHAS, parseOrThrow } from "../utils/validation";

const idParamSchema = z.string().guid("id inválido");

// Opcional, y en un header y no en el body: el body es estricto, y así una
// pantalla que la manda funciona también contra un backend que no la conoce.
const idempotencyKeySchema = z.string().guid("Idempotency-Key debe ser un UUID").optional();

// z.number() y NO z.coerce.number(), mismo motivo que Opportunity.amount
// (M-9): el body es JSON, y coerce convertiría un null en 0 sin avisar.
//
// El mínimo es 0.01 y no `.positive()`: Decimal(14, 2) redondea a dos
// decimales, así que un 0.004 pasaría un "> 0" de zod, llegaría a Postgres
// como 0.00 y el CHECK payments_amount_positive_check lo devolvería como 500.
// Con 0.01 el borde y la base dicen lo mismo.
const amountSchema = z
  .number(mensajesDeTipo({ requerido: "amount es requerido", tipo: "amount debe ser un número" }))
  .min(0.01, "amount debe ser mayor a 0")
  .max(MAX_AMOUNT, "amount supera el máximo permitido");

const methodSchema = z.enum(["CASH", "TRANSFER", "CARD", "CHECK", "OTHER"], {
  error: () => "method debe ser CASH, TRANSFER, CARD, CHECK u OTHER",
});

// Fecha sola ("2026-09-30"), obligatoria. No z.coerce.date() a secas:
// coerce convierte null en 1970-01-01 y acepta un timestamp con hora, y
// new Date("2026-02-30") no falla sino que corre al 2 de marzo. Se exige el
// formato YYYY-MM-DD y que la fecha exista de verdad (ida y vuelta igual).
const paidAtSchema = z
  .string(
    mensajesDeTipo({
      requerido: "paidAt es requerido",
      tipo: "paidAt debe ser una fecha YYYY-MM-DD",
    }),
  )
  .regex(/^\d{4}-\d{2}-\d{2}$/, "paidAt debe ser una fecha YYYY-MM-DD")
  .transform((value, ctx) => {
    const date = new Date(`${value}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
      ctx.addIssue({ code: "custom", message: "paidAt no es una fecha válida" });
      return z.NEVER;
    }
    if (date < RANGO_DE_FECHAS.desde || date > RANGO_DE_FECHAS.hasta) {
      ctx.addIssue({ code: "custom", message: "paidAt tiene que estar entre 1900 y 2100" });
      return z.NEVER;
    }
    return date;
  });

// Exportados para fijar con tests unitarios (sin base) qué rechaza el borde:
// ver payment.controller.test.ts.
//
// Sin currency, a propósito: es la FOTO de la moneda de la oportunidad y la
// pone el service (payment.service.ts). Sin paidAt opcional: la fecha de hoy
// la precarga el frontend, no un default escondido acá.
export const createPaymentSchema = z
  .object({
    opportunityId: z
      .string(mensajesDeTipo({ requerido: "opportunityId es requerido" }))
      .guid("opportunityId inválido"),
    amount: amountSchema,
    method: methodSchema,
    paidAt: paidAtSchema,
  })
  .apply(estricto("campo no permitido en el pago"));

// opportunityId y currency NO son editables: .strict() los rechaza con 400 en
// vez de ignorarlos en silencio, para que nadie crea que movió un pago de
// oportunidad o le cambió la moneda.
export const updatePaymentSchema = z
  .object({
    amount: amountSchema,
    method: methodSchema,
    paidAt: paidAtSchema,
  })
  .partial()
  .apply(estricto("campo no permitido en el pago: solo se editan amount, method y paidAt"))
  .refine((data) => Object.keys(data).length > 0, {
    message: "Debe enviar al menos un campo para actualizar",
  });

const listQuerySchema = z.object({
  // Obligatorio: el historial es de UNA oportunidad. No hay listado global de
  // pagos.
  opportunityId: z
    .string(mensajesDeTipo({ requerido: "opportunityId es requerido" }))
    .guid("opportunityId inválido"),
  // Tope de cordura, el mismo que el resto de los listados — B-21.
  page: z.coerce.number().int().positive().max(10_000).default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(50),
});

export const listPaymentsHandler = asyncHandler<AuthenticatedRequest>(
  async (req, res: Response) => {
    const query = parseOrThrow(listQuerySchema, req.query);
    const result = await listPaymentsByOpportunity(req.auth.organizationId, query);
    res.status(200).json(result);
  },
);

// GET /payments/changes?opportunityId= — el historial de pagos (PR-17b):
// altas, correcciones y borrados, con quién y cuándo. Misma query que el
// listado de pagos.
export const listPaymentChangesHandler = asyncHandler<AuthenticatedRequest>(
  async (req, res: Response) => {
    const query = parseOrThrow(listQuerySchema, req.query);
    const result = await listPaymentChangesByOpportunity(req.auth.organizationId, query);
    res.status(200).json(result);
  },
);

export const getPaymentHandler = asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
  const id = parseOrThrow(idParamSchema, req.params.id);
  const payment = await getPaymentById(req.auth.organizationId, id);
  res.status(200).json(payment);
});

export const createPaymentHandler = asyncHandler<AuthenticatedRequest>(
  async (req, res: Response) => {
    const input = parseOrThrow(createPaymentSchema, req.body);
    const idempotencyKey = parseOrThrow(idempotencyKeySchema, req.get("idempotency-key"));
    // PR-17: un USER registra pagos solo en las oportunidades que tiene
    // asignadas. Borrar sigue siendo de ADMIN (payment.routes.ts).
    await assertPuedeOperarLaOportunidad(req.auth, req.auth.organizationId, input.opportunityId);
    const payment = await createPayment(req.auth.organizationId, req.auth.userId, {
      ...input,
      idempotencyKey,
    });
    res.status(201).json(payment);
  },
);

export const updatePaymentHandler = asyncHandler<AuthenticatedRequest>(
  async (req, res: Response) => {
    const id = parseOrThrow(idParamSchema, req.params.id);
    if (typeof req.body !== "object" || req.body === null || Array.isArray(req.body)) {
      throw new AppError("Debe enviar al menos un campo para actualizar", 400);
    }
    const input = parseOrThrow(updatePaymentSchema, req.body);
    // PR-17b: un USER corrige pagos de las oportunidades que tiene asignadas;
    // cada corrección queda en el historial con el valor de antes.
    if (req.auth.role !== "ADMIN") {
      const actual = await getPaymentById(req.auth.organizationId, id);
      await assertPuedeOperarLaOportunidad(req.auth, req.auth.organizationId, actual.opportunityId);
    }
    const payment = await updatePayment(req.auth.organizationId, req.auth.userId, id, input);
    res.status(200).json(payment);
  },
);

export const deletePaymentHandler = asyncHandler<AuthenticatedRequest>(
  async (req, res: Response) => {
    const id = parseOrThrow(idParamSchema, req.params.id);
    await deletePayment(req.auth.organizationId, req.auth.userId, id);
    res.status(204).send();
  },
);
