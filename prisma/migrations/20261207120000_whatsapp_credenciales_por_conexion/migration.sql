-- ---------------------------------------------------------------------------
-- Credenciales de WhatsApp por conexión (docs/whatsapp-alta-clinica.md).
--
-- Una clínica puede conectar su número con SU propia app de Meta: su usuario
-- del sistema, su token y el App Secret de su app. Hasta ahora la conexión
-- propia (20261115120000) solo era el modelo de socio, que opera con el token
-- de la plataforma y necesita Advanced Access en la app de la plataforma.
--
-- 1. Enum WhatsappConnectionKind y la columna kind: PARTNER (socio, lo que ya
--    existía) u OWN_APP (app propia). Default PARTNER: las filas que ya están
--    siguen siendo lo que eran, sin backfill.
--
-- 2. Las credenciales de una OWN_APP: meta_app_id (el id de su app, no es
--    secreto: lo pide la subida de la imagen de ejemplo de una plantilla con
--    encabezado IMAGE, que con la app de la clínica no puede ir al id de la
--    app de la plataforma), access_token y app_secret (TEXT,
--    CIFRADOS por la aplicación con AES-256-GCM, src/utils/encryption.ts) y
--    webhook_verify_token_hash (SHA-256 en hex del verify token del webhook de
--    la conexión). Más dos marcas de estado: webhook_verified_at y
--    token_rejected_at. Todas nullable y sin default: no reescriben la tabla.
--
-- 3. Tres CHECK (van solo acá, B-15: los CHECK no se reaplican en
--    migrate:deploy). Ninguna fila los viola al agregarlos: todas son PARTNER
--    y sin credenciales.
--      - una PARTNER no tiene credenciales;
--      - una OWN_APP no revocada tiene las cuatro;
--      - una REVOKED no tiene ninguna: al revocar se borran (decisión de Rocco
--        del 2026-12-05).
--
-- 4. RLS: la tabla pasa a guardar secretos, así que deja la política de
--    aislamiento uniforme y queda con RLS habilitada y CERO políticas
--    (deny-all), como meta_page_connections y google_calendar_connections. El
--    backend la lee con la conexión de la app (BYPASSRLS), como siempre.
--
-- Escrita a mano, como el resto desde 20260821. Al diagnóstico
-- (docs/auditoria-2026-08-21-diagnostico.sql) entran en este mismo cambio:
-- los CHECK a la fila 8 y la tabla sale de la lista de la política uniforme
-- (V-2).
-- ---------------------------------------------------------------------------

-- 1. El tipo de conexión.
CREATE TYPE "WhatsappConnectionKind" AS ENUM ('PARTNER', 'OWN_APP');

ALTER TABLE "whatsapp_business_connections"
  ADD COLUMN "kind" "WhatsappConnectionKind" NOT NULL DEFAULT 'PARTNER';

-- 2. Las credenciales de una app propia y su estado.
ALTER TABLE "whatsapp_business_connections"
  ADD COLUMN "meta_app_id" VARCHAR(64),
  ADD COLUMN "access_token" TEXT,
  ADD COLUMN "app_secret" TEXT,
  ADD COLUMN "webhook_verify_token_hash" VARCHAR(64),
  ADD COLUMN "webhook_verified_at" TIMESTAMP(3),
  ADD COLUMN "token_rejected_at" TIMESTAMP(3);

-- 3. Los invariantes de las credenciales.
ALTER TABLE "whatsapp_business_connections"
  ADD CONSTRAINT "whatsapp_business_connections_partner_sin_credenciales_check"
  CHECK (kind <> 'PARTNER' OR (meta_app_id IS NULL AND access_token IS NULL AND app_secret IS NULL AND webhook_verify_token_hash IS NULL));

ALTER TABLE "whatsapp_business_connections"
  ADD CONSTRAINT "whatsapp_business_connections_own_app_con_credenciales_check"
  CHECK (kind <> 'OWN_APP' OR status = 'REVOKED' OR (meta_app_id IS NOT NULL AND access_token IS NOT NULL AND app_secret IS NOT NULL AND webhook_verify_token_hash IS NOT NULL));

ALTER TABLE "whatsapp_business_connections"
  ADD CONSTRAINT "whatsapp_business_connections_revocada_sin_credenciales_check"
  CHECK (status <> 'REVOKED' OR (meta_app_id IS NULL AND access_token IS NULL AND app_secret IS NULL AND webhook_verify_token_hash IS NULL));

-- 4. Deny-all: RLS sigue habilitada (20261115120000) y se quita la política.
alter table public.whatsapp_business_connections enable row level security;
drop policy if exists whatsapp_business_connections_isolation on public.whatsapp_business_connections;
