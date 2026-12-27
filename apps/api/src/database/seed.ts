import { hash } from '@node-rs/argon2';
import pg from 'pg';
import { normalizeName } from '../common/normalize.js';
import { insertUser, provisionTenant } from '../modules/provision.js';
import { computeScore, DEFAULT_WEIGHTS, type Assessment } from '../modules/scoring.js';
import { Db } from './db.js';

const env = process.env;
const strong = (name: string) => {
  const v = env[name];
  if (!v || v.length < 12) throw new Error(`${name} : 12 caractères minimum`);
  return v;
};

if (env.PLATFORM_ADMIN_EMAIL) {
  const owner = new pg.Client({ connectionString: env.MIGRATION_DATABASE_URL });
  await owner.connect();
  const r = await owner.query('INSERT INTO platform_admins (email, password_hash) VALUES ($1,$2) ON CONFLICT (email) DO NOTHING',
    [env.PLATFORM_ADMIN_EMAIL.toLowerCase(), await hash(strong('PLATFORM_ADMIN_PASSWORD'))]);
  await owner.end();
  console.log(r.rowCount ? 'Super Admin créé' : 'Super Admin déjà présent');
}

if (env.SEED_DEMO === 'true') {
  const password = strong('DEMO_PASSWORD');
  const db = new Db();
  try {
    if (await db.global((tx) => tx.one("SELECT 1 FROM tenant_by_slug('demo')"))) console.log('Organisation « demo » déjà présente');
    else {
      const { id: t, adminId } = await provisionTenant(db, { name: 'Organisation démo', slug: 'demo', language: 'fr', admin: { email: 'admin@demo.example', fullName: 'Admin Démo', password } }, 'seed');
      await db.tenant(t, async (tx) => {
        const rep = await insertUser(tx, t, { email: 'commercial@demo.example', fullName: 'Commercial Démo', password, language: 'fr', roles: ['sales_rep'] });
        const stages = await tx.many('SELECT * FROM pipeline_stages ORDER BY position');
        // Organisations fictives, domaines .example réservés : aucune vraie entreprise ni coordonnée.
        const rows: [string, string, string, string, number[], string, number, string, string][] = [
          ['Fictif Agro Sahel', 'TN', 'agriculture', 'private', [85, 90, 70, 80, 95, 80], 'proposal', 145000, 'TND', 'ERP production et stock'],
          ['Institut Fictif de Formation', 'TN', 'education', 'public', [75, 70, 60, 55, 70, 60], 'need_identified', 82000, 'TND', 'Gestion RH et scolarité'],
          ['Hôpital Fictif de Kinshasa', 'CD', 'health', 'public', [80, 85, 40, 30, 60, 90], 'contacted', 120000, 'USD', 'ERP finance et RH'],
          ['Fictif Logistics Nairobi', 'KE', 'transport', 'private', [50, 45, 60, 40], 'detected', 60000, 'USD', 'Suivi de flotte'],
          ['Banque Fictive du Golfe', 'BJ', 'finance', 'private', [60, 30, 85], 'qualified', 200000, 'EUR', 'Reporting'],
        ];
        const keys = ['fit', 'need', 'financial', 'decision_maker', 'project', 'strategic'] as const;
        for (const [i, [name, country, sector, type, values, stageKey, amount, currency, need]] of rows.entries()) {
          const owner = i % 2 ? rep : adminId;
          const c = await tx.one(`INSERT INTO companies (tenant_id, name, normalized_name, country_code, sector_key, company_type, description) VALUES ($1,$2,$3,$4,$5,$6,'Donnée fictive de démonstration') RETURNING id`,
            [t, name, normalizeName(name), country, sector, type]);
          const as: Assessment[] = values.map((value, j) => ({ criterion: keys[j]!, value, status: 'estimated', evidence: 'Démonstration', sourceUrl: null }));
          const s = computeScore(DEFAULT_WEIGHTS, as);
          const p = await tx.one(`INSERT INTO prospects (tenant_id, company_id, status, needs, score, grade, score_confidence, assigned_to) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
            [t, c.id, s.score >= 60 ? 'qualified' : 'to_qualify', need, s.score, s.grade, s.confidence, owner]);
          for (const a of as) await tx.many('INSERT INTO prospect_assessments (tenant_id, prospect_id, criterion, value, status, evidence) VALUES ($1,$2,$3,$4,$5,$6)', [t, p.id, a.criterion, a.value, a.status, a.evidence]);
          await tx.many('INSERT INTO prospect_scores (tenant_id, prospect_id, score, grade, confidence, breakdown, missing) VALUES ($1,$2,$3,$4,$5,$6,$7)', [t, p.id, s.score, s.grade, s.confidence, JSON.stringify(s.breakdown), s.missing]);
          const stage = stages.find((x) => x.key === stageKey);
          await tx.many('INSERT INTO opportunities (tenant_id, prospect_id, title, stage_id, amount, currency, probability, assigned_to) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [t, p.id, need, stage.id, amount, currency, stage.probability, owner]);
          await tx.many(`INSERT INTO tasks (tenant_id, prospect_id, title, due_at, assigned_to) VALUES ($1,$2,$3, now() + make_interval(days => $4), $5)`, [t, p.id, `Relancer ${name}`, i - 1, owner]);
        }
      });
      console.log('Organisation « demo » créée : admin@demo.example, commercial@demo.example');
    }
  } finally { await db.onModuleDestroy(); }
}
