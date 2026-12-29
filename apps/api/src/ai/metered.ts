import type { Db } from '../database/db.js';
import { LlmError } from './errors.js';
import { Llm } from './llm.js';
import type { LlmConfig } from './providers.js';

/** Modèle soumis au quota mensuel de l'organisation ; chaque appel est tracé dans ai_runs. */
export function meteredLlm(db: Db, tenantId: string, cfg: LlmConfig, ref: { taskId?: string; messageId?: string; tenderId?: string; ruleId?: string }, retryMs?: number) {
  return new Llm(cfg, {
    beforeCall: async () => {
      const r = await db.tenant(tenantId, (tx) => tx.one(
        `SELECT monthly_token_limit AS max, (SELECT coalesce(sum(input_tokens + output_tokens), 0)::float8 FROM ai_runs WHERE created_at >= date_trunc('month', now())) AS used FROM ai_settings`));
      if (r.used >= r.max) throw new LlmError('quota_exceeded', 'quota mensuel atteint', true);
    },
    record: async (r) => {
      await db.tenant(tenantId, (tx) => tx.many(
        'INSERT INTO ai_runs (tenant_id, task_id, message_id, tender_id, rule_id, agent, model, prompt_version, input_tokens, output_tokens, cost_usd, latency_ms, error_code) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)',
        [tenantId, ref.taskId, ref.messageId, ref.tenderId, ref.ruleId, r.agent, r.model, r.promptVersion, r.inputTokens, r.outputTokens, r.costUsd, r.latencyMs, r.errorCode]));
    },
  }, retryMs);
}
