# Simulador del monitoreo sintético

Conversa con los agentes de Taller QA y Clínica QA como un cliente: por el
widget web y por WhatsApp inyectado con la API de QA. Corre escenarios con
guion (los del eval marcados con `monitoreo`) y conversaciones con personaje.
Al terminar, controla los datos duros de cada conversación y corta en los topes
de gasto. El diseño está en `docs/monitoreo-sintetico.md` (§5.5 para este
código).

**En la consola imprime solo conteos y montos.** El detalle (las
transcripciones y los motivos de cada falla) queda en `.monitoreo/`, que está
en el `.gitignore`.

## Configuración

Por variables de entorno (`config.ts`):

| Variable | Qué es | Por defecto |
|---|---|---|
| `MONITOREO_API_URL` | La API (sin `/api`) | — |
| `QA_API_SECRETO` | El secreto de la API de QA | — |
| `MONITOREO_TALLER_AGENTE`, `MONITOREO_CLINICA_AGENTE` | Los agentes de QA (al menos uno) | — |
| `MONITOREO_TALLER_TOKEN_WIDGET`, `MONITOREO_CLINICA_TOKEN_WIDGET` | Tokens del widget. Sin token, esa organización conversa solo por WhatsApp | — |
| `MONITOREO_ORIGEN_WIDGET` | El origen de QA, cargado en el agente. Obligatorio si hay algún token | — |
| `OPENROUTER_API_KEY_SIMULADOR` | La key propia del cliente simulado | — |
| `SIMULADOR_MODELO` | El modelo del cliente | `google/gemini-2.5-flash-lite` |
| `MONITOREO_TOPE_CORRIDA_USD`, `MONITOREO_TOPE_DIA_USD` | Los topes | 0,15 y 0,50 |
| `MONITOREO_CON_GUION`, `MONITOREO_CON_PERSONAJE` | Conversaciones de cada tipo por corrida | 2 y 3 |
| `MONITOREO_PAUSA_MIN_MS`, `MONITOREO_PAUSA_MAX_MS` | La pausa entre mensajes | 5 a 20 s |
| `MONITOREO_SEMILLA` | Para repetir la misma elección | al azar |

## Probar en local

En la carpeta del repo, con Git Bash:

```bash
npm run supabase:start
cp ../plataforma-crm/.env.test .                     # si no está
(set -a; . ./.env.test; set +a; PORT=4100 npx tsx scripts/monitoreo/prepararLocal.ts)
```

`prepararLocal.ts` crea Taller QA y Clínica QA en el Supabase local con las
altas reales. Solo corre si `DATABASE_URL` apunta a localhost. Además:

- prende el agente de la clínica;
- le carga un origen de QA y un token del widget al agente del taller;
- inventa un secreto local para la API de QA;
- escribe todo en `.monitoreo/local.env`.

**Sin gastar** (un OpenRouter de mentira contesta al agente y al cliente):

```bash
bash scripts/monitoreo/probarEnLocal.sh falso
```

**Con los modelos reales**, desde una terminal propia. Exportá la key ahí
mismo, que no quede en ningún archivo:

```bash
export OPENROUTER_API_KEY=...        # la del eval
MONITOREO_CON_GUION=11 MONITOREO_CON_PERSONAJE=6 MONITOREO_TOPE_CORRIDA_USD=0.5 \
  bash scripts/monitoreo/probarEnLocal.sh real
```

En las dos formas, el script levanta la API local en el puerto de
`MONITOREO_API_URL`, con la API de QA prendida y los workers. Al terminar la
apaga.
