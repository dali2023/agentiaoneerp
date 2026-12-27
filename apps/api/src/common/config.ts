import { z } from 'zod';

const optional = z.string().optional().transform((v) => v || undefined);
const price = z.string().optional().transform((v) => (v ? Number(v) : undefined)).pipe(z.number().min(0).optional());

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET : 32 caractères minimum').refine((v) => !v.startsWith('change-me'), 'JWT_SECRET doit être remplacé'),
  PORT: z.coerce.number().default(3000),
  COOKIE_SECURE: z.enum(['true', 'false']).default('true'),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  // Agents IA : facultatifs, le CRM fonctionne sans eux.
  REDIS_URL: optional,
  SECRETS_KEY: optional.transform((v) => (v ? Buffer.from(v, 'base64') : undefined)).refine((b) => !b || b.length === 32, 'SECRETS_KEY : 32 octets en base64 (openssl rand -base64 32)'),
  LLM_BASE_URL: optional, // toute API compatible OpenAI : OpenAI, vLLM ou Ollama (Qwen)
  LLM_API_KEY: optional,
  LLM_MODEL: optional,
  LLM_MODEL_FAST: optional,
  LLM_PRICE_INPUT: price, // USD par million de jetons
  LLM_PRICE_OUTPUT: price,
  BRAVE_SEARCH_API_KEY: optional,
  CRAWLER_USER_AGENT: optional,
  OUTBOUND_PROXY_URL: optional,
  // Emails
  PUBLIC_URL: optional.transform((v) => v?.replace(/\/$/, '')).refine((v) => !v || /^https?:\/\/[^\s/]+/.test(v), 'PUBLIC_URL : adresse http(s)'), // liens de désinscription
  SMTP_ALLOW_PRIVATE_HOSTS: z.enum(['true', 'false', '']).default('false'),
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
    redisUrl: e.REDIS_URL,
    /** Modèle commun, utilisé par les organisations qui n'ont pas choisi leur fournisseur. */
    serverLlm: e.LLM_MODEL && (e.LLM_API_KEY || e.LLM_BASE_URL) ? {
      provider: 'server' as const, baseUrl: (e.LLM_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/$/, ''), apiKey: e.LLM_API_KEY,
      model: e.LLM_MODEL, fastModel: e.LLM_MODEL_FAST ?? e.LLM_MODEL, priceInput: e.LLM_PRICE_INPUT, priceOutput: e.LLM_PRICE_OUTPUT,
      format: 'json_schema' as const, params: { max_completion_tokens: 12_000 },
    } : null,
    /** Chiffre les clés saisies dans l'application. */
    secretsKey: e.SECRETS_KEY,
    braveApiKey: e.BRAVE_SEARCH_API_KEY,
    userAgent: e.CRAWLER_USER_AGENT ?? 'OneAISalesIntelligence/1.0',
    publicUrl: e.PUBLIC_URL,
    smtpAllowPrivateHosts: e.SMTP_ALLOW_PRIVATE_HOSTS === 'true',
    outboundProxyUrl: e.OUTBOUND_PROXY_URL,
    accessTtlSeconds: 15 * 60,
    refreshTtlSeconds: 14 * 24 * 3600,
  };
}
export const config = () => (cached ??= load());
