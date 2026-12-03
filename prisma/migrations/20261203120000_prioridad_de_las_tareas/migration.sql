-- ---------------------------------------------------------------------------
-- QA-P-01 (decisión de Rocco del 2026-12-03): la prioridad de una tarea.
--
-- Hasta acá una urgencia de salud se marcaba con el prefijo "URGENTE · " en el
-- asunto y vencía en el acto. "Mis tareas" ordena las vencidas de la más vieja
-- a la más nueva, así que la urgencia quedaba última y con el mismo aspecto
-- que una de rutina.
--
-- 1. El enum "ActivityPriority" (NORMAL, URGENTE) y activities.priority,
--    NOT NULL con default NORMAL. Aditiva: el código anterior no la lee ni la
--    escribe, y toda fila nueva sin el campo queda NORMAL.
--
-- 2. Backfill: las tareas con el prefijo "URGENTE · " pasan a URGENTE, y se
--    les saca el prefijo del asunto (desde ahora la urgencia la dice la marca
--    "Urgente" de la pantalla, no el texto). Solo filas con ese prefijo exacto;
--    las borradas (deleted_at) también, para que no queden dos formatos.
--
-- Escrita a mano, como el resto desde 20260821 (la shadow database no tiene
-- el schema auth). El enum y la columna son lo que deriva `prisma migrate
-- diff` del schema.
-- ---------------------------------------------------------------------------

-- 1. El enum y la columna.
CREATE TYPE "ActivityPriority" AS ENUM ('NORMAL', 'URGENTE');

ALTER TABLE "activities"
  ADD COLUMN "priority" "ActivityPriority" NOT NULL DEFAULT 'NORMAL';

-- 2. Las urgencias de antes: prioridad y asunto sin el prefijo.
UPDATE "activities"
SET "priority" = 'URGENTE',
    "subject" = substr("subject", char_length('URGENTE · ') + 1)
WHERE "subject" LIKE 'URGENTE · %';
