-- ---------------------------------------------------------------------------
-- La identidad de Supabase Auth que creó cada invitación.
--
-- Al revocar una invitación, la identidad que creó el invite se borra si nadie
-- la usa (sin fila en users ni otra invitación pendiente con ese email). Sin
-- esto, quien ya había abierto el enlace quedaba con una identidad confirmada
-- sin cuenta en el CRM, y volver a invitarlo no se podía.
--
-- Nullable y sin backfill: las invitaciones de antes quedan en null y
-- revocarlas no borra nada, como hasta ahora. Sin FK: auth.users es de
-- Supabase, no de este schema.
-- ---------------------------------------------------------------------------

ALTER TABLE "invitations" ADD COLUMN "auth_user_id" UUID;
