#!/bin/sh
set -e


# Injection des secrets
DB_PASS=$(cat /run/secrets/db_password)
export DATABASE_URL="postgresql://${DB_USER}:${DB_PASS}@${DB_HOST}:${DB_PORT:-5432}/${DB_NAME}"
export COINS_API_KEY=$(cat /run/secrets/coins_api_key)
export JWT_SECRET=$(cat /run/secrets/jwt_secret)
export TURNSTILE_SECRET_KEY=$(cat /run/secrets/turnstile_secret_key)
# Optionnel : sans lui (ou sans AUTH_SERVICE_URL), le suivi des suppressions de
# compte est désactivé. Ne jamais l'ajouter à config.js.
if [ -f /run/secrets/deletion_token ]; then
  export DELETION_TOKEN=$(cat /run/secrets/deletion_token)
fi

cat > public/config.js << CONF
window.__CONFIG__ = {
  BASE_URL: "${BASE_URL:-}",
  API_URL: "${API_URL:-}",
  WSS_URL: "${WSS_URL:-}",
  AUTH_API_URL: "${AUTH_API_URL:-}",
  AUTH_URL: "${AUTH_URL:-}",
  BITCOIN_API_URL: "${BITCOIN_API_URL:-}",
  TURNSTILE_SITE_KEY: "${TURNSTILE_SITE_KEY:-}"
};
CONF

echo "Applying migrations..."
until npx prisma migrate deploy; do
  echo "DB pas prête, retry..."
  sleep 2
done

echo "Migrations OK, starting..."
exec node server.js