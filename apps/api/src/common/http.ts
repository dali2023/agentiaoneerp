import {
  ArgumentsHost, BadRequestException, Body, Catch, createParamDecorator, ExceptionFilter,
  ExecutionContext, HttpException, NotFoundException, Param, ParseUUIDPipe, PipeTransform, Query, SetMetadata, applyDecorators,
} from '@nestjs/common';
import { ApiBody, ApiQuery } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { Tx } from '../database/db.js';
import type { Permission } from './permissions.js';

export interface Auth { tenantId: string; userId: string; permissions: Set<string>; requestId: string }
export type AppRequest = Request & { auth?: Auth; platformAdminId?: string; requestId: string };

export const CurrentAuth = createParamDecorator((_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<AppRequest>().auth);

/** Sécurisé par défaut : une route sans @Public, @Platform, @Authenticated ou @Require est refusée. */
export type Access = { kind: 'public' | 'platform' | 'authenticated' } | { kind: 'permission'; permission: Permission };
export const ACCESS = 'access';
export const Public = () => SetMetadata(ACCESS, { kind: 'public' });
export const Platform = () => SetMetadata(ACCESS, { kind: 'platform' });
export const Authenticated = () => SetMetadata(ACCESS, { kind: 'authenticated' });
export const Require = (permission: Permission) => SetMetadata(ACCESS, { kind: 'permission', permission });

class ZodPipe implements PipeTransform {
  constructor(private readonly schema: z.ZodType) {}
  transform(value: unknown) {
    const r = this.schema.safeParse(value ?? {});
    if (r.success) return r.data;
    throw new BadRequestException({
      code: 'validation_error', message: 'Requête invalide',
      details: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
}
const json = (s: z.ZodType) => z.toJSONSchema(s, { io: 'input', unrepresentable: 'any', target: 'openapi-3.0' }) as any;

export const ZBody = (s: z.ZodType) => Body(new ZodPipe(s));
export const ZQuery = (s: z.ZodType) => Query(new ZodPipe(s));
export const Id = (name = 'id') => Param(name, new ParseUUIDPipe());
/** Documentation OpenAPI dérivée des mêmes schémas que la validation. */
export const DocBody = (s: z.ZodType) => ApiBody({ schema: json(s) });
export const DocQuery = (s: z.ZodObject) =>
  applyDecorators(...Object.entries(json(s).properties ?? {}).map(([name, schema]) => ApiQuery({ name, required: false, schema: schema as any })));

export const pageQuery = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  q: z.string().trim().max(200).optional(),
});
export const httpUrl = z.url({ protocol: /^https?$/ }).max(2000);
export const optionalText = (max: number) => z.string().trim().max(max).transform((v) => v || null).nullable().optional();

export function found<T>(row: T): NonNullable<T> {
  if (!row) throw new NotFoundException({ code: 'not_found', message: 'Ressource inexistante' });
  return row;
}

/** Constructeur de WHERE paramétré : chaque « ? » prend la valeur fournie. */
export class Where {
  readonly params: unknown[] = [];
  private readonly parts: string[] = [];
  add(sql: string, ...values: unknown[]) {
    let i = 0;
    this.parts.push(sql.replace(/\?/g, () => `$${this.params.push(values[i++])}`));
    return this;
  }
  get sql() { return this.parts.length ? `WHERE ${this.parts.join(' AND ')}` : ''; }
}
export const like = (q: string) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;

export async function paginate(tx: Tx, o: { select: string; from: string; where: Where; orderBy: string; page: number; pageSize: number }) {
  const { params, sql } = o.where;
  const total = (await tx.one<{ n: number }>(`SELECT count(*)::int AS n FROM ${o.from} ${sql}`, params))!.n;
  const items = await tx.many(
    `SELECT ${o.select} FROM ${o.from} ${sql} ORDER BY ${o.orderBy} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, o.pageSize, (o.page - 1) * o.pageSize],
  );
  return { items, total, page: o.page, pageSize: o.pageSize };
}

/** UPDATE des seuls champs présents. Les noms de colonnes viennent des schémas zod stricts, jamais du client. */
export async function patch(tx: Tx, table: string, id: string, fields: Record<string, unknown>, touch = true) {
  const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
  const sets = entries.map(([k], i) => `${k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)} = $${i + 2}`);
  if (touch) sets.push('updated_at = now()');
  if (!sets.length) return tx.one(`SELECT * FROM ${table} WHERE id = $1`, [id]);
  return tx.one(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, [id, ...entries.map(([, v]) => v)]);
}

export function audit(tx: Tx, auth: Pick<Auth, 'tenantId' | 'requestId'> & { userId: string | null }, action: string, entityType: string | null, entityId: string | null, details: object = {}) {
  return tx.many(
    'INSERT INTO audit_logs (tenant_id, user_id, action, entity_type, entity_id, details, request_id) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [auth.tenantId, auth.userId, action, entityType, entityId, JSON.stringify(details), auth.requestId],
  );
}

const STATUS_CODES: Record<number, string> = {
  400: 'bad_request', 401: 'unauthenticated', 403: 'forbidden', 404: 'not_found', 409: 'conflict',
  413: 'payload_too_large', 422: 'unprocessable', 429: 'rate_limited', 503: 'unavailable',
};
const PG_ERRORS: Record<string, [number, string]> = {
  '23505': [409, 'Un enregistrement identique existe déjà'],
  '23503': [422, 'Référence inexistante ou encore utilisée'],
  '23514': [422, 'Valeur refusée par une règle métier'],
  '22023': [422, 'Valeur refusée'], // fuseau horaire inconnu de la base
};

@Catch()
export class ErrorFilter implements ExceptionFilter {
  catch(e: any, host: ArgumentsHost) {
    const req = host.switchToHttp().getRequest<AppRequest>();
    const res = host.switchToHttp().getResponse<Response>();
    let status = 500, message = 'Erreur interne', code: string | undefined, details: unknown;
    if (e instanceof HttpException) {
      status = e.getStatus();
      const r = e.getResponse() as any;
      message = typeof r === 'string' ? r : (Array.isArray(r.message) ? r.message.join(', ') : r.message);
      code = r.code; details = r.details;
    } else if (typeof e?.code === 'string' && PG_ERRORS[e.code]) {
      [status, message] = PG_ERRORS[e.code]!;
    } else if (typeof e?.status === 'number' && e.status >= 400 && e.status < 500) { // body-parser
      status = e.status; message = 'Requête invalide';
    }
    if (status >= 500) console.error(JSON.stringify({ level: 'error', requestId: req.requestId, path: req.path, error: e?.stack ?? String(e) }));
    if (res.headersSent) return;
    res.status(status).json({ error: { code: code ?? STATUS_CODES[status] ?? 'internal_error', message, details, requestId: req.requestId } });
  }
}
