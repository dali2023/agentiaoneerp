export const PERMISSIONS = [
  'users:read', 'users:manage', 'audit:read', 'scoring:manage', 'markets:manage',
  'companies:read', 'companies:write',
  'crm:read',      // ses propres prospects, opportunités et tâches
  'crm:read_all',  // ceux de toute l'organisation
  'crm:write', 'crm:assign', 'reports:read',
  'ai:run',        // lancer une mission et décider de ses propositions
  'ai:credentials', // fournisseur d'IA et clé
  'ai:manage',     // sources autorisées, profil et quota
  'leads:manage',    // formulaires, règles d'affectation, points et liste de contrôle
  'tenders:read',
  'tenders:write',   // créer, déposer des documents, analyser, vérifier les exigences
  'tenders:decide',  // répondre ou non
  'messages:approve', // autoriser un envoi externe
  'messages:manage',  // serveur d'envoi, signature, limites
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const READ: Permission[] = ['companies:read', 'crm:read', 'crm:read_all', 'reports:read', 'tenders:read'];
const SELL: Permission[] = ['users:read', 'companies:read', 'companies:write', 'crm:read', 'crm:write', 'reports:read', 'ai:run', 'tenders:read', 'tenders:write'];

/** Rôles copiés dans chaque nouvelle organisation. Le Super Admin SaaS vit hors tenant. */
export const DEFAULT_ROLES = {
  tenant_admin: [...PERMISSIONS],
  sales_director: [...SELL, 'crm:read_all', 'crm:assign', 'scoring:manage', 'markets:manage', 'audit:read', 'ai:manage', 'messages:approve', 'tenders:decide', 'leads:manage'],
  sales_manager: [...SELL, 'crm:read_all', 'crm:assign', 'markets:manage', 'ai:manage', 'messages:approve', 'tenders:decide', 'leads:manage'],
  sales_rep: SELL,
  intelligence_analyst: [...SELL, 'crm:read_all', 'markets:manage', 'ai:manage'],
  approver: [...READ, 'messages:approve', 'tenders:decide'],
  viewer: READ,
} satisfies Record<string, Permission[]>;

export const DEFAULT_STAGES = [
  ['detected', 'open', 5], ['to_qualify', 'open', 10], ['qualified', 'open', 20],
  ['first_contact', 'open', 25], ['contacted', 'open', 30], ['need_identified', 'open', 40],
  ['meeting', 'open', 50], ['proposal', 'open', 60], ['negotiation', 'open', 80],
  ['won', 'won', 100], ['lost', 'lost', 0], ['watch', 'watch', 0],
] as const;
