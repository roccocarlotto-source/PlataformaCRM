import dotenv from "dotenv";
import { z } from "zod";
import { leerAccesosDeVoz } from "../voz/accesos";
// Primer módulo que valida con zod: instala los textos de error de zod 3 para
// todo el proceso (ver utils/erroresDeZod.ts).
import "../utils/erroresDeZod";
import { readFileSync } from "node:fs";
import { assertBaseLocalEnTest, correBajoTests, forzarConexionesDeTest } from "../utils/baseLocal";

// Qué .env cargar. Por defecto ".env" (mismo comportamiento de siempre, el que
// tenía "dotenv/config"), salvo que el propio proceso ya traiga NODE_ENV=test
// en su entorno — lo hace "test:integration" en package.json — en cuyo caso
// carga ".env.test" en su lugar y NO ".env": dotenv.config({ path }) con un
// path explícito reemplaza la búsqueda por default, no se combina con ella.
//
// Es la contraparte local de B-35 (docs-privados/auditoria-2026-08-29.md (local, no está en GitHub)): ahí el fix
// fue que el job de integración del CI declare NODE_ENV=test para no correr
// con el nivel de log de "development" contra un Postgres real. Acá el motivo
// es más fuerte que el logging — separa la base contra la que corre la suite
// de integración (".env.test", el stack local que levanta `supabase start`)
// de la que usa `npm run dev` (".env", hoy apuntando al proyecto real de
// Supabase). Sin esto, "test:integration" corría contra la base de
// PRODUCCIÓN: mismo archivo para todo, sin ninguna served que los separe.
//
// process.env.NODE_ENV tiene que estar seteado ANTES de esta línea para que
// la elección funcione — lo está, porque "test:integration" lo antepone al
// propio comando de tsx, así que ya es parte del entorno del proceso cuando
// Node ejecuta este módulo.
//
// Y ESTE MÓDULO TIENE QUE CORRER ANTES QUE @prisma/client — incidente del
// 27/09/2026. El cliente de Prisma carga `.env` por su cuenta AL IMPORTARSE,
// y dotenv no pisa variables ya seteadas: si un archivo de test importaba
// @prisma/client antes que esto, DATABASE_URL quedaba la del `.env` (la base
// real) y `.env.test` ya no la cambiaba. Por eso "test:integration" precarga
// este archivo con `--import` (package.json), antes que cualquier test.
dotenv.config({ path: process.env.NODE_ENV === "test" ? ".env.test" : ".env" });

// Freno temprano: con NODE_ENV=test, una base que no es local aborta acá. El
// definitivo está en lib/prisma.ts, justo antes de construir el cliente. Ver
// assertBaseLocalEnTest en utils/baseLocal.ts.
// FABLE-H-01 (docs-privados, local): corriendo tests —por el script, con un
// archivo suelto o desde el IDE—, la base y Supabase son SIEMPRE los de
// `.env.test`, aunque el `.env` de esta carpeta apunte a otro lado. Ver
// correBajoTests y forzarConexionesDeTest en utils/baseLocal.ts.
if (correBajoTests()) {
  let deEnvTest: Record<string, string> | null = null;
  try {
    deEnvTest = dotenv.parse(readFileSync(".env.test"));
  } catch {
    // Sin .env.test (el CI): las variables vienen del entorno.
  }
  forzarConexionesDeTest(process.env, deEnvTest);
}

assertBaseLocalEnTest(process.env);

// DATABASE_URL, DIRECT_URL y las variables SUPABASE_* quedaron opcionales acá
// a propósito (ver src/lib/*.ts): cada consumidor valida su propia presencia
// en el momento de uso (lib/jwt.ts, lib/supabaseAdmin.ts), así el servidor
// sigue arrancando y /health sigue funcionando aunque falte alguna.
const envSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  CORS_ORIGIN: z.string().min(1, "CORS_ORIGIN es requerido"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).optional(),

  DATABASE_URL: z.string().optional(),
  DIRECT_URL: z.string().optional(),

  // DEV_ALLOW_REMOTE_DB: en development, los workers NO arrancan si
  // DATABASE_URL no es local (G-02 de la auditoría del 24/09, ver
  // src/utils/workersHabilitados.ts). Esta variable es el pedido explícito
  // para arrancarlos igual. En production y test no tiene efecto. Mismo enum
  // explícito que INGEST_WORKER_ENABLED, por el mismo motivo.
  DEV_ALLOW_REMOTE_DB: z
    .enum(["true", "false"])
    .default("false")
    .transform((valor) => valor === "true"),

  // WORKERS_ENABLED: "false" apaga TODOS los workers y las automatizaciones
  // de este proceso, en cualquier entorno (src/utils/workersHabilitados.ts).
  // Para cuando dos servidores comparten la base y solo uno tiene que procesar
  // las colas. Las *_WORKER_ENABLED de cada worker siguen valiendo, pero no
  // todos tienen una. Default "true": sin cargarla, nada cambia.
  WORKERS_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((valor) => valor === "true"),

  SUPABASE_URL: z.string().optional(),
  SUPABASE_ANON_KEY: z.string().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),

  // Ingesta (docs/ingestion-architecture.md §3) — el único límite de tasa del
  // proyecto que es configurable por entorno, y a propósito: los otros cuatro
  // (rateLimit.ts) acotan acciones cuyo volumen legítimo conocemos —
  // registrarse, aceptar una invitación, escribir como ADMIN. Este lo tensa un
  // emisor externo (una landing page de cara a internet) cuyo tráfico real no
  // controlamos ni podemos estimar de antemano, así que ajustarlo no puede
  // exigir un deploy.
  //
  // El default es explícito, no implícito: 60 eventos por minuto POR CLAVE.
  // Baseline operacional para arrancar, no un umbral definitivo — mismo
  // criterio que el resto de los umbrales del proyecto.
  INGEST_RATE_LIMIT_WINDOW_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(60 * 1000),
  INGEST_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(60),

  // Worker de ingesta (§5) — in-process, con polling. Arranca en server.ts.
  //
  // No se usa z.coerce.boolean(): coacciona CUALQUIER string no vacío a true,
  // así que INGEST_WORKER_ENABLED=false lo habilitaría. El enum explícito hace
  // imposible ese error.
  INGEST_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((valor) => valor === "true"),
  // 5 segundos: la ingesta es asíncrona por diseño y nadie está esperando del
  // otro lado (el emisor ya recibió su 202), así que la latencia de promoción
  // no es un requisito. Bajarlo multiplica consultas vacías contra la cola sin
  // ganar nada observable.
  INGEST_WORKER_POLL_MS: z.coerce.number().int().positive().default(5000),
  // Tope de eventos por pasada, para que una cola grande no monopolice el
  // proceso: se drena un tramo, se cede el control, y el siguiente tick sigue.
  INGEST_WORKER_BATCH_SIZE: z.coerce.number().int().positive().default(50),

  // El worker de los lotes del asistente de importación
  // (src/workers/importBatchWorker.ts): calcula la vista previa y cierra los
  // lotes terminados. Las filas las promueve el worker de ingesta. Mismo enum
  // explícito que INGEST_WORKER_ENABLED; 5 segundos porque hay una persona
  // mirando la pantalla de la vista previa mientras se calcula.
  IMPORT_BATCH_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((valor) => valor === "true"),
  IMPORT_BATCH_WORKER_POLL_MS: z.coerce.number().int().positive().default(5000),
  // Las fotos del stock importado (src/workers/importPhotoWorker.ts): las baja
  // de links externos con fetchPublico (SSRF, topes de §6).
  IMPORT_PHOTO_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((valor) => valor === "true"),
  IMPORT_PHOTO_WORKER_POLL_MS: z.coerce.number().int().positive().default(5000),
  // Las sincronizaciones del stock desde Google Sheets
  // (src/workers/importSyncWorker.ts), por defecto cada 5 minutos.
  IMPORT_SYNC_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((valor) => valor === "true"),
  IMPORT_SYNC_WORKER_POLL_MS: z.coerce.number().int().positive().default(300_000),

  // Reintentos de la promoción ante un error de SISTEMA (B-30 de
  // docs-privados/auditoria-2026-08-29.md (local, no está en GitHub)) — réplica de los OUTBOX_* de abajo, mismos
  // defaults y mismo razonamiento: 5 intentos con base de 30 s duplicando dan
  // 30 s, 1 m, 2 m, 4 m; suficiente para atravesar un reinicio o un pico de la
  // base, corto para que un bug determinístico no haga ruido durante horas
  // antes de pasar a DEAD_LETTER. Un payload inválido NO consume esto: va a
  // FAILED en el primer intento, como siempre.
  INGEST_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  INGEST_BACKOFF_BASE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(30 * 1000),
  // Techo del backoff, como OUTBOX_BACKOFF_MAX_MS: con 5 intentos y base de
  // 30 s no se alcanza; existe para que subir INGEST_MAX_ATTEMPTS no produzca
  // esperas de días por la duplicación.
  INGEST_BACKOFF_MAX_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(15 * 60 * 1000),

  // Motor de eventos salientes (outbox) — P1 del roadmap. Mismo patrón que las
  // INGEST_* de arriba: declaradas acá con default explícito y sin aparecer en
  // .env.example, porque ninguna hace falta para arrancar. Se verificó que esa
  // es la convención real (las INGEST_* tampoco están en .env.example) antes de
  // seguirla.
  //
  // Mismo enum explícito que INGEST_WORKER_ENABLED y por el mismo motivo:
  // z.coerce.boolean() coacciona cualquier string no vacío a true, así que
  // OUTBOX_WORKER_ENABLED=false lo habilitaría.
  OUTBOX_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((valor) => valor === "true"),
  // 5 segundos, igual que la ingesta: nadie está esperando del otro lado de un
  // evento saliente, así que la latencia de entrega no es un requisito.
  OUTBOX_WORKER_POLL_MS: z.coerce.number().int().positive().default(5000),
  // Tope de eventos por pasada. Más chico que el de ingesta (50) a propósito:
  // ahí cada evento es trabajo de base y termina en milisegundos, acá cada uno
  // puede ser una llamada HTTP a un tercero. Un lote grande de entregas lentas
  // dejaría el tick corriendo minutos.
  OUTBOX_WORKER_BATCH_SIZE: z.coerce.number().int().positive().default(20),

  // Reintentos. Al fallar una entrega el evento vuelve a PENDING con
  // nextAttemptAt en el futuro; al alcanzar el tope pasa a DEAD_LETTER, que es
  // terminal y nadie reintenta.
  //
  // 5 intentos con base de 30 s duplicando: 30 s, 1 m, 2 m, 4 m — el último
  // intento cae unas 8 minutos después del primero. Suficiente para atravesar
  // un reinicio o un pico del destino, corto para que un destino realmente roto
  // no acumule reintentos durante horas antes de que alguien lo mire.
  OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  OUTBOX_BACKOFF_BASE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(30 * 1000),
  // Techo del backoff. Con 5 intentos y base de 30 s no se alcanza; existe para
  // que subir OUTBOX_MAX_ATTEMPTS no produzca esperas de días por la
  // duplicación.
  OUTBOX_BACKOFF_MAX_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(15 * 60 * 1000),

  // Tope de tiempo para UNA entrega, y no es una comodidad: la entrega corre
  // dentro de la transacción del evento (ver outboxWorker.ts). Sin un tope, un
  // handler colgado sostiene el lock de la fila y una conexión del pool hasta
  // que Prisma aborte la transacción por su propio timeout — y ahí el fallo NO
  // se registra, porque el UPDATE de attempts/nextAttemptAt se revierte con
  // ella. Con este tope el fallo ocurre ADENTRO y queda contabilizado.
  //
  // 200 s Y NO 10 (ítem 166, C-02 de la auditoría): el tope es uno solo para
  // todos los handlers, y agent.draft_follow_up llama al LLM adentro del suyo.
  // El proveedor tiene su propio tope de 60 s POR INTENTO con hasta dos
  // reintentos (llmProvider.service.ts): peor caso ≈ 3 × 60 s + 2 s de esperas
  // ≈ 182 s. Con 10 s el tope vencía antes de que el modelo pudiera contestar
  // su primer intento, el evento se reintentaba y el borrador podía quedar
  // duplicado. Tiene que quedar POR ENCIMA de ese peor caso, para que quien
  // corte una llamada lenta sea el proveedor —con su propio error— y no éste.
  // Sigue siendo un tope de seguridad y no una holgura: ninguna acción rápida
  // (crear una Activity, encolar un WhatsApp) se acerca a este número.
  OUTBOX_HANDLER_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(200 * 1000),

  // Tope total del apagado ordenado (M-12 de docs-privados/auditoria-2026-08-29.md (local, no está en GitHub)):
  // cuánto se espera a que los workers terminen su pasada en curso, el servidor
  // cierre sus conexiones y Prisma se desconecte, antes de forzar la salida con
  // código 1. Ver src/shutdown.ts.
  //
  // TIENE QUE SER MENOR QUE EL GRACE PERIOD DEL ORQUESTADOR —el tiempo entre
  // SIGTERM y SIGKILL—, porque si el orquestador mata el proceso antes, este
  // tope nunca llega a actuar y el apagado ordenado tampoco. Este repo no fija
  // dónde se despliega ni con qué grace period, así que el default es
  // conservador: 8 segundos, por debajo de los 10 s que Docker da por defecto
  // (el más chico de los dos orquestadores habituales; Kubernetes da 30 s),
  // con ~2 s de margen para la latencia de la señal y el $disconnect final.
  // Un apagado normal tarda bien menos de un segundo; lo que este tope corta
  // es una pasada colgada por un motivo que no se anticipó —un handler en su
  // propio tope de OUTBOX_HANDLER_TIMEOUT_MS ya lo excede, y ahí lo correcto
  // es cortar: el evento queda como estaba y se reintenta al reiniciar. Si
  // algún día se sabe el grace period real del entorno, es un ajuste de esta
  // sola constante.
  SHUTDOWN_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(8 * 1000),

  // -------------------------------------------------------------------------
  // Cifrado de secretos en reposo — src/utils/encryption.ts (P2.1, paso 2).
  //
  // Clave maestra de 32 bytes en base64. De ella se derivan por HKDF las
  // subclaves de cada propósito: cifrar secretos recuperables (hoy el refresh
  // token de Google Calendar) y firmar el `state` del flujo OAuth.
  //
  // NO TIENE VALOR TODAVÍA. Se genera con `npm run gen:encryption-key` y se
  // configura en el entorno; sin ella el servidor arranca igual y /health
  // responde, pero cualquier operación de Google Calendar falla con un 500 que
  // dice exactamente qué falta.
  //
  // OPCIONAL ACÁ Y VALIDADA EN EL MOMENTO DE USO, igual que DATABASE_URL y las
  // SUPABASE_*: es la convención real del archivo (ver el comentario de arriba
  // de todo), y el motivo es el mismo — que la falta de una integración no
  // impida arrancar el proceso ni responder el health check.
  //
  // El LARGO no se valida acá sino en parseMasterKey(): un z.string().length()
  // sobre el base64 aceptaría igual cadenas que no decodifican a 32 bytes, así
  // que el chequeo verdadero tiene que mirar los bytes decodificados y ese es el
  // único lugar donde existen.
  SECRET_ENCRYPTION_KEY: z.string().optional(),

  // -------------------------------------------------------------------------
  // Google Calendar OAuth 2.0 — docs/booking-architecture.md §4.
  //
  // NINGUNA TIENE VALOR TODAVÍA: salen de crear un proyecto en Google Cloud
  // Console, habilitar la Google Calendar API y crear credenciales de tipo
  // "OAuth client ID / Web application". Ver docs-privados/bitacora-2026-08-29.md (local, no está en GitHub).
  //
  // GOOGLE_REDIRECT_URI tiene que coincidir EXACTAMENTE (esquema, host, puerto y
  // path) con una de las "Authorized redirect URIs" cargadas en esa consola:
  // Google compara la cadena completa y rechaza el intercambio con
  // redirect_uri_mismatch ante cualquier diferencia, incluida una barra final.
  // Apunta al callback de este backend, no al frontend.
  //
  // Opcionales por el mismo criterio que SECRET_ENCRYPTION_KEY y las SUPABASE_*.
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_REDIRECT_URI: z.string().optional(),

  // -------------------------------------------------------------------------
  // Sincronización inversa — canales de notificaciones push (P2.1, paso 4).
  //
  // GOOGLE_WEBHOOK_URL: la URL HTTPS que recibe las notificaciones de Google.
  //
  //   NO ALCANZA CON PONERLA ACÁ. Google exige que el DOMINIO esté verificado en
  //   Search Console y registrado como dominio permitido del proyecto en la API
  //   Console — es una medida anti-abuso, para que nadie pueda dirigir
  //   notificaciones al dominio de otro. Sin eso, events.watch falla. Es
  //   configuración externa, igual que las credenciales OAuth del paso 2; ver
  //   docs/bitacora-2026-08-31.md.
  //
  //   Tiene que ser HTTPS con certificado válido (nada de autofirmado), así que
  //   en desarrollo local no funciona sin un túnel público.
  //
  // Opcional por el mismo criterio que el resto de las GOOGLE_*: el servidor
  // arranca sin ella y el worker de canales se apaga solo avisando.
  GOOGLE_WEBHOOK_URL: z.string().optional(),

  // Mismo enum explícito que INGEST_WORKER_ENABLED y por el mismo motivo:
  // z.coerce.boolean() coacciona cualquier string no vacío a true, así que
  // GOOGLE_CHANNEL_WORKER_ENABLED=false lo habilitaría.
  GOOGLE_CHANNEL_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((valor) => valor === "true"),

  // 1 HORA, tres órdenes de magnitud más que los otros dos workers (5 s), y la
  // diferencia es del problema, no de gusto: aquellos drenan colas donde un
  // evento puede llegar en cualquier momento; éste vigila canales que duran
  // SIETE DÍAS. Con un margen de renovación de 24 h, chequear cada hora da 24
  // oportunidades de renovar antes de que el canal venza — de sobra para
  // absorber un deploy o un reinicio.
  GOOGLE_CHANNEL_WORKER_POLL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(60 * 60 * 1000),

  // Cuánto antes del vencimiento se renueva. 24 horas sobre un canal de 7 días.
  //
  // NO ES UN NÚMERO CÓMODO, ES EL QUE ABSORBE UNA CAÍDA: si el proceso está
  // apagado un fin de semana largo, un margen chico deja vencer los canales y
  // los cambios hechos en Google en esa ventana se pierden para siempre (no hay
  // forma de recuperarlos: el syncToken sigue sirviendo, pero nadie avisa que
  // hay algo que buscar hasta la próxima notificación). Un día de margen cubre
  // un fin de semana de servidor caído sin volver la renovación demasiado
  // agresiva.
  GOOGLE_CHANNEL_RENEW_MARGIN_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(24 * 60 * 60 * 1000),

  // TTL que se le pide a Google al abrir el canal. 604800 s = 7 días, que es el
  // default documentado de la API — verificado contra la referencia de
  // events.watch, no asumido. Se declara explícito para que el valor esté a la
  // vista y no dependa de un default ajeno que puede cambiar.
  GOOGLE_CHANNEL_TTL_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .default(7 * 24 * 60 * 60),

  // -------------------------------------------------------------------------
  // Worker de cotizaciones (Fase 2c del módulo de stock de vehículos, ver
  // src/workers/exchangeRateWorker.ts).
  //
  // Mismo enum explícito que INGEST_WORKER_ENABLED y por el mismo motivo:
  // z.coerce.boolean() coacciona cualquier string no vacío a true, así que
  // EXCHANGE_RATE_WORKER_ENABLED=false lo habilitaría.
  EXCHANGE_RATE_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((valor) => valor === "true"),

  // 24 HORAS. Es una cotización que la agencia usa para redondear precios de
  // exhibición, no para operar con margen de segundos: una vez al día alcanza
  // de sobra, y la primera pasada es inmediata al arrancar.
  EXCHANGE_RATE_WORKER_POLL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(24 * 60 * 60 * 1000),

  // -------------------------------------------------------------------------
  // Worker de oportunidades estancadas (ítem 76 de
  // docs/frontend-cambios-pendientes.md, ver
  // src/workers/opportunityStaleWorker.ts): el productor del trigger
  // opportunity.stale del motor de automatizaciones.
  //
  // Mismo enum explícito que INGEST_WORKER_ENABLED y por el mismo motivo.
  OPPORTUNITY_STALE_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((valor) => valor === "true"),

  // 24 HORAS. La regla se mide en DÍAS sin movimiento: barrer más seguido no
  // adelanta nada que importe, y la primera pasada es inmediata al arrancar.
  OPPORTUNITY_STALE_WORKER_POLL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(24 * 60 * 60 * 1000),

  // -------------------------------------------------------------------------
  // Cola del webhook de WhatsApp (ítem 125 de
  // docs/auditoria-2026-09-24-punta-a-punta.md; src/workers/agentInboundWorker.ts).
  // Mismo patrón que las INGEST_*/OUTBOX_*: default explícito y fuera de
  // .env.example, porque ninguna hace falta para arrancar.
  //
  // Mismo enum explícito que INGEST_WORKER_ENABLED y por el mismo motivo.
  AGENT_INBOUND_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((valor) => valor === "true"),
  // 1 SEGUNDO, no los 5 de la ingesta: del otro lado hay una persona
  // esperando la respuesta en WhatsApp, y la cadencia del polling se suma
  // entera a lo que tarda en llegar. Con la cola vacía es una consulta por
  // segundo sobre un índice parcial de pocas filas.
  AGENT_INBOUND_WORKER_POLL_MS: z.coerce.number().int().positive().default(1000),
  // Tope de jobs por pasada. Chico: cada job es un turno del LLM de segundos a
  // minutos, y un lote grande dejaría el tick corriendo mucho tiempo.
  AGENT_INBOUND_WORKER_BATCH_SIZE: z.coerce.number().int().positive().default(10),
  // Reintentos: attempts sube en cada reclamo, y al llegar al tope el job pasa
  // a FAILED. 5 intentos con base de 15 s duplicando: 15 s, 30 s, 1 m, 2 m —
  // unos 4 minutos entre el primero y el último. Más corto que el outbox a
  // propósito: pasados unos minutos, contestarle a alguien que escribió por
  // WhatsApp ya llega tarde, y el FAILED queda a la vista para una persona.
  AGENT_INBOUND_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  AGENT_INBOUND_BACKOFF_BASE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(15 * 1000),
  AGENT_INBOUND_BACKOFF_MAX_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 60 * 1000),
  // El lease de un job en PROCESSING. El worker lo renueva cada un cuarto de
  // este valor mientras el turno corre, así que puede ser corto aunque el
  // turno dure minutos: lo único que mide es cuánto tarda en retomarse un job
  // cuyo proceso murió (un deploy, un SIGTERM, un cold start de Render).
  AGENT_INBOUND_LEASE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(2 * 60 * 1000),
  // Cuánto puede durar un turno con el lock por conversación (ítem 126;
  // conLockDeConversacion en agentOrchestration.service.ts y el lease de
  // services/leaseDelTurno.ts), y cuánto se espera a otro proceso que lo
  // tenga. Pasado este tiempo el lease deja de renovarse y vence: el turno ya
  // no puede guardar su respuesta (fencing). TIENE QUE SER MAYOR QUE EL TURNO
  // MÁS LARGO POSIBLE. El peor caso de hoy es de ~18 minutos (5 rondas × 3
  // intentos de 60 s del proveedor, más el brief del handoff); 30 minutos deja
  // margen. Acotar el turno mismo es B-08, fuera de este ítem.
  AGENT_TURN_LOCK_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(30 * 60 * 1000),
  // Cuántos turnos del agente pueden tener tomado el lock por conversación a
  // la vez (C-12 de docs-privados/auditoria-2026-09-30-corta.md, local, no
  // está en GitHub; src/utils/limitadorDeTurnos.ts). Desde el lease
  // (services/leaseDelTurno.ts) un turno ya no ocupa una conexión mientras
  // espera al modelo o a Meta: solo usa las de sus consultas, de a una. Sin
  // valor, se deriva de `connection_limit` en DATABASE_URL (la mitad) o, si no
  // está, es 2 (cupoDeTurnosPorDefecto) — un default conservador; el valor de
  // producción se fija acá.
  AGENT_TURN_MAX_CONCURRENT: z.coerce.number().int().positive().optional(),

  // -------------------------------------------------------------------------
  // Canal de voz (src/voz). APAGADO por defecto: sin VOZ_HABILITADA=true la ruta
  // no existe. VOZ_ACCESOS es un JSON con una entrada por número:
  // [{ "hash": sha256 del secreto, "organizationId", "agentId", "numero" }].
  // Un JSON roto frena el arranque, igual que cualquier otra variable mal puesta.
  VOZ_HABILITADA: z
    .enum(["true", "false"])
    .default("false")
    .transform((valor) => valor === "true"),
  VOZ_ACCESOS: z
    .string()
    .default("[]")
    .transform((texto, ctx) => {
      try {
        return leerAccesosDeVoz(texto);
      } catch {
        ctx.addIssue({ code: "custom", message: "VOZ_ACCESOS no es una lista de accesos válida" });
        return z.NEVER;
      }
    }),
  // Cuánto razona el modelo en un turno de voz (2026-11-30). En la prueba por
  // Fly, Haiku 5.5 pasaba ~2,4 s de cada llamada razonando (358 de 394 tokens
  // de salida), y en voz eso es silencio. "apagado" lo apaga, "bajo" deja un
  // esfuerzo bajo y "normal" no manda nada (lo que hace cada modelo por su
  // cuenta, como en los otros canales). Es la perilla para volver atrás sin
  // código. Los otros canales no la miran.
  VOZ_RAZONAMIENTO: z.enum(["apagado", "bajo", "normal"]).default("apagado"),

  // -------------------------------------------------------------------------
  // La API de QA del monitoreo sintético (src/qa, docs/monitoreo-sintetico.md
  // §4.5). APAGADA por defecto: sin QA_API_HABILITADA=true las rutas no se
  // montan y /api/qa/... contesta el 404 de cualquier ruta inexistente.
  // QA_API_SECRETO_HASH es el SHA-256 en hexadecimal del secreto (el secreto
  // no va acá). Un hash mal formado frena el arranque; prendida y SIN hash,
  // arranca igual y la API contesta 401 a todo (ver qa/autenticacion.ts).
  QA_API_HABILITADA: z
    .enum(["true", "false"])
    .default("false")
    .transform((valor) => valor === "true"),
  QA_API_SECRETO_HASH: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, "QA_API_SECRETO_HASH tiene que ser un SHA-256 en hexadecimal")
    .transform((hash) => hash.toLowerCase())
    .optional(),

  // AUTH_CONTEXT_CACHE_TTL_MS: cuántos milisegundos se recuerda el usuario,
  // la organización y el rol que resuelve el middleware de autenticación
  // (services/authContextCache.ts). 30 segundos: cubre las pantallas y las
  // acciones seguidas de quien está trabajando (cada ida a la base que se
  // ahorra son varias idas y vueltas a São Paulo). Los cambios que pasan por
  // este backend se ven en el acto (ver authContextCache.ts); 30 s es lo
  // máximo que tarda en verse uno hecho por fuera, directo en la base. 0 la
  // apaga; es lo que usa la suite de integración, que cambia usuarios directo
  // en la base y espera verlo en el acto.
  AUTH_CONTEXT_CACHE_TTL_MS: z.coerce.number().int().min(0).max(60_000).optional(),

  // AGENT_INBOUND_WORKER_CONCURRENCY: cuántos turnos de la cola (WhatsApp,
  // Messenger, Instagram) corre el worker A LA VEZ. FABLE-G-03 (docs-privados,
  // local): antes iban de a uno, así que un turno lento frenaba a todas las
  // organizaciones. Sin definir, es el mismo cupo de turnos del proceso
  // (AGENT_TURN_MAX_CONCURRENT, o el que sale de connection_limit): más que
  // eso no sirve, porque los turnos igual esperan ese cupo. Una organización
  // nunca ocupa todos los carriles (ver drenarTurnosPendientes).
  AGENT_INBOUND_WORKER_CONCURRENCY: z.coerce.number().int().positive().optional(),

  // -------------------------------------------------------------------------
  // Seguimientos por WhatsApp con el QR al ganar una oportunidad (ítem 159 de
  // docs/frontend-cambios-pendientes.md; src/workers/qrFollowUpWorker.ts).
  // Mismo patrón que las AGENT_INBOUND_*: default explícito y ninguna hace
  // falta para arrancar.
  //
  // Mismo enum explícito que INGEST_WORKER_ENABLED y por el mismo motivo.
  QR_FOLLOWUP_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((valor) => valor === "true"),
  // 5 MINUTOS. Es un agradecimiento post-venta que la regla demora horas: un
  // envío que sale unos minutos después de su scheduledFor no le cambia nada
  // a nadie, y la cola vacía no merece una consulta por segundo.
  QR_FOLLOWUP_WORKER_POLL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 60 * 1000),
  QR_FOLLOWUP_WORKER_BATCH_SIZE: z.coerce.number().int().positive().default(20),
  // Reintentos ante un error transitorio de Meta (429/5xx) o de red: 5
  // intentos con base de 1 minuto duplicando — 1, 2, 4, 8 minutos. Más
  // holgado que la cola de turnos: acá no hay nadie esperando una respuesta,
  // y una caída de Meta de unos minutos no debería terminar en FAILED.
  QR_FOLLOWUP_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  QR_FOLLOWUP_BACKOFF_BASE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(60 * 1000),
  QR_FOLLOWUP_BACKOFF_MAX_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(30 * 60 * 1000),
  // Cuánto se corre nextAttemptAt al reclamar un envío: si el proceso muere
  // con el envío en vuelo, la fila vuelve a ser reclamable pasado este lapso.
  // Muy por encima del timeout del POST a Meta (10 s), para que dos instancias
  // nunca manden el mismo seguimiento a la vez.
  QR_FOLLOWUP_LEASE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 60 * 1000),

  // -------------------------------------------------------------------------
  // Cupón de descuento por WhatsApp al ganar una oportunidad (ítem 177 de
  // docs/frontend-cambios-pendientes.md;
  // src/workers/discountVoucherFollowUpWorker.ts). Las mismas siete que las
  // QR_FOLLOWUP_*, con los MISMOS defaults y por los mismos motivos: es el
  // mismo tipo de envío (post-venta, demorado horas, sin nadie esperando).
  DISCOUNT_VOUCHER_FOLLOWUP_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((valor) => valor === "true"),
  DISCOUNT_VOUCHER_FOLLOWUP_WORKER_POLL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 60 * 1000),
  DISCOUNT_VOUCHER_FOLLOWUP_WORKER_BATCH_SIZE: z.coerce.number().int().positive().default(20),
  DISCOUNT_VOUCHER_FOLLOWUP_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  DISCOUNT_VOUCHER_FOLLOWUP_BACKOFF_BASE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(60 * 1000),
  DISCOUNT_VOUCHER_FOLLOWUP_BACKOFF_MAX_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(30 * 60 * 1000),
  DISCOUNT_VOUCHER_FOLLOWUP_LEASE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 60 * 1000),
  // -------------------------------------------------------------------------
  // Seguimiento automático de consultas estancadas (ítem 185 de
  // docs/frontend-cambios-pendientes.md). Dos workers: el barrido diario que
  // produce el trigger contact.inquiry_stalled
  // (src/workers/inquiryStalledWorker.ts; las mismas dos variables que
  // OPPORTUNITY_STALE_*) y el que manda por WhatsApp lo que la acción
  // inquiry.follow_up agendó (src/workers/inquiryFollowUpWorker.ts; las
  // mismas siete que DISCOUNT_VOUCHER_FOLLOWUP_*, con los mismos defaults).
  INQUIRY_STALLED_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((valor) => valor === "true"),
  // Cada hora: el barrido corre a las 10:00 de cada organización (B5), y la
  // pasada de cada hora es la que llega a esa hora en cada zona.
  INQUIRY_STALLED_WORKER_POLL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(60 * 60 * 1000),
  INQUIRY_FOLLOWUP_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((valor) => valor === "true"),
  INQUIRY_FOLLOWUP_WORKER_POLL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 60 * 1000),
  INQUIRY_FOLLOWUP_WORKER_BATCH_SIZE: z.coerce.number().int().positive().default(20),
  INQUIRY_FOLLOWUP_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  INQUIRY_FOLLOWUP_BACKOFF_BASE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(60 * 1000),
  INQUIRY_FOLLOWUP_BACKOFF_MAX_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(30 * 60 * 1000),
  INQUIRY_FOLLOWUP_LEASE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 60 * 1000),
  // El link del cupón NO tiene variable propia: lo arma buildVoucherPublicUrl
  // (src/utils/voucherPublicUrl.ts, ítem 178) con QR_PUBLIC_BASE_URL, más abajo.

  // -------------------------------------------------------------------------
  // Aviso automático si nadie responde a una derivación
  // (src/workers/avisoSinRespuestaWorker.ts). Los minutos los configura cada
  // agente (Agent.unansweredHandoffNoticeMinutes); esto es solo la cadencia.
  //
  // Mismo enum explícito que INGEST_WORKER_ENABLED y por el mismo motivo.
  AVISO_SIN_RESPUESTA_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((valor) => valor === "true"),
  // 1 MINUTO: el plazo es de minutos (15 por defecto) y hay un cliente
  // esperando; un barrido de 5 minutos podría casi duplicar la espera. Es una
  // consulta indexada por (status, transferred_to_human_at).
  AVISO_SIN_RESPUESTA_WORKER_POLL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(60 * 1000),
  AVISO_SIN_RESPUESTA_WORKER_BATCH_SIZE: z.coerce.number().int().positive().default(20),

  // -------------------------------------------------------------------------
  // Módulo QR — integración de QR Reviews (docs/qr-integration.md, Fase 2).
  //
  // MERCADOPAGO_WEBHOOK_SECRET y MERCADOPAGO_ACCESS_TOKEN EXISTIERON acá (el
  // webhook de la suscripción aparte del módulo) y se eliminaron en el ítem 135:
  // el módulo QR viene incluido con la cuenta. QR_CLAIM_APP_URL se eliminó
  // antes, en 20260904120000_remove_qr_claim_and_single_use, junto con el
  // claim físico. Las variables vivas del módulo son las QR_RESOLVE_PROXY_*,
  // más abajo.

  // -------------------------------------------------------------------------
  // Canal WhatsApp del módulo de Agentes de IA (ítem 81; paso 6 de §9 de
  // docs/ai-agent-architecture.md). Ver src/controllers/whatsappWebhook.controller.ts.
  //
  // WHATSAPP_VERIFY_TOKEN: el string que se escribe en el panel de Meta al
  //   guardar la URL del webhook; Meta lo devuelve en el handshake GET
  //   (hub.verify_token) y se compara tal cual. Lo elegimos nosotros.
  // WHATSAPP_APP_SECRET: el App Secret de la app de Meta. Con él Meta firma el
  //   cuerpo crudo de cada POST (X-Hub-Signature-256: sha256=<hex>).
  // WHATSAPP_ACCESS_TOKEN: el token con el que se manda la respuesta del agente
  //   por la Graph API (POST /{phone_number_id}/messages).
  //
  // Opcionales por el mismo criterio que SECRET_ENCRYPTION_KEY y las GOOGLE_*:
  // el servidor arranca sin ellas, y un webhook real sin la que necesita falla con un 500
  // que dice exactamente qué falta (en el log) — nunca un webhook que
  // "funciona" sin verificar nada.
  WHATSAPP_VERIFY_TOKEN: z.string().optional(),
  WHATSAPP_APP_SECRET: z.string().optional(),
  WHATSAPP_ACCESS_TOKEN: z.string().optional(),

  // El id del WABA (WhatsApp Business Account) donde cada negocio da de alta
  // su plantilla de seguimiento post-venta desde el CRM (ítem 160;
  // src/services/whatsappTemplate.service.ts): POST
  // /{WHATSAPP_BUSINESS_ACCOUNT_ID}/message_templates. UNO para toda la
  // plataforma — las organizaciones comparten el WABA y el número de hoy; el
  // onboarding de un WABA propio por negocio está fuera de alcance.
  //
  // Opcional por el mismo criterio que las de arriba: el servidor arranca sin
  // ella, y dar de alta o consultar una plantilla sin ella responde un 503 que
  // dice que la conexión con WhatsApp no está configurada (el nombre de la
  // variable, en el log). Sin .min(1): una línea `X=` vacía no puede tumbar el
  // arranque, y el service la trata igual que la ausencia.
  //
  // HASTA EL ÍTEM 160 acá vivían WHATSAPP_REVIEW_FOLLOWUP_TEMPLATE_NAME y
  // WHATSAPP_REVIEW_FOLLOWUP_TEMPLATE_LANGUAGE: una sola plantilla para toda
  // la plataforma, cargada a mano. Ahora la plantilla es de cada organización
  // (tabla whatsapp_templates) y el worker la lee de ahí.
  WHATSAPP_BUSINESS_ACCOUNT_ID: z.string().optional(),

  // -------------------------------------------------------------------------
  // OAuth de la página de Facebook de cada organización — canales Instagram y
  // Messenger (ítem 170 de docs/frontend-cambios-pendientes.md). Ver
  // src/services/metaOAuth.service.ts.
  //
  // META_APP_ID / META_APP_SECRET: el id y el App Secret de la app de Meta.
  //   HOY COINCIDEN con los de WhatsApp (WHATSAPP_APP_SECRET) porque es la
  //   misma app ("Xentech-CRM"), pero el código NO se apoya en esa
  //   coincidencia: cada integración lee su propia variable, mismo criterio
  //   que separar whatsappTemplate.service.ts de googleCalendar.service.ts. Si
  //   algún día los canales se mudan a otra app, se cambia acá y nada más.
  // META_REDIRECT_URI: el callback de ESTE backend
  //   (…/api/integrations/meta/callback). Tiene que coincidir carácter por
  //   carácter con la "URI de redireccionamiento de OAuth válida" cargada en el
  //   panel de Meta, mismo criterio que GOOGLE_REDIRECT_URI.
  // META_LOGIN_CONFIG_ID: el id de la configuración de Facebook Login for
  //   Business creada en el panel. Es la que lleva los permisos: en este flujo
  //   `config_id` reemplaza a `scope` en la URL de autorización.
  //
  // Opcionales por el mismo criterio que las GOOGLE_*: el servidor arranca sin
  // ellas, y conectar una página sin la que falta responde un 500 que las
  // nombra (en el log).
  META_APP_ID: z.string().optional(),
  META_APP_SECRET: z.string().optional(),
  META_REDIRECT_URI: z.string().optional(),
  META_LOGIN_CONFIG_ID: z.string().optional(),

  // Webhook de entrada de Messenger e Instagram (ítem 171). Ver
  // src/controllers/metaWebhook.controller.ts.
  //
  // META_WEBHOOK_VERIFY_TOKEN: el string que se escribe en el panel de Meta al
  //   guardar la URL …/webhooks/meta; Meta lo devuelve en el handshake GET. Lo
  //   elegimos nosotros. SEPARADO de WHATSAPP_VERIFY_TOKEN a propósito, mismo
  //   criterio que META_APP_SECRET: cada integración con su variable aunque
  //   hoy compartan valor. La firma del POST usa META_APP_SECRET (arriba): es
  //   el mismo secreto de app, no hace falta una tercera variable.
  //
  // Opcional por el mismo criterio que las de arriba: sin ella el handshake
  // responde un 500 que la nombra (en el log), nunca uno que acepte cualquier
  // token.
  META_WEBHOOK_VERIFY_TOKEN: z.string().optional(),

  // Gate de secreto compartido de /qr/resolve/:qrId (Fase 4, backend — ver
  // src/middlewares/requireInternalProxySecret.ts). El Cloudflare Worker que
  // hace el rate limiting manda el secreto en el header
  // x-internal-proxy-secret; el backend lo exige para que el endpoint no sea
  // alcanzable salteando al Worker.
  //
  // QR_RESOLVE_PROXY_SECRET: el valor actual — el MISMO que INTERNAL_PROXY_SECRET
  //   en el Worker (los nombres no tienen por qué coincidir; el valor sí).
  // QR_RESOLVE_PROXY_SECRET_PREVIOUS: el valor anterior, solo durante una
  //   rotación: se acepta cualquiera de los dos, así se puede actualizar
  //   primero el Worker o primero el backend sin ventana de caída.
  //
  // OPCIONALES PARA QUE EL SERVIDOR ARRANQUE, PERO EL GATE FALLA CERRADO: sin
  // ninguna de las dos configuradas, /qr/resolve/* responde el 404 genérico a
  // TODO el mundo. Es el mismo diseño que el original, no un bug — en el
  // entorno real hay que configurar QR_RESOLVE_PROXY_SECRET antes o junto con
  // el deploy que trae este middleware.
  QR_RESOLVE_PROXY_SECRET: z.string().optional(),
  QR_RESOLVE_PROXY_SECRET_PREVIOUS: z.string().optional(),

  // QR_PUBLIC_BASE_URL: el origen público del Cloudflare Worker
  // (https://qr.xentech.com.uy en producción; antes https://nexoraqrs.com, que
  // el Worker sigue atendiendo) — la contraparte de backend de
  // VITE_QR_PUBLIC_BASE_URL del frontend, mismo valor. La usa
  // utils/voucherPublicUrl.ts para armar el link del cupón (`/v/:id`), que es
  // lo que codifica el QR de la página del cupón (ítem 178). El backend no
  // tiene otra forma de saberlo: el Worker le pega directo, sin contarle desde
  // qué dominio llegó el cliente.
  //
  // OPCIONAL: sin ella la página del cupón funciona igual y el QR codifica
  // solo el id — la pantalla de escaneo del CRM lo canjea igual (extrae el
  // UUID del final del texto). Lo único que se pierde es que un celular
  // cualquiera que escanee ese QR abra la página. Vacía (`QR_PUBLIC_BASE_URL=`,
  // como queda al copiar .env.example) cuenta como ausente, no como URL
  // inválida que frena el arranque.
  QR_PUBLIC_BASE_URL: z
    .preprocess((valor) => (valor === "" ? undefined : valor), z.string().url().optional())
    .transform((valor) => valor?.replace(/\/+$/, "")),

  // PUBLIC_API_BASE_URL: el origen público de ESTE backend
  // (https://plataformacrm.onrender.com en producción). Lo necesita la imagen
  // del QR que va de encabezado en el WhatsApp de seguimiento: Meta la baja
  // de GET /qr-images/:tipo/:archivo al mandar el mensaje, así que el worker
  // le tiene que pasar una URL absoluta (utils/qrImage.ts).
  //
  // OPCIONAL, y con respaldo: si falta se usa RENDER_EXTERNAL_URL, que Render
  // define solo en todo web service — en Render no hay que cargar nada. Sin
  // ninguna de las dos, los formatos con imagen se rechazan al guardar la
  // regla, y las reglas de solo link andan igual.
  PUBLIC_API_BASE_URL: z
    .preprocess((valor) => (valor === "" ? undefined : valor), z.string().url().optional())
    .transform((valor) => valor?.replace(/\/+$/, "")),
  RENDER_EXTERNAL_URL: z
    .preprocess((valor) => (valor === "" ? undefined : valor), z.string().url().optional())
    .transform((valor) => valor?.replace(/\/+$/, "")),
  // El commit desplegado (OPS-08). Sale en /health y en el log de arranque,
  // recortado (config/operacion.ts). RENDER_GIT_COMMIT la define Render sola en
  // cada deploy; GIT_COMMIT viene guardada en la imagen Docker (build-arg del
  // Dockerfile), que es lo que corre en Lightsail. Ninguna se carga a mano.
  RENDER_GIT_COMMIT: z.string().optional(),
  GIT_COMMIT: z.string().optional(),

  // -------------------------------------------------------------------------
  // Proveedor de LLM — módulo de Agentes de IA (docs/ai-agent-architecture.md,
  // paso 2a de §9; decisión de proveedor en §10). Ver
  // src/services/llmProvider.service.ts.
  //
  // OPENROUTER_API_KEY: la clave de OpenRouter. OPCIONAL por el mismo criterio
  //   que las GOOGLE_* y las WHATSAPP_*: el servidor arranca sin ella y
  //   /health responde; la validación de presencia ocurre en el momento de uso
  //   (getLlmProvider), que falla con un 500 que dice exactamente qué falta.
  //   Se carga a mano en el .env local, nunca se commitea.
  OPENROUTER_API_KEY: z.string().optional(),

  // OPENROUTER_MODEL: el modelo por defecto cuando un Agent no fija el suyo.
  //
  //   VERIFICADO CONTRA EL CATÁLOGO REAL EL 12/09/2026 (GET
  //   https://openrouter.ai/api/v1/models, filtrando los ids con sufijo ":free"
  //   y "tools" en supported_parameters): ese día había 22 modelos gratuitos,
  //   20 con tool-calling. Se elige google/gemma-4-31b-it:free —Google
  //   DeepMind, 256K de contexto, 32K de salida, function calling nativo—
  //   sobre alternativas también válidas ese día (nvidia/nemotron-3-super-
  //   120b-a12b:free, nvidia/nemotron-3.5-lightning:free) por ser un vendor
  //   grande con multilingüe fuerte; y NO openrouter/free, que elige un modelo
  //   gratuito AL AZAR en cada llamada y haría irreproducible cualquier
  //   comportamiento del agente.
  //
  //   ESE CATÁLOGO CAMBIA: los ":free" entran y salen sin aviso. Si un día el
  //   default responde 404 de OpenRouter, es esto — se cambia acá o por
  //   entorno, no en código. Mismo criterio de "verificado contra la fuente,
  //   no asumido" que GOOGLE_CALENDAR_SCOPES y GOOGLE_CHANNEL_TTL_SECONDS.
  OPENROUTER_MODEL: z.string().min(1).default("google/gemma-4-31b-it:free"),

  // OPENROUTER_BASE_URL: la raíz de la API. Configurable para poder apuntar a
  //   un mock local o a un proxy compatible con OpenAI sin tocar código.
  OPENROUTER_BASE_URL: z.string().url().default("https://openrouter.ai/api/v1"),

  // LLM_MAX_OUTPUT_TOKENS: el tope de tokens de salida (`max_tokens`) de CADA
  // llamada al modelo — turnos del agente, resúmenes, borradores, agente
  // interno. FABLE-B-01 / OPUS-B-06 (docs-privados, local): antes no se mandaba
  // ninguno. 1000 alcanza de sobra para un mensaje a un cliente o un resumen
  // (los más largos rondan los 300) y para los argumentos de varias tools en
  // una ronda. Si un modelo que razona antes de responder empezara a cortar
  // respuestas, se sube acá sin tocar código.
  LLM_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(100).max(16_000).default(1000),

  // OPENROUTER_KEY_ALERT_THRESHOLD_USD: cuando a la key de OpenRouter le queda
  // menos que esto de su límite (`limit_remaining`), se loguea un error y
  // /health lo muestra (FABLE-G-10, docs-privados, local). Una key sin límite
  // no alerta nunca. 0 apaga la alerta.
  OPENROUTER_KEY_ALERT_THRESHOLD_USD: z.coerce.number().min(0).default(2),

  // -------------------------------------------------------------------------
  // El asistente "¿Cómo se hace?" (docs-privados/asistente-de-ayuda-diseno.md,
  // local): ayuda sobre la guía de uso, sin tools. Lo paga la plataforma.
  //
  // HELP_ASSISTANT_ENABLED: el interruptor GLOBAL. Apagado por defecto: el
  // endpoint responde 404 y /api/me no lo ofrece, aunque la organización lo
  // tenga prendido (organizations.help_assistant_enabled). Mismo enum explícito
  // que EXCHANGE_RATE_WORKER_ENABLED, por el mismo motivo.
  HELP_ASSISTANT_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((valor) => valor === "true"),
  // El modelo del asistente. Sin valor, el de OPENROUTER_MODEL.
  HELP_ASSISTANT_MODEL: z.string().min(1).optional(),
  // El caché del prompt (la guía, que es el 98 % de cada pregunta): conviene
  // si más del ~22 % de las preguntas lo encuentran caliente (§7.1 del
  // diseño). Se apaga sin tocar código si la tasa real no llega.
  HELP_ASSISTANT_PROMPT_CACHE: z
    .enum(["true", "false"])
    .default("true")
    .transform((valor) => valor === "true"),
  // El tope de preguntas por usuario y por día, en la zona de su organización.
  HELP_ASSISTANT_DAILY_LIMIT: z.coerce.number().int().min(1).max(1000).default(20),
  // El freno de gasto de TODA la plataforma en el día (UTC), en dólares: al
  // llegar, el asistente se apaga para todos hasta el día siguiente. 0 lo
  // apaga del todo.
  HELP_ASSISTANT_DAILY_BUDGET_USD: z.coerce.number().min(0).default(5),
  // AGE-05: lo que cuenta para ese freno una llamada en la que el proveedor no
  // informó el costo. Conservador: una pregunta real cuesta USD 0,005-0,009.
  HELP_ASSISTANT_COSTO_SUPUESTO_USD: z.coerce.number().min(0).default(0.02),
});

function parseEnv() {
  const result = envSchema.safeParse(process.env);

  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Variables de entorno inválidas o faltantes:\n${issues}`);
  }

  return result.data;
}

const parsed = parseEnv();

export const env = {
  ...parsed,
  LOG_LEVEL: parsed.LOG_LEVEL ?? (parsed.NODE_ENV === "production" ? "info" : "debug"),
  // Sin definir: 30 segundos, y apagada corriendo tests (ver el comentario de
  // la variable).
  AUTH_CONTEXT_CACHE_TTL_MS: parsed.AUTH_CONTEXT_CACHE_TTL_MS ?? (correBajoTests() ? 0 : 30_000),
  isProduction: parsed.NODE_ENV === "production",
  isDevelopment: parsed.NODE_ENV === "development",
};
