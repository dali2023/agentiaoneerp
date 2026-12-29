import 'reflect-metadata';
import { startClock, startWorker } from './ai/queue.js';
import { config } from './common/config.js';
import { Db } from './database/db.js';

if (!config().redisUrl) {
  console.log(JSON.stringify({ level: 'info', msg: 'REDIS_URL absente : worker en veille' }));
  setInterval(() => {}, 1 << 30);
} else {
  const db = new Db();
  const worker = startWorker({ db });
  const clock = await startClock(db);
  const stop = async () => { await Promise.all([worker.close(), clock.close()]); await db.onModuleDestroy(); process.exit(0); };
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
  console.log(JSON.stringify({ level: 'info', msg: 'Worker IA démarré' }));
}
