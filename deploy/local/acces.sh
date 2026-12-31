#!/bin/sh
set -eu
. /secrets/owner
echo "Application  : http://localhost:$PORT"
echo "Organisation : demo"
echo "Email        : admin@demo.example"
echo "Mot de passe : $DEMO_PASSWORD"
