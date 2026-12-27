# ONE AI Sales Intelligence

Plateforme multi-tenant de prospection et de suivi commercial (Tunisie et Afrique), utilisable seule ou avec ONE ERP.
Référence fonctionnelle : [`docs/cahier-des-charges-v1.md`](docs/cahier-des-charges-v1.md).

## État d'avancement (ordre de livraison, § 20.1)

| Lot | Contenu | État |
| --- | --- | --- |
| 1 | Multi-tenant, authentification, rôles, audit | Livré, sauf MFA et réinitialisation du mot de passe par email |
| 2 | Entreprises, contacts, prospects, pipeline, tâches, tableau de bord | Livré, sauf pièces jointes et import/export |
| 3 | Recherche, sources, déduplication | Partiel : doublons signalés à la saisie, pas de recherche ni de fusion |
| 4 | Scoring et qualification | Livré en saisie humaine, pondérations réglables |
| 5 à 9 | Agents IA, veille et appels d'offres, validation et envoi, ONE ERP, rapports avancés | À faire |

Aucun appel à un modèle d'IA et aucun envoi externe n'existent dans cette version. Les marchés (`/markets`) sont disponibles par API, sans écran.

## Démarrer avec Docker

```bash
cp .env.example .env      # remplacer toutes les valeurs « change-me »
docker compose up --build
```

Application : http://localhost:8080. Pour essayer avec des données fictives, mettre `SEED_DEMO=true` et un `DEMO_PASSWORD`
de 12 caractères, puis se connecter à l'organisation `demo` avec `admin@demo.example` ou `commercial@demo.example`.

Créer une vraie organisation (Super Admin défini par `PLATFORM_ADMIN_*`) :

```bash
TOKEN=$(curl -s localhost:8080/api/v1/platform/login -H 'Content-Type: application/json' \
  -d '{"email":"…","password":"…"}' | jq -r .accessToken)
curl localhost:8080/api/v1/platform/tenants -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"Ma société","slug":"ma-societe","admin":{"email":"…","fullName":"…","password":"…"}}'
```

## Développer

Node 22.12+ et PostgreSQL 16.

```bash
npm ci
docker compose up -d postgres
npm run db:migrate && npm run db:seed
npm run dev:api           # http://localhost:3000/api/docs (OpenAPI)
npm run dev:web           # http://localhost:5173
```

Les tests créent puis suppriment une base. Utiliser un serveur PostgreSQL **séparé** : ils changent le mot de passe du rôle `oneai_app`.

```bash
docker run -d --rm --name oneai-test -e POSTGRES_PASSWORD=postgres -p 5433:5432 postgres:16
TEST_ADMIN_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres npm test
```

## Règles du code

- **Isolation** : l'API se connecte avec `oneai_app`, soumis au Row Level Security. Tout accès métier passe par `Db.tenant()`.
  Une nouvelle table métier doit appeler `enable_tenant_rls()` dans sa migration ; un test le vérifie.
- **Accès** : une route sans `@Require`, `@Authenticated`, `@Platform` ou `@Public` est refusée. Sans `crm:read_all`, un commercial ne voit que ce qui lui est affecté.
- **Données inconnues** : elles restent `NULL` et s'affichent « Non disponible ». Un critère de score manquant vaut 0 point et est signalé.
- **Journaux** : `audit_logs` et `prospect_scores` sont en ajout seul pour l'application.

## Avant une mise en production

HTTPS avec `COOKIE_SECURE=true`, `TRUST_PROXY` égal au nombre exact de proxies, sauvegardes testées, et compteurs de limitation
de débit partagés (Redis) dès qu'il y a plusieurs instances de l'API : ils sont aujourd'hui en mémoire.
