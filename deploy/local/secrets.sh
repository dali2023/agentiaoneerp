#!/bin/sh
# Tire les secrets une seule fois. Les relances du déploiement gardent ceux du premier démarrage.
set -eu
[ -s /secrets/env ] && exit 0

simple() { head -c 96 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9' | cut -c "1-$1"; }
base64_of() { head -c "$1" /dev/urandom | base64 | tr -d '\n'; }

owner=$(simple 32)
app=$(simple 32)
printf '%s' "$owner" > /secrets/postgres
cat > /secrets/owner <<EOF
export MIGRATION_DATABASE_URL='postgres://oneai_owner:$owner@postgres:5432/oneai'
export SEED_DEMO='true'
export DEMO_PASSWORD='$(simple 16)'
EOF
# Écrit en dernier : sa présence signifie que tout est prêt.
cat > /secrets/env.tmp <<EOF
export DATABASE_URL='postgres://oneai_app:$app@postgres:5432/oneai'
export JWT_SECRET='$(base64_of 48)'
export SECRETS_KEY='$(base64_of 32)'
EOF
# Compte propriétaire de la base : lisible par root seulement, donc pas par l’API ni le worker.
chmod 400 /secrets/postgres /secrets/owner
chmod 444 /secrets/env.tmp
mv /secrets/env.tmp /secrets/env
