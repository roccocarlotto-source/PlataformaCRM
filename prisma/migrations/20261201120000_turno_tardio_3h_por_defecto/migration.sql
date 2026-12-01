-- Turno tardío por defecto (docs/rubros.md §6.2, D8, decisión de Rocco del
-- 2026-12-01): una sede nueva de clínica arranca con "unas horas antes del
-- turno" (HORAS_ANTES) y 3 horas, en vez de "no mandar" (NO_ENVIAR) y 2.
-- Un turno dado por teléfono para el día siguiente no recibía ningún mensaje.
--
-- Solo cambia el valor por defecto de las columnas: en Postgres es un cambio
-- de catálogo, no reescribe la tabla ni toca las filas existentes. Las sedes
-- que ya tienen su fila conservan lo que tienen.
ALTER TABLE "clinic_branch_settings"
    ALTER COLUMN "late_booking_reminder" SET DEFAULT 'HORAS_ANTES',
    ALTER COLUMN "late_booking_hours_before" SET DEFAULT 3;
