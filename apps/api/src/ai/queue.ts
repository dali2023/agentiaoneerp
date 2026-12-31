import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { type JobsOptions, Queue, Worker } from 'bullmq';
import { config } from '../common/config.js';
import { abandonJob, type MessageJob, runDraft, runSend } from '../messages/jobs.js';
import { InboxError, readInbox } from '../messages/inbox.js';
import { failAnalysis, releaseRule, runAnalysis, runWatch, type TenderJob, tick, type WatchJob } from '../tenders/jobs.js';
import { failLeadSearch, type LeadSearchJob, runLeadSearch } from '../leads/search.js';
import { failTask, type MissionDeps, runMission } from './mission.js';

const MISSIONS = 'ai-missions', MESSAGES = 'messages', TENDERS = 'tenders', INBOX = 'inbox', SEARCHES = 'lead-searches', CLOCK = 'clock';
interface Job { tenantId: string; taskId: string }

@Injectable()
export class JobQueue implements OnModuleDestroy {
  private readonly queues = new Map<string, Queue>();
  /** Délai avant le deuxième essai d'envoi ; il double ensuite. */
  sendRetryMs = 60_000;

  add(job: Job) { return this.push(MISSIONS, 'research', job, { jobId: job.taskId }); }
  draft(job: MessageJob) { return this.push(MESSAGES, 'draft', job, { jobId: `draft-${job.messageId}-${Date.now()}` }); }
  send(job: MessageJob & { approvalId: string }) { return this.push(MESSAGES, 'send', job, { jobId: `send-${job.approvalId}`, attempts: 5, backoff: { type: 'exponential', delay: this.sendRetryMs } }); }

  readInbox(tenantId: string) { return this.push(INBOX, 'read', { tenantId }, { jobId: `inbox-${tenantId}`, removeOnComplete: true, removeOnFail: true }); }
  searchLeads(job: LeadSearchJob) { return this.push(SEARCHES, 'search', job, { jobId: job.searchId }); }
  analyzeTender(job: TenderJob) { return this.push(TENDERS, 'analyze', job, { jobId: `analyze-${job.tenderId}-${Date.now()}` }); }
  watchTenders(job: WatchJob) { return this.push(TENDERS, 'watch', job, { jobId: `watch-${job.ruleId}-${Date.now()}` }); }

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
  // Lecture de documents : coûteuse en mémoire, donc deux à la fois.
  const tenders = new Worker<any>(TENDERS, (job) => (job.name === 'analyze' ? runAnalysis(deps, job.data) : runWatch(deps, job.data)), { ...options, concurrency: 2 });
  tenders.on('failed', (job) => {
    if (job) void (job.name === 'analyze' ? failAnalysis(deps.db, job.data.tenantId, job.data.tenderId, 'internal_error') : releaseRule(deps.db, job.data.tenantId, job.data.ruleId, 'internal_error')).catch(() => {});
  });
  // L'échec est enregistré dans les réglages de la boîte et affiché ; la lecture suivante reprend au même endroit.
  const inbox = new Worker<{ tenantId: string }>(INBOX, async (job) => { await readInbox(deps.db, job.data.tenantId).catch((e) => { if (!(e instanceof InboxError)) throw e; }); }, { ...options, concurrency: 5 });
  const searches = new Worker<LeadSearchJob>(SEARCHES, (job) => runLeadSearch(deps, job.data), { ...options, concurrency: 3 });
  searches.on('failed', (job) => { if (job) void failLeadSearch(deps.db, job.data.tenantId, job.data.searchId, 'internal_error').catch(() => {}); });
  const all = [missions, messages, tenders, inbox, searches];
  for (const w of all) w.on('error', onError);
  return { close: async () => { await Promise.all(all.map((w) => w.close())); } };
}

/** Une seule horloge par file, quel que soit le nombre de workers. */
export async function startClock(db: MissionDeps['db']) {
  const connection = { url: config().redisUrl!, maxRetriesPerRequest: null }, jobs = new JobQueue();
  const queue = new Queue(CLOCK, { connection });
  const worker = new Worker(CLOCK, () => tick(db, (job) => jobs.watchTenders(job), (job) => jobs.draft(job), (tenantId) => jobs.readInbox(tenantId)), { connection });
  const onError = (e: Error) => console.error(JSON.stringify({ level: 'error', msg: 'clock', error: e.message }));
  queue.on('error', onError); worker.on('error', onError);
  await queue.upsertJobScheduler('tick', { every: 5 * 60_000 }, { opts: { removeOnComplete: 10, removeOnFail: 100 } });
  return { close: async () => { await Promise.all([worker.close(), queue.close(), jobs.onModuleDestroy()]); } };
}
