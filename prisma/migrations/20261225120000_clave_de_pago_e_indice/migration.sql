-- ---------------------------------------------------------------------------
-- 1. La clave de idempotencia de los pagos: la pantalla manda una por
--    formulario abierto y el único por organización impide que el mismo pedido
--    repetido registre dos pagos. Nullable y sin backfill: los pagos de antes
--    quedan en null, y los null no chocan entre sí.
-- 2. El índice por organización de las dos tablas que no lo tenían.
--
-- Solo agrega: el código anterior a esta migración sigue funcionando igual.
-- ---------------------------------------------------------------------------

-- AlterTable
ALTER TABLE "payments" ADD COLUMN "idempotency_key" UUID;

-- CreateIndex
CREATE UNIQUE INDEX "payments_organization_id_idempotency_key_key" ON "payments"("organization_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "help_assistant_questions_organization_id_created_at_idx" ON "help_assistant_questions"("organization_id", "created_at");

-- CreateIndex
CREATE INDEX "clinic_branch_settings_organization_id_idx" ON "clinic_branch_settings"("organization_id");
