import { ConflictException, Controller, Get, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { audit, Auth, CurrentAuth, DocBody, DocQuery, found, httpUrl, Id, like, optionalText, pageQuery, paginate, patch, Require, Where, ZBody, ZQuery } from '../common/http.js';
import { domainOf, normalizeName, normalizePhone } from '../common/normalize.js';
import { Db, type Tx } from '../database/db.js';
import { emailField } from './auth.controller.js';

const verification = z.enum(['confirmed', 'estimated', 'unverified', 'unknown']);
const companyFields = z.strictObject({
  name: z.string().trim().min(2).max(255), countryCode: z.string().length(2).nullable().optional(), sectorKey: z.string().max(40).nullable().optional(),
  city: optionalText(120), website: httpUrl.nullable().optional(), companyType: z.enum(['public', 'private', 'association', 'other']).nullable().optional(),
  description: optionalText(5000), sourceUrl: httpUrl.nullable().optional(), verificationStatus: verification.optional(),
});
const companyCreate = companyFields.extend({ confirmDuplicate: z.boolean().default(false) });
const companyPatch = companyFields.partial();
const companyQuery = pageQuery.extend({ country: z.string().length(2).optional(), sector: z.string().max(40).optional() });
const contactFields = z.strictObject({
  companyId: z.uuid(), fullName: z.string().trim().min(2).max(200), jobTitle: optionalText(200),
  email: emailField.nullable().optional(), phone: z.string().trim().transform(normalizePhone).pipe(z.string().regex(/^\+?\d{6,15}$/, 'Numéro invalide')).nullable().optional(),
  sourceUrl: httpUrl.nullable().optional(), verificationStatus: verification.optional(),
});
const contactPatch = contactFields.omit({ companyId: true }).partial();
const contactQuery = pageQuery.extend({ companyId: z.uuid().optional() });

/** Doublons exacts (domaine ou nom normalisé dans le même pays) puis probables (similarité). */
export const findDuplicates = (tx: Tx, c: { name: string; website?: string | null; countryCode?: string | null }) => tx.many(
  `SELECT * FROM (
     SELECT id, name, country_code, website,
       CASE WHEN domain = $2 OR (normalized_name = $1 AND country_code IS NOT DISTINCT FROM $3) THEN 'exact' ELSE 'probable' END AS match,
       round(similarity(normalized_name, $1)::numeric, 2) AS similarity
     FROM companies WHERE domain = $2 OR normalized_name = $1
       OR (similarity(normalized_name, $1) >= 0.55 AND (country_code = $3 OR country_code IS NULL OR $3::text IS NULL))
   ) d ORDER BY match, similarity DESC LIMIT 5`, [normalizeName(c.name), domainOf(c.website), c.countryCode ?? null]);

export const contactsOf = (tx: Tx, companyId: string) => tx.many(
  'SELECT k.*, EXISTS (SELECT 1 FROM email_optouts o WHERE o.email = lower(k.email)) AS opted_out FROM contacts k WHERE k.company_id = $1 ORDER BY k.full_name', [companyId]);

export const verifiedAt = (status?: string) => (status === undefined ? undefined : status === 'confirmed' ? new Date() : null);

export type NewCompany = Partial<Omit<z.infer<typeof companyFields>, 'name'>> & { name: string };
type Method = 'manual' | 'agent';

/** Refuse un doublon possible tant qu'une personne ne l'a pas confirmé. */
export async function insertCompany(tx: Tx, auth: Auth, b: NewCompany, confirmDuplicate: boolean, method: Method = 'manual') {
  const duplicates = await findDuplicates(tx, b);
  if (duplicates.length && !confirmDuplicate) {
    throw new ConflictException({ code: 'possible_duplicate', message: 'Doublon possible : vérifiez avant de confirmer la création', details: { duplicates } });
  }
  const status = b.verificationStatus ?? 'unverified';
  const c = await tx.one(
    `INSERT INTO companies (tenant_id, name, normalized_name, country_code, sector_key, city, website, domain, company_type, description, source_url, verification_status, verified_at, source_method)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [auth.tenantId, b.name, normalizeName(b.name), b.countryCode, b.sectorKey, b.city, b.website, domainOf(b.website), b.companyType, b.description, b.sourceUrl, status, verifiedAt(status), method]);
  await audit(tx, auth, 'company.create', 'company', c.id, { name: b.name, method, duplicatesIgnored: duplicates.map((d) => d.id) });
  return c;
}

export async function insertContact(tx: Tx, auth: Auth, b: z.infer<typeof contactFields>, method: Method = 'manual') {
  const status = b.verificationStatus ?? 'unverified';
  const c = await tx.one(
    `INSERT INTO contacts (tenant_id, company_id, full_name, job_title, email, phone, source_url, verification_status, verified_at, source_method)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [auth.tenantId, b.companyId, b.fullName, b.jobTitle, b.email, b.phone, b.sourceUrl, status, verifiedAt(status), method]);
  // Pas de coordonnées personnelles dans le journal, qui n'est pas effaçable.
  await audit(tx, auth, 'contact.create', 'contact', c.id, { companyId: b.companyId, method });
  return c;
}

@ApiTags('Entreprises') @ApiBearerAuth() @Controller('companies')
export class CompaniesController {
  constructor(private readonly db: Db) {}

  @Get() @Require('companies:read') @DocQuery(companyQuery)
  list(@CurrentAuth() auth: Auth, @ZQuery(companyQuery) q: z.infer<typeof companyQuery>) {
    const where = new Where();
    if (q.q) where.add('(c.name ILIKE ? OR c.normalized_name ILIKE ? OR c.domain ILIKE ?)', like(q.q), like(normalizeName(q.q) || q.q), like(q.q));
    if (q.country) where.add('c.country_code = ?', q.country);
    if (q.sector) where.add('c.sector_key = ?', q.sector);
    return this.db.tenant(auth.tenantId, (tx) => paginate(tx, {
      select: 'c.*, (SELECT count(*)::int FROM contacts k WHERE k.company_id = c.id) AS contact_count', from: 'companies c', where, orderBy: 'c.created_at DESC, c.id', ...q,
    }));
  }

  @Get(':id') @Require('companies:read')
  get(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => ({
      ...found(await tx.one('SELECT * FROM companies WHERE id = $1', [id])),
      contacts: await contactsOf(tx, id),
    }));
  }

  @Post() @Require('companies:write') @DocBody(companyCreate)
  create(@CurrentAuth() auth: Auth, @ZBody(companyCreate) b: z.infer<typeof companyCreate>) {
    const { confirmDuplicate, ...company } = b;
    return this.db.tenant(auth.tenantId, (tx) => insertCompany(tx, auth, company, confirmDuplicate));
  }

  @Patch(':id') @Require('companies:write') @DocBody(companyPatch)
  update(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(companyPatch) b: z.infer<typeof companyPatch>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const c = found(await patch(tx, 'companies', id, {
        ...b, normalizedName: b.name && normalizeName(b.name),
        domain: b.website === undefined ? undefined : domainOf(b.website), verifiedAt: verifiedAt(b.verificationStatus),
      }));
      await audit(tx, auth, 'company.update', 'company', id, b);
      return c;
    });
  }
}

@ApiTags('Contacts') @ApiBearerAuth() @Controller('contacts')
export class ContactsController {
  constructor(private readonly db: Db) {}

  @Get() @Require('companies:read') @DocQuery(contactQuery)
  list(@CurrentAuth() auth: Auth, @ZQuery(contactQuery) q: z.infer<typeof contactQuery>) {
    const where = new Where();
    if (q.q) where.add('(k.full_name ILIKE ? OR k.email ILIKE ?)', like(q.q), like(q.q));
    if (q.companyId) where.add('k.company_id = ?', q.companyId);
    return this.db.tenant(auth.tenantId, (tx) => paginate(tx, {
      select: 'k.*, c.name AS company_name', from: 'contacts k JOIN companies c ON c.id = k.company_id', where, orderBy: 'k.full_name, k.id', ...q,
    }));
  }

  @Post() @Require('companies:write') @DocBody(contactFields)
  create(@CurrentAuth() auth: Auth, @ZBody(contactFields) b: z.infer<typeof contactFields>) {
    return this.db.tenant(auth.tenantId, (tx) => insertContact(tx, auth, b));
  }

  @Patch(':id') @Require('companies:write') @DocBody(contactPatch)
  update(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(contactPatch) b: z.infer<typeof contactPatch>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const c = found(await patch(tx, 'contacts', id, { ...b, verifiedAt: verifiedAt(b.verificationStatus) }, false));
      await audit(tx, auth, 'contact.update', 'contact', id, { fields: Object.keys(b) });
      return c;
    });
  }
}
