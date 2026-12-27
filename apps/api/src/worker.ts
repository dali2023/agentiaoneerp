import 'reflect-metadata';
import { startWorker } from './ai/queue.js';
import { config } from './common/config.js';
import { Db } from './database/db.js';

if (!config().redisUrl) {
  console.log(JSON.stringify({ level: 'info', msg: 'REDIS_URL absente : worker en veille' }));
  setInterval(() => {}, 1 << 30);
} else {
  const db = new Db();
  const worker = startWorker({ db });
  const stop = async () => { await worker.close(); await db.onModuleDestroy(); process.exit(0); };
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
  console.log(JSON.stringify({ level: 'info', msg: 'Worker IA démarré' }));
}
