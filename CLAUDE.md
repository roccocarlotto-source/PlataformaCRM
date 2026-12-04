# CLAUDE.md

> Proyecto de Xentech. En local, la guía general de Xentech (`../../CLAUDE.md`) se carga sola. En sesiones en la nube no existe: este archivo tiene todo lo necesario. Si hay conflicto, este archivo manda.

## Resumen (Xentech)

- **Perfil:** producto-propio (ver `../../perfiles/producto-propio.md`)
- **Estado:** en desarrollo activo, con despliegue en producción.

## Herramientas de este proyecto

Sumado a Xentech con `/sumar-proyecto` el 2026-10-20. Estas herramientas están instaladas solo en la PC de Rocco: en las sesiones en la nube no existen, y ahí se trabaja con lo que dice el resto de este archivo.

| Usar | Para |
|---|---|
| gstack `/plan-ceo-review` | Decidir qué construir después, en funcionalidades grandes |
| gstack `/plan-eng-review` | Revisar un plan antes de programar |
| mattpocock `/grill-me` | Afinar un cambio antes de planificarlo |
| mattpocock `/tdd` | Escribir código con tests primero |
| gstack `/review` | Revisar el código de un cambio antes del PR |
| gstack `/investigate` | Bugs difíciles |
| gstack `/qa` (`/qa-only` para solo reportar) | QA exploratorio en el navegador |
| gstack `/cso` | Seguridad rápida, en cada release. El informe va a `docs-privados/` |
| Cloudflare `security-audit` | Seguridad profunda, periódica. El informe va a `docs-privados/` |
| Impeccable | Diseño de interfaz en `frontend/`, solo cuando Rocco lo pide |
| `karpathy-guidelines` | Reglas generales al programar (se carga sola) |

**Excluidas en este proyecto:**

- gstack `/ship` y `/land-and-deploy`: los PRs siguen el flujo propio de la sección "GitHub CLI (`gh`)" (`pr-body-*.md`, merge solo con el CI remoto en verde).
- mattpocock `/to-spec` y `/to-tickets` (GitHub Issues): las tareas viven en `docs/frontend-cambios-pendientes.md` y `docs/matriz-de-datos-crm.md`.
- gstack `/document-release`: la guía de uso se actualiza en el mismo PR de cada cambio (sección "Guía de uso").
- gstack `/office-hours`: es para ideas nuevas, y este proyecto ya existe.
- Playwright: el repo no tiene suite E2E. Agregarla es una decisión aparte.

## Reglas generales (de Xentech)

- Responder en español rioplatense (voseo). Los textos para usuarios finales van en "tú" neutro.
- Explicar en lenguaje claro y concreto, sin dar por sentada la jerga. Si hay un error, decirlo directo.
- Las decisiones de criterio (stack, diseño, arquitectura, librerías) se consultan antes de tomarlas: opciones, pros y contras, y una recomendación.
- No modificar el diseño visual ni la UX sin pedido explícito.
- Nunca inventar clientes, testimonios, métricas ni años de experiencia.
- Todo comando o prompt que se deje para correr en la PC de Rocco tiene que ser compatible con Git Bash en Windows (rutas `/c/...`, comillas en rutas con espacios). La nube corre en Linux, pero esos comandos se ejecutan en Windows.

---

## Project Identity

- **Project:** Plataforma CRM
- **Description:** CRM SaaS multi-tenant para pymes, con agentes de IA
  que atienden por WhatsApp, Messenger, Instagram y un widget web.
  Backend en Node.js + Express + TypeScript, Prisma ORM sobre PostgreSQL
  (Supabase), autenticación delegada a Supabase Auth; frontend en
  `frontend/` (Vite + React).

---

## Project Context

> Edit this section per project. This is the only section meant to
> change regularly.

- **Stack:** Node.js + Express + TypeScript, Prisma ORM, PostgreSQL
  (Supabase), autenticación Supabase Auth (JWT verificado vía
  JWKS/ES256). Frontend Vite + React + TanStack Query. Modelos de IA vía
  OpenRouter. Producción: backend en Render (runtime Node), frontend en
  Vercel.
- **Status / Phase:** en producción. Cada organización tiene un
  **rubro** (`AUTOMOTORA` | `CLINICA`, `docs/rubros.md`) y una
  **edición** (`COMPLETA` | `ESENCIAL`, `docs/ediciones.md`); el módulo
  `servicios` (taller de postventa, `docs/servicios.md`) se activa por
  organización. Núcleo común: empresas, contactos, pipelines y
  oportunidades, actividades/tareas, conversaciones con el agente,
  automatizaciones, ingesta de leads, cupones y QR de reseñas, guía de
  uso y asistente de ayuda. Automotora: stock de vehículos,
  cotizaciones, pagos y entregas. Clínica: agenda de profesionales,
  recordatorios, seguimiento después del turno y reglas de salud. Sin
  endpoint de login propio (decisión estable).
- **Dónde está cada cosa:** `src/` por capas (routes → controllers →
  services → repositories) más `src/workers/` (colas) y una carpeta por
  rubro o módulo (`src/automotora/`, `src/clinicas/`, `src/servicios/`).
  `prisma/schema.prisma` tiene ~77 modelos; el SQL que Prisma no soporta
  (constraints, triggers, RLS) vive en `prisma/sql/`. Pantallas en
  `frontend/src/features/<módulo>/`.
- **Docs vigentes:** índice en `README.md` ("Documentación"). Diseños:
  `docs/project-overview.md` (núcleo CRM original),
  `authentication-architecture.md`, `ingestion-architecture.md`,
  `ai-agent-architecture.md`, `automations-architecture.md`,
  `booking-architecture.md`, `rubros.md`, `ediciones.md`,
  `servicios.md`; datos personales en `data-classification.md`;
  despliegue en `deployment.md`.
- **Key context:** Multi-tenant real — toda consulta filtra por
  `organizationId` y el aislamiento se verifica en el CI con tests de
  integración contra el Supabase local.

---

## Comandos del repo

Dos paquetes npm independientes (sin workspaces): el backend en la raíz y
`frontend/`. Node 22 (el mismo que `Dockerfile` y `ci.yml`).

**Instalar** (lo hace solo el hook `SessionStart` de
`.claude/settings.json` en las sesiones en la nube, ver más abajo):

```bash
npm ci && npx prisma generate      # backend — el cliente de Prisma no está versionado
npm ci --prefix frontend           # frontend
```

`npm ci` y no `npm install`: con otra versión de npm, `npm install`
reescribe `package-lock.json`.

**Backend** (raíz) — lo mismo que corre `ci.yml`:

| Comando | Qué hace |
|---|---|
| `npm run typecheck` | `tsc` sobre src, scripts y tests (tres tsconfig). |
| `npm run build` | Compila a `dist/`. |
| `npm test` | Unitarios `src/**/*.test.ts` y `scripts/**/*.test.ts` (node:test vía `tsx --test`), sin DB. Requiere `CORS_ORIGIN` en el entorno (cualquier valor; el hook la exporta). |
| `npx tsx --test src/ruta/archivo.test.ts` | Un solo archivo de tests. |
| `npm run lint` / `npm run lint:fix` | ESLint del backend. |
| `npm run format:check` / `npm run format` | Prettier de TODO el repo (un solo `.prettierrc`; los `*.md` están excluidos a propósito). |
| `npm run prisma:validate` | Valida `schema.prisma` sin conectarse a nada. |
| `npm run test:integration` | Suite `*.integration-test.ts`, un archivo por vez (`--test-concurrency=1`, H-02). Necesita el stack local de Supabase (`npm run supabase:start`, Docker) — en CI es el job `integration`. |

**Frontend** (`cd frontend`): `npm run typecheck`, `npm run lint`,
`npm test` (vitest), `npm run build`. Prettier se corre desde la raíz.

**Migraciones:**

- Nueva migración: editar `prisma/schema.prisma` y generar la carpeta en
  `prisma/migrations/` con `npx prisma migrate dev --name <nombre>` contra
  el Supabase LOCAL (`npm run supabase:start`), nunca contra un proyecto
  real.
- Aplicar: `npm run migrate:deploy` = `prisma migrate deploy` + reaplicar
  `prisma/sql/manual_constraints.sql` y `prisma/sql/rls_policies.sql`
  (idempotente). Usa `DIRECT_URL`.
- Verificar: `npm run verify:schema`; sembrar roles: `npm run prisma:seed`.
- Recordatorio: los PR con `prisma/migrations/` no se mergean por
  iniciativa propia (ver la sección de `gh` más abajo).

**Sesiones en la nube:** no hay `.env` ni credenciales, y no hay que
agregarlas: todo lo que no sea typecheck/lint/format/unitarios/build
(`dev`, `migrate:deploy`, `test:integration`, `seed:dev-data`, scripts
`purge:*`) necesita una base, y desde la nube no se conecta a ninguna
base real. El hook `.claude/hooks/session-start.sh` corre solo con
`CLAUDE_CODE_REMOTE=true`: instala los dos paquetes, genera el cliente
de Prisma y exporta `CORS_ORIGIN` para `npm test`.

---

## Guía de uso

`docs/guia-de-uso/` es la guía de uso que se muestra en la app (pantalla
Ayuda e ícono "?" de cada pantalla); se incluye en el build del frontend.
**Todo PR que cambia lo que ve o hace un usuario actualiza la sección
correspondiente de `docs/guia-de-uso/` en el mismo PR.** Convenciones de
archivos, anclas y redacción en `docs/guia-de-uso/README.md`. La plantilla de
PR tiene la casilla, y el CI avisa (sin fallar) cuando un PR toca
`frontend/src/features/` sin tocar la guía.

---

## Documentación sensible

El repo `roccocarlotto-source/PlataformaCRM` es **público** y va a seguir así.
La documentación sensible va en `docs-privados/`, en la raíz del repo: está en
`.gitignore` y solo existe en la PC de Rocco. Su `README.md` (también local)
lista lo que hay.

**Criterio.** Va a `docs-privados/` todo documento que tenga al menos una de
estas cosas:

- hallazgos de seguridad con su ubicación en el código (archivo, línea);
- resultados de pruebas contra producción;
- ids reales de organizaciones, usuarios o contactos;
- datos personales;
- detalles de infraestructura que ayuden a atacar, como nombres de variables
  secretas junto a cómo se usan o endpoints internos con sus debilidades.

La arquitectura, los diseños y las decisiones de producto se quedan en `docs/`.

**Reglas:**

- Las auditorías, los informes de pruebas en vivo, los handoffs con datos
  reales y las bitácoras con hallazgos se escriben **siempre** en
  `docs-privados/`, nunca en `docs/`.
- No se pushean ramas `audit/*` (ni ninguna rama cuyo único contenido sea un
  documento de los de arriba).
- Los comentarios de código que citan un hallazgo apuntan a
  `docs-privados/<archivo>` y aclaran que es local: quien lea el repo en
  GitHub no lo va a encontrar, y está bien.
- Ningún test, script ni job del CI puede leer un archivo de
  `docs-privados/`: el CI no lo tiene. (Por eso
  `docs/auditoria-2026-08-21-diagnostico.sql` sigue en `docs/`: lo leen
  `verify:schema` y el test de integración del diagnóstico.)
- **Antes de commitear un doc nuevo en `docs/`**, chequear que no tenga ids
  reales (UUIDs o prefijos de UUIDs de la base), emails, teléfonos ni nombres
  de personas reales. Si un doc de arquitectura necesita un ejemplo, se usan
  valores ficticios (`11111111-…`, `persona@example.com`).
- Lo commiteado antes del 2026-09-29 sigue en el historial de git: no se
  reescribe. Esto evita publicar más, no despublica lo ya publicado.

**En las sesiones en la nube `docs-privados/` no existe.** Si una tarea
necesita un documento de ahí (por ejemplo, "cerrá el hallazgo M-7 de
`docs-privados/auditoria-2026-08-29.md`"), se le pide a Rocco que lo pegue o
se trabaja sin él con lo que dicen el código y el prompt — nunca se inventa
ni se reconstruye de memoria su contenido. Y lo que la sesión produzca de ese
tipo (una auditoría, un informe de prueba) no se commitea: se le entrega a
Rocco en la respuesta para que lo guarde él en `docs-privados/`.

---

## GitHub CLI (`gh`)

`gh` está instalado y autenticado en esta máquina, y ve el repositorio
`roccocarlotto-source/PlataformaCRM`. Es la herramienta estándar para
todo lo que toque PRs y CI:

- **Crear PRs:** `gh pr create`, siempre con `--body-file` apuntando al
  `pr-body-*.md` de costumbre. Nunca `--body` con el texto inline.
- **Estado de CI:** `gh pr checks` o `gh run watch` en vez de pedirle a
  Rocco una captura de pantalla, siempre que `gh` alcance para
  confirmarlo.

**`gh pr merge` necesita dos cosas: el CI REMOTO en verde y el OK escrito de
Rocco para ese PR puntual.** Es una decisión de Rocco del 04/12/2026 y vale
para todo PR, también las actualizaciones de dependencias. Reemplaza la del
23/09/2026, que permitía mergear por iniciativa propia con el CI en verde.

- Con el CI en verde, se reporta el resultado de `gh pr checks` y se pide el
  OK. No se mergea hasta tener una respuesta escrita que autorice ese PR.
- Un OK anterior, o uno para otro PR, no cuenta.
- Un OK dado antes de que corra el CI ("con mi OK para mergear") vale solo
  cuando el CI termina en verde.

Qué cuenta como "verde" y qué no:

- **Verde = `gh pr checks` con todos los checks en `pass`**, sobre el PR
  abierto, después de que el CI corrió en GitHub. Los tests corridos en
  local NO alcanzan: el CI es el único control que no escribió quien hizo
  el cambio. Un PR sin checks todavía no es un PR verde — se espera
  (`gh pr checks --watch`).
- **Un solo check en rojo o pendiente = no se mergea**, sin importar qué
  tan seguro parezca el cambio.

Al pedir el OK, el reporte marca si el PR tiene alguna de estas cosas, que el
CI no puede juzgar:

- Migraciones de base, o cualquier cambio con `prisma/migrations/`.
- Cambios que alteran precios, cobros, o lo que se le muestra al cliente
  final como condición comercial.
- Borrado de datos o de columnas.
- Cambios de configuración de producción (variables de entorno, modelo del
  agente): esos ni siquiera se hacen, se recomiendan.
- Cualquier cambio donde el propio reporte diga que hay una decisión de
  producto abierta.

En esos casos el reporte dice explícitamente qué hay que mirar antes de dar el
OK.

**PRs que tocan el agente, sus tools o las guardas de salida** (decisión de
Rocco, 22/11/2026, después de que #641 llegó a producción con dos falsos
positivos que solo aparecieron con el modelo real): antes del merge se corren
los escenarios de `scripts/eval-agente-real.ts` que cubren el cambio, contra
el Supabase LOCAL y con el modelo que usa producción en ese rubro
(`OPENROUTER_MODEL=...`). En el cuerpo del PR van qué escenarios se corrieron,
con qué modelo, el resultado y el costo en USD. Si falla uno, no se mergea:
se muestra qué respondió el modelo y se decide con Rocco. Esto es además del
CI, que no llama al modelo real.

**Al mergear se reporta**: qué PR, qué ítems cierra, y el resultado real de
`gh pr checks` que habilitó el merge. Después del merge se borra la rama.

**master está protegida por un ruleset de GitHub** ("Proteger master",
desde el 29/10/2026): no acepta push directo, force push ni borrado, y
solo se cambia por PR con los 5 checks de GitHub Actions en verde. Los de
Vercel no son requeridos a propósito: a veces no aparecen y trabarían el
merge. El rol admin puede saltear el ruleset solo dentro de un PR, con
`gh pr merge --admin`.

**`gh pr merge --admin` se usa solo con autorización escrita de Rocco para
ese PR puntual.** Una autorización anterior o para otro PR no cuenta. Las
sesiones de Claude Code usan el token de Rocco, así que GitHub no las
frena: la única barrera es esta regla.
