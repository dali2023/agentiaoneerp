import { config } from '../common/config.js';
import { decryptSecret } from '../common/secrets.js';
import type { Tx } from '../database/db.js';
import { LlmError } from './errors.js';

export const PROVIDERS = ['openai', 'qwen', 'gemini'] as const;
export type Provider = (typeof PROVIDERS)[number];
/** Une clé Alibaba Cloud ne vaut que pour sa région. */
export const QWEN_REGIONS = { singapore: 'https://dashscope-intl.aliyuncs.com', us: 'https://dashscope-us.aliyuncs.com', china: 'https://dashscope.aliyuncs.com' } as const;
export type QwenRegion = keyof typeof QWEN_REGIONS;

export interface LlmConfig {
  provider: Provider | 'server'; baseUrl: string; apiKey?: string; model: string; fastModel: string; priceInput?: number; priceOutput?: number;
  /** json_object : le schéma est décrit dans la consigne, puis vérifié par nous comme dans l'autre mode. */
  format: 'json_schema' | 'json_object';
  params: Record<string, unknown>;
}

// Adresses fixes : une adresse libre laisserait une organisation viser le réseau interne du serveur.
function dialect(provider: Provider, region: string | null): Pick<LlmConfig, 'baseUrl' | 'format' | 'params'> {
  switch (provider) {
    case 'openai': return { baseUrl: 'https://api.openai.com/v1', format: 'json_schema', params: { max_completion_tokens: 12_000 } };
    case 'gemini': return { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', format: 'json_schema', params: { max_tokens: 12_000 } };
    case 'qwen': return { baseUrl: `${QWEN_REGIONS[(region ?? 'singapore') as QwenRegion]}/compatible-mode/v1`, format: 'json_object', params: { max_tokens: 8000, enable_thinking: false } };
  }
}

export const secretContext = (tenantId: string, provider: string) => `ai_providers:${tenantId}:${provider}`;

export function toLlmConfig(row: any): LlmConfig {
  let apiKey: string;
  try { apiKey = decryptSecret(row.keyCiphertext, secretContext(row.tenantId, row.provider)); } catch { throw new LlmError('key_unreadable', 'clé illisible : SECRETS_KEY absente ou modifiée', true); }
  return { provider: row.provider, ...dialect(row.provider, row.region), apiKey, model: row.model, fastModel: row.fastModel ?? row.model, priceInput: row.priceInput ?? undefined, priceOutput: row.priceOutput ?? undefined };
}

/** Fournisseur choisi par l'organisation, sinon celui du serveur, sinon null. */
export async function resolveLlm(tx: Tx): Promise<LlmConfig | null> {
  const row = await tx.one('SELECT p.* FROM ai_settings s JOIN ai_providers p ON p.tenant_id = s.tenant_id AND p.provider = s.active_provider');
  return row ? toLlmConfig(row) : config().serverLlm;
}

export async function listModels(c: LlmConfig): Promise<string[]> {
  try {
    const res = await fetch(`${c.baseUrl}/models`, { headers: { authorization: `Bearer ${c.apiKey}` }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return [];
    const body: any = await res.json();
    return (body.data ?? []).map((m: any) => String(m.id).replace(/^models\//, '')).filter((id: string) => id.length <= 120).sort().slice(0, 500);
  } catch { return []; }
}
