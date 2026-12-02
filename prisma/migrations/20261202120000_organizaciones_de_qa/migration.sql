-- ---------------------------------------------------------------------------
-- PR 1 del monitoreo sintético (docs/monitoreo-sintetico.md §10, decisión P7
-- de Rocco del 2026-12-01): la marca de organización de QA.
--
-- 1. organizations.is_qa: Taller QA y Clínica QA, las organizaciones contra
--    las que conversan los clientes simulados. Default false, sin backfill:
--    ninguna organización existente es de QA.
--
-- 2. CHECK organizations_qa_es_demo_check: una organización de QA es siempre
--    demo (is_demo). Así todo envío a WhatsApp o Meta se simula, y salir del
--    modo demo con un UPDATE a mano falla. Va solo acá (B-15: los CHECK no se
--    reaplican en migrate:deploy). Ninguna fila lo viola al agregarlo: todas
--    tienen is_qa = false.
--
-- 3. Trigger trg_organizations_is_qa_inmutable (BEFORE UPDATE OF is_qa): la
--    marca se fija al crear la organización y no cambia nunca. Una
--    organización de cliente no puede volverse de QA, ni desde la aplicación
--    ni con un UPDATE a mano; para hacerlo habría que borrar el trigger a
--    propósito (y verify:schema lo marcaría). Se repite en
--    prisma/sql/manual_constraints.sql, que lo reaplica en cada
--    `npm run migrate:deploy`.
--
-- Escrita a mano, como el resto desde 20260821 (la shadow database no tiene
-- el schema auth). La columna es lo que deriva `prisma migrate diff` del
-- schema; el CHECK y el trigger, lo que el DSL no expresa.
--
-- Al diagnóstico (docs/auditoria-2026-08-21-diagnostico.sql) entran en este
-- mismo cambio: el CHECK a la fila 8 y el trigger a la fila 9.
-- ---------------------------------------------------------------------------

-- 1. La columna.
ALTER TABLE "organizations" ADD COLUMN "is_qa" BOOLEAN NOT NULL DEFAULT false;

-- 2. Una de QA es siempre demo.
ALTER TABLE "organizations"
  ADD CONSTRAINT "organizations_qa_es_demo_check" CHECK (NOT is_qa OR is_demo);

-- 3. La marca no cambia después del INSERT (copia en manual_constraints.sql).
create or replace function public.organizations_is_qa_inmutable()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'organizations.is_qa no se puede cambiar después de crear la organización'
    using errcode = 'check_violation';
end;
$$;

drop trigger if exists trg_organizations_is_qa_inmutable on public.organizations;

create trigger trg_organizations_is_qa_inmutable
before update of is_qa on public.organizations
for each row
when (old.is_qa is distinct from new.is_qa)
execute function public.organizations_is_qa_inmutable();
