import { Injectable, OnModuleDestroy } from '@nestjs/common';
import pg from 'pg';
import { config } from '../common/config.js';

pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number);
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v); // reste YYYY-MM-DD, sans fuseau

const camel = (k: string) => k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** Connexion liée à une transaction. Les colonnes snake_case ressortent en camelCase. */
export class Tx {
  constructor(private readonly client: pg.PoolClient) {}
  async many<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
    const { rows } = await this.client.query(sql, params);
    return rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [camel(k), v])) as T);
  }
  async one<T = any>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return (await this.many<T>(sql, params))[0];
  }
}

@Injectable()
export class Db implements OnModuleDestroy {
  private readonly pool = new pg.Pool({ connectionString: config().databaseUrl, max: 20 });

  constructor() {
    this.pool.on('error', (e) => console.error(JSON.stringify({ level: 'error', msg: 'pg pool', error: e.message })));
  }

  /** Transaction dans le contexte d'un tenant : c'est le seul accès aux tables métier. */
  tenant<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.run(tenantId, fn);
  }
  /** Transaction sans tenant : le RLS ne laisse voir aucune donnée métier. */
  global<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.run('', fn);
  }

  private async run<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const result = await fn(new Tx(client));
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK').catch((err: Error) => { broken = err; });
      throw e;
    } finally {
      client.release(broken);
    }
  }

  onModuleDestroy() { return this.pool.end(); }
}
