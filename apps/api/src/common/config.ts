import { z } from 'zod';

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET : 32 caractères minimum').refine((v) => !v.startsWith('change-me'), 'JWT_SECRET doit être remplacé'),
  PORT: z.coerce.number().default(3000),
  COOKIE_SECURE: z.enum(['true', 'false']).default('true'),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  LOGIN_RATE_LIMIT: z.coerce.number().int().positive().default(10),
});

let cached: ReturnType<typeof load> | undefined;
function load() {
  const e = schema.parse(process.env);
  return {
    databaseUrl: e.DATABASE_URL,
    jwtSecret: new TextEncoder().encode(e.JWT_SECRET),
    port: e.PORT,
    cookieSecure: e.COOKIE_SECURE === 'true',
    trustProxy: e.TRUST_PROXY,
    loginRateLimit: e.LOGIN_RATE_LIMIT,
    accessTtlSeconds: 15 * 60,
    refreshTtlSeconds: 14 * 24 * 3600,
  };
}
export const config = () => (cached ??= load());
