-- ---------------------------------------------------------------------------
-- Diagnóstico de la auditoría del 2026-08-21
--
-- SOLO LECTURA. No crea, no modifica y no borra nada. Se puede correr en
-- producción sin riesgo.
--
-- Cómo usarlo:
--   Supabase → SQL Editor → New query → pegar todo → Run.
--   Devuelve una sola tabla con una fila por chequeo.
--
-- Responde las verificaciones pendientes de la sección 8 de
-- docs-privados/auditoria-2026-08-21.md (local, no está en GitHub):
--   V-1 → ¿C-1 es explotable hoy?
--   V-2 → ¿cuáles de los 34 objetos de DDL existen en la base real?
--   V-3 → ¿el rol de la app realmente bypassea RLS?
--
-- ---------------------------------------------------------------------------
-- MÉTODO: las 12 filas afirmadas comparan SEMÁNTICA, no existencia
--
-- Revisión del 2026-08-25. Hasta entonces la mayoría de los chequeos afirmados
-- preguntaban si un objeto EXISTÍA CON CIERTO NOMBRE, no si hacía lo que dice
-- que hace. Un índice recreado sin su predicado parcial, un CHECK reescrito
-- como `check (true)`, una política de RLS con `using (true)`, una FK apuntando
-- al padre equivocado: los cuatro pasaban.
--
-- Ahora cada afirmación compara contra la definición completa. Dos técnicas,
-- según lo que el catálogo ofrezca:
--
--   a) Valores de catálogo, sin texto renderizado (filas 11, 12, 14 y 16):
--      confupdtype, confdeltype, confmatchtype, conkey/confkey e indkey
--      resueltos a nombres de columna, y opcname para la clase de operadores.
--      No hay ambigüedad de formato posible.
--   b) La salida de pg_get_indexdef / pg_get_constraintdef / pg_get_triggerdef
--      —la normalización que hace el propio Postgres— comparada contra la
--      definición esperada, pasando LAS DOS por el mismo normalizador.
--
-- EL NORMALIZADOR, y por qué existe. Postgres reconstruye las expresiones desde
-- el árbol sintáctico, no desde el texto original: agrega paréntesis, califica
-- esquemas y hace explícitos los casts. `lower(email)` sobre una columna
-- varchar vuelve como `lower((email)::text)`. Comparar contra el texto que uno
-- escribió falla por eso, y aflojar la comparación hasta que pase es cómo se
-- llega a un chequeo que no verifica nada. La salida se normaliza sacando:
--
--   1. los casts explícitos (lista cerrada de tipos, incluidos los enums
--      entre comillas — nunca un patrón abierto, que se comería la expresión);
--   2. la calificación `public.`, que depende del search_path del momento;
--   3. espacios y paréntesis, y se pasa todo a minúsculas.
--
-- LÍMITE CONOCIDO: sacar los paréntesis pierde la asociatividad, así que
-- `a AND (b OR c)` y `(a AND b) OR c` normalizan igual. Ninguno de los
-- predicados de acá tiene esa forma —son conjunciones de comparaciones
-- simples— y se prefirió esta pérdida acotada antes que depender de acertarle
-- a la parentización exacta que elige Postgres, que es justamente la clase de
-- fragilidad que esta revisión vino a sacar. Si alguna vez se agrega un
-- predicado con OR mezclado, este chequeo deja de distinguirlo.
--
-- Cuando una afirmación falla, el resultado incluye la definición REAL además
-- del nombre del objeto: el mensaje tiene que alcanzar para arreglarlo sin
-- volver a la base.
--
-- EL NORMALIZADOR ESTÁ COPIADO 13 VECES, y las 13 tienen que ser IDÉNTICAS.
-- Postgres no deja declarar una función en una sentencia de solo lectura, y
-- este archivo tiene que seguir siendo una sola sentencia pegable en el SQL
-- Editor, así que la repetición es el precio. Una copia que diverja convierte
-- esa fila en un chequeo distinto del que dice ser — y en la primera versión de
-- este archivo eso ya pasó: la fila 15 tenía dos reemplazos en vez de tres.
--
-- src/lib/schema-diagnostic.integration-test.ts cuenta las apariciones, afirma
-- el número EXACTO, y afirma además que no queda en el archivo ninguna otra
-- secuencia de reemplazos anidados fuera de las dos calificaciones de regclass
-- de las filas 14 y 16. Agregar una copia, modificar una, o inventar una variante,
-- rompe ese test.
--
-- DEUDA OPCIONAL: reordenar el cuerpo como CTE para que el normalizador aparezca
-- una sola vez. Ese test ya cerró el riesgo, así que lo que queda es estética, y
-- la CTE tendría que abstraer sobre cuatro formas de comparación genuinamente
-- distintas — no se hace hasta que haya con qué probarla.
--
-- REGLA cuando una fila falla: la corrección es poner en `esperado` lo que la
-- base devolvió de verdad. Nunca aflojar el normalizador, nunca agregar un tipo
-- a la lista de casts para que pase, nunca tocar el esquema. Un `esperado` mal
-- transcrito es un bug de una línea; un normalizador aflojado es exactamente
-- cómo se llegó al `ilike` de una subcadena que esta revisión vino a sacar.
-- ---------------------------------------------------------------------------

select n, chequeo, resultado, esperado
from (

  -- V-1 ─ ¿PostgREST puede escribir? Este es el chequeo que decide C-1.
  --
  -- has_table_privilege, no information_schema.role_table_grants. La vista solo
  -- lista las ACL cuyo grantee es literalmente 'anon' o 'authenticated', así que
  -- un `GRANT INSERT ... TO PUBLIC` —que les da el privilegio a los dos igual—
  -- era INVISIBLE para el chequeo anterior: decía "ninguno" con PostgREST
  -- abierto de par en par. has_table_privilege responde la pregunta semántica
  -- ("¿puede este rol escribir en esta tabla?") e incluye PUBLIC, la herencia
  -- por membresía de rol y el WITH GRANT OPTION.
  --
  -- La vista tenía además un límite propio: solo muestra privilegios donde el
  -- rol de la conexión es grantor, grantee o miembro de alguno. Con el rol de
  -- DATABASE_URL en producción eso no está garantizado, y lo que no se ve pasa
  -- como "ninguno".
  select 1 as n,
    'V-1 · Escritura de anon/authenticated sobre public' as chequeo,
    coalesce(string_agg(distinct r.rol || ':' || t.relname || ':' || p.priv, ', '), 'ninguno') as resultado,
    'ninguno — si aparece INSERT/UPDATE/DELETE, C-1 es explotable hoy' as esperado
  from pg_class t
  join pg_namespace ns on ns.oid = t.relnamespace
  cross join (select rolname as rol from pg_roles where rolname in ('anon', 'authenticated')) r
  cross join (values ('INSERT'::text), ('UPDATE'), ('DELETE')) as p(priv)
  where ns.nspname = 'public'
    and t.relkind in ('r', 'p', 'v', 'm', 'f')
    and has_table_privilege(r.rol, t.oid, p.priv)

  union all

  -- V-1b ─ Lectura. Aunque la escritura esté cerrada, la lectura directa
  -- expone filas soft-deleted y emails de invitaciones a cualquier USER.
  select 2,
    'V-1b · Lectura de anon/authenticated sobre public',
    coalesce(string_agg(distinct r.rol || ':' || t.relname, ', '), 'ninguno'),
    'ninguno si se aplica la opción A de C-1'
  from pg_class t
  join pg_namespace ns on ns.oid = t.relnamespace
  cross join (select rolname as rol from pg_roles where rolname in ('anon', 'authenticated')) r
  where ns.nspname = 'public'
    and t.relkind in ('r', 'p', 'v', 'm', 'f')
    and has_table_privilege(r.rol, t.oid, 'SELECT')

  union all

  -- V-3 ─ Premisa de toda la sección 5 de authentication-architecture.md.
  select 3,
    'V-3 · Roles con BYPASSRLS',
    coalesce(string_agg(rolname, ', '), 'ninguno'),
    'el rol de DATABASE_URL debería estar acá'
  from pg_roles
  where rolbypassrls and rolname not like 'pg\_%'

  union all

  -- V-2 ─ RLS habilitada.
  select 4,
    'V-2 · Tablas de public SIN row level security',
    coalesce(string_agg(c.relname, ', '), 'ninguna'),
    'a lo sumo _prisma_migrations'
  from pg_class c
  join pg_namespace ns on ns.oid = c.relnamespace
  where ns.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity

  union all

  -- V-2 ─ Las políticas de RLS, comparadas por DEFINICIÓN.
  --
  -- Antes esto era `count(*) = 12`. Un conteo no dice nada sobre aislamiento:
  -- borrar contacts_isolation y agregar una política `using (true)` deja el
  -- conteo en 12 y el chequeo en verde con la base abierta. Peor todavía,
  -- cambiar `using (organization_id = current_organization_id())` por
  -- `using (true)` ni siquiera mueve el conteo.
  --
  -- El FULL OUTER JOIN atrapa las dos direcciones: una política esperada que
  -- falta o cambió (a.firma is null) y una política que existe sin estar en la
  -- lista (e.firma is null). Es lo que el conteo pretendía cubrir, hecho de
  -- verdad.
  --
  -- La firma incluye permissive y roles a propósito: una política RESTRICTIVE,
  -- o una acotada con `TO authenticated`, cambian su semántica sin tocar la
  -- expresión.
  select 5,
    'V-2 · Políticas RLS que faltan, sobran o cambiaron de definición',
    coalesce(
      string_agg(coalesce('SOBRA/CAMBIÓ: ' || a.firma, 'FALTA/CAMBIÓ: ' || e.firma), ' ;; '),
      'ninguna'
    ),
    'ninguna'
  from (
    select tabla || '.' || tabla || '_isolation/ALL/PERMISSIVE/{public}'
        || '/(organization_id = current_organization_id())'
        || '/(organization_id = current_organization_id())' as firma
    from (values
      ('users'), ('companies'), ('contacts'), ('opportunities'), ('pipelines'),
      ('activities'), ('stages'), ('invitations'), ('sources'), ('ingestion_events'),
      -- M-5 (auditoría 2026-08-29), migración 20260901120000: las seis tablas
      -- del outbox y del módulo de agenda con política de aislamiento.
      -- google_calendar_connections NO está acá a propósito, igual que
      -- api_keys: RLS habilitada y cero políticas (deny-all, guarda secretos).
      ('outbox_events'), ('branches'), ('resources'), ('service_types'),
      ('working_hours'), ('bookings'),
      -- Horario de atención de la sucursal (G-07, migración 20261013120000):
      -- el calco de working_hours, con la misma política.
      ('branch_business_hours'),
      -- Fase 1 de docs/qr-integration.md, migración 20260903120000: la única
      -- tabla del módulo QR con política de aislamiento. platform_admins
      -- tiene RLS habilitada y cero políticas a propósito — deny-all, como
      -- api_keys. Las tres de facturación del módulo (qr_payment_events,
      -- qr_subscription_status_changes, qr_billing_exemption_changes) estaban
      -- en ese mismo caso hasta que 20261001120000_retirar_facturacion_qr las
      -- eliminó (ítem 135).
      ('qr_codes'),
      -- Fase 1 del módulo de stock de vehículos, migración 20260907120000:
      -- las tres tablas con organization_id. exchange_rates no tiene
      -- organization_id (dato público) y va abajo como firma especial, al
      -- lado de roles.
      ('vehicles'), ('vehicle_photos'), ('vehicle_change_logs'),
      -- Motor de automatizaciones (docs/automations-architecture.md §3,
      -- migración 20260913120000): las dos tablas tienen organization_id
      -- propio y la política de aislamiento uniforme.
      ('automations'), ('automation_executions'),
      -- Cotización (§39 de docs/frontend-cambios-pendientes.md, migración
      -- 20260916120000): organization_id propio y la política uniforme.
      ('quotes'),
      -- Entrega (§40, migración 20260917120000): ídem.
      ('deliveries'),
      -- Pago del cliente (§43, migración 20260920120000): ídem.
      ('payments'),
      -- Historial de pagos (PR-17b, migración 20261124120000): ídem.
      ('payment_changes'),
      -- Base de conocimiento por sucursal (§59, migración 20260924120000):
      -- organization_id propio y la política uniforme, la convención vigente
      -- desde M-5.
      ('knowledge_base_entries'),
      -- Agentes de IA, conversaciones y mensajes (A-02 de la auditoría del
      -- 24/09, migración 20261014120000): eran las únicas tablas sin RLS; el
      -- encabezado de 20260912130000 que lo justificaba estaba desactualizado.
      ('agents'), ('conversations'), ('messages'),
      -- Cola del webhook de WhatsApp (ítem 125 de
      -- docs/auditoria-2026-09-24-punta-a-punta.md, migración
      -- 20260930120000): organization_id propio y la política uniforme.
      ('agent_inbound_jobs'),
      -- Seguimiento por WhatsApp con el QR al ganar una oportunidad (ítem
      -- 159 de docs/frontend-cambios-pendientes.md, migración
      -- 20261002120000): ídem.
      ('qr_follow_ups'),
      -- La plantilla de WhatsApp de cada organización (ítem 160, migración
      -- 20261003120000): ídem.
      ('whatsapp_templates'),
      -- Identidad de un contacto en Instagram/Messenger (ítem 169, migración
      -- 20261005120000): ídem. meta_page_connections NO está acá a propósito,
      -- igual que google_calendar_connections: RLS habilitada y cero
      -- políticas (deny-all, guarda el page access token).
      -- google_calendar_channels (R7, migración 20261103120000) tampoco:
      -- deny-all como la conexión de la que salió su estado.
      ('contact_channel_identities'),
      -- Cupón de descuento de un solo uso (ítem 176, migración
      -- 20261006120000): organization_id propio y la política uniforme.
      ('discount_vouchers'),
      -- Agente de IA interno (ítem 179, migración 20261007120000): las dos
      -- tablas con organization_id propio y la política uniforme.
      ('internal_agents'), ('internal_agent_messages'),
      -- Cupón de descuento agendado para mandarse por WhatsApp (ítem 177,
      -- migración 20261008120000): organization_id propio y la política
      -- uniforme.
      ('discount_voucher_follow_ups'),
      -- Uso del modelo por turno del agente (B4, migración 20261023120000):
      -- organization_id propio y la política uniforme.
      ('llm_turn_usages'),
      -- Campos personalizados de contactos (B6, migración 20261024120000):
      -- organization_id propio y la política uniforme.
      ('contact_custom_field_definitions'),
      -- Importación de datos para el alta de clientes (migración
      -- 20261026120000): las cuatro tablas con organization_id propio y la
      -- política uniforme.
      ('import_batches'), ('external_record_links'), ('vehicle_photo_imports'),
      ('import_syncs'),
      -- Seguimiento automático de consultas estancadas (ítem 185, migración
      -- 20261029120000): organization_id propio y la política uniforme.
      ('inquiry_follow_ups'),
      -- Configuración de una clínica (docs/rubros.md §1.3, migración
      -- 20261101120000): las dos tablas con organization_id propio y la
      -- política uniforme.
      ('clinic_settings'), ('clinic_branch_settings'),
      -- Los profesionales de una prestación de clínica (docs/rubros.md §4.3,
      -- migración 20261102120000): organization_id propio y la política
      -- uniforme.
      ('service_type_resources'),
      -- Usuarios por sede (docs/rubros.md §11.5, migración 20261105120000):
      -- las dos tablas con organization_id propio y la política uniforme.
      ('user_branches'), ('invitation_branches'),
      -- Bloqueos de los profesionales de una clínica (docs/rubros.md §4.5,
      -- migración 20261106120000).
      ('resource_time_offs'),
      -- Los mensajes de un turno de clínica: el recordatorio (docs/rubros.md §6,
      -- migración 20261109120000).
      ('booking_messages'),
      -- El historial de los mensajes de salud de una clínica (docs/rubros.md
      -- §5.3, migración 20261114120000).
      ('clinic_health_settings_changes'),
      -- whatsapp_business_connections (el WABA propio de una organización,
      -- migración 20261115120000) estuvo acá hasta 20261207120000: desde que
      -- guarda el token y el App Secret de una app propia, RLS habilitada y
      -- cero políticas (deny-all), como meta_page_connections.
      -- El lock del turno del agente como lease (conLockDeConversacion,
      -- migración 20261117120000).
      ('agent_turn_leases'),
      -- El módulo Servicios, el taller de postventa (docs/servicios.md, S1,
      -- migración 20261118120000): las diez tablas con organization_id propio y la
      -- política uniforme.
      ('organization_modules'), ('workshop_settings'), ('customer_vehicles'),
      ('customer_vehicle_owner_changes'), ('service_job_types'), ('service_orders'),
      ('service_order_status_changes'), ('service_order_approvals'),
      ('service_order_job_types'), ('service_order_photos'),
      -- S6 (migración 20261119120000): el registro de avisos y la cola.
      ('customer_vehicle_notices'), ('service_messages'),
      -- Las preguntas al asistente "¿Cómo se hace?" (migración 20261123120000):
      -- organization_id propio y la política uniforme.
      ('help_assistant_questions')
    ) as t(tabla)
    union all
    select 'organizations.organizations_isolation/SELECT/PERMISSIVE/{public}/(id = current_organization_id())/-'
    union all
    select 'roles.roles_read_all/SELECT/PERMISSIVE/{public}/(auth.role() = ''authenticated'')/-'
    union all
    -- exchange_rates: la única tabla de negocio sin organization_id (ver
    -- schema.prisma). Mismo patrón que roles: solo lectura para autenticados.
    select 'exchange_rates.exchange_rates_read_all/SELECT/PERMISSIVE/{public}/(auth.role() = ''authenticated'')/-'
  ) as e(firma)
  full outer join (
    select p.tablename || '.' || p.policyname || '/' || p.cmd || '/' || p.permissive
        || '/' || p.roles::text || '/' || coalesce(p.qual, '-')
        || '/' || coalesce(p.with_check, '-') as firma
    from pg_policies p
    where p.schemaname = 'public'
  ) as a
    on lower(regexp_replace(regexp_replace(regexp_replace(a.firma, '::(character varying|text|numeric|bpchar|uuid|integer|bigint|boolean|date|jsonb|"[^"]+")', '', 'g'), 'public\.', '', 'gi'), '[\s()]', '', 'g'))
     = lower(regexp_replace(regexp_replace(regexp_replace(e.firma, '::(character varying|text|numeric|bpchar|uuid|integer|bigint|boolean|date|jsonb|"[^"]+")', '', 'g'), 'public\.', '', 'gi'), '[\s()]', '', 'g'))
  where a.firma is null or e.firma is null

  union all

  -- V-2 ─ Políticas que permiten escritura: la causa raíz de C-1.
  select 6,
    'C-1 · Políticas con permiso de escritura (cmd = ALL)',
    coalesce(string_agg(policyname, ', '), 'ninguna'),
    'ninguna si se aplica la opción B de C-1'
  from pg_policies
  where schemaname = 'public' and cmd = 'ALL'

  union all

  -- V-2 ─ Los 13 índices únicos parciales, comparados por DEFINICIÓN COMPLETA.
  --
  -- Eran 10 cuando esta fila se escribió; 20260910120000_stages_won_lost_no_
  -- exclusivos borró dos (ver más abajo) y quedaron 8, sin que este conteo se
  -- actualizara. El §54 agrega qr_codes_branch_display_number_unique (9), el
  -- ítem 126 conversations_open_unique (10) y el ítem 160 los dos de
  -- whatsapp_templates (12); el ítem 181 reemplazó uno de esos dos (siguen
  -- siendo 12); D-10 (20261012120000) convirtió el UNIQUE de
  -- meta_page_connections.page_id en parcial (13). La lista de abajo es la fuente de verdad: este
  -- número es una ayuda para leerla, no algo que el chequeo use.
  --
  -- Antes esto buscaba el NOMBRE en pg_indexes y nada más. Los tres agujeros que
  -- eso dejaba, todos con historia en este proyecto:
  --   - recrear el índice sin `where deleted_at is null` (el bug que
  --     pipelines_org_default_unique ya tuvo una vez, y que dejaría a una
  --     organización sin poder volver a tener un pipeline default);
  --   - recrearlo como índice NO único (adiós idempotencia de la ingesta);
  --   - recrearlo sobre otras columnas.
  -- Los tres pasaban el chequeo por nombre.
  --
  -- pg_get_indexdef cubre método, unicidad, columnas, expresiones y predicado
  -- de una sola vez. Comparar la definición entera es más estricto que
  -- enumerar propiedades y no deja huecos por olvido.
  select 7,
    'V-2 · Índices únicos parciales que faltan o cambiaron de definición',
    coalesce(string_agg(e.nombre || ' → ' || coalesce(a.def, 'FALTA'), ' ;; ' order by e.nombre), 'ninguno'),
    'ninguno'
  from (values
    ('contacts_org_email_unique',
     'CREATE UNIQUE INDEX contacts_org_email_unique ON public.contacts USING btree (organization_id, lower(email)) WHERE (email IS NOT NULL AND deleted_at IS NULL)'),
    ('pipelines_org_default_unique',
     'CREATE UNIQUE INDEX pipelines_org_default_unique ON public.pipelines USING btree (organization_id) WHERE (is_default = true AND deleted_at IS NULL)'),
    ('stages_pipeline_order_unique',
     'CREATE UNIQUE INDEX stages_pipeline_order_unique ON public.stages USING btree (pipeline_id, "order") WHERE (deleted_at IS NULL)'),
    ('stages_pipeline_name_unique',
     'CREATE UNIQUE INDEX stages_pipeline_name_unique ON public.stages USING btree (pipeline_id, name) WHERE (deleted_at IS NULL)'),
    -- stages_pipeline_won_unique / stages_pipeline_lost_unique ya no se
    -- afirman: los borró 20260910120000_stages_won_lost_no_exclusivos
    -- (docs/frontend-cambios-pendientes.md §13) — varias etapas del mismo
    -- pipeline pueden ser ganada o perdida a la vez. El CHECK
    -- stages_won_lost_exclusive_check (fila 8) sigue vigente.
    ('invitations_org_email_pending_unique',
     'CREATE UNIQUE INDEX invitations_org_email_pending_unique ON public.invitations USING btree (organization_id, email) WHERE (status = ''PENDING'')'),
    ('ingestion_events_source_external_unique',
     'CREATE UNIQUE INDEX ingestion_events_source_external_unique ON public.ingestion_events USING btree (source_id, external_id) WHERE (external_id IS NOT NULL)'),
    -- V-4 (docs-privados/auditoria-2026-08-29.md (local, no está en GitHub)): nació en la fila 17 como índice NO
    -- único (M-7) y la migración 20260902140000 lo reemplazó por este UNIQUE.
    -- Sin UNIQUE, findFirst + markBookingCancelled podrían cancelar la reserva
    -- equivocada si dos calendarios de la misma organización repitieran un id.
    ('bookings_org_google_event_unique',
     'CREATE UNIQUE INDEX bookings_org_google_event_unique ON public.bookings USING btree (organization_id, google_event_id) WHERE (google_event_id IS NOT NULL)'),
    -- Módulo de stock de vehículos (migración 20260907120000): a lo sumo una
    -- foto de portada por unidad. Sin el predicado, una unidad no podría tener
    -- más de una foto; sin el UNIQUE, dos escrituras concurrentes dejarían dos
    -- portadas y el listado mostraría una cualquiera.
    ('vehicle_photos_vehicle_cover_unique',
     'CREATE UNIQUE INDEX vehicle_photos_vehicle_cover_unique ON public.vehicle_photos USING btree (organization_id, vehicle_id) WHERE (is_cover = true)'),
    -- §54 de docs/frontend-cambios-pendientes.md (migración 20260921120000):
    -- el N° de un QR es único entre los QRs ACTIVOS de una sucursal. El
    -- predicado es la mitad del requerimiento, no una optimización — sin él,
    -- el número de un QR borrado quedaría ocupado para siempre, que es
    -- justamente lo que ese ítem vino a arreglar. Es también la barrera que
    -- rechaza un N° escrito a mano que ya esté en uso: ahí no hay lock que
    -- sirva, porque no hay ninguna lectura que serializar.
    ('qr_codes_branch_display_number_unique',
     'CREATE UNIQUE INDEX qr_codes_branch_display_number_unique ON public.qr_codes USING btree (organization_id, branch_id, display_number) WHERE (deleted_at IS NULL)'),
    -- Ítem 126 de docs/auditoria-2026-09-24-punta-a-punta.md (B-03, C-01;
    -- migración 20260930120000): a lo sumo una conversación ABIERTA por
    -- contacto, agente y canal. El predicado tiene que ser exactamente el
    -- filtro de findOpenConversation; si alguien lo cambia de un lado solo,
    -- el P2002 → releer de findOrCreateOpenConversation deja de encontrar la
    -- conversación que ganó.
    ('conversations_open_unique',
     'CREATE UNIQUE INDEX conversations_open_unique ON public.conversations USING btree (organization_id, agent_id, contact_id, channel) WHERE (status = ANY (ARRAY[''ACTIVE''::"ConversationStatus", ''TRANSFERRED_TO_HUMAN''::"ConversationStatus"]))'),
    -- Ítem 160 de docs/frontend-cambios-pendientes.md (migración
    -- 20261003120000): la plantilla de WhatsApp de cada organización. Una
    -- activa por organización, y el nombre único en TODA la tabla porque
    -- todas comparten el WABA de Meta. Sin el predicado, borrar una plantilla
    -- no liberaría ni el lugar ni el nombre — que es lo que el flujo "borrar
    -- y volver a intentar" necesita.
    ('whatsapp_templates_name_active_unique',
     'CREATE UNIQUE INDEX whatsapp_templates_name_active_unique ON public.whatsapp_templates USING btree (name) WHERE (deleted_at IS NULL)'),
    -- Migración 20261015120000: reemplazan al "una activa por regla" del
    -- ítem 181 (20261009120000). Por regla, a lo sumo UNA aprobada (la que
    -- usa el worker) y UNA en revisión o rechazada (la versión nueva que
    -- espera a Meta tras cambiar el formato o el texto).
    ('whatsapp_templates_automation_approved_unique',
     'CREATE UNIQUE INDEX whatsapp_templates_automation_approved_unique ON public.whatsapp_templates USING btree (organization_id, automation_id) WHERE ((deleted_at IS NULL) AND (status = ''APPROVED''::"WhatsappTemplateStatus"))'),
    ('whatsapp_templates_automation_candidate_unique',
     'CREATE UNIQUE INDEX whatsapp_templates_automation_candidate_unique ON public.whatsapp_templates USING btree (organization_id, automation_id) WHERE ((deleted_at IS NULL) AND (status <> ''APPROVED''::"WhatsappTemplateStatus"))'),
    -- D-10 (migración 20261012120000): una página de Facebook conectada a una
    -- sola organización a la vez. El predicado es la mitad del arreglo: sin
    -- él, la página que una organización desconectó (fila REVOKED) no la
    -- podría conectar nunca otra.
    ('meta_page_connections_page_id_active_unique',
     'CREATE UNIQUE INDEX meta_page_connections_page_id_active_unique ON public.meta_page_connections USING btree (page_id) WHERE (status <> ''REVOKED''::"ConnectionStatus")'),
    -- Recordatorio de turno de clínica (migración 20261109120000,
    -- docs/rubros.md §6.1): un solo recordatorio vigente por turno y por
    -- horario, y el wamid del envío es único (con él se cruza el botón).
    ('booking_messages_vigente_key',
     'CREATE UNIQUE INDEX booking_messages_vigente_key ON public.booking_messages USING btree (booking_id, kind, booking_starts_at) WHERE (status = ANY (ARRAY[''PENDING''::"BookingMessageStatus", ''SENT''::"BookingMessageStatus"]))'),
    ('booking_messages_external_message_id_key',
     'CREATE UNIQUE INDEX booking_messages_external_message_id_key ON public.booking_messages USING btree (external_message_id) WHERE (external_message_id IS NOT NULL)'),
    -- La tarea después del turno de una clínica (migración 20261113120000,
    -- docs/rubros.md §7.3): una sola tarea por regla y por turno.
    ('activities_follow_up_por_turno_key',
     'CREATE UNIQUE INDEX activities_follow_up_por_turno_key ON public.activities USING btree (source_automation_id, source_booking_id) WHERE (source_booking_id IS NOT NULL)'),
    -- El módulo Servicios (docs/servicios.md §2.2, §2.3 y §2.6, migración 20261118120000):
    -- matrícula, chasis y unidad de origen únicos entre los vehículos de
    -- cliente VIGENTES; el nombre de un tipo de service, entre los no borrados;
    -- y un mismo auto no está dos veces en el taller.
    ('customer_vehicles_plate_vigente_key',
     'CREATE UNIQUE INDEX customer_vehicles_plate_vigente_key ON public.customer_vehicles USING btree (organization_id, license_plate_norm) WHERE ((deleted_at IS NULL) AND (ownership_ended_at IS NULL) AND (license_plate_norm IS NOT NULL))'),
    ('customer_vehicles_source_vehicle_vigente_key',
     'CREATE UNIQUE INDEX customer_vehicles_source_vehicle_vigente_key ON public.customer_vehicles USING btree (organization_id, source_vehicle_id) WHERE ((deleted_at IS NULL) AND (ownership_ended_at IS NULL) AND (source_vehicle_id IS NOT NULL))'),
    ('customer_vehicles_vin_vigente_key',
     'CREATE UNIQUE INDEX customer_vehicles_vin_vigente_key ON public.customer_vehicles USING btree (organization_id, vin) WHERE ((deleted_at IS NULL) AND (ownership_ended_at IS NULL) AND (vin IS NOT NULL))'),
    ('service_job_types_name_vigente_key',
     'CREATE UNIQUE INDEX service_job_types_name_vigente_key ON public.service_job_types USING btree (organization_id, lower((name)::text)) WHERE (deleted_at IS NULL)'),
    ('service_orders_vehiculo_en_taller_key',
     'CREATE UNIQUE INDEX service_orders_vehiculo_en_taller_key ON public.service_orders USING btree (organization_id, customer_vehicle_id) WHERE (status = ANY (ARRAY[''RECIBIDO''::"ServiceOrderStatus", ''EN_TRABAJO''::"ServiceOrderStatus", ''ESPERANDO_APROBACION''::"ServiceOrderStatus", ''LISTO_PARA_RETIRAR''::"ServiceOrderStatus"]))'),
    -- S6 (migración 20261119120000): avisos, cola y tareas, idempotentes.
    ('cv_notices_automatico_key',
     'CREATE UNIQUE INDEX cv_notices_automatico_key ON public.customer_vehicle_notices USING btree (automation_id, customer_vehicle_id, kind, due_on) WHERE (source = ''AUTOMATICO''::"CustomerVehicleNoticeSource")'),
    ('cv_notices_manual_key',
     'CREATE UNIQUE INDEX cv_notices_manual_key ON public.customer_vehicle_notices USING btree (customer_vehicle_id, kind, due_on) WHERE (source = ''MANUAL''::"CustomerVehicleNoticeSource")'),
    ('service_messages_vigente_key',
     'CREATE UNIQUE INDEX service_messages_vigente_key ON public.service_messages USING btree (notice_id) WHERE (status = ANY (ARRAY[''PENDING''::"BookingMessageStatus", ''SENT''::"BookingMessageStatus"]))'),
    ('service_messages_external_message_id_key',
     'CREATE UNIQUE INDEX service_messages_external_message_id_key ON public.service_messages USING btree (external_message_id) WHERE (external_message_id IS NOT NULL)'),
    ('activities_tarea_por_aviso_key',
     'CREATE UNIQUE INDEX activities_tarea_por_aviso_key ON public.activities USING btree (source_notice_id) WHERE (source_notice_id IS NOT NULL)'),
    ('activities_tarea_por_orden_key',
     'CREATE UNIQUE INDEX activities_tarea_por_orden_key ON public.activities USING btree (source_automation_id, source_service_order_id) WHERE (source_service_order_id IS NOT NULL)')
  ) as e(nombre, esperado)
  left join lateral (
    select pg_get_indexdef(i.oid) as def
    from pg_class i
    join pg_namespace ins on ins.oid = i.relnamespace
    where ins.nspname = 'public' and i.relname = e.nombre and i.relkind = 'i'
  ) as a on true
  where a.def is null
     or lower(regexp_replace(regexp_replace(regexp_replace(a.def, '::(character varying|text|numeric|bpchar|uuid|integer|bigint|boolean|date|jsonb|"[^"]+")', '', 'g'), 'public\.', '', 'gi'), '[\s()]', '', 'g'))
      <> lower(regexp_replace(regexp_replace(regexp_replace(e.esperado, '::(character varying|text|numeric|bpchar|uuid|integer|bigint|boolean|date|jsonb|"[^"]+")', '', 'g'), 'public\.', '', 'gi'), '[\s()]', '', 'g'))

  union all

  -- V-2 ─ Los 41 CHECK constraints, comparados por DEFINICIÓN.
  --
  -- Antes se buscaba `conname = x and contype = 'c'`. Reescribir
  -- opportunities_amount_non_negative_check como `check (true)` pasaba, y la
  -- base aceptaba montos negativos con el chequeo en verde. La firma incluye la
  -- tabla porque conname no es único por base: un CHECK con el mismo nombre en
  -- otra tabla contaba como presente.
  --
  -- Los 6 del módulo de Booking / Google Calendar se agregaron por M-6 de
  -- docs-privados/auditoria-2026-08-29.md (local, no está en GitHub): hasta entonces esta fila afirmaba 5 de 11,
  -- y perder en un rebase la sección de CHECKs de 20260830120000 pasaba
  -- migrate deploy, verify:schema y la suite (Zod frena todo en el borde de
  -- la API) sin que nada lo dijera.
  --
  -- ATENCIÓN con google_calendar_connections_channel_all_or_none_check: es el
  -- PRIMER CHECK afirmado con la forma (A AND B AND C) OR (D AND E AND F), o
  -- sea con OR y AND mezclados. Es exactamente el límite conocido del
  -- normalizador que documenta el encabezado (líneas 49-55): al sacar los
  -- paréntesis se pierde la asociatividad, así que esta fila ya no distingue
  -- esa parentización de otra que reparta los mismos operandos de otra
  -- manera. Se acepta a sabiendas —la alternativa era depender de acertarle a
  -- la parentización exacta que elige Postgres— y NO se toca el normalizador.
  select 8,
    'V-2 · CHECK constraints que faltan o cambiaron de definición',
    coalesce(string_agg(e.nombre || ' → ' || coalesce(a.def, 'FALTA'), ' ;; ' order by e.nombre), 'ninguno'),
    'ninguno'
  from (values
    ('opportunities_company_or_contact_check', 'opportunities',
     'CHECK (company_id IS NOT NULL OR contact_id IS NOT NULL)'),
    ('opportunities_amount_non_negative_check', 'opportunities',
     'CHECK (amount >= 0)'),
    ('stages_won_lost_exclusive_check', 'stages',
     'CHECK (NOT (is_won AND is_lost))'),
    ('activities_related_entity_check', 'activities',
     'CHECK (company_id IS NOT NULL OR contact_id IS NOT NULL OR opportunity_id IS NOT NULL)'),
    ('contacts_email_trimmed_check', 'contacts',
     'CHECK (email IS NULL OR email = btrim(email))'),
    ('service_types_duration_positive_check', 'service_types',
     'CHECK (duration_min > 0)'),
    ('service_types_capacity_positive_check', 'service_types',
     'CHECK (capacity >= 1)'),
    ('google_calendar_connections_active_requires_token_check', 'google_calendar_connections',
     'CHECK (status <> ''ACTIVE'' OR refresh_token IS NOT NULL)'),
    ('working_hours_minute_range_check', 'working_hours',
     'CHECK (start_minute >= 0 AND end_minute <= 1440 AND start_minute < end_minute)'),
    -- G-07 (migración 20261013120000): el mismo CHECK en el horario de la sucursal.
    ('branch_business_hours_minute_range_check', 'branch_business_hours',
     'CHECK (start_minute >= 0 AND end_minute <= 1440 AND start_minute < end_minute)'),
    ('bookings_time_range_check', 'bookings',
     'CHECK (starts_at < ends_at)'),
    ('google_calendar_connections_channel_all_or_none_check', 'google_calendar_connections',
     'CHECK (channel_id IS NULL AND channel_resource_id IS NULL AND channel_expiration IS NULL OR channel_id IS NOT NULL AND channel_resource_id IS NOT NULL AND channel_expiration IS NOT NULL)'),
    -- Módulo QR (docs/qr-integration.md): hoy no afirma ningún CHECK.
    --
    -- qr_codes_name_destination_iff_claimed y qr_codes_used_at_only_single_use
    -- ESTUVIERON acá y se sacaron en 20260904120000_remove_qr_claim_and_single_use
    -- (Rocco eliminó el QR físico y el de un solo uso — ver
    -- docs/qr-integration.md, sección "Qué se elimina"): esa migración las
    -- dropea junto con las columnas que chequeaban (qr_type, used_at,
    -- claimed_at), así que dejarlas acá haría fallar esta fila con FALTA en
    -- cuanto la migración se aplique. No las reintroduzcas sin leer esa
    -- sección primero.
    --
    -- qr_subscription_status_changes_changed_by_only_for_admin ESTUVO acá por
    -- el mismo motivo y se sacó en 20261001120000_retirar_facturacion_qr (ítem
    -- 135): esa migración dropea la tabla entera junto con la facturación
    -- aparte del módulo QR.
    -- Módulo de stock de vehículos (migración 20260907120000): los ocho CHECK
    -- que sostienen el modo borrador sin dejar pasar datos imposibles. Las
    -- expectativas se transcribieron de pg_get_constraintdef después de aplicar
    -- la migración (regla del encabezado); el normalizador quita los
    -- `(0)::numeric` de las comparaciones con Decimal y el cast al enum
    -- (::"VehicleOrigin") del literal de consignación.
    --
    -- vehicles_consignment_fields_require_origin_check tiene la forma
    -- A OR (B AND C AND ...), el mismo límite conocido que
    -- google_calendar_connections_channel_all_or_none_check: esta fila no
    -- distingue esa parentización de otra con los mismos operandos. Se acepta a
    -- sabiendas, igual que allá.
    --
    -- vehicle_photos_position_non_negative_check lleva "position" entre
    -- comillas porque pg_get_constraintdef lo devuelve así (palabra clave), y
    -- el normalizador no toca las comillas dobles fuera de un cast.
    ('vehicles_year_range_check', 'vehicles',
     'CHECK (year >= 1900 AND year <= 2100)'),
    ('vehicles_amounts_non_negative_check', 'vehicles',
     'CHECK (price_list_usd >= 0 AND price_list_local >= 0 AND min_acceptable_price_usd >= 0 AND acquisition_cost_usd >= 0 AND consignment_agreed_price_usd >= 0 AND license_plate_debt_local >= 0)'),
    ('vehicles_consignment_commission_range_check', 'vehicles',
     'CHECK (consignment_commission_percent >= 0 AND consignment_commission_percent <= 100)'),
    ('vehicles_specs_positive_check', 'vehicles',
     'CHECK (mileage >= 0 AND doors > 0 AND seats > 0 AND power_hp > 0 AND cylinder_capacity_liters > 0 AND declared_consumption_km_l > 0)'),
    ('vehicles_consignment_fields_require_origin_check', 'vehicles',
     'CHECK (NOT (origin IS DISTINCT FROM ''CONSIGNMENT'') OR consignor_name IS NULL AND consignor_document IS NULL AND consignor_phone IS NULL AND consignor_email IS NULL AND consignment_agreed_price_usd IS NULL AND consignment_commission_percent IS NULL AND consignment_agreement_expires_at IS NULL AND consignment_contract_number IS NULL)'),
    ('vehicle_photos_position_non_negative_check', 'vehicle_photos',
     'CHECK ("position" >= 0)'),
    ('exchange_rates_rate_positive_check', 'exchange_rates',
     'CHECK (rate > 0)'),
    ('exchange_rates_currencies_differ_check', 'exchange_rates',
     'CHECK (base_currency <> target_currency)'),
    -- Calificación del lead (migración 20260912120000): las dos columnas
    -- numéricas de las diez que se agregaron a contacts. Nullables, así que
    -- el CHECK deja pasar la fila sin score/presupuesto (NULL pasa) y solo
    -- frena el valor fuera de rango. El normalizador quita el `(0)::numeric`
    -- de la comparación con Decimal, igual que en vehicles_*.
    ('contacts_lead_score_range_check', 'contacts',
     'CHECK (lead_score >= 0 AND lead_score <= 100)'),
    ('contacts_lead_budget_amount_non_negative_check', 'contacts',
     'CHECK (lead_budget_amount >= 0)'),
    -- Vehículo de interés (migración 20261020120000): la unidad y quién la
    -- cargó van juntas.
    ('contacts_vehicle_of_interest_set_by_check', 'contacts',
     'CHECK ((vehicle_of_interest_id IS NULL) = (vehicle_of_interest_set_by IS NULL))'),
    -- Unir contactos (migración 20261021120000): solo uno dado de baja puede
    -- estar unido a otro, y nunca a sí mismo.
    ('contacts_merged_into_check', 'contacts',
     'CHECK (merged_into_id IS NULL OR deleted_at IS NOT NULL AND merged_into_id <> id)'),
    -- Borrado de datos personales (migración 20261116120000): cuándo y quién,
    -- los dos o ninguno.
    ('contacts_personal_data_erased_check', 'contacts',
     'CHECK ((personal_data_erased_at IS NULL) = (personal_data_erased_by_id IS NULL))'),
    -- Historial de pagos (PR-17b, migración 20261124120000): la foto que
    -- corresponde a cada acción. Forma (A AND B AND C) OR ..., el mismo
    -- límite conocido del normalizador que messages_sender_user_id_consistency_check.
    ('payment_changes_values_match_action_check', 'payment_changes',
     'CHECK (action = ''CREATED'' AND before_values IS NULL AND after_values IS NOT NULL OR action = ''UPDATED'' AND before_values IS NOT NULL AND after_values IS NOT NULL OR action = ''DELETED'' AND before_values IS NOT NULL AND after_values IS NULL)'),
    -- Módulo de Agentes de IA (migración 20260912130000): el único CHECK del
    -- módulo. sender_type y sender_user_id van juntos — HUMAN exige usuario,
    -- CONTACT/AGENT lo prohíben. Transcripto de pg_get_constraintdef: el `IN
    -- ('CONTACT', 'AGENT')` de la migración vuelve como `= ANY (ARRAY[...])`,
    -- y el normalizador quita los casts al enum (::"MessageSenderType") pero
    -- NO los corchetes del ARRAY, así que van tal cual. Tiene la forma
    -- (A AND B) OR (C AND D), el mismo límite conocido que
    -- google_calendar_connections_channel_all_or_none_check: esta fila no
    -- distingue esa parentización de otra con los mismos operandos. Se acepta
    -- a sabiendas, igual que allá. WA-1 (migración 20261011120100) sumó
    -- AUTOMATION al ARRAY.
    ('messages_sender_user_id_consistency_check', 'messages',
     'CHECK (sender_type = ''HUMAN'' AND sender_user_id IS NOT NULL OR sender_type = ANY (ARRAY[''CONTACT'', ''AGENT'', ''AUTOMATION'']) AND sender_user_id IS NULL)'),
    -- El aviso "nadie disponible" reconocido por un dato (migración
    -- 20261019120000): solo un mensaje de AUTOMATION puede ser un aviso.
    ('messages_notice_type_automation_check', 'messages',
     'CHECK (notice_type IS NULL OR sender_type = ''AUTOMATION'')'),
    -- Cotización (§39, migración 20260916120000): el mismo CHECK que
    -- opportunities_amount_non_negative_check sobre el precio ofertado.
    ('quotes_amount_non_negative_check', 'quotes',
     'CHECK (amount >= 0)'),
    -- Detalle de financiación (§42, migración 20260919120000): los tres
    -- nullables del plan. NULL pasa (la expresión da NULL), así que solo frenan
    -- el valor fuera de rango. El normalizador quita el `(0)::numeric` de las
    -- comparaciones con Decimal, igual que en vehicles_*.
    ('opportunities_financing_down_payment_non_negative_check', 'opportunities',
     'CHECK (financing_down_payment >= 0)'),
    ('opportunities_financing_installment_amount_non_negative_check', 'opportunities',
     'CHECK (financing_installment_amount >= 0)'),
    ('opportunities_financing_installment_count_positive_check', 'opportunities',
     'CHECK (financing_installment_count > 0)'),
    -- Pago del cliente (§43, migración 20260920120000): ESTRICTO, a diferencia
    -- de quotes_amount_non_negative_check — un pago de $0 no es un pago. Un
    -- `>=` en su lugar difiere en un carácter y esta fila lo atrapa.
    ('payments_amount_positive_check', 'payments',
     'CHECK (amount > 0)'),
    -- Conexión con la página de Facebook (ítem 169, migración 20261005120000):
    -- el mismo invariante que google_calendar_connections_active_requires_token_check.
    ('meta_page_connections_active_requires_token_check', 'meta_page_connections',
     'CHECK (status <> ''ACTIVE'' OR page_access_token IS NOT NULL)'),
    -- Cupón de descuento de un solo uso (ítem 176, migración 20261006120000):
    -- consumed_at y consumed_by_user_id van con el status — ACTIVE los exige
    -- NULL, CONSUMED los exige los dos. Forma (A AND B AND C) OR (D AND E AND
    -- F), el mismo límite conocido que messages_sender_user_id_consistency_check.
    -- Transcripto de pg_get_constraintdef; el normalizador quita el cast al
    -- enum (::"DiscountVoucherStatus").
    ('discount_vouchers_consumed_consistency_check', 'discount_vouchers',
     'CHECK (status = ''ACTIVE'' AND consumed_at IS NULL AND consumed_by_user_id IS NULL OR status = ''CONSUMED'' AND consumed_at IS NOT NULL AND consumed_by_user_id IS NOT NULL)'),
    -- Cupón creado a mano (migración 20261018120000): sale de una regla o de
    -- una persona.
    ('discount_vouchers_origin_check', 'discount_vouchers',
     'CHECK (automation_id IS NOT NULL OR created_by_user_id IS NOT NULL)'),
    -- Ediciones (migración 20261030120000, docs/ediciones.md §1.2): un agente
    -- activo tiene nivel de participación de la IA. Transcripto de
    -- pg_get_constraintdef.
    ('agents_activo_requiere_nivel_check', 'agents',
     'CHECK (NOT is_active OR participation IS NOT NULL)'),
    -- Monitoreo sintético (migración 20261202120000,
    -- docs/monitoreo-sintetico.md §4, P7): una organización de QA es siempre
    -- demo.
    ('organizations_qa_es_demo_check', 'organizations',
     'CHECK (NOT is_qa OR is_demo)'),
    -- Credenciales de WhatsApp por conexión (migración 20261207120000,
    -- docs/whatsapp-alta-clinica.md): una conexión de socio no tiene
    -- credenciales, una de app propia vigente tiene las cuatro, y una revocada
    -- ninguna. Transcriptos de pg_get_constraintdef; el normalizador quita los
    -- paréntesis y los casts a los enums.
    ('whatsapp_business_connections_partner_sin_credenciales_check', 'whatsapp_business_connections',
     'CHECK (kind <> ''PARTNER'' OR (meta_app_id IS NULL AND access_token IS NULL AND app_secret IS NULL AND webhook_verify_token_hash IS NULL))'),
    ('whatsapp_business_connections_own_app_con_credenciales_check', 'whatsapp_business_connections',
     'CHECK (kind <> ''OWN_APP'' OR status = ''REVOKED'' OR (meta_app_id IS NOT NULL AND access_token IS NOT NULL AND app_secret IS NOT NULL AND webhook_verify_token_hash IS NOT NULL))'),
    ('whatsapp_business_connections_revocada_sin_credenciales_check', 'whatsapp_business_connections',
     'CHECK (status <> ''REVOKED'' OR (meta_app_id IS NULL AND access_token IS NULL AND app_secret IS NULL AND webhook_verify_token_hash IS NULL))'),
    -- Configuración de la sede de una clínica (migración 20261101120000,
    -- docs/rubros.md §6.2): las horas del recordatorio, acotadas.
    ('clinic_branch_settings_reminder_hours_before_check', 'clinic_branch_settings',
     'CHECK (reminder_hours_before >= 1 AND reminder_hours_before <= 72)'),
    ('clinic_branch_settings_late_booking_hours_before_check', 'clinic_branch_settings',
     'CHECK (late_booking_hours_before >= 1 AND late_booking_hours_before <= 23)'),
    -- Canales de Google Calendar en su propia tabla (migración 20261103120000,
    -- docs/rubros.md §4.6): el mismo invariante que el de la conexión.
    ('google_calendar_channels_channel_all_or_none_check', 'google_calendar_channels',
     'CHECK (channel_id IS NULL AND channel_resource_id IS NULL AND channel_expiration IS NULL OR channel_id IS NOT NULL AND channel_resource_id IS NOT NULL AND channel_expiration IS NOT NULL)'),
    -- Bloqueos y sobreturnos de clínica (migración 20261106120000,
    -- docs/rubros.md §4.4 y §4.5): el tope diario es al menos 1, y un bloqueo
    -- es un período real, como una reserva.
    ('resources_max_overbookings_per_day_check', 'resources',
     'CHECK (max_overbookings_per_day >= 1)'),
    ('resource_time_offs_time_range_check', 'resource_time_offs',
     'CHECK (starts_at < ends_at)'),
    -- Atendido / No vino de clínica (migración 20261108120000, docs/rubros.md
    -- §4.8): cuándo y quién cerró el turno van juntos, y solo en COMPLETED o
    -- NO_SHOW.
    ('bookings_completed_check', 'bookings',
     'CHECK (completed_at IS NULL AND completed_by IS NULL OR completed_at IS NOT NULL AND completed_by IS NOT NULL AND status = ANY (ARRAY[''COMPLETED'', ''NO_SHOW'']))'),
    -- Recordatorio de turno de clínica (migración 20261109120000,
    -- docs/rubros.md §6): un mensaje SENT tiene cuándo salió, y la
    -- respuesta por botón va entera o no va.
    ('booking_messages_sent_check', 'booking_messages',
     'CHECK (status <> ''SENT''::"BookingMessageStatus" OR sent_at IS NOT NULL)'),
    ('booking_messages_response_check', 'booking_messages',
     'CHECK (response IS NULL AND responded_at IS NULL AND response_external_id IS NULL OR response IS NOT NULL AND responded_at IS NOT NULL AND response_external_id IS NOT NULL)'),
    -- Control después del turno (migración 20261110120000, docs/rubros.md
    -- §7.2): "Recordar control a los N días", de 1 a 730.
    ('service_types_follow_up_after_days_check', 'service_types',
     'CHECK (follow_up_after_days IS NULL OR follow_up_after_days >= 1 AND follow_up_after_days <= 730)'),
    -- Mensajes de salud de una clínica (migración 20261114120000,
    -- docs/rubros.md §5.3): hasta 100 términos agregados por lista.
    ('clinic_settings_extra_urgency_terms_max_check', 'clinic_settings',
     'CHECK (cardinality(extra_urgency_terms) <= 100)'),
    ('clinic_settings_extra_clinical_terms_max_check', 'clinic_settings',
     'CHECK (cardinality(extra_clinical_terms) <= 100)'),
    -- El módulo Servicios (docs/servicios.md §2, migración 20261118120000).
    ('cv_owner_changes_kind_check', 'customer_vehicle_owner_changes',
     'CHECK ((((kind = ''CAMBIO_DE_DUENO''::"CustomerVehicleOwnerChangeKind") AND (to_contact_id IS NOT NULL) AND (end_reason IS NULL)) OR ((kind = ''FIN''::"CustomerVehicleOwnerChangeKind") AND (to_contact_id IS NULL) AND (end_reason IS NOT NULL))))'),
    ('cv_owner_changes_permuta_check', 'customer_vehicle_owner_changes',
     'CHECK ((((stock_vehicle_id IS NULL) OR (end_reason = ''PERMUTA''::"CustomerVehicleEndReason")) AND ((changed_by_id IS NOT NULL) OR (end_reason = ''PERMUTA''::"CustomerVehicleEndReason"))))'),
    ('customer_vehicles_numbers_check', 'customer_vehicles',
     'CHECK ((((year IS NULL) OR ((year >= 1900) AND (year <= 2100))) AND ((mileage IS NULL) OR (mileage >= 0))))'),
    ('customer_vehicles_ownership_end_check', 'customer_vehicles',
     'CHECK (((ownership_ended_at IS NULL) = (ownership_end_reason IS NULL)))'),
    ('customer_vehicles_plate_check', 'customer_vehicles',
     'CHECK ((((license_plate IS NULL) = (license_plate_norm IS NULL)) AND ((license_plate_norm IS NULL) OR ((license_plate_norm)::text ~ ''^[A-Z0-9]+$''::text)) AND ((vin IS NULL) OR ((vin)::text ~ ''^[A-Z0-9]+$''::text))))'),
    ('organization_modules_disabled_check', 'organization_modules',
     'CHECK (((disabled_at IS NULL) = (disabled_by_id IS NULL)))'),
    ('organization_modules_module_check', 'organization_modules',
     'CHECK (((module)::text = ''servicios''::text))'),
    ('service_job_types_months_check', 'service_job_types',
     'CHECK (((next_service_after_months IS NULL) OR ((next_service_after_months >= 1) AND (next_service_after_months <= 60))))'),
    ('so_approvals_amount_check', 'service_order_approvals',
     'CHECK ((((amount IS NULL) = (currency IS NULL)) AND ((amount IS NULL) OR (amount >= (0)::numeric)) AND ((currency IS NULL) OR ((currency)::text ~ ''^[A-Z]{3}$''::text))))'),
    ('so_photos_position_check', 'service_order_photos',
     'CHECK (("position" >= 0))'),
    ('so_status_changes_distinct_check', 'service_order_status_changes',
     'CHECK (((from_status IS NULL) OR (from_status <> to_status)))'),
    ('service_orders_amount_check', 'service_orders',
     'CHECK ((((amount IS NULL) = (currency IS NULL)) AND ((amount IS NULL) OR (amount >= (0)::numeric)) AND ((currency IS NULL) OR ((currency)::text ~ ''^[A-Z]{3}$''::text))))'),
    ('service_orders_numbers_check', 'service_orders',
     'CHECK (((number >= 1) AND ((mileage_in IS NULL) OR (mileage_in >= 0))))'),
    ('service_orders_status_dates_check', 'service_orders',
     'CHECK ((((status <> ''ENTREGADO''::"ServiceOrderStatus") OR (delivered_at IS NOT NULL)) AND ((status <> ''CANCELADO''::"ServiceOrderStatus") OR ((cancelled_at IS NOT NULL) AND (cancel_reason IS NOT NULL)))))'),
    ('workshop_settings_months_check', 'workshop_settings',
     'CHECK ((((default_next_service_months IS NULL) OR ((default_next_service_months >= 1) AND (default_next_service_months <= 60))) AND ((first_service_after_months IS NULL) OR ((first_service_after_months >= 1) AND (first_service_after_months <= 60)))))'),
    ('workshop_settings_next_order_number_check', 'workshop_settings',
     'CHECK ((next_order_number >= 1))'),
    -- S6 (migración 20261119120000).
    ('cv_notices_source_check', 'customer_vehicle_notices',
     'CHECK ((((source = ''AUTOMATICO''::"CustomerVehicleNoticeSource") AND (automation_id IS NOT NULL) AND (created_by_id IS NULL)) OR ((source = ''MANUAL''::"CustomerVehicleNoticeSource") AND (automation_id IS NULL) AND (created_by_id IS NOT NULL))))'),
    ('service_messages_kind_check', 'service_messages',
     'CHECK (((kind <> ''NEXT_SERVICE''::"ServiceMessageKind") OR ((notice_id IS NOT NULL) AND (customer_vehicle_id IS NOT NULL) AND (due_key IS NOT NULL))))'),
    ('service_messages_sent_check', 'service_messages',
     'CHECK (((status <> ''SENT''::"BookingMessageStatus") OR (sent_at IS NOT NULL)))'),
    ('service_messages_cancel_check', 'service_messages',
     'CHECK (((status <> ''CANCELLED''::"BookingMessageStatus") OR (cancel_reason IS NOT NULL)))'),
    ('service_messages_attempts_check', 'service_messages',
     'CHECK ((attempts >= 0))'),
    -- H-1 (migración 20261120120000).
    ('automations_template_sync_attempts_check', 'automations',
     'CHECK ((template_sync_attempts >= 0))'),
    ('automations_template_sync_kind_check', 'automations',
     'CHECK (((template_sync_error_kind IS NULL) OR ((template_sync_error_kind)::text = ANY ((ARRAY[''TEMPORAL''::character varying, ''DEFINITIVO''::character varying])::text[]))))'),
    -- #12 (migración 20261121120000): la moneda del taller.
    ('workshop_settings_currency_check', 'workshop_settings',
     'CHECK (((currency)::text ~ ''^[A-Z]{3}$''::text))')
  ) as e(nombre, tabla, esperado)
  left join lateral (
    select pg_get_constraintdef(c.oid) as def
    from pg_constraint c
    join pg_namespace cns on cns.oid = c.connamespace
    where cns.nspname = 'public'
      and c.contype = 'c'
      and c.conname = e.nombre
      and c.conrelid = ('public.' || e.tabla)::regclass
  ) as a on true
  where a.def is null
     or lower(regexp_replace(regexp_replace(regexp_replace(a.def, '::(character varying|text|numeric|bpchar|uuid|integer|bigint|boolean|date|jsonb|"[^"]+")', '', 'g'), 'public\.', '', 'gi'), '[\s()]', '', 'g'))
      <> lower(regexp_replace(regexp_replace(regexp_replace(e.esperado, '::(character varying|text|numeric|bpchar|uuid|integer|bigint|boolean|date|jsonb|"[^"]+")', '', 'g'), 'public\.', '', 'gi'), '[\s()]', '', 'g'))

  union all

  -- V-2 ─ Los triggers (los 2 de sincronización de email, el del nivel por
  -- defecto de un agente, migración 20261030120000, y el de la marca de QA,
  -- migración 20261202120000), por DEFINICIÓN.
  --
  -- Antes se buscaba tgname en pg_trigger, SIN filtrar por tabla: un trigger con
  -- ese nombre en cualquier relación de cualquier esquema contaba como presente.
  -- Y no se miraba ni el momento (BEFORE/AFTER), ni el evento, ni la función
  -- invocada, ni la cláusula WHEN — cambiar el BEFORE por un AFTER rompe la
  -- sincronización de email y pasaba igual.
  select 9,
    'V-2 · Triggers que faltan o cambiaron de definición',
    coalesce(string_agg(e.nombre || ' → ' || coalesce(a.def, 'FALTA'), ' ;; ' order by e.nombre), 'ninguno'),
    'ninguno'
  from (values
    ('trg_set_user_email_from_auth', 'public.users',
     'CREATE TRIGGER trg_set_user_email_from_auth BEFORE INSERT OR UPDATE ON public.users FOR EACH ROW EXECUTE FUNCTION set_user_email_from_auth()'),
    ('trg_propagate_auth_email_change', 'auth.users',
     'CREATE TRIGGER trg_propagate_auth_email_change AFTER UPDATE OF email ON auth.users FOR EACH ROW WHEN (old.email IS DISTINCT FROM new.email) EXECUTE FUNCTION propagate_auth_email_change()'),
    ('trg_agents_nivel_por_defecto', 'public.agents',
     'CREATE TRIGGER trg_agents_nivel_por_defecto BEFORE INSERT ON public.agents FOR EACH ROW EXECUTE FUNCTION agents_nivel_por_defecto()'),
    -- La marca de QA no cambia después del INSERT (migración 20261202120000).
    ('trg_organizations_is_qa_inmutable', 'public.organizations',
     'CREATE TRIGGER trg_organizations_is_qa_inmutable BEFORE UPDATE OF is_qa ON public.organizations FOR EACH ROW WHEN (old.is_qa IS DISTINCT FROM new.is_qa) EXECUTE FUNCTION organizations_is_qa_inmutable()')
  ) as e(nombre, tabla, esperado)
  left join lateral (
    select pg_get_triggerdef(t.oid) as def
    from pg_trigger t
    where not t.tgisinternal
      and t.tgname = e.nombre
      and t.tgrelid = e.tabla::regclass
  ) as a on true
  where a.def is null
     or lower(regexp_replace(regexp_replace(regexp_replace(a.def, '::(character varying|text|numeric|bpchar|uuid|integer|bigint|boolean|date|jsonb|"[^"]+")', '', 'g'), 'public\.', '', 'gi'), '[\s()]', '', 'g'))
      <> lower(regexp_replace(regexp_replace(regexp_replace(e.esperado, '::(character varying|text|numeric|bpchar|uuid|integer|bigint|boolean|date|jsonb|"[^"]+")', '', 'g'), 'public\.', '', 'gi'), '[\s()]', '', 'g'))

  union all

  -- V-2 ─ current_organization_id(), por PROPIEDADES y por CUERPO.
  --
  -- Antes alcanzaba con que existiera una función con ese nombre. Las tres
  -- propiedades que la hacen funcionar no se miraban, y sin cualquiera de ellas
  -- la función existe y el aislamiento por RLS se cae:
  --   - security definer: sin esto, leer public.users para resolver la
  --     organización vuelve a evaluar RLS sobre public.users — la recursión que
  --     esta función existe para cortar;
  --   - search_path fijado: sin esto es un vector de secuestro clásico, porque
  --     el caller elige qué tabla `users` se lee;
  --   - el cuerpo: reescribirla como `select null` deja toda política de
  --     aislamiento devolviendo cero filas, o peor, según cómo se combine.
  select 10,
    'V-2 · Función current_organization_id() (propiedades + cuerpo)',
    coalesce(
      (select case
         when lower(regexp_replace(regexp_replace(regexp_replace(
                'secdef=' || p.prosecdef::text || '/vol=' || p.provolatile::text
                  || '/ret=' || pg_catalog.format_type(p.prorettype, null)
                  || '/cfg=' || coalesce(array_to_string(p.proconfig, ','), '-')
                  || '/body=' || p.prosrc,
                '::(character varying|text|numeric|bpchar|uuid|integer|bigint|boolean|date|jsonb|"[^"]+")', '', 'g'), 'public\.', '', 'gi'), '[\s()]', '', 'g'))
            = lower(regexp_replace(regexp_replace(regexp_replace(
                'secdef=true/vol=s/ret=uuid/cfg=search_path=public/body=select organization_id from public.users where id = auth.uid();',
                '::(character varying|text|numeric|bpchar|uuid|integer|bigint|boolean|date|jsonb|"[^"]+")', '', 'g'), 'public\.', '', 'gi'), '[\s()]', '', 'g'))
         then 'conforme'
         else 'CAMBIÓ: secdef=' || p.prosecdef::text || ' vol=' || p.provolatile::text
              || ' cfg=' || coalesce(array_to_string(p.proconfig, ','), '-')
              || ' body=' || p.prosrc
       end
       from pg_proc p
       join pg_namespace pns on pns.oid = p.pronamespace
       where pns.nspname = 'public' and p.proname = 'current_organization_id'),
      'FALTA'),
    'conforme'

  union all

  -- ALTO-6 ─ El índice que sirve al patrón de listado real.
  --
  -- DEJÓ DE SER INFORMATIVA (2026-08-28, P0 del roadmap). Hasta acá esta fila
  -- se imprimía sin afirmarse porque el hallazgo estaba abierto y fallaba a
  -- propósito.
  --
  -- Toda query de listado de las 6 entidades de negocio tiene la misma forma:
  --   WHERE organization_id = ? AND deleted_at IS NULL ORDER BY created_at DESC
  -- y ninguna de las 6 tenía un índice que la sirviera: ni uno solo incluía
  -- deleted_at, y ninguno empezaba por (organization_id, created_at). El plan
  -- era index scan sobre (organization_id), heap fetch de todo el tenant,
  -- filtrado de deleted_at y sort completo para devolver 20 filas — dos veces
  -- por request, porque findMany y count corren en paralelo con el mismo where.
  --
  -- ÍNDICE NO PARCIAL, y la decisión tiene motivo. Un parcial
  -- (organization_id, created_at) WHERE deleted_at IS NULL sería más chico
  -- porque no indexa las filas borradas, pero el DSL de Prisma no expresa
  -- predicados parciales: viviría solo en la migración, invisible para
  -- schema.prisma, que es exactamente el estado que C-2 vino a eliminar. Éste
  -- se declara con @@index y viaja por una migración normal.
  --
  -- SE COMPARA CONTRA EL CATÁLOGO POR COLUMNAS, no contra el texto de
  -- pg_indexes.indexdef como hacía la versión informativa. Un `like
  -- '%(organization_id, created_at%'` depende del formato exacto que renderiza
  -- Postgres y no distingue la posición de las columnas clave, que es
  -- justamente lo único que decide si el índice sirve para este plan.
  select 11,
    'ALTO-6 · Los 7 índices (organization_id, deleted_at, created_at) de las entidades listables',
    coalesce(string_agg('FALTA sobre ' || e.tabla, ' ;; ' order by e.tabla), 'ninguno'),
    'ninguno'
  from (values
    ('contacts'),
    ('companies'),
    ('opportunities'),
    ('activities'),
    ('pipelines'),
    ('stages'),
    -- Módulo de stock de vehículos (migración 20260907120000): la séptima
    -- entidad con soft delete y listado por defecto, y la primera que nace CON
    -- el índice en vez de recibirlo tres meses después.
    ('vehicles')
  ) as e(tabla)
  where not exists (
    select 1
    from pg_index i
    join pg_class tc on tc.oid = i.indrelid
    join pg_namespace tns on tns.oid = tc.relnamespace
    where tns.nspname = 'public'
      and tc.relname = e.tabla
      and i.indisvalid
      -- Sin predicado: un índice parcial serviría igual para este plan, pero
      -- sería un objeto que schema.prisma no declara — la situación que la
      -- decisión de arriba descartó, y que este chequeo no debe dar por buena.
      and i.indpred is null
      and (select a.attname from pg_attribute a
             where a.attrelid = i.indrelid and a.attnum = i.indkey[0]) = 'organization_id'
      and (select a.attname from pg_attribute a
             where a.attrelid = i.indrelid and a.attnum = i.indkey[1]) = 'deleted_at'
      and (select a.attname from pg_attribute a
             where a.attrelid = i.indrelid and a.attnum = i.indkey[2]) = 'created_at'
  )

  union all

  -- ALTO-7 ─ pg_trgm y los 9 índices GIN que sirven a los search.
  --
  -- DEJÓ DE SER INFORMATIVA (2026-08-28, P0 del roadmap), igual que la fila 11,
  -- y por el mismo motivo: el hallazgo se cerró. Además dejó de preguntar solo
  -- si la extensión existe — una extensión instalada sin un solo índice GIN no
  -- acelera nada, así que "instalada" nunca fue la propiedad que importaba.
  --
  -- Los seis repositorios con search generan ILIKE '%x%' (el `contains` de
  -- Prisma con mode: insensitive). Un comodín inicial no puede usar un btree,
  -- ni siquiera sobre lower(col): sin pg_trgm es seq scan garantizado, y se
  -- paga dos veces por request porque findMany y count corren en paralelo con
  -- el mismo where.
  --
  -- Las 9 columnas son las que los buildWhere consultan de verdad, leídas del
  -- código y no supuestas: contacts (first_name, last_name, email), companies
  -- (name), opportunities (title), activities (subject, body), stages (name) y
  -- pipelines (name).
  --
  -- SE COMPARA CONTRA EL CATÁLOGO, no contra pg_get_indexdef. En Supabase las
  -- extensiones viven en el esquema extensions, así que el texto renderizado
  -- del índice trae la clase de operadores calificada como
  -- extensions.gin_trgm_ops — y el normalizador de este archivo saca la
  -- calificación public., no otras. Preguntarle a pg_opclass por el NOMBRE de
  -- la clase evita por completo esa dependencia de dónde quedó instalada la
  -- extensión. Es la técnica (a) del encabezado.
  select 12,
    'ALTO-7 · pg_trgm y los 9 índices GIN gin_trgm_ops de las columnas de búsqueda',
    coalesce(string_agg(falta, ' ;; ' order by falta), 'ninguno'),
    'ninguno'
  from (
    select 'FALTA la extensión pg_trgm' as falta
    where not exists (select 1 from pg_extension where extname = 'pg_trgm')

    union all

    select 'FALTA el índice GIN gin_trgm_ops sobre ' || e.tabla || '.' || e.columna
    from (values
      ('contacts', 'first_name'),
      ('contacts', 'last_name'),
      ('contacts', 'email'),
      ('companies', 'name'),
      ('opportunities', 'title'),
      ('activities', 'subject'),
      ('activities', 'body'),
      ('stages', 'name'),
      ('pipelines', 'name')
    ) as e(tabla, columna)
    where not exists (
      select 1
      from pg_index i
      join pg_class ic on ic.oid = i.indexrelid
      join pg_class tc on tc.oid = i.indrelid
      join pg_namespace tns on tns.oid = tc.relnamespace
      join pg_am am on am.oid = ic.relam
      join pg_opclass oc on oc.oid = i.indclass[0]
      join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
      where tns.nspname = 'public'
        and tc.relname = e.tabla
        and a.attname = e.columna
        and am.amname = 'gin'
        and oc.opcname = 'gin_trgm_ops'
        and i.indnkeyatts = 1
        and i.indisvalid
    )
  ) as faltantes

  union all

  -- B-9 ─ Filas cuyo UPDATE pondría email = NULL y violaría el NOT NULL.
  select 13,
    'B-9 · Filas de public.users sin fila en auth.users',
    count(*)::text,
    '0 — si es > 0, esos usuarios no se pueden actualizar ni remover'
  from public.users u
  where not exists (select 1 from auth.users a where a.id = u.id)

  union all

  -- C-3 ─ Toda FK entre dos tablas con organization_id es compuesta.
  --
  -- Es la garantía de aislamiento central del proyecto: Postgres rechazando a
  -- nivel de motor cualquier fila cuya organización no coincida con la de la
  -- fila referenciada.
  --
  -- ESTA FILA DEJÓ DE SER UNA LISTA (2026-08-28, P0 del roadmap). Antes
  -- enumeraba las 18 FKs conocidas y las comparaba una por una con un FULL
  -- OUTER JOIN. Eso afirmaba mucho sobre lo que YA existía y nada sobre lo que
  -- viniera después: una tabla nueva con organization_id —Resource,
  -- ServiceType, Booking, Agent, Conversation, Message, todas en el P2 del
  -- roadmap— podía nacer con una FK simple y el chequeo seguía diciendo
  -- "ninguna" hasta que alguien se acordara de editar la lista a mano. La
  -- garantía era de una lista mantenida, no del esquema.
  --
  -- Ahora la pregunta se hace al revés y sin lista: PARA TODA FK del esquema
  -- public cuyas dos tablas —la hija y la padre— tengan columna
  -- organization_id, esa FK tiene que ser
  -- (organization_id, x_id) -> padre(organization_id, id). Una tabla nueva
  -- queda cubierta por existir, no por acordarse.
  --
  -- El recorte deja afuera exactamente lo que tiene que dejar afuera, y se
  -- verificó contra el esquema real en vez de suponerse: las FKs
  -- x.organization_id -> organizations.id no entran (organizations no tiene
  -- columna organization_id, tiene id), y users.role_id / invitations.role_id
  -- tampoco (roles es un catálogo global, sin organización). Las 28 restantes
  -- son las que se afirman.
  --
  -- LAS ACCIONES REFERENCIALES SE SIGUEN AFIRMANDO, y también sin lista. La
  -- migración 20260821140200 no eligió el ON DELETE de cada FK por separado:
  -- fijó una regla —columna referenciante nullable -> NO ACTION, NOT NULL ->
  -- RESTRICT— y ON UPDATE CASCADE + MATCH SIMPLE para todas. Esa regla es
  -- derivable de pg_attribute.attnotnull, así que el chequeo la deriva en vez
  -- de transcribirla. Sin esto, generalizar habría cambiado un chequeo que
  -- atrapa un ON DELETE CASCADE colado por otro que no lo ve.
  --
  -- LA ÚNICA EXCEPCIÓN A ESA REGLA ESTÁ DECLARADA ABAJO, en un `values` con su
  -- motivo al lado, y no es una exención: el chequeo exige que
  -- stages -> pipelines sea CASCADE, y falla igual si dejara de serlo. Una
  -- excepción declarada para una FK que ya no existe también falla, con
  -- "EXCEPCIÓN HUÉRFANA" — por eso el FULL OUTER JOIN, que es lo único que
  -- quedó de la forma anterior.
  --
  -- LO QUE ESTA FILA NO PUEDE VER, y por eso existe la fila 16: a qué tabla
  -- padre debe apuntar cada FK. Una FK compuesta bien formada hacia el padre
  -- equivocado —ingestion_events(organization_id, promoted_contact_id) ->
  -- users en vez de contacts— es estructuralmente indistinguible de una
  -- correcta. Eso solo lo sabe un mapa, y ese mapa es la fila 16.
  select 14,
    'C-3 · Toda FK entre tablas con organization_id es compuesta, con las acciones de la regla',
    coalesce(string_agg(problema, ' ;; ' order by problema), 'ninguna'),
    'ninguna'
  from (
    select
      case
        when fk.conname is null then
          'EXCEPCIÓN HUÉRFANA: ' || exc.conname || ' está declarada como excepción y ya no es '
            || 'una FK entre dos tablas con organization_id — sacarla del `values`'
        when fk.n_cols = 1 then
          fk.hijo || '(' || fk.cols_hijo || ') -> ' || fk.padre || '(' || fk.cols_padre
            || '): FK SIMPLE, debería ser (organization_id, ' || fk.cols_hijo || ') -> '
            || fk.padre || '(organization_id, id)'
        when fk.cols_hijo not like 'organization_id,%' then
          fk.hijo || '(' || fk.cols_hijo || ') -> ' || fk.padre || '(' || fk.cols_padre
            || '): la primera columna referenciante debería ser organization_id'
        when fk.cols_padre <> 'organization_id,id' then
          fk.hijo || '(' || fk.cols_hijo || ') -> ' || fk.padre || '(' || fk.cols_padre
            || '): debería referenciar ' || fk.padre || '(organization_id, id)'
        when fk.upd <> 'c' then
          fk.hijo || '(' || fk.cols_hijo || '): ON UPDATE es ' || fk.upd
            || ' y debería ser CASCADE (c)'
        when fk.match_type <> 's' then
          fk.hijo || '(' || fk.cols_hijo || '): MATCH es ' || fk.match_type
            || ' y debería ser SIMPLE (s)'
        when fk.del <> coalesce(exc.del, case when fk.hija_not_null then 'r' else 'a' end) then
          fk.hijo || '(' || fk.cols_hijo || '): ON DELETE es ' || fk.del || ' y debería ser '
            || coalesce(exc.del, case when fk.hija_not_null then 'r' else 'a' end) || ' — '
            || coalesce(exc.motivo, case when fk.hija_not_null
                 then 'columna referenciante NOT NULL -> RESTRICT (r), regla de 20260821140200'
                 else 'columna referenciante nullable -> NO ACTION (a), regla de 20260821140200' end)
      end as problema
    from (values
      ('stages_organization_id_pipeline_id_fkey', 'c',
       'un Stage es una composición estricta de su Pipeline, no una referencia — excepción declarada a la regla de 20260821140200'),
      -- Usuarios por sede (docs/rubros.md §11.5, migración 20261105120000): la
      -- fila es una ASIGNACIÓN (qué usuario o qué invitación atiende qué sede),
      -- no un dato de negocio; si se borra cualquiera de los dos lados no
      -- queda nada que conservar.
      ('user_branches_organization_id_user_id_fkey', 'c',
       'la sede de un usuario es una asignación, no una referencia: se va con el usuario (R20)'),
      ('user_branches_organization_id_branch_id_fkey', 'c',
       'la sede de un usuario es una asignación, no una referencia: se va con la sede (R20)'),
      ('invitation_branches_organization_id_invitation_id_fkey', 'c',
       'la sede de una invitación es una asignación, no una referencia: se va con la invitación (R20)'),
      ('invitation_branches_organization_id_branch_id_fkey', 'c',
       'la sede de una invitación es una asignación, no una referencia: se va con la sede (R20)'),
      -- Las preguntas al asistente "¿Cómo se hace?" (migración 20261123120000):
      -- un registro de uso, como llm_turn_usages con la organización. Con
      -- RESTRICT, borrar un usuario (la purga de las organizaciones de prueba,
      -- los tests) tendría que acordarse de vaciar esto antes.
      ('help_assistant_questions_organization_id_user_id_fkey', 'c',
       'una pregunta al asistente es un registro de uso, no una referencia: se va con el usuario')
    ) as exc(conname, del, motivo)
    full outer join (
      select
        c.conname as conname,
        regexp_replace(c.conrelid::regclass::text, '^public\.', '') as hijo,
        regexp_replace(c.confrelid::regclass::text, '^public\.', '') as padre,
        array_length(c.conkey, 1) as n_cols,
        (select string_agg(a.attname, ',' order by k.ord)
           from unnest(c.conkey) with ordinality as k(attnum, ord)
           join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum) as cols_hijo,
        (select string_agg(a.attname, ',' order by k.ord)
           from unnest(c.confkey) with ordinality as k(attnum, ord)
           join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.attnum) as cols_padre,
        -- La regla de ON DELETE mira la columna referenciante que NO es
        -- organization_id — esa es la que puede ser nullable. organization_id
        -- es NOT NULL en las 6 tablas y agregarla al bool_and no cambiaría
        -- nada, pero dejaría el chequeo dependiendo de que siga siéndolo.
        (select bool_and(a.attnotnull)
           from unnest(c.conkey) as k(attnum)
           join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
           where a.attname <> 'organization_id') as hija_not_null,
        c.confupdtype::text as upd,
        c.confdeltype::text as del,
        c.confmatchtype::text as match_type
      from pg_constraint c
      join pg_namespace cns on cns.oid = c.connamespace
      where cns.nspname = 'public'
        and c.contype = 'f'
        and exists (select 1 from pg_attribute a
                      where a.attrelid = c.conrelid and a.attname = 'organization_id'
                        and a.attnum > 0 and not a.attisdropped)
        and exists (select 1 from pg_attribute a
                      where a.attrelid = c.confrelid and a.attname = 'organization_id'
                        and a.attnum > 0 and not a.attisdropped)
    ) as fk on fk.conname = exc.conname
  ) as hallazgos
  where problema is not null

  union all

  -- M-13 ─ La segunda columna clave del índice de email es lower(email).
  --
  -- Deliberadamente redundante con la fila 7, que ya compara la definición
  -- completa: esto es un guardarraíl con nombre propio para un hallazgo
  -- concreto, y falla con un mensaje que dice M-13 en vez de un diff de índice.
  --
  -- La versión anterior de esta fila era `indexdef ilike '%lower%'`, y es el
  -- ejemplo de manual de un chequeo vacío: pasa con CUALQUIER definición que
  -- mencione "lower" en cualquier parte —incluido un lower(first_name) en otra
  -- columna, o un lower() dentro del predicado— sin verificar que sea el email
  -- el que se compara sin distinguir mayúsculas. Pasaba, sí, pero no por la
  -- razón que decía.
  --
  -- pg_get_indexdef con número de columna devuelve la expresión de ESA columna
  -- clave y de ninguna otra.
  select 15,
    'M-13 · contacts_org_email_unique evalúa lower(email) en su 2.ª columna',
    coalesce(
      (select case
         when lower(regexp_replace(regexp_replace(regexp_replace(pg_get_indexdef(i.oid, 2, true), '::(character varying|text|numeric|bpchar|uuid|integer|bigint|boolean|date|jsonb|"[^"]+")', '', 'g'), 'public\.', '', 'gi'), '[\s()]', '', 'g'))
            = 'loweremail'
         then 'sobre lower(email)'
         else 'CAMBIÓ: ' || pg_get_indexdef(i.oid, 2, true)
       end
       from pg_class i
       join pg_namespace ins on ins.oid = i.relnamespace
       where ins.nspname = 'public' and i.relname = 'contacts_org_email_unique' and i.relkind = 'i'),
      'FALTA el índice'),
    'sobre lower(email)'
  union all

  -- C-3 (bis) ─ El MAPA hijo -> padre de las 126 FKs conocidas.
  --
  -- Lo único que la fila 14 no puede saber. Ese chequeo es estructural, y una
  -- FK compuesta bien formada que apunte a la tabla equivocada
  -- —ingestion_events(organization_id, promoted_contact_id) -> users en vez de
  -- contacts— es indistinguible de una correcta: dos columnas, la primera
  -- organization_id de los dos lados, acciones referenciales conformes. Pasa la
  -- fila 14 entera, y la constraint queda comparando la organización contra la
  -- tabla que no es. Es un caso real y documentado, no hipotético: es el que
  -- motivó que este chequeo dejara de contar filas en la revisión del
  -- 2026-08-25.
  --
  -- NO EXHAUSTIVA A PROPÓSITO, y es la diferencia con la versión anterior. El
  -- FULL OUTER JOIN de antes fallaba también cuando SOBRABA una FK, así que
  -- cada tabla nueva con organization_id obligaba a editar esta lista a mano —
  -- exactamente la fricción que el P0 del roadmap vino a sacar. Acá el
  -- `where not exists` va en una sola dirección: una FK de la lista que falte o
  -- haya cambiado de padre FALLA; una FK nueva que no esté en la lista NO
  -- falla, porque de esa ya se ocupa la fila 14 por existir.
  --
  -- Por eso la firma no incluye upd/del/match: esas las afirma la fila 14 para
  -- todas, y repetirlas acá sería un segundo lugar donde mantener el mismo
  -- dato. Esta fila responde una sola pregunta, y es a quién apunta cada una.
  select 16,
    'C-3 · Las 126 FKs conocidas siguen apuntando a la tabla padre de su diseño',
    coalesce(string_agg('FALTA/CAMBIÓ DE PADRE: ' || e.firma, ' ;; ' order by e.firma), 'ninguna'),
    'ninguna'
  from (values
    ('activities_organization_id_assignee_id_fkey|activities(organization_id,assignee_id)->users(organization_id,id)'),
    ('activities_organization_id_author_id_fkey|activities(organization_id,author_id)->users(organization_id,id)'),
    ('activities_organization_id_company_id_fkey|activities(organization_id,company_id)->companies(organization_id,id)'),
    ('activities_organization_id_contact_id_fkey|activities(organization_id,contact_id)->contacts(organization_id,id)'),
    ('activities_organization_id_opportunity_id_fkey|activities(organization_id,opportunity_id)->opportunities(organization_id,id)'),
    ('api_keys_organization_id_source_id_fkey|api_keys(organization_id,source_id)->sources(organization_id,id)'),
    ('bookings_organization_id_branch_id_fkey|bookings(organization_id,branch_id)->branches(organization_id,id)'),
    ('branch_business_hours_organization_id_branch_id_fkey|branch_business_hours(organization_id,branch_id)->branches(organization_id,id)'),
    ('bookings_organization_id_contact_id_fkey|bookings(organization_id,contact_id)->contacts(organization_id,id)'),
    ('bookings_organization_id_opportunity_id_fkey|bookings(organization_id,opportunity_id)->opportunities(organization_id,id)'),
    ('bookings_organization_id_resource_id_fkey|bookings(organization_id,resource_id)->resources(organization_id,id)'),
    ('bookings_organization_id_service_type_id_fkey|bookings(organization_id,service_type_id)->service_types(organization_id,id)'),
    ('companies_organization_id_owner_id_fkey|companies(organization_id,owner_id)->users(organization_id,id)'),
    ('contacts_organization_id_company_id_fkey|contacts(organization_id,company_id)->companies(organization_id,id)'),
    ('contacts_organization_id_owner_id_fkey|contacts(organization_id,owner_id)->users(organization_id,id)'),
    -- Vehículo de interés (migración 20261020120000): una FK bien formada
    -- hacia opportunities (que también tiene su UNIQUE por organización)
    -- pasaría la fila 14 entera; el padre es la UNIDAD del stock.
    ('contacts_organization_id_vehicle_of_interest_id_fkey|contacts(organization_id,vehicle_of_interest_id)->vehicles(organization_id,id)'),
    -- Unir contactos (migración 20261021120000): la autorreferencia al
    -- contacto que absorbió a este. Una FK hacia users (quien unió) o hacia
    -- companies pasaría la fila 14 entera.
    ('contacts_organization_id_merged_into_id_fkey|contacts(organization_id,merged_into_id)->contacts(organization_id,id)'),
    -- Borrado de datos personales (migración 20261116120000): quien lo hizo
    -- es de la misma organización. Una FK bien formada hacia contacts o
    -- agents pasaría la fila 14 entera.
    ('contacts_personal_data_erased_by_fkey|contacts(organization_id,personal_data_erased_by_id)->users(organization_id,id)'),
    ('google_calendar_connections_organization_id_branch_id_fkey|google_calendar_connections(organization_id,branch_id)->branches(organization_id,id)'),
    ('ingestion_events_organization_id_promoted_contact_id_fkey|ingestion_events(organization_id,promoted_contact_id)->contacts(organization_id,id)'),
    ('ingestion_events_organization_id_source_id_fkey|ingestion_events(organization_id,source_id)->sources(organization_id,id)'),
    ('invitations_organization_id_invited_by_id_fkey|invitations(organization_id,invited_by_id)->users(organization_id,id)'),
    ('opportunities_organization_id_company_id_fkey|opportunities(organization_id,company_id)->companies(organization_id,id)'),
    ('opportunities_organization_id_contact_id_fkey|opportunities(organization_id,contact_id)->contacts(organization_id,id)'),
    ('opportunities_organization_id_owner_id_fkey|opportunities(organization_id,owner_id)->users(organization_id,id)'),
    ('opportunities_organization_id_pipeline_id_fkey|opportunities(organization_id,pipeline_id)->pipelines(organization_id,id)'),
    ('opportunities_organization_id_stage_id_fkey|opportunities(organization_id,stage_id)->stages(organization_id,id)'),
    ('opportunities_organization_id_vehicle_id_fkey|opportunities(organization_id,vehicle_id)->vehicles(organization_id,id)'),
    ('qr_codes_organization_id_branch_id_fkey|qr_codes(organization_id,branch_id)->branches(organization_id,id)'),
    ('resources_organization_id_branch_id_fkey|resources(organization_id,branch_id)->branches(organization_id,id)'),
    ('service_types_organization_id_branch_id_fkey|service_types(organization_id,branch_id)->branches(organization_id,id)'),
    ('service_types_organization_id_resource_id_fkey|service_types(organization_id,resource_id)->resources(organization_id,id)'),
    ('stages_organization_id_pipeline_id_fkey|stages(organization_id,pipeline_id)->pipelines(organization_id,id)'),
    -- Módulo de stock de vehículos (migración 20260907120000). El caso que
    -- esta fila existe para atrapar tiene acá dos candidatos nuevos:
    -- vehicles.assigned_salesperson_id y vehicle_change_logs.changed_by_id
    -- apuntan a users, y una FK bien formada hacia contacts pasaría la 14.
    ('vehicle_change_logs_organization_id_changed_by_id_fkey|vehicle_change_logs(organization_id,changed_by_id)->users(organization_id,id)'),
    ('vehicle_change_logs_organization_id_vehicle_id_fkey|vehicle_change_logs(organization_id,vehicle_id)->vehicles(organization_id,id)'),
    ('vehicle_photos_organization_id_vehicle_id_fkey|vehicle_photos(organization_id,vehicle_id)->vehicles(organization_id,id)'),
    ('vehicles_organization_id_assigned_salesperson_id_fkey|vehicles(organization_id,assigned_salesperson_id)->users(organization_id,id)'),
    ('vehicles_organization_id_branch_id_fkey|vehicles(organization_id,branch_id)->branches(organization_id,id)'),
    ('working_hours_organization_id_resource_id_fkey|working_hours(organization_id,resource_id)->resources(organization_id,id)'),
    -- Módulo de Agentes de IA (migración 20260912130000). El caso que esta
    -- fila existe para atrapar tiene acá dos candidatos nuevos:
    -- conversations.assigned_user_id y messages.sender_user_id apuntan a
    -- users, y una FK bien formada hacia contacts pasaría la 14. Y dos
    -- padres nuevos: agents y conversations, con su UNIQUE (organization_id,
    -- id) propio.
    ('agents_organization_id_branch_id_fkey|agents(organization_id,branch_id)->branches(organization_id,id)'),
    ('conversations_organization_id_agent_id_fkey|conversations(organization_id,agent_id)->agents(organization_id,id)'),
    ('conversations_organization_id_assigned_user_id_fkey|conversations(organization_id,assigned_user_id)->users(organization_id,id)'),
    ('conversations_organization_id_branch_id_fkey|conversations(organization_id,branch_id)->branches(organization_id,id)'),
    ('conversations_organization_id_contact_id_fkey|conversations(organization_id,contact_id)->contacts(organization_id,id)'),
    ('messages_organization_id_conversation_id_fkey|messages(organization_id,conversation_id)->conversations(organization_id,id)'),
    ('messages_organization_id_sender_user_id_fkey|messages(organization_id,sender_user_id)->users(organization_id,id)'),
    -- Paso 5a del módulo de Agentes de IA (migración 20260912140000): el token
    -- de embed del widget, paralelo a api_keys pero colgando de agents.
    ('agent_embed_tokens_organization_id_agent_id_fkey|agent_embed_tokens(organization_id,agent_id)->agents(organization_id,id)'),
    -- Motor de automatizaciones (migración 20260913120000): la marca de
    -- ejecución cuelga de su regla con FK compuesta; automations es un padre
    -- nuevo con su UNIQUE (organization_id, id) propio.
    ('automation_executions_organization_id_automation_id_fkey|automation_executions(organization_id,automation_id)->automations(organization_id,id)'),
    -- Cotización (§39, migración 20260916120000): cuelga de su oportunidad,
    -- fotografía la unidad y registra quién la armó. created_by_id apunta a
    -- users: una FK bien formada hacia contacts pasaría la 14, que es el caso
    -- que esta fila existe para atrapar.
    ('quotes_organization_id_created_by_id_fkey|quotes(organization_id,created_by_id)->users(organization_id,id)'),
    ('quotes_organization_id_opportunity_id_fkey|quotes(organization_id,opportunity_id)->opportunities(organization_id,id)'),
    ('quotes_organization_id_vehicle_id_fkey|quotes(organization_id,vehicle_id)->vehicles(organization_id,id)'),
    -- Entrega (§40, migración 20260917120000): cuelga de su oportunidad,
    -- fotografía la unidad vendida y registra quién confirmó la entrega.
    -- delivered_by_id apunta a users, por el mismo motivo que
    -- quotes.created_by_id.
    ('deliveries_organization_id_delivered_by_id_fkey|deliveries(organization_id,delivered_by_id)->users(organization_id,id)'),
    ('deliveries_organization_id_opportunity_id_fkey|deliveries(organization_id,opportunity_id)->opportunities(organization_id,id)'),
    ('deliveries_organization_id_vehicle_id_fkey|deliveries(organization_id,vehicle_id)->vehicles(organization_id,id)'),
    -- Permuta (§41, migración 20260918120000): la unidad recibida en permuta
    -- apunta a la venta en la que entró. Es la segunda FK de vehicles hacia
    -- una tabla de negocio que NO es branches/users, y la inversa de
    -- opportunities.vehicle_id: una FK bien formada con el sentido cambiado
    -- (o hacia quotes/deliveries, que también cuelgan de opportunities) pasaría
    -- la 14.
    ('vehicles_organization_id_trade_in_opportunity_id_fkey|vehicles(organization_id,trade_in_opportunity_id)->opportunities(organization_id,id)'),
    -- Pago del cliente (§43, migración 20260920120000): cuelga de su
    -- oportunidad, igual que quotes/deliveries.
    ('payments_organization_id_opportunity_id_fkey|payments(organization_id,opportunity_id)->opportunities(organization_id,id)'),
    -- Historial de pagos (PR-17b, migración 20261124120000): cuelga de la
    -- oportunidad (no del pago, que se borra físicamente) y changed_by_id
    -- apunta a users; una FK bien formada hacia contacts pasaría la 14.
    ('payment_changes_organization_id_changed_by_id_fkey|payment_changes(organization_id,changed_by_id)->users(organization_id,id)'),
    ('payment_changes_organization_id_opportunity_id_fkey|payment_changes(organization_id,opportunity_id)->opportunities(organization_id,id)'),
    -- Base de conocimiento por sucursal (§59, migración 20260924120000):
    -- cuelga de una SUCURSAL, igual que agents — no de la organización ni de
    -- un agente. Una FK bien formada hacia agents (que también tiene su
    -- UNIQUE (organization_id, id)) pasaría la 14 y sería el error de diseño
    -- que esta fila existe para atrapar: la base de conocimiento es del
    -- negocio, no de un agente en particular.
    ('knowledge_base_entries_organization_id_branch_id_fkey|knowledge_base_entries(organization_id,branch_id)->branches(organization_id,id)'),
    -- Vendedor por defecto por sucursal (ítem 69, migración 20260925120000):
    -- la PRIMERA FK de branches hacia una tabla que no es organizations. Una
    -- FK bien formada hacia contacts (que también tiene su UNIQUE
    -- (organization_id, id)) pasaría la fila 14 entera, y dejaría la sucursal
    -- apuntando a un contacto donde debería haber un vendedor.
    ('branches_organization_id_default_owner_id_fkey|branches(organization_id,default_owner_id)->users(organization_id,id)'),
    -- Sincronización del stock con la base de conocimiento (§70, migración
    -- 20260925120000): la entrada GENERADA apunta a la unidad de vehicles que
    -- la escribió. Nullable —toda entrada escrita a mano tiene NULL acá— y por
    -- eso NO ACTION. Una FK bien formada hacia quotes o deliveries (que también
    -- fotografían una unidad y también tienen su UNIQUE por organización)
    -- pasaría la 14 entera: lo que esta fila afirma es que el padre es la
    -- UNIDAD, no ningún documento que hable de ella.
    ('knowledge_base_entries_organization_id_source_vehicle_id_fkey|knowledge_base_entries(organization_id,source_vehicle_id)->vehicles(organization_id,id)'),
    -- Brief de cada conversación (ítem 73, migración 20260927120000): quién
    -- CORRIGIÓ A MANO el resumen que redactó la IA. Es la segunda FK de
    -- conversations hacia users, y el caso que esta fila existe para atrapar
    -- está acá más a mano que en ningún lado: conversations.contact_id apunta
    -- a contacts, así que una FK bien formada de brief_edited_by_user_id hacia
    -- contacts pasaría la fila 14 entera y dejaría el brief atribuido al
    -- CLIENTE en vez de al vendedor que lo escribió.
    ('conversations_organization_id_brief_edited_by_user_id_fkey|conversations(organization_id,brief_edited_by_user_id)->users(organization_id,id)'),
    -- Cola del webhook de WhatsApp (ítem 125, migración 20260930120000): el
    -- entrante que dispara el job y la respuesta que produjo. Las dos van a
    -- messages; una que apuntara a conversations pasaría la fila 14 igual.
    ('agent_inbound_jobs_organization_id_message_id_fkey|agent_inbound_jobs(organization_id,message_id)->messages(organization_id,id)'),
    ('agent_inbound_jobs_organization_id_response_message_id_fkey|agent_inbound_jobs(organization_id,response_message_id)->messages(organization_id,id)'),
    -- Seguimiento por WhatsApp con el QR (ítem 159, migración
    -- 20261002120000): el envío agendado cuelga de la regla que lo agendó, de
    -- la oportunidad ganada, del contacto que lo recibe y del QR que manda. El
    -- caso que esta fila atrapa está a mano: contact_id y opportunity_id van a
    -- tablas distintas que las dos tienen UNIQUE (organization_id, id), y
    -- cruzarlas pasaría la fila 14 entera.
    ('qr_follow_ups_organization_id_automation_id_fkey|qr_follow_ups(organization_id,automation_id)->automations(organization_id,id)'),
    ('qr_follow_ups_organization_id_contact_id_fkey|qr_follow_ups(organization_id,contact_id)->contacts(organization_id,id)'),
    ('qr_follow_ups_organization_id_opportunity_id_fkey|qr_follow_ups(organization_id,opportunity_id)->opportunities(organization_id,id)'),
    ('qr_follow_ups_organization_id_qr_code_id_fkey|qr_follow_ups(organization_id,qr_code_id)->qr_codes(organization_id,id)'),
    -- Identidad de un contacto en Instagram/Messenger (ítem 169, migración
    -- 20261005120000): el PSID/IGSID apunta a contacts. Una FK bien formada
    -- hacia users (que también tiene UNIQUE (organization_id, id)) pasaría la
    -- fila 14 y dejaría la identidad colgada de un vendedor.
    ('contact_channel_identities_organization_id_contact_id_fkey|contact_channel_identities(organization_id,contact_id)->contacts(organization_id,id)'),
    -- Cupón de descuento de un solo uso (ítem 176, migración 20261006120000).
    -- consumed_by_user_id es el candidato de siempre: una FK bien formada
    -- hacia contacts (el cliente, no el empleado que canjeó) pasaría la fila
    -- 14 entera.
    ('discount_vouchers_organization_id_automation_id_fkey|discount_vouchers(organization_id,automation_id)->automations(organization_id,id)'),
    ('discount_vouchers_organization_id_consumed_by_user_id_fkey|discount_vouchers(organization_id,consumed_by_user_id)->users(organization_id,id)'),
    ('discount_vouchers_organization_id_contact_id_fkey|discount_vouchers(organization_id,contact_id)->contacts(organization_id,id)'),
    ('discount_vouchers_organization_id_opportunity_id_fkey|discount_vouchers(organization_id,opportunity_id)->opportunities(organization_id,id)'),
    -- Cupón creado a mano (migración 20261018120000). created_by_user_id: una
    -- FK hacia contacts (el cliente, no quien lo creó) pasaría la fila 14
    -- entera; branch_id: la sucursal de cuyo número sale, no la del agente.
    ('discount_vouchers_organization_id_created_by_user_id_fkey|discount_vouchers(organization_id,created_by_user_id)->users(organization_id,id)'),
    ('discount_vouchers_organization_id_branch_id_fkey|discount_vouchers(organization_id,branch_id)->branches(organization_id,id)'),
    -- Agente de IA interno (ítem 179, migración 20261007120000). user_id es
    -- el candidato de siempre: una FK bien formada hacia contacts (que también
    -- tiene UNIQUE (organization_id, id)) pasaría la fila 14 y dejaría el hilo
    -- colgado de un cliente en vez de un empleado.
    ('internal_agent_messages_organization_id_internal_agent_id_fkey|internal_agent_messages(organization_id,internal_agent_id)->internal_agents(organization_id,id)'),
    ('internal_agent_messages_organization_id_user_id_fkey|internal_agent_messages(organization_id,user_id)->users(organization_id,id)'),
    -- Cupón de descuento agendado (ítem 177, migración 20261008120000): el
    -- mismo molde que qr_follow_ups, con la sucursal en lugar del QR y el
    -- cupón emitido (nullable). discount_voucher_id es el candidato de esta
    -- tabla: una FK bien formada hacia qr_codes o hacia cualquier otra tabla
    -- con UNIQUE (organization_id, id) pasaría la fila 14 entera. Dos nombres
    -- quedan truncados a 63 caracteres por Postgres, tal cual los genera
    -- Prisma.
    ('discount_voucher_follow_ups_organization_id_automation_id_fkey|discount_voucher_follow_ups(organization_id,automation_id)->automations(organization_id,id)'),
    ('discount_voucher_follow_ups_organization_id_branch_id_fkey|discount_voucher_follow_ups(organization_id,branch_id)->branches(organization_id,id)'),
    ('discount_voucher_follow_ups_organization_id_contact_id_fkey|discount_voucher_follow_ups(organization_id,contact_id)->contacts(organization_id,id)'),
    ('discount_voucher_follow_ups_organization_id_discount_vouch_fkey|discount_voucher_follow_ups(organization_id,discount_voucher_id)->discount_vouchers(organization_id,id)'),
    ('discount_voucher_follow_ups_organization_id_opportunity_id_fkey|discount_voucher_follow_ups(organization_id,opportunity_id)->opportunities(organization_id,id)'),
    -- Plantilla de WhatsApp por regla (ítem 181, migración 20261009120000):
    -- la plantilla cuelga de la AUTOMATIZACIÓN que manda con ella. Una FK
    -- bien formada hacia agents (el otro "configurador" de mensajes, también
    -- con UNIQUE (organization_id, id)) pasaría la fila 14 entera.
    ('whatsapp_templates_organization_id_automation_id_fkey|whatsapp_templates(organization_id,automation_id)->automations(organization_id,id)'),
    -- Seguimiento automático de consultas (ítem 185, migración 20261029120000):
    -- el mismo molde que discount_voucher_follow_ups con la conversación en
    -- lugar de la oportunidad. conversation_id es el candidato de esta tabla:
    -- una FK bien formada hacia messages (que también tiene UNIQUE
    -- (organization_id, id)) pasaría la fila 14 entera.
    ('inquiry_follow_ups_organization_id_automation_id_fkey|inquiry_follow_ups(organization_id,automation_id)->automations(organization_id,id)'),
    ('inquiry_follow_ups_organization_id_branch_id_fkey|inquiry_follow_ups(organization_id,branch_id)->branches(organization_id,id)'),
    ('inquiry_follow_ups_organization_id_contact_id_fkey|inquiry_follow_ups(organization_id,contact_id)->contacts(organization_id,id)'),
    ('inquiry_follow_ups_organization_id_conversation_id_fkey|inquiry_follow_ups(organization_id,conversation_id)->conversations(organization_id,id)'),
    -- Configuración de la sede de una clínica (docs/rubros.md §1.3, migración
    -- 20261101120000): la sede de la misma organización.
    ('clinic_branch_settings_organization_id_branch_id_fkey|clinic_branch_settings(organization_id,branch_id)->branches(organization_id,id)'),
    -- Los profesionales de una prestación de clínica (docs/rubros.md §4.3,
    -- migración 20261102120000): la prestación y el profesional de la misma
    -- organización.
    ('service_type_resources_organization_id_service_type_id_fkey|service_type_resources(organization_id,service_type_id)->service_types(organization_id,id)'),
    ('service_type_resources_organization_id_resource_id_fkey|service_type_resources(organization_id,resource_id)->resources(organization_id,id)'),
    -- Canales de Google Calendar en su propia tabla (docs/rubros.md §4.6,
    -- migración 20261103120000): la sucursal de la misma organización, igual
    -- que la conexión.
    ('google_calendar_channels_organization_id_branch_id_fkey|google_calendar_channels(organization_id,branch_id)->branches(organization_id,id)'),
    -- Usuarios por sede (docs/rubros.md §11.5, migración 20261105120000). La
    -- sede de una tarea y las sedes de un usuario o de una invitación: las
    -- cuatro apuntan a branches o a su dueño. Una FK bien formada hacia
    -- resources o hacia agents (que también tienen UNIQUE (organization_id,
    -- id)) pasaría la fila 14 entera.
    ('activities_organization_id_branch_id_fkey|activities(organization_id,branch_id)->branches(organization_id,id)'),
    ('user_branches_organization_id_user_id_fkey|user_branches(organization_id,user_id)->users(organization_id,id)'),
    ('user_branches_organization_id_branch_id_fkey|user_branches(organization_id,branch_id)->branches(organization_id,id)'),
    ('invitation_branches_organization_id_invitation_id_fkey|invitation_branches(organization_id,invitation_id)->invitations(organization_id,id)'),
    ('invitation_branches_organization_id_branch_id_fkey|invitation_branches(organization_id,branch_id)->branches(organization_id,id)'),
    -- Bloqueos de los profesionales (docs/rubros.md §4.5, migración
    -- 20261106120000): el profesional de la misma organización. Una FK bien
    -- formada hacia branches o service_types pasaría la fila 14 entera.
    ('resource_time_offs_organization_id_resource_id_fkey|resource_time_offs(organization_id,resource_id)->resources(organization_id,id)'),
    -- Un calendario de Google por profesional (docs/rubros.md §4.6, migración
    -- 20261107120000): el canal de un calendario apunta al profesional dueño.
    -- Una FK bien formada hacia branches o service_types pasaría la fila 14.
    ('google_calendar_channels_organization_id_resource_id_fkey|google_calendar_channels(organization_id,resource_id)->resources(organization_id,id)'),
    -- Recordatorio de turno de clínica (docs/rubros.md §6, migración
    -- 20261109120000): el turno, el paciente y la regla de la misma
    -- organización.
    ('booking_messages_organization_id_booking_id_fkey|booking_messages(organization_id,booking_id)->bookings(organization_id,id)'),
    ('booking_messages_organization_id_contact_id_fkey|booking_messages(organization_id,contact_id)->contacts(organization_id,id)'),
    ('booking_messages_organization_id_automation_id_fkey|booking_messages(organization_id,automation_id)->automations(organization_id,id)'),
    -- La tarea después del turno de una clínica (docs/rubros.md §7.3,
    -- migración 20261113120000): el turno y la regla de la misma organización.
    ('activities_organization_id_source_booking_id_fkey|activities(organization_id,source_booking_id)->bookings(organization_id,id)'),
    ('activities_organization_id_source_automation_id_fkey|activities(organization_id,source_automation_id)->automations(organization_id,id)'),
    -- El historial de los mensajes de salud de una clínica (docs/rubros.md
    -- §5.3, migración 20261114120000): quien cambió es de la misma
    -- organización. Una FK bien formada hacia agents o resources pasaría la
    -- fila 14 entera.
    ('clinic_health_settings_changes_changed_by_fkey|clinic_health_settings_changes(organization_id,changed_by_id)->users(organization_id,id)'),
    -- El módulo Servicios (docs/servicios.md §2, migración 20261118120000): cada FK del
    -- taller apunta a su padre de diseño. Una FK bien formada hacia otro padre
    -- con UNIQUE (organization_id, id) —el contacto de una orden apuntando a
    -- users, la orden de una foto apuntando a customer_vehicles— pasaría la
    -- fila 14 entera.
    ('customer_vehicles_branch_fkey|customer_vehicles(organization_id,branch_id)->branches(organization_id,id)'),
    ('customer_vehicles_contact_fkey|customer_vehicles(organization_id,contact_id)->contacts(organization_id,id)'),
    ('customer_vehicles_next_service_order_fkey|customer_vehicles(organization_id,next_service_set_from_order_id)->service_orders(organization_id,id)'),
    ('customer_vehicles_source_opportunity_fkey|customer_vehicles(organization_id,source_opportunity_id)->opportunities(organization_id,id)'),
    ('customer_vehicles_source_vehicle_fkey|customer_vehicles(organization_id,source_vehicle_id)->vehicles(organization_id,id)'),
    ('cv_owner_changes_changed_by_fkey|customer_vehicle_owner_changes(organization_id,changed_by_id)->users(organization_id,id)'),
    ('cv_owner_changes_from_contact_fkey|customer_vehicle_owner_changes(organization_id,from_contact_id)->contacts(organization_id,id)'),
    ('cv_owner_changes_stock_vehicle_fkey|customer_vehicle_owner_changes(organization_id,stock_vehicle_id)->vehicles(organization_id,id)'),
    ('cv_owner_changes_to_contact_fkey|customer_vehicle_owner_changes(organization_id,to_contact_id)->contacts(organization_id,id)'),
    ('cv_owner_changes_vehicle_fkey|customer_vehicle_owner_changes(organization_id,customer_vehicle_id)->customer_vehicles(organization_id,id)'),
    ('service_orders_assignee_fkey|service_orders(organization_id,assignee_id)->users(organization_id,id)'),
    ('service_orders_booking_fkey|service_orders(organization_id,booking_id)->bookings(organization_id,id)'),
    ('service_orders_branch_fkey|service_orders(organization_id,branch_id)->branches(organization_id,id)'),
    ('service_orders_contact_fkey|service_orders(organization_id,contact_id)->contacts(organization_id,id)'),
    ('service_orders_created_by_fkey|service_orders(organization_id,created_by_id)->users(organization_id,id)'),
    ('service_orders_customer_vehicle_fkey|service_orders(organization_id,customer_vehicle_id)->customer_vehicles(organization_id,id)'),
    ('so_approvals_order_fkey|service_order_approvals(organization_id,service_order_id)->service_orders(organization_id,id)'),
    ('so_approvals_recorded_by_fkey|service_order_approvals(organization_id,recorded_by_id)->users(organization_id,id)'),
    ('so_job_types_job_type_fkey|service_order_job_types(organization_id,service_job_type_id)->service_job_types(organization_id,id)'),
    ('so_job_types_order_fkey|service_order_job_types(organization_id,service_order_id)->service_orders(organization_id,id)'),
    ('so_photos_order_fkey|service_order_photos(organization_id,service_order_id)->service_orders(organization_id,id)'),
    ('so_photos_uploaded_by_fkey|service_order_photos(organization_id,uploaded_by_id)->users(organization_id,id)'),
    ('so_status_changes_changed_by_fkey|service_order_status_changes(organization_id,changed_by_id)->users(organization_id,id)'),
    ('so_status_changes_order_fkey|service_order_status_changes(organization_id,service_order_id)->service_orders(organization_id,id)'),
    -- S6 (migración 20261119120000).
    ('activities_source_notice_fkey|activities(organization_id,source_notice_id)->customer_vehicle_notices(organization_id,id)'),
    ('activities_source_service_order_fkey|activities(organization_id,source_service_order_id)->service_orders(organization_id,id)'),
    ('cv_notices_vehicle_fkey|customer_vehicle_notices(organization_id,customer_vehicle_id)->customer_vehicles(organization_id,id)'),
    ('cv_notices_automation_fkey|customer_vehicle_notices(organization_id,automation_id)->automations(organization_id,id)'),
    ('cv_notices_created_by_fkey|customer_vehicle_notices(organization_id,created_by_id)->users(organization_id,id)'),
    ('service_messages_organization_id_automation_id_fkey|service_messages(organization_id,automation_id)->automations(organization_id,id)'),
    ('service_messages_organization_id_notice_id_fkey|service_messages(organization_id,notice_id)->customer_vehicle_notices(organization_id,id)'),
    ('service_messages_organization_id_customer_vehicle_id_fkey|service_messages(organization_id,customer_vehicle_id)->customer_vehicles(organization_id,id)'),
    ('service_messages_organization_id_service_order_id_fkey|service_messages(organization_id,service_order_id)->service_orders(organization_id,id)'),
    ('service_messages_organization_id_contact_id_fkey|service_messages(organization_id,contact_id)->contacts(organization_id,id)'),
    ('service_messages_organization_id_branch_id_fkey|service_messages(organization_id,branch_id)->branches(organization_id,id)')
  ) as e(firma)
  where not exists (
    select 1
    from pg_constraint c
    join pg_namespace cns on cns.oid = c.connamespace
    where cns.nspname = 'public'
      and c.contype = 'f'
      and c.conname || '|'
          || regexp_replace(c.conrelid::regclass::text, '^public\.', '') || '('
          || (select string_agg(a.attname, ',' order by k.ord)
                from unnest(c.conkey) with ordinality as k(attnum, ord)
                join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum)
          || ')->'
          || regexp_replace(c.confrelid::regclass::text, '^public\.', '') || '('
          || (select string_agg(a.attname, ',' order by k.ord)
                from unnest(c.confkey) with ordinality as k(attnum, ord)
                join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.attnum)
          || ')' = e.firma
  )

  union all

  -- V-2 ─ Los índices parciales NO únicos, comparados por DEFINICIÓN COMPLETA.
  --
  -- La fila 7 afirma solo los índices únicos parciales; hasta M-7 de
  -- docs-privados/auditoria-2026-08-29.md (local, no está en GitHub) ningún índice parcial no único estaba
  -- afirmado en ninguna fila. Un índice de rendimiento perdido en un rebase no
  -- rompe ningún test —la consulta sigue devolviendo lo mismo, solo que con un
  -- scan— y es exactamente la clase de regresión que solo un chequeo de esquema
  -- puede ver. Misma técnica que la fila 7: pg_get_indexdef entero contra la
  -- definición esperada, pasando los dos lados por el normalizador.
  --
  -- NACIÓ CON EL ÍNDICE DE bookings.google_event_id (M-7), que ya no está acá:
  -- V-4 lo volvió UNIQUE (migración 20260902140000) y pasó a la fila 7, que es
  -- la que afirma los únicos parciales. Hoy la fila contiene los tres de B-14;
  -- cualquier índice parcial no único nuevo va en ESTA MISMA fila, no en una
  -- nueva.
  select 17,
    'V-2 · Índices parciales no únicos que faltan o cambiaron de definición',
    coalesce(string_agg(e.nombre || ' → ' || coalesce(a.def, 'FALTA'), ' ;; ' order by e.nombre), 'ninguno'),
    'ninguno'
  from (values
    -- Ítem 125 de docs/auditoria-2026-09-24-punta-a-punta.md (migración
    -- 20260930120000): la cola del webhook de WhatsApp. Incluye PROCESSING
    -- porque un job con el lease vencido también es reclamable.
    -- Ítem 177 (migración 20261008120000): la cola de cupones de descuento
    -- agendados. Mismo molde que qr_follow_ups_claimable_idx.
    ('discount_voucher_follow_ups_claimable_idx',
     'CREATE INDEX discount_voucher_follow_ups_claimable_idx ON public.discount_voucher_follow_ups USING btree (next_attempt_at) WHERE (status = ''PENDING''::"DiscountVoucherFollowUpStatus")'),
    -- Ítem 185 (migración 20261029120000): la cola de seguimientos de
    -- consultas por WhatsApp. Mismo molde.
    ('inquiry_follow_ups_claimable_idx',
     'CREATE INDEX inquiry_follow_ups_claimable_idx ON public.inquiry_follow_ups USING btree (next_attempt_at) WHERE (status = ''PENDING''::"InquiryFollowUpStatus")'),
    ('agent_inbound_jobs_claimable_idx',
     'CREATE INDEX agent_inbound_jobs_claimable_idx ON public.agent_inbound_jobs USING btree (COALESCE(next_attempt_at, created_at)) WHERE (status = ANY (ARRAY[''PENDING''::"AgentInboundJobStatus", ''PROCESSING''::"AgentInboundJobStatus"]))'),
    -- B-14 (docs-privados/auditoria-2026-08-29.md (local, no está en GitHub)): los índices de las COLAS. Si se
    -- pierden, los reclamos degradan a seq scan sin ningún error — la clase de
    -- regresión que solo este chequeo ve. El de ingestion_events es además el
    -- caso que motivó el hallazgo: cambió de forma con B-30 (migración
    -- 20260902130000, de (created_at) a la expresión con coalesce) y hasta
    -- esta fila nadie afirmaba ni la forma vieja ni la nueva.
    ('ingestion_events_pending_created_at_idx',
     'CREATE INDEX ingestion_events_pending_created_at_idx ON public.ingestion_events USING btree (COALESCE(next_attempt_at, created_at)) WHERE (status = ''PENDING''::"IngestionStatus")'),
    ('outbox_events_claimable_idx',
     'CREATE INDEX outbox_events_claimable_idx ON public.outbox_events USING btree (COALESCE(next_attempt_at, created_at)) WHERE (status = ''PENDING''::"OutboxStatus")'),
    -- Ítem 159 (migración 20261002120000): la cola de seguimientos por
    -- WhatsApp con el QR. Sin coalesce: next_attempt_at es NOT NULL.
    ('qr_follow_ups_claimable_idx',
     'CREATE INDEX qr_follow_ups_claimable_idx ON public.qr_follow_ups USING btree (next_attempt_at) WHERE (status = ''PENDING''::"QrFollowUpStatus")'),
    -- Recordatorio de turno de clínica (migración 20261109120000): la cola y
    -- la barrida de "sin respuesta" (docs/rubros.md §6.5).
    ('booking_messages_claimable_idx',
     'CREATE INDEX booking_messages_claimable_idx ON public.booking_messages USING btree (next_attempt_at) WHERE (status = ''PENDING''::"BookingMessageStatus")'),
    ('booking_messages_sin_respuesta_idx',
     'CREATE INDEX booking_messages_sin_respuesta_idx ON public.booking_messages USING btree (sent_at) WHERE ((status = ''SENT''::"BookingMessageStatus") AND (responded_at IS NULL) AND (no_response_task_at IS NULL))'),
    ('sources_org_created_at_idx',
     'CREATE INDEX sources_org_created_at_idx ON public.sources USING btree (organization_id, created_at) WHERE (deleted_at IS NULL)'),
    -- El módulo Servicios (docs/servicios.md §6.2 y §7.2, migración 20261118120000): los
    -- barridos diarios del próximo service y del recambio, solo sobre vehículos
    -- vigentes.
    ('customer_vehicles_next_service_idx',
     'CREATE INDEX customer_vehicles_next_service_idx ON public.customer_vehicles USING btree (organization_id, next_service_due_on) WHERE ((deleted_at IS NULL) AND (ownership_ended_at IS NULL) AND (NOT reminders_opt_out) AND (next_service_due_on IS NOT NULL))'),
    ('customer_vehicles_purchased_on_idx',
     'CREATE INDEX customer_vehicles_purchased_on_idx ON public.customer_vehicles USING btree (organization_id, purchased_on) WHERE ((deleted_at IS NULL) AND (ownership_ended_at IS NULL) AND (purchased_on IS NOT NULL))'),
    -- S6 (migración 20261119120000): el reclamo de la cola del módulo.
    ('service_messages_claimable_idx',
     'CREATE INDEX service_messages_claimable_idx ON public.service_messages USING btree (next_attempt_at) WHERE (status = ''PENDING''::"BookingMessageStatus")'),
    -- H-1 (migración 20261120120000): el reintento automático de la plantilla
    -- de WhatsApp de una regla, cuando mandarla a Meta falló por algo temporal.
    ('automations_template_sync_next_at_idx',
     'CREATE INDEX automations_template_sync_next_at_idx ON public.automations USING btree (template_sync_next_at) WHERE (template_sync_next_at IS NOT NULL)')
  ) as e(nombre, esperado)
  left join lateral (
    select pg_get_indexdef(i.oid) as def
    from pg_class i
    join pg_namespace ins on ins.oid = i.relnamespace
    where ins.nspname = 'public' and i.relname = e.nombre and i.relkind = 'i'
  ) as a on true
  where a.def is null
     or lower(regexp_replace(regexp_replace(regexp_replace(a.def, '::(character varying|text|numeric|bpchar|uuid|integer|bigint|boolean|date|jsonb|"[^"]+")', '', 'g'), 'public\.', '', 'gi'), '[\s()]', '', 'g'))
      <> lower(regexp_replace(regexp_replace(regexp_replace(e.esperado, '::(character varying|text|numeric|bpchar|uuid|integer|bigint|boolean|date|jsonb|"[^"]+")', '', 'g'), 'public\.', '', 'gi'), '[\s()]', '', 'g'))

  union all

  -- V-3 (docs-privados/auditoria-2026-08-29.md (local, no está en GitHub)) ─ Privilegios POR DEFECTO sobre las
  -- tablas NUEVAS de public.
  --
  -- Las filas 1 y 2 preguntan por las tablas que EXISTEN. Ésta pregunta por
  -- las que todavía no: pg_default_acl es lo que Postgres consulta al crear
  -- una tabla para decidir con qué ACL nace, y es donde 20260821140100 (sin
  -- FOR ROLE) y 20260902150000 (FOR ROLE postgres) registraron el REVOKE a
  -- anon/authenticated. Ninguna otra fila lo miraba: un rebase que perdiera
  -- esas migraciones, o una migración futura que volviera a otorgar, dejaría
  -- que la próxima tabla naciera abierta —y sin RLS hasta que M-5 se la
  -- agregue— sin que ningún test funcional lo note.
  --
  -- Valores de catálogo (técnica a): aclexplode sobre defaclacl, sin texto
  -- renderizado ni normalizador. Se mira PUBLIC además de anon/authenticated,
  -- por lo mismo que las filas 1 y 2: un GRANT ... TO PUBLIC se los da a los
  -- dos igual. Y no solo el rol `postgres`: cualquier rol que HOY sea dueño de
  -- tablas en public es un rol que crea tablas, y sus defaults también tienen
  -- que estar cerrados — es lo que hace estructural al chequeo. Los defaults
  -- de supabase_admin sobre public (que sí otorgan a anon/authenticated)
  -- quedan afuera mientras supabase_admin no sea dueño de ninguna tabla de
  -- public; el día que lo sea, esta fila lo dice.
  --
  -- SOLO TABLAS (defaclobjtype 'r'), como las migraciones que afirma. Los
  -- defaults sobre secuencias y funciones siguen siendo los de Supabase.
  select 18,
    'V-3 · Grants por defecto a anon/authenticated/PUBLIC sobre tablas nuevas de public',
    coalesce(string_agg(r.rolname || '→' || coalesce(g.rolname, 'PUBLIC') || ':' || a.privilege_type, ', '
                        order by r.rolname, coalesce(g.rolname, 'PUBLIC'), a.privilege_type), 'ninguno'),
    'ninguno'
  from pg_default_acl d
  join pg_roles r on r.oid = d.defaclrole
  join pg_namespace n on n.oid = d.defaclnamespace
  cross join lateral aclexplode(d.defaclacl) a
  left join pg_roles g on g.oid = a.grantee
  where n.nspname = 'public'
    and coalesce(g.rolname, 'PUBLIC') in ('anon', 'authenticated', 'PUBLIC')
    and (r.rolname = 'postgres'
         or exists (select 1 from pg_class c
                    where c.relkind in ('r', 'p') and c.relnamespace = n.oid and c.relowner = r.oid))
    and d.defaclobjtype = 'r'


) as diagnostico
order by n;


-- ---------------------------------------------------------------------------
-- Prueba definitiva de C-1 (opcional, fuera de SQL — solo si el chequeo 1
-- devuelve algo distinto de "ninguno").
--
-- Con la sesión de un usuario de rol USER abierta en la app, en la consola
-- del navegador:
--
--   const { data, error } = await window.supabase
--     .from('roles').select('id,name');
--   console.log(data, error);
--
-- Si `data` trae los roles, PostgREST está abierto. NO ejecutar el PATCH de
-- escalada contra una base con datos reales: alcanza con confirmar la
-- lectura.
-- ---------------------------------------------------------------------------
