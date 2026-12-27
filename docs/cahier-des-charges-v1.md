# ONE AI Sales Intelligence

## Cahier des charges fonctionnel et technique --- Version 1.0

**Projet :** Plateforme intelligente de recherche, prospection, veille
et suivi commercial\
**Périmètre :** Complet\
**Marchés :** Tunisie + Afrique\
**Autonomie :** Semi-autonome, avec validation humaine des actions
externes\
**Déploiement :** SaaS indépendant et intégration avec ONE ERP\
**Stack cible :** React / TypeScript, Node.js / TypeScript, PostgreSQL,
LangGraph, n8n

------------------------------------------------------------------------

# 1. Présentation générale

## 1.1 Contexte

Les entreprises doivent identifier de nouveaux marchés, rechercher des
prospects, détecter des appels d'offres, suivre leurs concurrents et
organiser leurs activités commerciales. Une part importante de ces
tâches reste manuelle, répétitive et dispersée entre plusieurs outils.

ONE AI Sales Intelligence vise à centraliser ces opérations dans une
plateforme assistée par plusieurs agents IA spécialisés. La plateforme
collecte et analyse des informations issues de sources autorisées,
propose des actions commerciales et accompagne les utilisateurs dans
leur exécution.

Le système fonctionne en mode semi-autonome : les recherches, analyses,
classifications et préparations peuvent être automatisées, tandis que
les communications externes et les décisions engageant l'entreprise
restent soumises à validation humaine.

## 1.2 Objectifs

1.  Détecter de nouveaux marchés et opportunités commerciales.
2.  Constituer une base de prospects qualifiés et documentés.
3.  Identifier les organisations et décideurs professionnels à partir de
    sources autorisées.
4.  Surveiller les appels d'offres et consultations.
5.  Effectuer une veille commerciale, économique, sectorielle et
    concurrentielle.
6.  Qualifier et scorer les prospects.
7.  Gérer le cycle commercial complet dans un CRM.
8.  Préparer les emails, relances et argumentaires.
9.  Améliorer le suivi des opportunités et la prévision commerciale.
10. Produire des rapports opérationnels et décisionnels.
11. Être commercialisable comme SaaS indépendant.
12. S'intégrer avec ONE ERP par API sécurisée.

## 1.3 Périmètre géographique

Le système doit permettre d'ajouter des pays sans modification majeure
de l'architecture.

-   Tunisie : administrations, établissements publics, PME et grandes
    entreprises.
-   Afrique du Nord : Algérie, Maroc, Libye, Égypte.
-   Afrique centrale : RDC, Cameroun, Gabon, Congo.
-   Afrique de l'Est : Kenya, Rwanda, Ouganda, Tanzanie.
-   Afrique de l'Ouest : Sénégal, Côte d'Ivoire, Bénin et autres pays.
-   Extension internationale ultérieure.

Les pays et secteurs réellement couverts dépendront des sources de
données disponibles, de leurs conditions d'accès et de la réglementation
applicable.

## 1.4 Langues

-   Français.
-   Arabe, y compris la prise en charge des contenus en écriture
    droite-à-gauche.
-   Anglais.

Les langues doivent être configurables par organisation et par
utilisateur.

# 2. Utilisateurs et rôles

  -----------------------------------------------------------------------
  Rôle                                Responsabilités
  ----------------------------------- -----------------------------------
  Super Admin SaaS                    Administration globale de la
                                      plateforme

  Tenant Admin                        Configuration de l'organisation,
                                      utilisateurs et intégrations

  Sales Director                      Pilotage commercial et objectifs

  Sales Manager                       Gestion d'équipe, prospects et
                                      opportunités

  Sales Representative                Gestion de ses prospects, contacts
                                      et activités

  Intelligence Analyst                Recherche, veille et analyse

  Approver                            Validation des actions proposées
                                      par l'IA

  Viewer                              Consultation en lecture seule
  -----------------------------------------------------------------------

Le contrôle d'accès doit être basé sur des rôles et des permissions
granulaires (RBAC). Des règles complémentaires peuvent restreindre
l'accès par équipe, portefeuille, pays ou ressource.

# 3. Architecture fonctionnelle

## 3.1 Modules

1.  Gestion des organisations et utilisateurs.
2.  Gestion des marchés, pays et secteurs.
3.  Recherche intelligente de prospects.
4.  Enrichissement et déduplication.
5.  Qualification et scoring.
6.  Veille commerciale et sectorielle.
7.  Surveillance et analyse des appels d'offres.
8.  CRM et pipeline commercial.
9.  Gestion des activités, tâches et relances.
10. Communication et campagnes.
11. Veille concurrentielle.
12. Reporting et prévisions.
13. Centre de validation humaine.
14. Gestion des sources et connecteurs.
15. Administration des agents IA et workflows.
16. Intégration ONE ERP.

## 3.2 Architecture fonctionnelle cible

``` mermaid
flowchart TB
    U[Utilisateurs] --> UI[Application React]
    UI --> API[API Node.js]
    API --> AUTH[Authentification et RBAC]
    API --> CORE[Services métier]
    CORE --> CRM[CRM]
    CORE --> PROS[Prospection]
    CORE --> WATCH[Veille]
    CORE --> TENDER[Appels d'offres]
    CORE --> APPROVAL[Validation]
    CORE --> REPORT[Reporting]
    CORE --> AI[Orchestrateur IA]
    AI --> AGENTS[Agents spécialisés]
    AI --> LLM[Fournisseurs de modèles]
    AI --> TOOLS[Recherche, documents, connecteurs]
    CORE --> DB[(PostgreSQL)]
    CORE --> REDIS[(Redis)]
    CORE --> STORAGE[(Stockage objet)]
    CORE --> QUEUE[File de tâches]
    QUEUE --> WORKERS[Workers]
    WORKERS --> N8N[n8n]
    API <--> ERP[ONE ERP]
```

# 4. Spécifications fonctionnelles détaillées

## 4.1 Gestion des marchés et secteurs

Le système permet de définir les marchés commerciaux ciblés.

Fonctionnalités : - Gestion des pays, régions et zones commerciales. -
Gestion des secteurs et sous-secteurs. - Gestion des catégories
d'organisations. - Gestion des segments et profils de clients idéaux
(ICP). - Définition des mots-clés, langues et critères de recherche. -
Définition des marchés prioritaires. - Gestion des objectifs par pays,
secteur et équipe. - Consultation du potentiel estimé et des
opportunités détectées.

Chaque marché possède une fiche comprenant sa description, ses
priorités, les sources associées, les prospects et les opportunités.

## 4.2 Recherche intelligente de prospects

L'agent de recherche identifie des entreprises, institutions et
organisations à partir de sources publiques ou de sources dont l'accès
est autorisé.

Sources possibles : - Sites institutionnels et portails officiels. -
Annuaires professionnels accessibles. - Chambres de commerce et
associations professionnelles. - Sites web d'entreprises. - Registres
accessibles légalement. - Portails de marchés publics. - Publications
économiques. - Réseaux professionnels via API autorisées. - Programmes
d'investissement et de financement.

Critères de recherche : - Pays et région. - Secteur et sous-secteur. -
Type d'organisation. - Taille, lorsque l'information est disponible. -
Mots-clés et besoins. - Projets de transformation numérique. -
Technologies ou solutions recherchées. - Langue des résultats.

Fonctionnalités : 1. Recherche multi-sources. 2. Extraction des
organisations. 3. Identification de contacts professionnels publiquement
référencés. 4. Enrichissement des fiches. 5. Détection de besoins
potentiels. 6. Déduplication. 7. Attribution d'un score. 8. Conservation
des sources et dates de vérification. 9. Proposition de création dans le
CRM. 10. Export contrôlé des résultats.

Exemple de mission : « Identifier 100 établissements publics en RDC
susceptibles d'avoir un besoin d'ERP de gestion financière, RH et
comptabilité. Présenter les organisations, les projets connus, les
contacts professionnels publiés et les sources. »

Aucune coordonnée ne doit être inventée. Une donnée inconnue doit rester
vide ou être explicitement marquée comme non disponible.

## 4.3 Enrichissement et déduplication

Le système doit : - Normaliser les noms d'organisations. - Normaliser
les pays, domaines web, téléphones et emails. - Détecter les doublons
exacts et probables. - Comparer les domaines, noms, adresses et
identifiants publics. - Proposer la fusion lorsque le rapprochement est
incertain. - Conserver l'historique et la provenance des données. -
Permettre une correction manuelle.

Les règles de fusion doivent être configurables. Une fusion irréversible
ne doit pas être exécutée automatiquement sans politique explicite.

## 4.4 Qualification et scoring

Chaque prospect reçoit un score configurable et explicable.

Pondération initiale proposée :

  Critère                              Pondération
  ---------------------------------- -------------
  Adéquation avec le profil client            25 %
  Besoin identifié                            20 %
  Capacité financière estimée                 15 %
  Accessibilité du décideur                   15 %
  Projet ou calendrier identifié              15 %
  Importance stratégique                      10 %
  **Total**                              **100 %**

Classification initiale : - A --- Prioritaire : 80 à 100. - B --- À
développer : 60 à 79. - C --- À surveiller : 40 à 59. - D --- Faible
adéquation : moins de 40.

Le score doit afficher les critères, les éléments justificatifs, les
données manquantes et le niveau de confiance. Les estimations
financières ne doivent pas être présentées comme des données confirmées.

## 4.5 Veille commerciale et sectorielle

Le système surveille des sources configurées et autorisées.

Types de veille : - Institutionnelle : nouveaux projets, programmes et
décisions publiques. - Économique : investissements, créations et
développements d'entreprises. - Technologique : modernisation et
transformation numérique. - Réglementaire : évolutions législatives et
obligations. - Financière : financements, subventions et programmes
d'appui. - Sectorielle : tendances et besoins par secteur. -
Concurrentielle : produits, offres et positionnement public.

Chaque événement contient : - Titre et résumé. - Source et URL. - Date
de publication, si disponible. - Date de détection. - Pays et secteur. -
Catégorie. - Score de pertinence. - Niveau de confiance. - Opportunité
potentielle. - Statut de traitement.

## 4.6 Surveillance des appels d'offres

Fonctionnalités : - Gestion des portails et sources. - Surveillance
programmée. - Détection des nouvelles consultations. - Extraction des
avis et documents PDF. - OCR si nécessaire. - Extraction des lots et
exigences. - Extraction des dates limites. - Identification des critères
administratifs et techniques. - Identification des références et
qualifications requises. - Détection des garanties et obligations. -
Analyse de compatibilité avec les offres de l'organisation. - Génération
d'une fiche de synthèse. - Alertes et suivi des décisions.

Scoring initial proposé :

  Critère                               Pondération
  ----------------------------------- -------------
  Correspondance fonctionnelle                 30 %
  Compatibilité technique                      20 %
  Références et expérience                     15 %
  Compatibilité géographique                   10 %
  Conditions financières                       10 %
  Délais et capacité de réalisation            10 %
  Éligibilité administrative                    5 %
  **Total**                               **100 %**

Le système doit signaler les exigences non vérifiées et les pièces
manquantes. Le score ne constitue pas une confirmation d'éligibilité. La
décision de soumission reste humaine.

## 4.7 CRM et pipeline commercial

Étapes configurables proposées : 1. Prospect détecté. 2. À qualifier. 3.
Qualifié. 4. Premier contact à effectuer. 5. Contact établi. 6. Besoin
identifié. 7. Rendez-vous programmé. 8. Proposition commerciale. 9.
Négociation. 10. Gagné. 11. Perdu. 12. En veille.

Fonctionnalités : - Fiches entreprises et contacts. - Affectation des
responsables. - Historique des interactions. - Gestion des opportunités
et montants. - Probabilité de conversion. - Gestion des produits et
services proposés. - Tâches et échéances. - Motifs de perte. - Pièces
jointes et documents. - Filtrage par pays, secteur, équipe et
responsable. - Import/export contrôlé. - Historique des changements.

## 4.8 Suivi intelligent et relances

L'agent détecte les situations nécessitant une intervention : - Prospect
sans activité depuis une durée définie. - Proposition sans réponse. -
Rendez-vous à confirmer. - Opportunité sans prochaine action. - Échéance
d'appel d'offres proche. - Client existant présentant un potentiel de
développement.

Pour chaque cas, l'agent : 1. Analyse l'historique autorisé. 2.
Identifie le contexte. 3. Propose une prochaine action. 4. Prépare un
message si nécessaire. 5. Soumet l'action à validation. 6. Exécute
uniquement après autorisation. 7. Enregistre le résultat. 8. Programme
le suivi suivant.

Les délais de relance sont configurables par organisation, secteur et
étape commerciale.

## 4.9 Communication commerciale

Génération assistée de : - Emails de prospection. - Emails de relance. -
Messages professionnels. - Scripts téléphoniques. - Argumentaires par
secteur. - Présentations commerciales. - Propositions commerciales. -
Comptes rendus de réunion.

Les modèles sont paramétrables par organisation, pays, langue, secteur
et produit. Les messages doivent pouvoir être modifiés avant envoi.

## 4.10 Veille concurrentielle

Fiche concurrent : - Nom et pays. - Secteurs d'activité. - Produits et
solutions connus. - Positionnement public. - Références publiées. -
Partenariats connus. - Actualités. - Sources et dates. - Comparaison
avec les offres de l'organisation.

Les analyses doivent distinguer les faits sourcés des hypothèses.

## 4.11 Reporting et prévisions

Indicateurs : - Prospects détectés et qualifiés. - Nouveaux contacts. -
Opportunités ouvertes. - Valeur du pipeline. - Taux de conversion. -
Contrats gagnés et perdus. - Performance par commercial. - Performance
par pays et secteur. - Opportunités issues de la veille. - Délais moyens
de conversion. - Activité des agents et coûts IA.

Rapports quotidiens et hebdomadaires configurables. Les prévisions
doivent afficher leurs hypothèses et leur niveau de confiance.

# 5. Autonomie et validation humaine

## 5.1 Principe

L'IA recherche, analyse, classe et prépare. L'utilisateur décide et
autorise les actions externes ou engageantes.

  Action                               Mode
  ------------------------------------ --------------------------------
  Recherche web autorisée              Automatique
  Extraction et classement             Automatique
  Qualification et scoring             Automatique
  Détection d'opportunités             Automatique
  Préparation d'emails                 Automatique
  Création CRM                         Automatique si règle approuvée
  Envoi d'emails                       Validation humaine obligatoire
  Publication ou message externe       Validation humaine obligatoire
  Engagement contractuel               Validation humaine obligatoire
  Décision de soumission à un marché   Validation humaine obligatoire

## 5.2 Workflow de validation

``` mermaid
flowchart TD
    A[Demande ou événement] --> B[Orchestrateur IA]
    B --> C[Agent spécialisé]
    C --> D[Résultat et sources]
    D --> E[Proposition d'action]
    E --> F{Validation humaine}
    F -->|Acceptée| G[Exécution autorisée]
    F -->|Refusée| H[Annulation]
    F -->|Modification| I[Révision]
    I --> E
    G --> J[Audit et historique]
    H --> J
```

## 5.3 Centre de validation

L'écran de validation affiche : - Actions en attente. - Description de
l'action. - Contenu proposé. - Destinataire et canal. - Sources et
justification. - Niveau de risque. - Utilisateur demandeur. - Boutons
Approuver, Refuser et Modifier. - Historique des décisions.

Une approbation doit être liée à une action précise, à son contenu et à
son destinataire. Toute modification significative après approbation
invalide celle-ci et impose une nouvelle validation.

# 6. Architecture technique

## 6.1 Stack recommandée

  Couche                  Technologie
  ----------------------- -----------------------------------
  Frontend                React, TypeScript
  UI                      Tailwind CSS, shadcn/ui
  État et données         TanStack Query, Zustand
  Backend                 Node.js, TypeScript
  Framework API           NestJS
  API                     REST, OpenAPI
  Temps réel              SSE et/ou WebSocket
  Base relationnelle      PostgreSQL
  Recherche vectorielle   pgvector
  Cache                   Redis
  Queue                   BullMQ
  Stockage fichiers       S3 compatible
  Orchestration IA        LangGraph
  Automatisation          n8n
  Modèles IA              OpenAI API et modèles locaux Qwen
  OCR                     Service OCR configurable
  Conteneurs              Docker / Docker Compose
  Reverse proxy           Traefik
  Monitoring              Prometheus / Grafana

## 6.2 Architecture de déploiement

Commencer par un monolithe modulaire et des workers asynchrones. Séparer
les services lorsque la charge ou les contraintes d'exploitation le
justifient.

``` mermaid
flowchart TB
    UI[React Web] --> API[API Gateway NestJS]
    API --> AUTH[Auth / RBAC]
    API --> CORE[Services métier]
    CORE --> CRM[CRM]
    CORE --> SEARCH[Recherche]
    CORE --> TENDER[Appels d'offres]
    CORE --> WATCH[Veille]
    CORE --> APPROVAL[Validation]
    CORE --> AI[Orchestrateur IA]
    AI --> AGENTS[Agents spécialisés]
    AI --> LLM[LLM Providers]
    AI --> TOOLS[Outils autorisés]
    CORE --> PG[(PostgreSQL)]
    CORE --> REDIS[(Redis)]
    CORE --> S3[(Object Storage)]
    CORE --> QUEUE[BullMQ]
    QUEUE --> WORKERS[Workers]
    WORKERS --> N8N[n8n]
    API <--> ERP[ONE ERP Connector]
```

## 6.3 Structure du backend

``` text
src/
├── main.ts
├── modules/
│   ├── auth/
│   ├── tenants/
│   ├── users/
│   ├── organizations/
│   ├── markets/
│   ├── companies/
│   ├── contacts/
│   ├── prospects/
│   ├── scoring/
│   ├── crm/
│   ├── opportunities/
│   ├── tenders/
│   ├── monitoring/
│   ├── competitors/
│   ├── campaigns/
│   ├── communications/
│   ├── tasks/
│   ├── approvals/
│   ├── reports/
│   ├── integrations/
│   └── notifications/
├── ai/
│   ├── orchestrator/
│   ├── agents/
│   ├── tools/
│   ├── prompts/
│   ├── memory/
│   ├── evaluations/
│   └── guardrails/
├── workflows/
├── common/
├── database/
└── config/
```

# 7. Architecture des agents IA

## 7.1 Agents spécialisés

  -----------------------------------------------------------------------
  Agent             Responsabilité    Entrées           Sorties
  ----------------- ----------------- ----------------- -----------------
  Orchestrateur     Planifier et      Objectif          Plan et tâches
                    distribuer les                      
                    missions                            

  Research Agent    Rechercher des    Pays, secteur,    Résultats sourcés
                    organisations     mots-clés         

  Enrichment Agent  Compléter les     Organisation      Données enrichies
                    fiches                              

  Tender Agent      Analyser les      Avis et documents Synthèse et
                    marchés                             exigences

  Market Watch      Détecter les      Sources et règles Événements
  Agent             actualités                          

  Competitor Agent  Analyser les      Concurrent et     Comparatif
                    concurrents       sources           

  Scoring Agent     Évaluer les       Données CRM       Score explicable
                    prospects                           

  CRM Agent         Recommander les   Historique CRM    Actions proposées
                    actions                             

  Communication     Préparer les      Prospect et       Brouillons
  Agent             messages          contexte          

  Reporting Agent   Produire les      Données métier    Synthèses
                    rapports                            
  -----------------------------------------------------------------------

## 7.2 Contrat d'exécution commun

``` typescript
interface AgentInput {
  tenantId: string;
  userId: string;
  taskId: string;
  objective: string;
  context: Record<string, unknown>;
  constraints: {
    country?: string[];
    language?: string;
    maxResults?: number;
    requireSources: boolean;
  };
}

interface AgentResult {
  taskId: string;
  status: "success" | "partial" | "failed";
  summary: string;
  data: Record<string, unknown>;
  sources: {
    url: string;
    title: string;
    accessedAt: string;
  }[];
  confidence: number;
  warnings: string[];
  proposedActions: {
    action: string;
    requiresApproval: boolean;
  }[];
}
```

Les sorties des agents doivent être validées par schéma. Les agents ne
doivent pas avoir d'accès direct et libre à la base de données. Les
outils métier doivent être exposés par des fonctions contrôlées.

## 7.3 Mémoire IA

Trois niveaux : 1. Mémoire de mission : contexte temporaire d'une tâche.
2. Mémoire commerciale : historique autorisé des prospects et
interactions. 3. Mémoire organisationnelle : secteurs, offres,
argumentaires et politiques commerciales.

La mémoire doit être isolée par tenant, soumise à des règles de
conservation et contrôlable par les administrateurs autorisés.

## 7.4 Fournisseurs de modèles

Prévoir une couche d'abstraction pour : - Modèle performant pour
analyses complexes. - Modèle économique pour classification et
extraction. - Modèle local pour traitements internes lorsque
pertinent. - Modèle multilingue pour français, arabe et anglais.

Les prompts doivent être versionnés, évalués et configurables. Les
coûts, latences, erreurs et tokens doivent être suivis par tenant et par
mission.

# 8. Modèle de données PostgreSQL

## 8.1 Principes

-   Multi-tenant natif.
-   UUID comme identifiants.
-   `tenant_id` sur toutes les tables métier appartenant à une
    organisation.
-   Contraintes d'unicité tenant-scoped.
-   Clés étrangères et intégrité référentielle.
-   Row Level Security (RLS).
-   Historisation et audit.
-   Index adaptés aux filtres.
-   Recherche textuelle et vectorielle.
-   Archivage logique et règles de conservation.

## 8.2 Tables principales

  Table                 Description
  --------------------- -------------------------------
  tenants               Organisations clientes
  users                 Utilisateurs
  roles                 Rôles
  permissions           Permissions
  user_roles            Affectations de rôles
  countries             Pays
  sectors               Secteurs
  markets               Marchés ciblés
  companies             Entreprises et institutions
  contacts              Contacts professionnels
  prospects             Prospects
  prospect_scores       Historique des scores
  data_sources          Sources d'information
  source_records        Informations collectées
  monitoring_rules      Règles de veille
  monitoring_events     Événements détectés
  tenders               Appels d'offres
  tender_documents      Documents des appels d'offres
  tender_requirements   Exigences extraites
  competitors           Concurrents
  opportunities         Opportunités
  pipeline_stages       Étapes commerciales
  activities            Activités CRM
  tasks                 Tâches
  campaigns             Campagnes
  messages              Messages et brouillons
  approvals             Validations
  ai_agents             Configuration des agents
  ai_tasks              Missions IA
  ai_runs               Exécutions
  ai_memories           Mémoires autorisées
  integrations          Connecteurs
  notifications         Notifications
  audit_logs            Journal d'audit

## 8.3 Relations principales

``` mermaid
erDiagram
    TENANTS ||--o{ USERS : contains
    TENANTS ||--o{ COMPANIES : owns
    COMPANIES ||--o{ CONTACTS : has
    COMPANIES ||--o{ PROSPECTS : generates
    PROSPECTS ||--o{ PROSPECT_SCORES : evaluated
    PROSPECTS ||--o{ OPPORTUNITIES : creates
    OPPORTUNITIES ||--o{ ACTIVITIES : tracks
    OPPORTUNITIES ||--o{ TASKS : schedules
    TENANTS ||--o{ TENDERS : monitors
    TENDERS ||--o{ TENDER_DOCUMENTS : contains
    TENDERS ||--o{ TENDER_REQUIREMENTS : defines
    TENANTS ||--o{ MONITORING_EVENTS : detects
    TENANTS ||--o{ AI_TASKS : launches
    AI_TASKS ||--o{ AI_RUNS : executes
    AI_TASKS ||--o{ APPROVALS : requests
    USERS ||--o{ APPROVALS : validates
    TENANTS ||--o{ AUDIT_LOGS : records
```

## 8.4 SQL initial indicatif

``` sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE tenants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(200) NOT NULL,
    slug VARCHAR(100) UNIQUE NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'active',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE companies (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id),
    name VARCHAR(255) NOT NULL,
    country_code CHAR(2),
    sector_id UUID,
    website TEXT,
    company_type VARCHAR(50),
    description TEXT,
    source_status VARCHAR(30),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, id)
);

CREATE INDEX idx_companies_tenant
    ON companies(tenant_id);

CREATE TABLE prospects (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id),
    company_id UUID,
    status VARCHAR(40) NOT NULL DEFAULT 'detected',
    score NUMERIC(5,2),
    assigned_to UUID,
    next_action_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (tenant_id, company_id)
        REFERENCES companies(tenant_id, id)
);

CREATE INDEX idx_prospects_tenant_status
    ON prospects(tenant_id, status);

CREATE TABLE ai_tasks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id),
    created_by UUID,
    agent_type VARCHAR(80) NOT NULL,
    objective TEXT NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'pending',
    input JSONB NOT NULL DEFAULT '{}',
    result JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
);

CREATE INDEX idx_ai_tasks_tenant_status
    ON ai_tasks(tenant_id, status);

CREATE TABLE approvals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id),
    ai_task_id UUID REFERENCES ai_tasks(id),
    action_type VARCHAR(80) NOT NULL,
    proposed_action JSONB NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'pending',
    validated_by UUID,
    validated_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

Ce SQL est un point de départ illustratif, pas un schéma de production
complet. La version finale devra intégrer toutes les contraintes
tenant-scoped, les politiques RLS, les index, les relations, les règles
d'unicité et les migrations.

## 8.5 Provenance et qualité des données

Chaque donnée collectée doit conserver : - Source originale et URL. -
Date de publication si connue. - Date de collecte. - Date de dernière
vérification. - Méthode d'extraction. - Niveau de confiance. - Statut :
confirmé, estimé, non vérifié ou inconnu. - Règle de conservation
applicable.

# 9. Interfaces React

## 9.1 Menu principal

-   Dashboard.
-   AI Assistant.
-   Recherche.
-   Prospects.
-   CRM.
-   Appels d'offres.
-   Market Intelligence.
-   Concurrents.
-   Campagnes.
-   Tâches.
-   Centre de validation.
-   Rapports.
-   Sources.
-   Paramètres.

## 9.2 Dashboard

Indicateurs et widgets : - Prospects détectés et qualifiés. - Pipeline
et valeur prévisionnelle. - Activité des agents IA. - Opportunités
prioritaires. - Appels d'offres récents. - Alertes et tâches en
retard. - Rendez-vous à venir. - Prévisions par pays et secteur.

## 9.3 AI Assistant

L'utilisateur formule des demandes en langage naturel : - « Recherche 50
entreprises industrielles en Tunisie. » - « Identifie les appels
d'offres ERP en Afrique. » - « Analyse ce cahier des charges. » - «
Quels sont mes 10 prospects prioritaires ? » - « Prépare les relances de
cette semaine. » - « Fais un rapport sur le marché ERP en RDC. »

L'interface affiche : - Mission et statut. - Étapes d'exécution. -
Agents sollicités. - Sources consultées. - Résultats et
avertissements. - Actions proposées. - Validation éventuelle.

## 9.4 Fiche prospect

Onglets : 1. Informations générales. 2. Contacts. 3. Besoins identifiés.
4. Score et explication. 5. Sources. 6. Historique des interactions. 7.
Opportunités. 8. Recommandations IA. 9. Prochaines actions.

## 9.5 Pipeline Kanban

Fonctionnalités : - Déplacement entre étapes. - Montant et
probabilité. - Responsable. - Prochaine action. - Date de relance. -
Historique. - Filtres par pays, secteur, équipe et commercial.

## 9.6 Centre de validation

Liste des actions en attente, détail de la proposition, sources,
destinataire, niveau de risque, justification et boutons Approuver,
Refuser, Modifier.

## 9.7 Veille et appels d'offres

Filtres : - Pays. - Organisme acheteur. - Secteur. - Type de marché. -
Date limite. - Budget estimé. - Score de pertinence. - Statut
d'analyse. - Décision commerciale.

## 9.8 Exigences UX

-   Interface responsive.
-   Navigation accessible.
-   Français, arabe et anglais.
-   Support RTL.
-   Filtres et recherches persistants.
-   Pagination serveur.
-   États de chargement, erreur et absence de résultat.
-   Notifications en temps réel.
-   Accessibilité clavier.
-   Confirmations pour les actions sensibles.

# 10. API REST Node.js

## 10.1 Conventions

-   Préfixe : `/api/v1`.
-   Authentification sécurisée.
-   Autorisation RBAC.
-   Contexte tenant établi côté serveur.
-   Pagination et filtres normalisés.
-   Validation des entrées.
-   Erreurs normalisées.
-   OpenAPI / Swagger.
-   Idempotency keys pour les actions sensibles.
-   Rate limiting.
-   Journalisation et corrélation des requêtes.

## 10.2 Endpoints

  Domaine            Méthode    Endpoint
  ------------------ ---------- ---------------------------
  Auth               POST       `/auth/login`
  Auth               POST       `/auth/refresh`
  Utilisateurs       GET        `/users`
  Marchés            GET/POST   `/markets`
  Entreprises        GET/POST   `/companies`
  Prospects          GET/POST   `/prospects`
  Prospects          PATCH      `/prospects/:id`
  Contacts           GET/POST   `/contacts`
  Scoring            POST       `/prospects/:id/score`
  Recherche IA       POST       `/ai/research`
  Assistant IA       POST       `/ai/chat`
  Agents             GET        `/ai/agents`
  Missions IA        GET        `/ai/tasks`
  Mission IA         GET        `/ai/tasks/:id`
  Appels d'offres    GET/POST   `/tenders`
  Analyse document   POST       `/tenders/:id/analyze`
  Règles de veille   GET/POST   `/monitoring/rules`
  Événements         GET        `/monitoring/events`
  Opportunités       GET/POST   `/opportunities`
  Activités          GET/POST   `/activities`
  Tâches             GET/POST   `/tasks`
  Approbations       GET        `/approvals`
  Décision           POST       `/approvals/:id/decision`
  Campagnes          GET/POST   `/campaigns`
  Rapports           GET        `/reports`
  Intégrations       GET/POST   `/integrations`
  Notifications      GET        `/notifications`

## 10.3 Exemple de demande de recherche

``` http
POST /api/v1/ai/research
Authorization: Bearer <TOKEN>
Content-Type: application/json
```

``` json
{
  "objective": "Identifier des établissements publics",
  "countries": ["TN", "CD"],
  "sectors": ["public", "education", "health"],
  "keywords": ["ERP", "digitalisation", "gestion RH"],
  "maxResults": 100,
  "language": "fr",
  "requireSources": true,
  "createProspects": true
}
```

Réponse initiale :

``` json
{
  "taskId": "uuid",
  "status": "queued",
  "message": "Mission enregistrée",
  "approvalRequired": false
}
```

La recherche s'exécute en arrière-plan. Le client consulte ensuite la
mission par son identifiant ou reçoit les mises à jour par SSE.

## 10.4 Gestion des erreurs

  Code   Signification
  ------ ------------------------------
  400    Requête invalide
  401    Non authentifié
  403    Permission insuffisante
  404    Ressource inexistante
  409    Conflit ou doublon
  422    Validation métier impossible
  429    Limite de requêtes
  500    Erreur interne
  503    Service indisponible

# 11. Workflows opérationnels

## 11.1 Prospection automatique

``` mermaid
flowchart TD
    A[Définition du marché] --> B[Planification]
    B --> C[Recherche multi-sources]
    C --> D[Extraction]
    D --> E[Déduplication]
    E --> F[Enrichissement]
    F --> G[Qualification]
    G --> H[Scoring]
    H --> I{Règles de qualification}
    I -->|Prioritaire| J[Proposition CRM]
    I -->|Moyen| K[Liste de surveillance]
    I -->|Faible| L[Archivage ou attente]
    J --> M{Validation selon politique}
    M -->|Acceptée| N[Création prospect]
    M -->|Refusée| O[Rejet]
    N --> P[Proposition de contact]
    P --> Q[Validation humaine]
    Q --> R[Envoi autorisé]
```

## 11.2 Veille commerciale

1.  Définition des pays, secteurs et mots-clés.
2.  Planification des recherches.
3.  Interrogation des sources autorisées.
4.  Extraction et normalisation.
5.  Déduplication.
6.  Analyse de pertinence.
7.  Classement des événements.
8.  Identification des opportunités.
9.  Notifications.
10. Proposition de création CRM.

## 11.3 Traitement d'un appel d'offres

``` mermaid
flowchart TD
    A[Détection d'un avis] --> B[Accès autorisé au document]
    B --> C[OCR et extraction]
    C --> D[Analyse IA]
    D --> E[Extraction des exigences]
    E --> F[Scoring de compatibilité]
    F --> G[Détection des risques]
    G --> H[Fiche de synthèse]
    H --> I[Notification]
    I --> J[Étude humaine]
    J --> K{Décision}
    K -->|Participer| L[Préparation du dossier]
    K -->|Ne pas participer| M[Classement]
    K -->|À approfondir| N[Demande d'informations]
```

## 11.4 Relance commerciale

1.  Détection d'une échéance ou absence d'activité.
2.  Lecture de l'historique CRM.
3.  Analyse du contexte.
4.  Proposition du type de relance.
5.  Génération du message.
6.  Validation humaine.
7.  Envoi autorisé.
8.  Enregistrement dans le CRM.
9.  Programmation du prochain suivi.

## 11.5 Rapport quotidien

Le rapport peut inclure : - Nouvelles opportunités. - Appels d'offres
détectés. - Nouveaux prospects. - Prospects prioritaires. - Relances en
attente. - Rendez-vous du jour. - Tâches en retard. - Actions
recommandées.

# 12. Intégration ONE ERP et connecteurs externes

## 12.1 Mode SaaS indépendant

Chaque entreprise dispose de : - Son espace isolé. - Ses utilisateurs et
rôles. - Son CRM. - Ses sources et paramètres. - Ses agents et règles. -
Ses historiques et rapports.

L'utilisation de ONE ERP ne doit pas être une condition d'accès.

## 12.2 Mode intégré ONE ERP

Une passerelle d'intégration sécurisée échange les données avec les
modules autorisés.

``` mermaid
flowchart LR
    AI[ONE AI SaaS] <-->|API sécurisée| GW[Integration Gateway]
    GW <--> CRM[ONE ERP CRM]
    GW <--> RH[ONE ERP RH]
    GW <--> GC[ONE ERP Gestion commerciale]
    GW <--> GED[ONE ERP GED]
    GW <--> REP[ONE ERP Reporting]
```

Données synchronisables selon règles : - Clients. - Contacts. -
Prospects. - Opportunités. - Activités. - Utilisateurs et équipes. -
Références de documents. - Rapports.

Les identifiants et structures des deux systèmes doivent être mappés
explicitement. Les synchronisations doivent être idempotentes,
journalisées et rejouables après erreur.

## 12.3 Connecteurs externes

-   Gmail, Outlook et SMTP.
-   Google Calendar et Microsoft 365.
-   WhatsApp Business API.
-   APIs de recherche et sources web autorisées.
-   Portails publics par pays.
-   PDF, DOCX et XLSX.
-   Webhooks.
-   Export Excel, CSV et PDF.

Les connecteurs doivent être activables par tenant et disposer de
quotas, permissions, journaux et gestion d'erreurs.

# 13. Sécurité, conformité et gouvernance

## 13.1 Sécurité

-   HTTPS obligatoire.
-   Hashage moderne des mots de passe.
-   MFA configurable.
-   Sessions et renouvellement de tokens sécurisés.
-   Chiffrement des secrets.
-   Chiffrement des données sensibles au repos.
-   Row Level Security PostgreSQL.
-   Contrôle d'accès par ressource.
-   Journal d'audit.
-   Sauvegardes testées.
-   Protection contre SQL injection, XSS et CSRF.
-   Rate limiting.
-   Gestion centralisée des secrets.
-   Tests de sécurité et dépendances.

## 13.2 Gouvernance des données

Respect des réglementations applicables, notamment les règles
tunisiennes relatives aux données personnelles et les exigences des pays
de déploiement.

Exigences : - Finalité documentée. - Minimisation des données. - Sources
et provenance conservées. - Durées de conservation définies. -
Mécanismes de correction et suppression. - Gestion des demandes des
personnes concernées. - Contrôle des transferts transfrontaliers. -
Respect des conditions d'utilisation des sources et API.

La collecte ne doit pas contourner les protections techniques ou les
restrictions d'accès.

## 13.3 Protection des agents IA

-   Considérer les pages web et documents comme des données non fiables.
-   Se protéger contre les prompt injections.
-   Séparer instructions et contenus collectés.
-   Utiliser une liste blanche d'outils.
-   Valider les arguments des outils.
-   Limiter les actions et permissions par agent.
-   Analyser les fichiers entrants.
-   Limiter les coûts et quotas.
-   Vérifier les sorties structurées.
-   Interdire l'accès direct libre des modèles à la base.
-   Journaliser les appels d'outils.
-   Exiger une validation avant les actions externes.

# 14. Exigences non fonctionnelles

  Exigence                  Cible initiale
  ------------------------- ----------------------------
  Disponibilité             99,5 % mensuelle
  API standard              P95 inférieur à 500 ms
  Écrans standards          P95 inférieur à 2 secondes
  Utilisateurs simultanés   100 pour la première cible
  Architecture              Multi-tenant
  Langues                   FR / AR / EN
  Responsive                Desktop, tablette, mobile
  Sauvegarde                Quotidienne minimum
  RPO initial               24 heures maximum
  RTO initial               8 heures maximum
  Monitoring                Centralisé
  Scalabilité               Workers horizontaux
  API                       Versionnée

Les objectifs de performance doivent être vérifiés par des tests de
charge. Les temps des traitements IA et des sources externes sont
mesurés séparément des temps API.

# 15. Infrastructure et déploiement

## 15.1 Conteneurs recommandés

  Conteneur          Service
  ------------------ --------------------
  oneai-web          React
  oneai-api          Node.js
  oneai-ai           Orchestrateur IA
  oneai-worker       Tâches asynchrones
  oneai-postgres     PostgreSQL
  oneai-redis        Redis
  oneai-n8n          Automatisation
  oneai-proxy        Traefik
  oneai-monitoring   Supervision

Les fichiers seront stockés dans un stockage objet compatible S3 et non
directement dans les tables PostgreSQL.

## 15.2 Environnements

-   Développement.
-   Test / recette.
-   Préproduction.
-   Production.

Les déploiements doivent utiliser : - Migrations versionnées. - Pipeline
CI/CD. - Tests automatiques. - Gestion des secrets par environnement. -
Sauvegardes avant opérations risquées. - Procédure de rollback. -
Supervision et alertes.

# 16. Plan de réalisation

Durée prévisionnelle : 24 semaines.

  -----------------------------------------------------------------------
  Phase                   Période                 Livrables
  ----------------------- ----------------------- -----------------------
  1\. Cadrage et          S1--S3                  Architecture, modèle de
  architecture                                    données, maquettes,
                                                  multi-tenant

  2\. Socle CRM et        S4--S7                  Entreprises, prospects,
  recherche                                       recherche, scoring

  3\. Agents IA et veille S8--S11                 Orchestrateur, agents,
                                                  veille, appels d'offres

  4\. CRM intelligent     S12--S15                Pipeline, relances,
                                                  messages, validations

  5\. Intégrations et     S16--S19                ONE ERP, email,
  reporting                                       calendrier, rapports

  6\. Tests et production S20--S24                Sécurité, charge,
                                                  recette, déploiement,
                                                  formation
  -----------------------------------------------------------------------

La première version utilisable peut être livrée progressivement avant la
fin des 24 semaines.

# 17. Équipe recommandée

  Profil                             Effectif
  -------------------------------- ----------
  Chef de projet / Product Owner            1
  Architecte logiciel                       1
  Développeur React                         2
  Développeur Node.js                       2
  Ingénieur IA / LLM                        1
  Ingénieur DevOps                          1
  QA / Testeur                              1
  UX/UI Designer                            1

Les rôles peuvent être mutualisés selon la taille de l'équipe.

# 18. Tests et critères de recette

  Référence   Test                         Résultat attendu
  ----------- ---------------------------- -----------------------------------
  REC-001     Créer une organisation       Tenant créé et isolé
  REC-002     Ajouter un utilisateur       Rôle et permissions corrects
  REC-003     Lancer une recherche         Mission IA exécutée
  REC-004     Rechercher des prospects     Résultats avec sources
  REC-005     Détecter un doublon          Doublon signalé
  REC-006     Qualifier un prospect        Score explicable
  REC-007     Détecter un appel d'offres   Fiche créée
  REC-008     Analyser un PDF              Exigences extraites
  REC-009     Générer un email             Brouillon disponible
  REC-010     Envoyer un email             Validation préalable exigée
  REC-011     Programmer une relance       Tâche créée
  REC-012     Créer une opportunité        Pipeline mis à jour
  REC-013     Refuser une action IA        Aucune action externe exécutée
  REC-014     Connecter ONE ERP            Synchronisation contrôlée
  REC-015     Consulter les rapports       KPI cohérents
  REC-016     Tester l'isolation           Aucun accès inter-tenant
  REC-017     Consulter l'audit            Actions traçables
  REC-018     Tester les agents            Erreurs et incertitudes signalées

Les tests automatisés doivent couvrir les services métier, les API, les
permissions, l'isolation tenant, les workflows, les connecteurs et les
garde-fous IA.

# 19. Indicateurs de performance

Cibles initiales à confirmer après pilote :

  KPI                                    Objectif proposé
  ------------------------------------ ------------------
  Prospects qualifiés par mois                        200
  Sources de veille actives                            30
  Appels d'offres analysés par mois                    50
  Prospects avec sources vérifiables         95 % minimum
  Réduction du temps de recherche                    60 %
  Relances préparées automatiquement                 80 %
  Actions externes sans validation                      0
  Disponibilité                                    99,5 %

Les indicateurs doivent être calculés à partir des données réellement
observées et accompagnés de leur période et méthode de calcul.

# 20. MVP et priorités

Le MVP doit fournir un parcours commercial complet et exploitable.

Fonctionnalités prioritaires : - Gestion multi-tenant et utilisateurs. -
Dashboard commercial. - Assistant IA conversationnel. - Agent de
recherche de prospects. - Agent de qualification et scoring. - Agent de
veille commerciale. - Agent de surveillance des appels d'offres. - CRM
et pipeline Kanban. - Génération des emails. - Centre de validation
humaine. - Notifications et relances. - Connecteur ONE ERP. - Rapports
commerciaux.

## 20.1 Ordre de livraison recommandé

1.  Socle multi-tenant, authentification et audit.
2.  CRM, entreprises, contacts et prospects.
3.  Recherche, sources et déduplication.
4.  Scoring et qualification.
5.  Orchestrateur et agents spécialisés.
6.  Veille et appels d'offres.
7.  Validation humaine et communication.
8.  Intégration ONE ERP.
9.  Reporting et optimisation.

# 21. Évolutions futures

-   Agent de préparation des réponses aux appels d'offres.
-   Agent de rédaction des offres techniques.
-   Agent de génération des propositions financières.
-   Agent de gestion des partenaires et distributeurs.
-   Agent de suivi des contrats.
-   Agent de détection des clients à risque.
-   Agent de fidélisation.
-   Agent vocal pour les commerciaux.
-   Application mobile.
-   Prévisions avancées de chiffre d'affaires.
-   Analyse de rentabilité par marché.
-   Recommandations de développement international.

# 22. Décisions d'architecture à respecter

1.  **Produit indépendant :** ONE AI Sales Intelligence doit être
    utilisable sans ONE ERP.
2.  **Multi-tenant natif :** données, utilisateurs, agents et paramètres
    isolés par organisation.
3.  **Orchestrateur central :** les agents spécialisés sont pilotés et
    supervisés.
4.  **Semi-autonomie :** les communications externes et engagements
    nécessitent une autorisation humaine.
5.  **API-first :** les fonctions métier sont exposées par API
    documentées.
6.  **Traçabilité :** toute donnée collectée et toute action IA doivent
    être auditables.
7.  **Sécurité par conception :** isolation tenant, contrôle des outils
    et protection des données.
8.  **Architecture évolutive :** monolithe modulaire au départ,
    séparation de services selon les besoins.
9.  **Qualité des sources :** aucune donnée non vérifiée ne doit être
    présentée comme un fait confirmé.
10. **Maîtrise des coûts IA :** quotas, suivi des consommations et choix
    de modèles selon la tâche.

# 23. Livrables obligatoires

  Livrable                                      Format
  --------------------------------------------- ----------------------------
  Cahier des charges fonctionnel et technique   Markdown / PDF
  Architecture logicielle                       Mermaid
  Modèle de données                             PostgreSQL / SQL
  Documentation API                             OpenAPI / Swagger
  Maquettes UX/UI                               Figma
  Frontend                                      React / TypeScript
  Backend                                       Node.js / TypeScript
  Agents IA                                     Code et prompts versionnés
  Workflows                                     LangGraph / n8n
  Infrastructure                                Docker Compose
  Tests                                         Automatisés
  Documentation d'exploitation                  Markdown
  Guide utilisateur                             Markdown / PDF

# 24. Conclusion

ONE AI Sales Intelligence doit devenir une plateforme d'intelligence
commerciale capable de détecter des opportunités, rechercher et
qualifier des prospects, surveiller les marchés, analyser les appels
d'offres et accompagner les équipes commerciales jusqu'à la conclusion
des contrats.

Le lancement recommandé consiste à déployer un pilote sur le marché
tunisien, avec ONE ERP comme premier cas d'usage, puis à étendre les
mêmes capacités à la RDC, au Kenya et aux autres marchés africains.

La qualité des sources, l'explicabilité des analyses, l'isolation des
données et la validation humaine des actions externes constituent les
exigences fondamentales du produit.

**Fin du cahier des charges --- Version 1.0**
