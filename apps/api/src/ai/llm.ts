import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { config } from '../common/config.js';
import { LlmError } from './errors.js';

export interface Run { agent: string; model: string; promptVersion: string; inputTokens: number; outputTokens: number; costUsd: number | null; latencyMs: number; errorCode: string | null }
export interface LlmCall<T extends z.ZodType> {
  agent: string; promptVersion: string; tier: 'fast' | 'strong'; system: string; user: string; schema: T;
}
/** beforeCall applique le quota ; record trace chaque appel, réussi ou non. */
export interface LlmHooks { beforeCall(): Promise<void>; record(run: Run): Promise<void> }

const TIMEOUT_MS = 120_000;
const MAX_OUTPUT_TOKENS = 12_000;

/** Client d'une API « chat completions » compatible OpenAI, avec sortie structurée validée. */
export class Llm {
  constructor(private readonly hooks: LlmHooks, private readonly retryMs = 2000) {}

  async call<T extends z.ZodType>(c: LlmCall<T>): Promise<z.infer<T>> {
    let outages = 0, invalid = 0;
    for (;;) {
      await this.hooks.beforeCall();
      try { return await this.once(c); } catch (e) {
        if (e instanceof LlmError && e.code === 'llm_unavailable' && ++outages <= 2) await sleep(this.retryMs * 2 ** (outages - 1));
        else if (!(e instanceof LlmError && e.code === 'llm_invalid_output' && ++invalid <= 1)) throw e;
      }
    }
  }

  private async once<T extends z.ZodType>(c: LlmCall<T>): Promise<z.infer<T>> {
    const { llm } = config();
    const model = (c.tier === 'fast' ? llm.fastModel : llm.model)!;
    const start = Date.now();
    let usage: { prompt_tokens?: number; completion_tokens?: number } = {};
    let errorCode: string | null = null;
    try {
      const { $schema: _, ...schema } = z.toJSONSchema(c.schema) as Record<string, unknown>;
      const res = await fetch(`${llm.baseUrl}/chat/completions`, {
        method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'content-type': 'application/json', ...(llm.apiKey && { authorization: `Bearer ${llm.apiKey}` }) },
        body: JSON.stringify({
          model, max_completion_tokens: MAX_OUTPUT_TOKENS,
          messages: [{ role: 'system', content: c.system }, { role: 'user', content: c.user }],
          response_format: { type: 'json_schema', json_schema: { name: c.agent, strict: true, schema } },
        }),
      }).catch((e) => { throw new LlmError('llm_unavailable', String(e?.cause?.code ?? e?.name), true); });
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        if (res.status === 401 || res.status === 403) throw new LlmError('llm_auth', detail, true);
        if (res.status === 429 || res.status >= 500 || res.status === 408) throw new LlmError('llm_unavailable', `HTTP ${res.status} ${detail}`, true);
        throw new LlmError('llm_rejected', `HTTP ${res.status} ${detail}`, res.status === 404);
      }
      const body: any = await res.json().catch(() => { throw new LlmError('llm_unavailable', 'réponse illisible', true); });
      usage = body.usage ?? {};
      const choice = body.choices?.[0];
      if (choice?.finish_reason === 'length') throw new LlmError('llm_invalid_output', 'réponse tronquée', false);
      if (choice?.message?.refusal) throw new LlmError('llm_rejected', 'refus du modèle', false);
      try { return c.schema.parse(JSON.parse(choice.message.content)); } catch { throw new LlmError('llm_invalid_output', 'sortie non conforme au schéma', false); }
    } catch (e) {
      errorCode = e instanceof LlmError ? e.code : 'llm_unavailable';
      // Le détail reste dans les journaux du serveur : il peut contenir des informations du fournisseur.
      console.error(JSON.stringify({ level: 'warn', msg: 'llm', agent: c.agent, model, code: errorCode, detail: (e as Error).message }));
      throw e instanceof LlmError ? e : new LlmError('llm_unavailable', String(e), true);
    } finally {
      const inputTokens = usage.prompt_tokens ?? 0, outputTokens = usage.completion_tokens ?? 0;
      const costUsd = llm.priceInput === undefined || llm.priceOutput === undefined ? null : (inputTokens * llm.priceInput + outputTokens * llm.priceOutput) / 1e6;
      await this.hooks.record({ agent: c.agent, model, promptVersion: c.promptVersion, inputTokens, outputTokens, costUsd, latencyMs: Date.now() - start, errorCode });
    }
  }
}
