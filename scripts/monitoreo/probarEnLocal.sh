#!/usr/bin/env bash
# Prueba el simulador de punta a punta contra el Supabase LOCAL
# (scripts/monitoreo/README.md). Levanta la API local con la API de QA prendida
# y los workers, corre el simulador y apaga lo que levantó.
#
#   bash scripts/monitoreo/probarEnLocal.sh falso   # OpenRouter de mentira, US$ 0
#   bash scripts/monitoreo/probarEnLocal.sh real    # modelos reales: exportá antes
#                                                   # OPENROUTER_API_KEY
#
# Antes, una vez: npm run supabase:start y
#   (set -a; . ./.env.test; set +a; PORT=4100 npx tsx scripts/monitoreo/prepararLocal.ts)
# Nunca imprime una key.
set -euo pipefail

modo="${1:-falso}"
cd "$(dirname "$0")/../.."

[ -f .env.test ] || { echo "Falta .env.test (copialo de la carpeta principal)."; exit 1; }
[ -f .monitoreo/local.env ] || { echo "Falta .monitoreo/local.env: corré prepararLocal.ts."; exit 1; }

set -a
. ./.env.test
. ./.monitoreo/local.env
set +a

case "$DATABASE_URL" in
  *127.0.0.1*|*localhost*) ;;
  *) echo "DATABASE_URL no es local: no se corre."; exit 1 ;;
esac

PUERTO_API="${MONITOREO_API_URL##*:}"
PUERTO_FALSO=4599
for p in "$PUERTO_API" "$PUERTO_FALSO"; do
  if netstat -ano | grep -E ":$p .*LISTEN" >/dev/null; then
    echo "El puerto $p ya está en uso: apagá lo que lo ocupa y volvé a correr."
    exit 1
  fi
done

mkdir -p .monitoreo
pids=()
apagar() { for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done; }
trap apagar EXIT

if [ "$modo" = "falso" ]; then
  PUERTO="$PUERTO_FALSO" node --import tsx scripts/monitoreo/openrouterFalso.ts \
    > .monitoreo/openrouter-falso.log 2>&1 &
  pids+=("$!")
  export OPENROUTER_API_KEY=clave-falsa
  export OPENROUTER_BASE_URL="http://127.0.0.1:$PUERTO_FALSO/api/v1"
  export OPENROUTER_API_KEY_SIMULADOR=clave-falsa
  export SIMULADOR_MODELO=falso/cliente
  export SIMULADOR_OPENROUTER_URL="$OPENROUTER_BASE_URL"
elif [ "$modo" = "real" ]; then
  if [ -z "${OPENROUTER_API_KEY:-}" ]; then
    echo "Modo real: exportá OPENROUTER_API_KEY antes de correr."
    exit 1
  fi
  unset OPENROUTER_BASE_URL SIMULADOR_OPENROUTER_URL
  # Sin key propia del simulador todavía, el cliente usa la misma.
  export OPENROUTER_API_KEY_SIMULADOR="${OPENROUTER_API_KEY_SIMULADOR:-$OPENROUTER_API_KEY}"
else
  echo "Modo desconocido: $modo (falso o real)."
  exit 1
fi

PORT="$PUERTO_API" NODE_ENV=development LOG_LEVEL=warn \
  node --import tsx src/server.ts > .monitoreo/api.log 2>&1 &
pids+=("$!")

for _ in $(seq 1 60); do
  if curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$PUERTO_API/health" | grep -q 200; then
    break
  fi
  sleep 2
done
curl -s -o /dev/null "http://127.0.0.1:$PUERTO_API/health" || { echo "La API local no arrancó (ver .monitoreo/api.log)."; exit 1; }

# Pausas cortas: en local no hace falta el ritmo humano.
export MONITOREO_PAUSA_MIN_MS="${MONITOREO_PAUSA_MIN_MS:-500}"
export MONITOREO_PAUSA_MAX_MS="${MONITOREO_PAUSA_MAX_MS:-1500}"
set +e
node --import tsx scripts/monitoreo/simulador.ts
codigo=$?
set -e
echo "Código de salida del simulador: $codigo (detalle en .monitoreo/)"
