import { z } from "zod";

// Extraído de invitation.controller.ts (M1): acceptInvitationRateLimiter
// necesita el mismo schema para decidir qué requests cuentan contra el
// cupo (ver rateLimit.ts) — se comparte el objeto, no se redeclaran las
// reglas. createInvitationSchema/listQuerySchema quedan donde estaban:
// nadie más los necesita compartidos.
export const acceptInvitationSchema = z.object({
  fullName: z
    .string()
    .trim()
    .min(1, "fullName es requerido")
    .max(255, "fullName no puede superar los 255 caracteres"),
  invitationId: z.string().guid("invitationId inválido").optional(),
});

// B4: el estado de la invitación al abrir la pantalla de aceptar, antes del
// formulario. Misma cadena de identidad que aceptar (verifyInvitationAcceptIdentity.ts).
export const estadoDeInvitacionSchema = z
  .object({ invitationId: z.string().guid("invitationId inválido").optional() })
  .strict();
