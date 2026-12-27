import pg from 'pg';
import { migrate } from '../dist/database/migrate.js';

/** Base jetable. TEST_ADMIN_DATABASE_URL désigne un superutilisateur PostgreSQL de test. */
export default async function setup() {
  const admin = process.env.TEST_ADMIN_DATABASE_URL;
  if (!admin) throw new Error('TEST_ADMIN_DATABASE_URL est requis, ex. postgres://postgres:postgres@localhost:5432/postgres');
  const redis = process.env.TEST_REDIS_URL;
  if (!redis) throw new Error('TEST_REDIS_URL est requis, ex. redis://localhost:6379');
  const name = `oneai_test_${process.pid}`;
  const client = new pg.Client({ connectionString: admin });
  await client.connect();
  await client.query(`CREATE DATABASE ${name}`);
  const url = new URL(admin);
  url.pathname = `/${name}`;
  await migrate(url.href, 'test-app-password');
  process.env.TEST_OWNER_URL = url.href;
  url.username = 'oneai_app'; url.password = 'test-app-password';
  Object.assign(process.env, {
    NODE_ENV: 'test', DATABASE_URL: url.href, JWT_SECRET: 'test-secret-test-secret-test-secret-42', COOKIE_SECURE: 'false', LOGIN_RATE_LIMIT: '1000',
    REDIS_URL: redis, SMTP_ALLOW_PRIVATE_HOSTS: 'true', PUBLIC_URL: 'https://oneai.example', SECRETS_KEY: Buffer.alloc(32, 7).toString('base64'), LLM_BASE_URL: 'http://127.0.0.1:18089/v1', LLM_API_KEY: 'test-key', LLM_MODEL: 'test-strong', LLM_MODEL_FAST: 'test-fast', LLM_PRICE_INPUT: '1', LLM_PRICE_OUTPUT: '2',
  });
  return async () => {
    await client.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await client.end();
  };
}
