import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { DataStore } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const port = Number(process.env.PORT || 8000);
const host = process.env.HOST || '0.0.0.0';

const store = new DataStore({
  dataDir: path.join(rootDir, 'data'),
  actionsLogPath: path.join(rootDir, 'actions_log.jsonl'),
});

const server = createApp(store);
server.listen(port, host, () => {
  console.log(`Alcovia tool service listening on http://${host}:${port} (now=${store.nowIso})`);
});
