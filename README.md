# ONE AI Sales Intelligence

Plateforme multi-tenant de prospection et de suivi commercial (Tunisie et Afrique), utilisable seule ou avec ONE ERP.
Référence fonctionnelle : [`docs/cahier-des-charges-v1.md`](docs/cahier-des-charges-v1.md).

## État d'avancement (ordre de livraison, § 20.1)

| Lot | Contenu | État |
| --- | --- | --- |
| 1 | Multi-tenant, authentification, rôles, audit | Livré, sauf MFA et réinitialisation du mot de passe par email |
| 2 | Entreprises, contacts, prospects, pipeline, tâches, tableau de bord, leads entrants et recherchés | Livré, sauf pièces jointes, export et import autre que les leads |
| 3 | Recherche, sources, déduplication | Livré, sauf fusion de doublons et lecture des PDF |
| 4 | Scoring et qualification | Livré, saisie humaine ou proposition de l'agent |
| 5 | Orchestrateur et agents | Livré pour la recherche, l'enrichissement et le scoring ; assistant conversationnel à faire |
| 6 | Veille et appels d'offres | Appels d'offres livrés ; veille générale (marché, réglementation, concurrents) à faire |
| 7 | Validation humaine et communication | Livré pour les emails ; relances de leads par séquences comprises ; lecture des réponses par IMAP comprise ; modèles pour les prospects à faire |
| 8 | ONE ERP | À faire |
| 9 | Rapports avancés | Livré ; envoi des rapports par email à faire |

Les marchés (`/markets`) sont disponibles par API, sans écran.

## Agents IA

Le CRM fonctionne sans eux. Pour les activer :

1. Définir `SECRETS_KEY` dans `.env` (`openssl rand -base64 32`). Elle chiffre les clés saisies dans l'application ; la sauvegarder à part.
2. Se connecter comme administrateur de l'organisation, ouvrir « Sources et réglages IA », choisir **OpenAI**, **Qwen** ou **Gemini**,
   saisir la clé et le nom du modèle. La connexion est testée à l'enregistrement.
3. Ajouter des sources, décrire votre offre, puis lancer une mission.

Chaque organisation a sa propre clé et peut en garder une par fournisseur. Pour Qwen, la région doit être celle du compte Alibaba Cloud.
Un modèle commun à tout le serveur reste possible avec `LLM_MODEL` et `LLM_API_KEY`, ou `LLM_BASE_URL` pour un Qwen auto-hébergé (vLLM) ;
il sert aux organisations sans clé. Ces adresses libres sont réservées à l'exploitant du serveur, pour des raisons de sécurité.

Déroulement (graphe LangGraph, `apps/api/src/ai/mission.ts`, exécuté par le worker BullMQ) :
planification → lecture et extraction → comparaison avec le CRM → enrichissement → scoring → propositions à décider.

- **Rien n'est inventé dans la fiche** : nom, contact, email, téléphone, site et ville doivent figurer mot pour mot dans la page
  (`grounding.ts`), sinon ils sont écartés. Pays, secteur, type, description et note restent une interprétation du modèle, à vérifier.
- **Lecture du web** : pages HTML publiques, une par seconde et par site, `robots.txt` respecté, adresses internes bloquées.
  Avec `OUTBOUND_PROXY_URL`, c'est au proxy de refuser les adresses internes. Les conditions d'utilisation de chaque source restent à vérifier par vos soins.
- **Injection de consignes** : les pages sont transmises comme données délimitées et les agents n'ont aucun outil ; ils ne peuvent que proposer.
- **Coûts** : quota mensuel de jetons par organisation, 3 missions simultanées, chaque appel tracé dans `ai_runs`.
- **Données envoyées au fournisseur du modèle** : texte des pages lues, objectif et description de votre offre. Pour un brouillon d'email : aussi l'entreprise,
  la fonction du contact, le besoin, les justificatifs du score et les cinq dernières activités. Nom, email et téléphone du contact sont retirés ; d'autres noms cités dans une note ne le sont pas.

## Appels d'offres

Portail surveillé ou saisie manuelle → fiche → documents → analyse → exigences à vérifier → décision humaine.

- **Surveillance** : choisir des sources, des mots-clés, des pays et une fréquence. Le worker relit les portails, sans repayer l'examen des liens déjà vus. Il respecte `robots.txt` ;
  un portail qui exige une connexion, ou qui n'affiche ses avis qu'en JavaScript, n'est pas lisible : déposer alors le dossier à la main.
- **Documents** : PDF et Word (.docx), 20 Mo et 20 fichiers par fiche. Les pages scannées passent par un OCR français, arabe et anglais exécuté sur votre serveur (40 pages par document). Les archives ZIP ne sont pas lues.
- **Exigences** : chacune cite un passage retrouvé mot pour mot dans le dossier, avec sa page. Le reste est écarté. Une date limite n'est retenue que si son passage se relit comme cette date, sans IA.
- **Score** : une note exige aussi un passage de « votre offre ». Ce que votre offre ne dit pas figure comme non évalué. Le score ne confirme pas l'éligibilité.
- **Décision** : l'application ne dépose jamais d'offre. Chaque décision est tracée avec le score et les exigences encore ouvertes à ce moment.
- **Alertes** dans l'application : nouvel avis, analyse terminée, échéance à 7 puis 2 jours.
- Le texte des dossiers est envoyé au fournisseur d'IA. Les fichiers sont conservés dans PostgreSQL : en tenir compte pour les sauvegardes.

## Leads

Un lead est un contact entrant, pas encore vérifié. Une fois qualifié, il est converti en entreprise, contact et prospect, avec une opportunité si besoin.

- **Entrées** : formulaire public partagé par lien (accord du visiteur conservé, campagne `utm_*` retenue), import CSV, saisie manuelle. Une personne déjà en cours de traitement (même email ou téléphone) n'est pas dupliquée.
- **Recherche par mots-clés** (« Leads », « Trouver des leads ») : de 1 à 5 recherches, une ville, un pays, 60 entreprises au plus, dans Google Maps ou sur le web. Sans IA.
  - Chaque organisation saisit sa clé Google (« Places API (New) » activée, facturation active) ou Brave Search. Elle est chiffrée avec `SECRETS_KEY`, et les requêtes facturables sont comptées.
  - Nom, emails et téléphones sont relevés sur le site de l'entreprise, page d'accueil et page de contact, `robots.txt` respecté. Rien n'est déduit. Une personne choisit ensuite ce qui devient un lead.
  - Google Maps passe par l'API officielle : lire ses pages directement est interdit. Ses conditions interdisent aussi de conserver ses fiches : seul l'identifiant du lieu est gardé.
    Une entreprise sans site lisible s'affiche donc à la demande, sans être enregistrée.
  - Ces entreprises n'ont rien demandé : pas de rappel de retard, et une séquence automatique ne les prend que si le canal « Recherche » est coché. Vérifier vos obligations sur la prospection et les données personnelles.
- **Affectation** : la première règle remplie (canal, pays) s'applique, à tour de rôle entre ses responsables. Sans règle, les responsables des leads sont prévenus.
- **Points** : positifs ou négatifs, réglables, avec le détail affiché sur chaque fiche. Ils ordonnent la liste et ne remplacent pas le score du prospect.
- **Qualification** : liste de contrôle réglable ; les étapes obligatoires bloquent la conversion.
- **Rappel** : une notification quand un lead reste sans réponse au-delà du délai choisi. Le worker doit tourner.
- **Résultats** : par canal, par commercial et par formulaire.
- **Relances** : séquences de 1 à 8 emails (texte fixe ou rédaction par l'IA), démarrées à la main ou automatiquement (nouveau lead, appel sans réponse).
  Chaque email est préparé à sa date, puis attend une approbation ; le délai suivant part de l'envoi réel. Un appel abouti, un rendez-vous, une réponse, une nouvelle demande,
  une désinscription, la conversion ou la mise à l'écart arrête la séquence et annule l'email non parti.
  Sans boîte de réception connectée, une réponse reçue doit être notée sur la fiche. Aucun suivi d'ouverture ni de clic.
- **Effacement** : supprimer un lead vide le contenu de ses emails et supprime ses réponses. Il ne reste que l'approbation (qui, quand, empreinte).

Le formulaire public ne s'intègre pas en iframe. Il accepte 10 envois par minute et par adresse, et 500 par jour.

## Emails et validation

Brouillon (IA ou manuel) → soumission → approbation → envoi SMTP → activité dans le CRM et date de prochaine relance.

1. Définir `SECRETS_KEY`, et `PUBLIC_URL` pour le lien de désinscription, dans `.env`.
2. Dans « Envoi d'emails » (administrateur) : compte SMTP, expéditeur, signature, limite d'envois, délai de relance. Envoyer l'email de test.
3. Configurer SPF, DKIM et DMARC chez votre hébergeur de domaine, sinon les messages risquent d'arriver en indésirables.

- **Rien ne part sans approbation.** Elle porte sur l'empreinte de l'expéditeur, du destinataire, de l'objet et du texte ; elle est recalculée juste avant l'envoi.
  Toute différence bloque l'envoi. Rôles qui approuvent : administrateur, directeur, responsable commercial, approbateur. Une seconde personne peut être exigée.
- **Pas de doublon.** Un refus passager est réessayé jusqu'à 5 fois. Si la connexion est coupée pendant la transmission, le message passe « à vérifier » et n'est jamais renvoyé seul.
- **Risque** calculé par des règles : prix ou engagement, chiffre ou lien sans source, contact non confirmé, premier email.
- **Désinscription** : par adresse, vérifiée à la soumission, à l'approbation et à l'envoi.
- **Réponses** : dans « Envoi d'emails », connecter la boîte qui les reçoit (IMAP, lecture seule, toutes les 5 minutes). Une réponse est reconnue par l'identifiant de notre email,
  sinon par l'adresse à laquelle nous avons écrit dans les 90 jours. Seuls les en-têtes des autres messages sont examinés, et rien n'en est conservé ; un avis de non-remise est lu pour retrouver l'email concerné.
  Une réponse arrête la relance, s'ajoute à la fiche et prévient le responsable. « STOP » vaut désinscription, un refus définitif de l'adresse arrête la relance, une réponse d'absence n'arrête rien.
  Les pièces jointes ne sont pas téléchargées : leur nom est affiché.
- Authentification par mot de passe uniquement, à l'envoi comme à la réception. OAuth, que Microsoft 365 exige, n'est pas pris en charge.

## Rapports

La page « Rapports » compare une période choisie à la précédente, avec des filtres par responsable, pays et secteur. Sans la permission `crm:read_all`, chacun ne voit que ses dossiers.

- **Contenu** : indicateurs, évolution, résultats par commercial, pays et secteur, motifs de perte, prévisions, objectifs du § 19, activité et coût de l'IA. La méthode de calcul est affichée en bas de page.
- **Chiffres** : ils viennent des enregistrements réels. « Non disponible » veut dire que la donnée n'existe pas, pas qu'elle vaut zéro. Les devises ne sont jamais additionnées.
- **Prévisions** : montant multiplié par la probabilité, par mois prévu et par devise, avec les hypothèses et un niveau de confiance. Les affaires sans date ou en retard sont à part.
- **Exports** : Excel (tout le rapport), CSV (un tableau), PDF par l'impression du navigateur. Chaque export est inscrit au journal d'audit.
- **Rapports programmés** : quotidiens ou hebdomadaires, à l'heure locale choisie, reçus dans les notifications avec les droits du moment. Le processus `worker` doit tourner. Après un arrêt, un seul rapport est produit.

Les prospects qualifiés avant la migration 012 reprennent leur date depuis le journal d'audit ; sans trace, ils sont signalés à part.

## Démarrer sur votre poste

Il faut seulement Docker (Docker Desktop sous Windows et macOS). Rien n'est à remplir : les secrets sont tirés au premier démarrage.

```bash
docker compose -f docker-compose.local.yml up --build -d
docker compose -f docker-compose.local.yml logs acces      # adresse et mot de passe
```

Application : http://localhost:8080, avec des données fictives. Elle n'est joignable que depuis ce poste. Autre port : définir la variable `ONEAI_PORT`.

| Besoin | Commande, après `docker compose -f docker-compose.local.yml` |
| --- | --- |
| Arrêter, en gardant les données | `down` |
| Mettre à jour après un `git pull` | `up --build -d` |
| Suivre le travail de fond | `logs -f worker` |
| Sauvegarder la base dans un fichier | `exec -T postgres pg_dump -U oneai_owner oneai > sauvegarde.sql` |
| **Tout effacer**, données et clés comprises | `down -v` |

Les clés d'IA et les mots de passe de messagerie sont chiffrés avec un secret gardé dans le volume `oneai-local_secrets` : sans lui, une sauvegarde
de la base se relit, mais ces clés sont à ressaisir. Changer le mot de passe du compte dans l'application ne change pas celui qu'affiche `acces`.

## Déployer sur un serveur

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
docker compose up -d postgres redis
npm run db:migrate && npm run db:seed
npm run dev:api           # API et worker ; http://localhost:3000/api/docs (OpenAPI)
npm run dev:web           # http://localhost:5173
```

Les tests créent puis suppriment une base. Utiliser un serveur PostgreSQL **séparé** : ils changent le mot de passe du rôle `oneai_app`.

```bash
docker run -d --rm --name oneai-test -e POSTGRES_PASSWORD=postgres -p 5433:5432 postgres:16
docker run -d --rm --name oneai-test-redis -p 6380:6379 redis:7
TEST_REDIS_URL=redis://localhost:6380 \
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
