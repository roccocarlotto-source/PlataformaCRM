# Despliegue

Estado: **esqueleto** (Fase 4b del módulo SaaS, preparación — 2026-09-08).
Reúne lo que el repo ya sabe de sí mismo sobre cómo se despliega; la sección
final, "Cómo se desplegó la primera vez", está vacía a propósito y se completa
con los datos reales cuando el despliegue exista. Nada de este documento
inventa una URL, un nombre de proyecto ni un proveedor que todavía no esté
decidido.

Lo que sí está decidido y en el repo:

- el backend corre en Render con el **runtime de Node**, no con el
  `Dockerfile` (sección 2.1);
- las migraciones se aplican con **un único comando**, `npm run migrate:deploy`,
  que corre **el build de Render al final, después de compilar**: un merge a `master` con
  una migración la aplica sola (sección 2.2);
- el frontend es una **SPA estática** (`frontend/`, Vite) con un rewrite
  catch-all a `index.html` (`frontend/vercel.json`);
- la base, la autenticación y el storage viven en un **proyecto de Supabase**
  (`docs/supabase-setup.md`).

---

## 1. Topología

```
navegador ──► frontend (estático, Vercel)
   │               │  VITE_API_URL
   │               ▼
   │          backend (Render, runtime Node, Express) ──► Postgres  (Supabase, pooler 5432)
   │               │                                 ──► Auth      (Supabase GoTrue, Admin API)
   │               │                                 ──► Storage   (Supabase, bucket vehicle-photos)
   │               ▼
   │          workers in-process: ingesta, outbox, canales de Google Calendar, cotizaciones
   │
   └──► Supabase Auth directo (login, reset de contraseña, link de invitación)
```

Cuarta pieza, fuera de este documento: el **Cloudflare Worker** que hace de
gate delante de `/qr/resolve/:qrId` (repo `plataforma-qr`,
`docs/qr-integration.md` Fase 4). Comparte con el backend el secreto
`QR_RESOLVE_PROXY_SECRET` y es lo que apunta `VITE_QR_PUBLIC_BASE_URL`.
Atiende dos dominios: `qr.xentech.com.uy` (el actual, el de los links nuevos) y
`nexoraqrs.com` (el anterior, para los QR impresos y los cupones ya mandados;
hay que seguir renovándolo). Ver "Dominio de los QR" en `docs/qr-integration.md`.

Supuesto que atraviesa todo el backend y que la plataforma tiene que respetar:
**una sola instancia del proceso**. Los rate limiters usan `MemoryStore` (estado
por proceso) y los cuatro workers corren dentro del mismo proceso HTTP. Escalar
a más de una réplica exige, antes, un store compartido para los limiters y una
revisión de cada worker — está dicho en `src/middlewares/rateLimit.ts` y en
`docs/project-overview.md`, no es una decisión de este documento.

---

## 2. Backend

### 2.1 Artefacto: el runtime de Node de Render (no el `Dockerfile`)

**Producción no usa el `Dockerfile`.** El servicio de Render corre con el
runtime de **Node**, con esta configuración (Settings del servicio, revisada el
2026-10-20; no está versionada en el repo, no hay `render.yaml`):

| Render | Valor |
|---|---|
| Runtime | Node (no Docker) |
| Build Command | `npm install --include=dev && npx prisma generate && npm run build && npm run migrate:deploy` |
| Start Command | `npm start` (`node dist/server.js`; visto en el log del deploy: "Running 'npm start'") |

Lo que eso implica:

- **El build compila primero y migra al final.** `npm install --include=dev`
  instala `tsx` y el CLI de Prisma (son `devDependencies`), `prisma generate`
  arma el cliente, `npm run build` corre el `tsc` y recién después
  `npm run migrate:deploy` aplica las migraciones pendientes y reaplica el SQL
  manual (2.2). Visto en el log del build: el `tsc` y después "No pending
  migrations to apply" (o la migración aplicada) y "apply-manual-sql:
  migraciones y SQL manual aplicados". Hasta el 2026-10-29 el orden era el
  inverso (migraba antes del `tsc`): se dio vuelta para que un build roto no
  deje la base migrada con el código viejo corriendo.
- **Si el build falla, sigue corriendo la versión anterior.** Render no
  reemplaza la instancia en uso hasta que el build termina bien.
  - Si falla la **compilación**, no se llega a migrar: la base queda como
    estaba.
  - Si falla la **migración**, el deploy falla y sigue la versión anterior.
    Ojo: `migrate:deploy` aborta en el primer paso que falla, pero lo que se
    aplicó antes queda aplicado (otra migración pendiente anterior, o todo
    `prisma migrate deploy` si falló uno de los `.sql`). La versión anterior
    puede quedar corriendo contra una base migrada a medias: revisar con
    `prisma migrate status` y `npm run verify:schema` (2.2).
- **Los archivos del repo están en el runtime**, porque Render corre sobre el
  checkout entero: `docs/guia-de-uso/` (la lee el asistente "¿Cómo se hace?")
  no necesita ningún paso propio.

El `Dockerfile` sigue en el repo para correr la imagen a mano o en otra
plataforma. Lo que sigue en esta sección describe esa imagen, **no** lo que
corre en producción.

Multi-stage (README, sección "Docker"): la etapa `build` compila con
`devDependencies`; la etapa `runtime` instala solo `dependencies`, recibe el
cliente de Prisma ya generado por copia y corre `node dist/server.js` como
usuario `node`.

| Contrato de la imagen | Valor |
|---|---|
| Node | **22** (`node:22-bookworm-slim`), la misma versión que los jobs de `ci.yml` |
| Puerto | `PORT`, default `4000` (`EXPOSE 4000` es documentación, no publicación) |
| Health check | `GET /health` — sin prefijo `/api`. Responde **503** cuando no alcanza la base; el `HEALTHCHECK` de la imagen solo exige que responda, no un status concreto |
| Apagado | Forma exec: node es PID 1 y recibe `SIGTERM`; `src/shutdown.ts` frena workers, cierra el servidor y desconecta Prisma dentro de `SHUTDOWN_TIMEOUT_MS` (default 8 s) |
| Secretos | Ninguno horneado: `.env` está en `.dockerignore`; todo se inyecta en runtime |

Dos cosas que conviene saber antes de apretar "deploy":

- **El CI la construye y la arranca en cada PR** (job `docker` de `ci.yml`,
  ARQ-01): build con `GIT_COMMIT` del commit, arranque en modo producción
  contra la base del Supabase local con los workers apagados, `/health` 200
  con `"database":"ok"` y `version` igual al commit, y apagado con `SIGTERM`
  que sale con 0. Render no la usa. A mano:
  `docker build --build-arg GIT_COMMIT=$(git rev-parse HEAD) -t plataforma-crm-backend .`
  (sin el build-arg, `/health` dice `version: "local"`).
- **`SHUTDOWN_TIMEOUT_MS` tiene que ser menor que el grace period de la
  plataforma** (el tiempo entre `SIGTERM` y `SIGKILL`). El default de 8 s está
  pensado para los 10 s de Docker; si la plataforma da más, se puede subir; si
  da menos, hay que bajarlo o el apagado ordenado nunca actúa.

### 2.2 Migraciones: `npm run migrate:deploy`, y nada más

Es el **único** comando de migración en producción (`scripts/apply-manual-sql.ts`).
Encadena, en orden y abortando al primer fallo:

1. `prisma migrate deploy` — aplica las migraciones pendientes de
   `prisma/migrations/`. No interactúa ni genera nada; es el comando de Prisma
   para CI/producción.
2. reaplica `prisma/sql/manual_constraints.sql` — triggers e índices únicos
   parciales que el DSL de Prisma no expresa;
3. reaplica `prisma/sql/rls_policies.sql` — políticas RLS.

Los dos `.sql` son idempotentes: correrlo cuando no cambió nada es un no-op
seguro. **Nunca** `prisma migrate deploy` a secas: dejaría la base sin los
objetos manuales (README, "Migraciones").

**En producción lo corre el build de Render**, en cada deploy, como último
paso, después de compilar (2.1). Mergear a `master` un PR con una migración es aplicarla: no hay
un paso manual. Para confirmarla después del deploy: el log del build, o
`prisma migrate status` contra producción (solo lee) y `npm run verify:schema`.

Restricciones:

- **Necesita `DIRECT_URL`** (conexión directa, puerto 5432 — no el pooler de
  `DATABASE_URL`). El script falla explícitamente si falta; por eso
  `DIRECT_URL` está cargada en las variables de Render aunque el proceso no la
  lea.
- **Necesita `tsx` y el CLI de Prisma**, que son `devDependencies`: el build de
  Render los instala con `npm install --include=dev`. A mano, desde una máquina
  de desarrollo con el repo clonado y el `.env` de producción cargado, solo
  para la primera vez o para recuperar un build que falló a mitad de camino.
- Después de la **primera** aplicación: `npm run prisma:seed` (catálogo `Role`
  ADMIN/USER, idempotente — sin él ningún alta de organización funciona) y
  `npm run verify:schema` (confirma que triggers, índices parciales, CHECKs y
  RLS quedaron; sale con código 1 diciendo qué faltó).
- **Esa máquina de desarrollo no procesa colas por tener el `.env` de
  producción cargado:** con `NODE_ENV=development` y una `DATABASE_URL` que no
  es local, `npm run dev` levanta Express sin workers ni automatizaciones
  (`src/utils/workersHabilitados.ts`, G-02 de la auditoría del 24/09) salvo
  `DEV_ALLOW_REMOTE_DB=true`. En producción (`NODE_ENV=production`) la variable
  no tiene efecto y los workers arrancan siempre.

**Orden: la migración siempre va antes que el código nuevo, y no se puede
elegir.** El build la aplica al final, pero antes de que arranque la instancia
nueva, así que desde que termina de migrar hasta que la instancia nueva
reemplaza a la vieja, y después si la migración falla a mitad de camino, **el
código en uso corre contra la base ya migrada**. Que se compile primero solo
achica esa ventana y evita migrar con un código que no compila. Por eso:

- **Una migración aditiva** (columna con default, tabla o tipo nuevos) va en
  un solo PR: el código en uso la ignora. Es el caso normal.
- **Una migración que rompe el código en uso** (borra o renombra algo que ese
  código todavía lee o escribe, agrega un NOT NULL sin default a una columna
  que ese código inserta) **va en dos pasos, en dos PRs con dos deploys**:
  1. primero el código que ya no depende de lo que se va a borrar o renombrar
     (y que funciona con el esquema viejo y con el nuevo), mergeado y
     desplegado;
  2. después la migración, en un PR propio.

  En un solo PR, el código viejo falla contra la base migrada desde que el
  build aplica la migración hasta que arranca la instancia nueva, y para
  siempre si `migrate:deploy` falla después de aplicar una parte.

Las dos notas que siguen son de antes de que el build migrara (la migración se
corría a mano y se podía elegir el orden); quedan como historia de por qué
esos casos necesitan los dos pasos.

**Nota — `20261001120000_retirar_facturacion_qr` (ítem 135) va en el orden
inverso: imagen nueva primero, migración después.** Dropea columnas de
`organizations` que la imagen vieja lee (en `/qr/resolve` y en toda lectura de
la organización sin `select`); la imagen nueva no las nombra y anda igual contra
el esquema viejo. Detalle en el ítem 135 de `docs/frontend-cambios-pendientes.md`.

**Nota — `20261005120000_canales_meta_infraestructura` (ítem 169) no tiene un
orden sin ventana.** Renombra `agent_inbound_jobs.phone_number_id`/`wa_id` a
`channel_account_id`/`external_user_id` (y agrega `channel`): la imagen vieja
usa los nombres viejos y la nueva los nuevos, así que cada una falla contra el
esquema de la otra. Con el orden de siempre (migración y después imagen),
mientras corre la imagen vieja contra la base migrada, el webhook de WhatsApp
no puede encolar: la transacción del entrante se revierte, el error se loguea y
el webhook responde 200 igual, así que **Meta no reintenta y esos mensajes se
pierden**. Los jobs que ya estaban en cola no se pierden: el rename conserva
sus valores y la imagen nueva los toma al arrancar. Por eso: correr la
migración y desplegar la imagen nueva **inmediatamente después**, en un
horario de poco tráfico.

### 2.3 Variables de entorno del backend

Lista completa de `src/config/env.ts`, agrupada por lo que pasa si falta. El
esquema de entorno declara casi todo como opcional a propósito —para que el
proceso arranque y `/health` responda aunque falte una integración—, así que
"opcional para bootear" y "necesaria para funcionar" son cosas distintas y esta
tabla distingue las dos.

**A. Sin esto el backend no sirve para nada** (arranca o no, pero ninguna ruta
de negocio funciona):

| Variable | Qué pasa si falta | Notas |
|---|---|---|
| `CORS_ORIGIN` | **El proceso no arranca** — la única que Zod exige | Lista separada por comas con los orígenes del frontend. **El primero** es el que la invitación de platform admin usa como `redirectTo` (`<primero>/reset-password`, Fase 4a): el dominio real del frontend va primero |
| `DATABASE_URL` | `/health` reporta la base caída; toda ruta de negocio falla | Conexión **pooled** (Supavisor, **puerto 5432, modo sesión**, desde el 2026-10-18). En producción termina en `/postgres?connection_limit=6&pool_timeout=20`, **sin `pgbouncer=true`** (ver abajo). `connection_limit` es el pool de Prisma y tiene que cumplir **`2·connection_limit + 3 ≤ Pool Size`** del pooler. El cupo de turnos del agente se fija aparte con `AGENT_TURN_MAX_CONCURRENT` (en producción, **4**: `connection_limit − 2`). Al arrancar, el backend registra un error si la URL usa el 6543 sin `pgbouncer=true` o tiene un `?` de más (`src/utils/urlDeLaBase.ts`) |
| `SUPABASE_URL` | Ningún JWT se puede verificar (el JWKS sale de acá) | Sin barra final |
| `SUPABASE_SERVICE_ROLE_KEY` | Invitaciones, alta de organización por platform admin, purgas y el bucket de fotos fallan con 500 | Exclusiva del backend. Nunca con prefijo `VITE_` |
| `NODE_ENV` | Workers y defaults de desarrollo | En Render va cargada en `production` (el runtime de Node no la fija; la imagen de Docker sí) |

**B. Solo migraciones** (las usa el build, no el proceso):

| Variable | Notas |
|---|---|
| `DIRECT_URL` | Conexión directa (5432). La exige `npm run migrate:deploy`, que corre en el build de Render: tiene que estar en las variables del servicio aunque el proceso no la lea |

**C. Necesarias para una función concreta** — sin ellas el resto del sistema
anda y esa función falla con un error que dice qué falta (en el log, no en la
respuesta):

| Variable | Función que habilita | Si falta |
|---|---|---|
| `SUPABASE_ANON_KEY` | `POST /api/onboarding/otp` y `POST /api/onboarding` (registro público, **sin uso desde la Fase 4a**: el alta la hace el platform admin) | Esos dos endpoints responden 500. Nada más la usa |
| `SECRET_ENCRYPTION_KEY` | Cifrado del refresh token de Google Calendar, firma del `state` OAuth, y el token y el App Secret de las conexiones de WhatsApp de app propia (`whatsapp_business_connections`, `docs/whatsapp-alta-clinica.md`) | Toda operación de Google Calendar → 500, y una clínica con app propia no puede enviar por WhatsApp. Se genera con `npm run gen:encryption-key`. **Cambiarla deja ilegible todo lo ya cifrado** |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` | Conexión OAuth con Google Calendar | El flujo de conexión falla. `GOOGLE_REDIRECT_URI` apunta al **backend** público (`/api/integrations/google-calendar/callback`) y tiene que coincidir carácter por carácter con la consola de Google |
| `META_APP_ID`, `META_APP_SECRET`, `META_REDIRECT_URI`, `META_LOGIN_CONFIG_ID` | Conexión OAuth de la página de Facebook de cada organización (Instagram + Messenger, ítem 170) | Conectar una página responde 500 nombrando las que faltan (en el log). `META_REDIRECT_URI` apunta al **backend** público (`/api/integrations/meta/callback`) y tiene que coincidir carácter por carácter con el panel de Meta. `META_APP_SECRET` hoy vale lo mismo que `WHATSAPP_APP_SECRET` (misma app), pero se carga aparte |
| `META_WEBHOOK_VERIFY_TOKEN` | Handshake GET del webhook de Messenger e Instagram (`/webhooks/meta`, ítem 171) | El handshake responde 500 nombrándola (en el log). Es el "Token de verificación" que se carga en el panel de Meta; va aparte de `WHATSAPP_VERIFY_TOKEN`. La firma del POST usa `META_APP_SECRET` |
| `GOOGLE_WEBHOOK_URL` | Sincronización inversa (notificaciones push de Google) | El worker de canales se apaga solo y lo avisa; el resto de la agenda sigue. Exige dominio verificado en Google y HTTPS real |
| `PUBLIC_API_BASE_URL` | La imagen del QR en el WhatsApp de seguimiento (formatos "Solo imagen" e "Imagen y link" de las reglas del QR y del cupón): Meta baja el PNG de `GET /qr-images/:tipo/:id.png` de este backend. También arma la URL del webhook de cada clínica con app propia que muestra Plataforma → WhatsApp de una clínica (`docs/whatsapp-alta-clinica.md`) | Se usa `RENDER_EXTERNAL_URL`, que Render define solo: **en Render no hace falta cargarla**. Sin ninguna de las dos, esos formatos se rechazan con 400 al guardar la regla, y la pantalla de la clínica muestra solo la ruta del webhook, sin el dominio. La imagen de ejemplo del alta de la plantilla además necesita `META_APP_ID` (Resumable Upload API) |
| `QA_API_HABILITADA`, `QA_API_SECRETO_HASH` | La API de QA del monitoreo sintético (`/api/qa`, `docs/monitoreo-sintetico.md` §4.5) | **Apagada por defecto**: sin `QA_API_HABILITADA=true` las rutas no se montan y dan 404. `QA_API_SECRETO_HASH` es el SHA-256 en hexadecimal del secreto del simulador (el secreto no se carga en el backend). Un hash mal formado frena el arranque; prendida y sin hash, **falla cerrado**: 401 a todo, con un error en el log de arranque |
| `QR_RESOLVE_PROXY_SECRET` (+ `_PREVIOUS` durante una rotación) | Gate de `/qr/resolve/:qrId` con el Cloudflare Worker | **Falla cerrado: el endpoint responde 404 a todo el mundo.** Si el módulo QR está en uso, en la práctica es del grupo A. Mismo valor que `INTERNAL_PROXY_SECRET` en el Worker |

**D. Con default explícito** — no hace falta definirlas; se listan para que se
sepa que existen y qué tocan:

| Variable | Default | Qué ajusta |
|---|---|---|
| `PORT` | `4000` | Puerto HTTP |
| `LOG_LEVEL` | `info` en producción | Nivel de pino |
| `INGEST_RATE_LIMIT_WINDOW_MS`, `INGEST_RATE_LIMIT_MAX` | 60 000 / 60 | Cupo del webhook de ingesta, por API key |
| `WORKERS_ENABLED` | `true` | `false` apaga **todos** los workers y las automatizaciones del proceso, también en producción. Para cuando dos servidores comparten la base (una mudanza): solo uno corre los workers. Las `*_WORKER_ENABLED` de abajo no cubren todos (recordatorios, taller, plantillas no tienen) |
| `INGEST_WORKER_ENABLED`, `INGEST_WORKER_POLL_MS`, `INGEST_WORKER_BATCH_SIZE` | `true` / 5 000 / 50 | Worker de ingesta. `_POLL_MS` es el ritmo mínimo: ver "Workers en reposo" abajo |
| `INGEST_MAX_ATTEMPTS`, `INGEST_BACKOFF_BASE_MS`, `INGEST_BACKOFF_MAX_MS` | 5 / 30 000 / 900 000 | Reintentos de la promoción |
| `OUTBOX_WORKER_ENABLED`, `OUTBOX_WORKER_POLL_MS`, `OUTBOX_WORKER_BATCH_SIZE` | `true` / 5 000 / 20 | Worker de eventos salientes. `_POLL_MS` es el ritmo mínimo: ver "Workers en reposo" abajo |
| `OUTBOX_MAX_ATTEMPTS`, `OUTBOX_BACKOFF_BASE_MS`, `OUTBOX_BACKOFF_MAX_MS`, `OUTBOX_HANDLER_TIMEOUT_MS` | 5 / 30 000 / 900 000 / 200 000 | Reintentos y tope por entrega (ítem 166: por encima del peor caso del LLM) |
| `GOOGLE_CHANNEL_WORKER_ENABLED`, `GOOGLE_CHANNEL_WORKER_POLL_MS`, `GOOGLE_CHANNEL_RENEW_MARGIN_MS`, `GOOGLE_CHANNEL_TTL_SECONDS` | `true` / 3 600 000 / 86 400 000 / 604 800 | Renovación de canales de Google |
| `EXCHANGE_RATE_WORKER_ENABLED`, `EXCHANGE_RATE_WORKER_POLL_MS` | `true` / 86 400 000 | Worker de cotizaciones (open.er-api.com, sin clave) |
| `SHUTDOWN_TIMEOUT_MS` | 8 000 | Tope del apagado ordenado — ver 2.1 |

Los booleanos son el string `"true"` o `"false"` literal: cualquier otro valor
es rechazado al arrancar (no se usa `z.coerce.boolean()` a propósito).

**Workers en reposo (desde el 2026-10-30).** Los workers de turnos del agente,
ingesta, outbox, lotes de importación y fotos importadas ya no miran la base a
ritmo fijo. Su `*_POLL_MS` es el ritmo **mínimo**, el de cuando hay trabajo. Si
una pasada no encuentra nada, la próxima espera el doble, hasta 30 s (agente) o
60 s (los demás). El código que encola los despierta en el acto
(`src/lib/despertador.ts`), y quedan a ritmo mínimo 30 s. Motivo: cada mirada es
una ida y vuelta a Supabase y, sin clientes, eso era casi todo el tráfico
"Service-Initiated" que cobra Render (~172 MB por día). El despertador solo
avisa en el proceso donde se encoló: con dos servidores corriendo workers, el
otro se entera como mucho al tope de la espera. Lo mismo un reintento
programado o un lease vencido.

**`DATABASE_URL` contra el pooler: modo sesión (desde el 2026-10-18).** Va al
puerto **5432**, el pooler en modo sesión: cada conexión de Prisma es una
conexión de Postgres mientras está abierta, así que las consultas preparadas
funcionan y no hace falta `pgbouncer=true`. Con `pgbouncer=true` Prisma 5
envuelve cada consulta en varias idas y vueltas (`BEGIN`, `DEALLOCATE ALL`,
la consulta, `COMMIT`); sin él es una. Medido al cambiar: el Dashboard bajó
de 4,8–6,4 s a 2,6–2,8 s y un turno del agente de ~27 s a ~18,5 s.

El costo es que cada conexión del pool de Prisma ocupa una del pooler todo el
tiempo, por eso la cuenta:

- **`2·connection_limit + 3 ≤ Pool Size`** (el Pool Size está en Supabase →
  Database → Settings → Connection pooling). El `2·` es porque en cada deploy
  Render levanta la instancia nueva antes de bajar la vieja; el `+3` es
  `DIRECT_URL` (migraciones, `verify:schema`, scripts), que usa el mismo
  pooler. Con Pool Size 15: `connection_limit=6`.
- **`AGENT_TURN_MAX_CONCURRENT` = `connection_limit − 2`** (4 con 6), cargada
  explícita: sin valor, el código toma la mitad de `connection_limit`.
- **`pool_timeout=20`**: con el pool justo, una consulta espera hasta 20 s una
  conexión libre en vez de fallar con P2024 a los 10 s del default.

Si algún día se vuelve al puerto **6543** (modo transacción), ahí
`pgbouncer=true` es **obligatorio**: sin él, Prisma prepara cada consulta en una
conexión de Postgres y el pooler puede ejecutarla en otra, y con consultas en
paralelo falla con `prepared statement "sN" does not exist`. El aviso de
arranque (`src/utils/urlDeLaBase.ts`) controla justamente ese caso.

Se edita copiando y pegando el final, no tipeándolo: un `?` de más
(`/postgres??connection_limit=6`) hace que Prisma rechace la URL (P1013).

*Incidente del 2026-10-12:* la URL de Render terminaba en `/postgres?`; al
agregarle `?connection_limit=10` quedó con dos `?` y la base dejó de responder
(P1013), y al volver a `/postgres` los workers fallaron con `prepared statement
"sN" does not exist`. Quedó en `/postgres?pgbouncer=true&connection_limit=10`
(~12 minutos sin base; sin trabajos perdidos).

### 2.4 Lo que la plataforma tiene que saber del backend

- **`trust proxy` no está configurado**, deliberadamente (`rateLimit.ts`).
  Detrás del proxy de cualquier PaaS, `req.ip` es la IP del proxy para todos
  los clientes. Ningún limiter depende de la IP (keyean por userId, apiKeyId o
  email), así que no es un agujero — pero los logs mienten sobre el origen
  hasta que se configure `trust proxy` **a la topología real** (cuántos saltos),
  nunca `true` a ciegas. Queda como ajuste pendiente de la primera vez.
- **Health check** en `/health`. Un 503 significa "la base no responde", no
  "el proceso está muerto": si la plataforma reinicia el proceso ante un
  503, va a reiniciarlo en bucle durante una caída de la base sin arreglar
  nada.
- **Qué dice `/health`** (público, sin sesión; desde el 2026-10-30):
  `{"status","version","checks":{"database","llmKey"}}`. `version` es el
  commit desplegado, 7 caracteres (`RENDER_GIT_COMMIT`, que Render define
  solo; en la imagen Docker, `GIT_COMMIT`, que viene guardada en la imagen
  desde el build-arg del mismo nombre; `local` si no hay ninguna): **un deploy se confirma cuando `version`
  pasa a ser el commit del merge**. `llmKey` vale `ok`, `saldo-bajo`,
  `sin-saldo` o `desconocido` (los segundos después de arrancar), sin
  montos: los monitores Keyword de UptimeRobot buscan esas palabras, así que
  no se cambian. No expone `uptime` ni nada más (SEG-C-04).
- **Al arrancar**, el log "Servidor escuchando" incluye la versión y, en
  producción, una sola línea de `error` lista las variables importantes que
  faltan (`src/config/operacion.ts`). No frena el arranque.
- **Cada respuesta lleva `X-Request-Id`**, el mismo id que el log de esa
  request (`req.id`). Con él se busca en los logs de Render el request exacto
  de un error que reporta un usuario.
- **Una sola instancia** (sección 1).
- El **bucket de Storage** `vehicle-photos` lo crea el propio backend, de
  forma idempotente, la primera vez que lo necesita — no hay paso manual, pero
  sí necesita `SUPABASE_SERVICE_ROLE_KEY`.

### 2.5 Keep-alive mientras el backend esté en Render Free

Render Free duerme el proceso tras ~15 min sin tráfico HTTP entrante, y con
él **todos los workers in-process** (ingesta, outbox, turnos del agente,
seguimientos con QR y cupones, canales de Google, cotizaciones,
oportunidades estancadas). Nada se pierde (todo lo pendiente vive en la base
y se retoma al despertar), pero se atrasa hasta que algo despierte al
servidor, y entonces sale todo junto.

Por eso existe **`.github/workflows/keep-alive.yml`**:

- Le pega a `https://plataformacrm.onrender.com/health` **cada 5 minutos**
  (cron de GitHub Actions; el scheduler puede atrasarse unos minutos, por eso
  5 y no 10).
- **Falla (rojo) si `/health` no responde 200 con `checks.database = "ok"`**
  en dos intentos (30 s de timeout cada uno, 20 s entre medio para absorber
  un cold start). GitHub manda un mail cuando un run programado falla: sirve
  también de monitor de caídas.
- No corre en forks (`if: github.repository == …`).
- Un servicio 24/7 entra justo en las 750 h/mes del plan Free (un solo
  servicio por workspace).
- GitHub desactiva los workflows programados de un repo sin actividad durante
  60 días; si pasa, se reactiva desde la pestaña Actions.

**Se borra al pasar el backend a un plan pago de Render**, que no duerme.

### 2.6 Alertas: UptimeRobot sobre `/health` y `/health/envios`

Desde el 2026-12-08, dos monitores de UptimeRobot (plan Free, cada 5 minutos)
miran `https://api.plataformaxentech.com` y mandan un mail cuando algo se cae y
otro cuando vuelve:

| Monitor | Tipo | Avisa cuando |
|---|---|---|
| `/health` | HTTP(s) | No responde o no da 200: la API está caída o no llega a la base. |
| `/health/envios` | Keyword: alerta si **no** aparece `"status":"ok"` | Algún chequeo de envíos de la tabla de abajo está en alerta, o no se pudo contar. |

**Qué mira `/health/envios`** (`src/services/alertaDeEnvios.service.ts`; las
organizaciones de QA no cuentan):

| Chequeo | De dónde sale | Alerta con |
|---|---|---|
| `salientes` | Envíos de los últimos 30 min: recordatorio, reseña y control (`booking_messages`), QR, seguimiento de consultas, cupón, mensajes del taller, y las respuestas del agente y del equipo (`messages`). | 3 fallas o más **y** el 30 % o más de los intentos. La ventana de 24 h de WhatsApp cerrada (131047) no cuenta: le pasa a un cliente, no a la plataforma. Tampoco los cancelados ni los avisos automáticos que no tenían por dónde salir. |
| `entrantes` | La cola de mensajes que llegan (`agent_inbound_jobs`). | Uno esperando hace más de 10 min (nadie procesa la cola), o 3 o más fallidos en 30 min. |
| `vencidos` | Envíos programados de las mismas colas. | Uno que tenía que salir hace más de 15 min y nadie tomó: el worker no está corriendo. Fuera de horario no salta, porque los workers ya corren esos envíos a la próxima apertura de la sede. |

**La respuesta es solo `{"status":"ok"}` (200) o `{"status":"alerta"}` (503)**:
es pública, así que no dice qué chequeo falló ni ningún número. **El detalle
está en el log de Fly**: buscar `Alerta de envíos` (`warn`, con
`alertaDeEnvios.chequeos` y los conteos, sin datos personales), y `Alerta de
envíos: volvió a la normalidad` cuando se arregla. El resultado se guarda 60 s
por proceso, así que la consulta corre como mucho una vez por minuto.

- **Umbrales:** calibrados el 2026-12-08 con 30 días de producción (la peor
  ventana de 30 min tuvo 1 falla de 4; un mensaje entrante tardó como mucho
  20 s). **Se recalibran con la primera clínica real con volumen.**
- **Antes de un `fly deploy`**, pausar los dos monitores: la única máquina se
  reinicia y puede llegar un aviso falso de caída.
- **Lo que no detecta todavía:** un webhook que falla antes de encolar el
  mensaje (firma inválida, un 500 en el webhook) queda solo en el log. Si deja
  de entrar todo, tampoco salta: una cola vacía se ve igual que un día sin
  mensajes.

---

## 3. Frontend

### 3.1 Build y hosting

- Paquete `frontend/`, `npm run build` = `tsc -b && vite build`, salida en
  `frontend/dist/`. En Vercel el **Root Directory** del proyecto tiene que ser
  `frontend`.
- **`frontend/vercel.json`** manda cualquier ruta a `index.html`:

  ```json
  {
    "rewrites": [{ "source": "/(.*)", "destination": "/index.html" }]
  }
  ```

  Sin esto, refrescar o abrir directo cualquier ruta que no sea `/`
  (`/companies`, `/vehicles/<id>/edit`, y sobre todo los links que llegan por
  mail: `/reset-password#access_token=…`, `/invite/accept`) responde `404` de
  Vercel, porque el ruteo es de React Router (`createBrowserRouter`) y Vercel
  busca un archivo real en cada path. Los archivos que sí existen (`/assets/*`)
  se siguen sirviendo tal cual: Vercel resuelve el filesystem antes que los
  rewrites.

### 3.2 Variables del build (`VITE_*`)

Las cuatro son **obligatorias en tiempo de build** y Vite las **hornea en el
bundle**: cambiar una exige reconstruir, y si falta cualquiera la app arranca
en blanco con "Falta la variable de entorno …" (`frontend/src/config/env.ts`
falla temprano a propósito). Tienen que estar cargadas para **cada** entorno
en el que Vercel construya (Production y Preview).

| Variable | Valor | Notas |
|---|---|---|
| `VITE_SUPABASE_URL` | Project URL del proyecto de Supabase | URL absoluta http(s) |
| `VITE_SUPABASE_ANON_KEY` | anon public key | Pública por diseño. **Jamás la service_role**: Vite expone al navegador todo lo que lleve `VITE_` |
| `VITE_API_URL` | URL pública del backend | Sin barra final (se normaliza igual). La relación inversa es la que hay que cuidar: el **origen del frontend** tiene que figurar en `CORS_ORIGIN` del backend, o cada request falla por CORS |
| `VITE_QR_PUBLIC_BASE_URL` | Dominio público del Cloudflare Worker de QR (`https://qr.xentech.com.uy`) | Base de todos los links de QR; nunca `VITE_API_URL`. Mismo valor que `QR_PUBLIC_BASE_URL` del backend |

Las variables **sin** prefijo `VITE_` (las del backend) no le sirven de nada al
build del frontend: Vite no las expone, y cargarlas en el proyecto del frontend
solo confunde.

---

## 4. Proyecto de Supabase

`docs/supabase-setup.md` describe la configuración completa (pensada para
desarrollo). Lo que cambia o se vuelve obligatorio en producción:

| Panel | Valor en producción | Por qué |
|---|---|---|
| Authentication → URL Configuration → Site URL | dominio real del frontend | Destino por defecto de los mails de Auth |
| … → Redirect URLs | `https://<frontend>/**` | Sin esto GoTrue ignora el `redirectTo` del reset de contraseña y de la invitación de platform admin (`/reset-password`) y manda al Site URL |
| Providers → Email → **Confirm email** | **ON** | Requisito de seguridad (ALTO-2/ALTO-3), no de conveniencia |
| Email Templates → Magic Link con `{{ .Token }}` | solo si se usa el registro público `/api/onboarding` | Sin uso desde la Fase 4a; con la plantilla por defecto ese flujo no completa |
| **SMTP propio** | **obligatorio** | El servidor por defecto de Supabase limita a ~2 mails/hora: alcanza para probar, no para invitar clientes |
| JWT | firma asimétrica (ES256) | El backend verifica contra el JWKS público (`src/lib/jwt.ts`); no hay `SUPABASE_JWT_SECRET` |
| Conexiones | `DATABASE_URL` = pooler en modo sesión (5432, sin `pgbouncer=true`); `DIRECT_URL` = 5432 | Ver 2.2 y 2.3. **Pool Size** del pooler: cumple `2·connection_limit + 3 ≤ Pool Size` |

Dos filas de tabla que se cargan a mano, por SQL, y no tienen UI a propósito:

- `platform_admins` — el user id del operador de la plataforma
  (`docs/qr-integration.md`, "Dar de alta el primer platform admin"; el SQL
  completo está también en el cuerpo del PR #179). Sin esto no existe nadie que
  pueda dar de alta organizaciones.
- `roles` — no es a mano: `npm run prisma:seed` (2.2).

---

## 5. Orden de un despliegue

**Primera vez** (esqueleto; los pasos manuales de paneles se anotan en la
sección 6 cuando se hagan):

1. Proyecto de Supabase configurado según la sección 4; anotar `ref`, URL,
   anon key, service role key, y las dos connection strings.
2. `.env` de producción en la máquina desde la que se migra (**no** se
   commitea): `DIRECT_URL` + `DATABASE_URL` como mínimo.
3. `npm run migrate:deploy` → `npm run prisma:seed` → `npm run verify:schema`.
4. Backend: crear el servicio con el runtime de Node y el Build Command de
   2.1, cargar las variables del grupo A (2.3), `DIRECT_URL` (grupo B) y las
   del grupo C que correspondan, health check en `/health`, una instancia.
5. Con la URL pública del backend: cargar las cuatro `VITE_*` (3.2) en el
   proyecto del frontend, Root Directory `frontend`, y desplegar.
6. Con la URL pública del frontend: ponerla **primera** en `CORS_ORIGIN` del
   backend (redeploy del backend), y en Site URL / Redirect URLs de Supabase.
7. `insert into platform_admins …` con el user id del operador.
8. Verificar: `GET <backend>/health` → 200; login en el frontend; `GET /api/me`
   con `isPlatformAdmin: true`; abrir directo `<frontend>/companies` (rewrite);
   dar de alta una organización de prueba y recibir el mail de invitación.

**Cada vez siguiente**:

1. Si el PR trae una migración que rompe el código en uso, partirla en dos
   PRs (2.2) antes de mergear.
2. Merge a `master`. Render despliega solo: el build compila, aplica las
   migraciones pendientes y el SQL manual, y recién entonces arranca la
   instancia nueva. Vercel despliega el frontend solo. Si cambió alguna
   `VITE_*`, cargarla antes del merge.
3. Si el PR agregó una variable del grupo C, cargarla antes o junto con el
   deploy (el caso de `QR_RESOLVE_PROXY_SECRET` es el que falla cerrado).
4. Si el PR trajo una migración: confirmarla en el log del build, o con
   `prisma migrate status` (solo lee) y `npm run verify:schema` contra
   producción.

El CI valida (`ci.yml`), no despliega: los deploys los disparan Render y
Vercel al ver el merge a `master`.

---

## 6. Cómo se desplegó la primera vez

_(Completado el 2026-09-09, a partir de lo que se pudo confirmar por el propio código del repo, las URLs públicas y lo que confirmó Rocco. Los campos marcados "sin verificar" no se pudieron confirmar desde acá — revisarlos en el dashboard correspondiente.)_

| Dato | Valor |
|---|---|
| Fecha | No quedó registrada con precisión — al revisar el 2026-09-09 el frontend ya estaba desplegado desde antes |
| Supabase: nombre del proyecto / `ref` / región | CRM-saas / `xfnywkwocszfcrukikkb` / `sa-east-1` (South America, São Paulo) |
| Supabase: SMTP configurado (proveedor) | Custom SMTP habilitado — **Resend** (`smtp.resend.com:465`). Sender: `noreply@xentech-crm.com` / "Xentech CRM" |
| Backend: proveedor / nombre del servicio / URL pública | Render / `plataformacrm` / `https://plataformacrm.onrender.com` |
| Backend: plan / región / grace period de apagado | Free — el servicio se duerme tras ~15 min de inactividad; el primer request posterior tarda por el cold start. Región sin verificar |
| Backend: variables cargadas (nombres, no valores) | Confirmadas en Render (nombres, no valores): `CORS_ORIGIN`, `DATABASE_URL`, `DIRECT_URL`, `LOG_LEVEL`, `NODE_ENV`, `QR_CLAIM_APP_URL`, `QR_RESOLVE_PROXY_SECRET`, `SUPABASE_ANON_KEY`, y más abajo en la lista (no confirmadas todas, probablemente `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `PORT`). Sin Google Calendar (`GOOGLE_*`) ni MercadoPago (`MERCADOPAGO_*`) visibles en lo revisado — a confirmar si esas integraciones están en uso |
| Backend: `trust proxy` configurado a | No configurado — es deliberado, ver 2.4 y `rateLimit.ts` |
| Frontend: proveedor / nombre del proyecto / dominio | Vercel / `plataforma-crm` / `plataforma-crm-chi.vercel.app` |
| Frontend: Root Directory / comando de build | `frontend` / build de Vite por defecto (autodetectado por Vercel; `frontend/vercel.json` solo define el rewrite de la SPA) |
| Frontend: `VITE_*` cargadas en Production y Preview | Las 4 confirmadas: `VITE_API_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_SUPABASE_URL` en Production **y** Preview; `VITE_QR_PUBLIC_BASE_URL` solo en Production (los deploys de Preview no la tienen). Se sacaron de Vercel variables de backend que habían quedado cargadas ahí sin necesitarse (`DATABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, etc. — ver Desvíos) |
| `CORS_ORIGIN` final (orden) | `https://plataforma-crm-chi.vercel.app` (un solo origen, confirmado en Render) |
| Site URL / Redirect URLs finales en Supabase | Site URL: `https://plataforma-crm-chi.vercel.app`. Redirect URLs: `http://localhost:5173/**`, `https://plataforma-crm-*.vercel.app/**`, `https://plataforma-crm-chi.vercel.app/reset-password`, `https://plataforma-crm-chi.vercel.app/**` |
| Platform admin dado de alta (email; nunca el id acá) | `admin@example.com` (ficticio; el real no se versiona — repo público) |
| Verificación del paso 5.8: qué se probó y resultado | Parcial, en la sesión del 2026-09-09: se probó `POST /api/onboarding/otp` con un email real y se confirmó que Supabase manda el código de verificación con el template correcto (`{{ .Token }}`, asunto en español). No se completó en esa verificación el flujo entero de alta de organización por platform admin (`/companies`, invitación, `GET /api/me` con `isPlatformAdmin: true`) |
| Desvíos respecto de este documento | El frontend ya estaba desplegado en Vercel antes de esta revisión, aunque esta sección decía "nada desplegado todavía". No se pudo reconstruir la fecha real del primer despliegue. Se encontraron variables de backend (`DATABASE_URL`, `DIRECT_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `PORT`, `NODE_ENV`, `CORS_ORIGIN`) cargadas también en el proyecto de Vercel, donde nada las lee (SPA estático, sin funciones) — exposición innecesaria de secretos, corregida el 2026-09-09 |

---

## 7. Archivos sin trackear en docs/ — revisado (2026-09-09)

Los que aparecieron sin trackear tras la limpieza de fin de línea eran
documentación real de sesiones anteriores (auditoría, bitácora, análisis de
la integración con Resea, tablero de verificación V-1..V-14): commiteados.
`docs/tmp-pr-export.json` era un volcado de datos crudo (`gh pr list`), no
documentación — se descartó.
