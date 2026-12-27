import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { type JobsOptions, Queue, Worker } from 'bullmq';
import { config } from '../common/config.js';
import { abandonJob, type MessageJob, runDraft, runSend } from '../messages/jobs.js';
import { failTask, type MissionDeps, runMission } from './mission.js';

const MISSIONS = 'ai-missions', MESSAGES = 'messages';
interface Job { tenantId: string; taskId: string }

@Injectable()
export class JobQueue implements OnModuleDestroy {
  private readonly queues = new Map<string, Queue>();
  /** Délai avant le deuxième essai d'envoi ; il double ensuite. */
  sendRetryMs = 60_000;

  add(job: Job) { return this.push(MISSIONS, 'research', job, { jobId: job.taskId }); }
  draft(job: MessageJob) { return this.push(MESSAGES, 'draft', job, { jobId: `draft-${job.messageId}-${Date.now()}` }); }
  send(job: MessageJob & { approvalId: string }) { return this.push(MESSAGES, 'send', job, { jobId: `send-${job.approvalId}`, attempts: 5, backoff: { type: 'exponential', delay: this.sendRetryMs } }); }

  /** Échoue vite si Redis est injoignable, au lieu de bloquer la requête. */
  private async push(name: string, type: string, data: object, options: JobsOptions) {
    if (!config().redisUrl) throw new Error('REDIS_URL absente');
    let queue = this.queues.get(name);
    if (!queue) {
      queue = new Queue(name, { connection: { url: config().redisUrl!, maxRetriesPerRequest: 1, connectTimeout: 3000 } });
      queue.on('error', (e) => console.error(JSON.stringify({ level: 'error', msg: 'redis', error: e.message })));
      this.queues.set(name, queue);
    }
    let timer!: NodeJS.Timeout;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('file indisponible')), 5000); });
    try { await Promise.race([queue.add(type, data, { attempts: 1, removeOnComplete: 1000, removeOnFail: 1000, ...options }), timeout]); } finally { clearTimeout(timer); }
  }
  async onModuleDestroy() { await Promise.all([...this.queues.values()].map((q) => q.close())); }
}

export function startWorker(deps: MissionDeps) {
  const options = { connection: { url: config().redisUrl!, maxRetriesPerRequest: null }, lockDuration: 60_000 };
  const onError = (e: Error) => console.error(JSON.stringify({ level: 'error', msg: 'worker', error: e.message }));
  const missions = new Worker<Job>(MISSIONS, (job) => runMission(deps, job.data.tenantId, job.data.taskId), { ...options, concurrency: 3 });
  // Processus interrompu à répétition : la mission ne doit pas rester « en cours ».
  missions.on('failed', (job) => { if (job) void failTask(deps.db, job.data.tenantId, job.data.taskId, 'internal_error').catch(() => {}); });
  const messages = new Worker<MessageJob>(MESSAGES, (job) => (job.name === 'draft' ? runDraft(deps, job.data) : runSend(deps, job)), { ...options, concurrency: 5 });
  messages.on('failed', (job) => { if (job) void abandonJob(deps.db, job.name, job.data).catch(() => {}); });
  missions.on('error', onError); messages.on('error', onError);
  return { close: async () => { await Promise.all([missions.close(), messages.close()]); } };
}
