import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { config } from '../common/config.js';
import { failTask, type MissionDeps, runMission } from './mission.js';

const NAME = 'ai-missions';
interface Job { tenantId: string; taskId: string }

@Injectable()
export class MissionQueue implements OnModuleDestroy {
  private queue?: Queue<Job>;
  /** Échoue vite si Redis est injoignable, au lieu de bloquer la requête. */
  async add(job: Job) {
    if (!this.queue) {
      this.queue = new Queue<Job>(NAME, { connection: { url: config().redisUrl!, maxRetriesPerRequest: 1, connectTimeout: 3000 } });
      this.queue.on('error', (e) => console.error(JSON.stringify({ level: 'error', msg: 'redis', error: e.message })));
    }
    let timer!: NodeJS.Timeout;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('file indisponible')), 5000); });
    try { await Promise.race([this.queue.add('research', job, { jobId: job.taskId, attempts: 1, removeOnComplete: 1000, removeOnFail: 1000 }), timeout]); } finally { clearTimeout(timer); }
  }
  async onModuleDestroy() { await this.queue?.close(); }
}

export function startWorker(deps: MissionDeps) {
  const worker = new Worker<Job>(NAME, (job) => runMission(deps, job.data.tenantId, job.data.taskId), {
    connection: { url: config().redisUrl!, maxRetriesPerRequest: null }, concurrency: 3, lockDuration: 60_000,
  });
  worker.on('error', (e) => console.error(JSON.stringify({ level: 'error', msg: 'worker', error: e.message })));
  // Processus interrompu à répétition : la mission ne doit pas rester « en cours ».
  worker.on('failed', (job) => { if (job) void failTask(deps.db, job.data.tenantId, job.data.taskId, 'internal_error').catch(() => {}); });
  return worker;
}
