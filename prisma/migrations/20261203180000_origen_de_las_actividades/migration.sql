-- ---------------------------------------------------------------------------
-- Quién originó cada actividad (decisión de Rocco del 2026-12-03).
--
-- activities.author_id no admite nulos, así que una tarea que deja el agente o
-- un proceso automático la firma una persona (el asignado, el dueño, el ADMIN
-- más antiguo). La pantalla mostraba a esa persona como autora: "por Vos" en
-- la derivación que el agente le dejó a la Recepción.
--
-- 1. El enum "ActivityOrigin" (PERSONA, AGENTE, SISTEMA) y
--    activities.origin, NOT NULL con default PERSONA: el código anterior no
--    la escribe y lo que carga una persona sigue igual.
--
-- 2. activities.agent_id: el agente que la dejó, con FK compuesta por
--    organización (NO ACTION, como toda FK anulable desde 20260821140200; los
--    agentes se borran con deleted_at) y su índice. Un CHECK impide un agente
--    en una actividad que no es del agente.
--
-- 3. Backfill, solo con criterios exactos (lo demás queda PERSONA, como se
--    veía hasta hoy):
--    - SISTEMA: las que creó una regla (source_automation_id) o un aviso de
--      servicios (source_notice_id).
--    - AGENTE: las derivaciones ("Conversación derivada por el agente
--      <nombre>: ..."), con agent_id cuando el nombre coincide con UN solo
--      agente de la organización; las notas con la marca "[Asistente] " de
--      las tools de turnos; y las notas del motivo de la oportunidad.
--    Las borradas (deleted_at) también, para que no queden dos formatos.
--
-- Escrita a mano, como el resto desde 20260821 (la shadow database no tiene
-- el schema auth). El enum, las columnas, el índice y la FK son lo que deriva
-- `prisma migrate diff` del schema.
-- ---------------------------------------------------------------------------

-- 1. El enum y la columna.
CREATE TYPE "ActivityOrigin" AS ENUM ('PERSONA', 'AGENTE', 'SISTEMA');

ALTER TABLE "activities"
  ADD COLUMN "origin" "ActivityOrigin" NOT NULL DEFAULT 'PERSONA',
  ADD COLUMN "agent_id" UUID;

-- 2. El agente: índice, FK y CHECK.
CREATE INDEX "activities_organization_id_agent_id_idx" ON "activities"("organization_id", "agent_id");

ALTER TABLE "activities" ADD CONSTRAINT "activities_agent_fkey" FOREIGN KEY ("organization_id", "agent_id") REFERENCES "agents"("organization_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

ALTER TABLE "activities" ADD CONSTRAINT "activities_agent_solo_del_agente"
  CHECK ("agent_id" IS NULL OR "origin" = 'AGENTE');

-- 3. Backfill.
UPDATE "activities"
SET "origin" = 'SISTEMA'
WHERE "source_automation_id" IS NOT NULL
   OR "source_notice_id" IS NOT NULL;

UPDATE "activities" a
SET "origin" = 'AGENTE',
    "agent_id" = (
      SELECT CASE WHEN count(*) = 1 THEN min(g."id"::text)::uuid END
      FROM "agents" g
      WHERE g."organization_id" = a."organization_id"
        AND starts_with(a."subject", 'Conversación derivada por el agente ' || g."name" || ': ')
    )
WHERE starts_with(a."subject", 'Conversación derivada por el agente ');

UPDATE "activities"
SET "origin" = 'AGENTE'
WHERE starts_with("subject", '[Asistente] ')
   OR starts_with("subject", 'Motivo de la oportunidad: el cliente ');
