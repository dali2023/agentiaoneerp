import { config } from './common/config.js';
import { createApp } from './app.js';

const app = await createApp();
await app.listen(config().port, '0.0.0.0');
console.log(JSON.stringify({ level: 'info', msg: `API : http://localhost:${config().port}/api/docs` }));
