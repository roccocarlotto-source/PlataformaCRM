-- PR1 (docs/mensajes-con-opciones.md §1.4): la opción tocada y los mensajes con
-- opciones. Tres columnas opcionales, sin valor por defecto: en Postgres es un
-- cambio de catálogo, no reescribe la tabla. Sin índices: nadie busca por
-- ellas todavía.
--   option_id: el id de la opción que tocó el contacto (o el payload del
--     botón de una plantilla). Nunca datos personales (utils/opcionesDeWhatsapp.ts).
--   reply_to_external_id: el wamid del mensaje al que respondió (context.id).
--   options: las opciones de un mensaje saliente (tipo, ids y títulos).
ALTER TABLE "messages" ADD COLUMN "option_id" VARCHAR(256);
ALTER TABLE "messages" ADD COLUMN "reply_to_external_id" VARCHAR(255);
ALTER TABLE "messages" ADD COLUMN "options" JSONB;
