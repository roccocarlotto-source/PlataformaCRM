-- PR2 (docs/mensajes-con-opciones.md §1.6 y §3.2). Dos columnas JSON opcionales,
-- sin valor por defecto: en Postgres es un cambio de catálogo, no reescribe
-- las tablas.
--   conversations.flow_state: el estado del flujo de opciones (D1). Ids
--     internos y datos del negocio; nunca datos personales.
--   agents.options_config: la configuración de los mensajes con opciones.
--     NULL = los defaults del rubro, que nacen apagados (D11).
ALTER TABLE "conversations" ADD COLUMN "flow_state" JSONB;
ALTER TABLE "agents" ADD COLUMN "options_config" JSONB;
