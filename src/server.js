import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { buildDeps } from './container.js';
import { createRegistry } from './db/registry.js';
import { createPersister, recoverInterrupted } from './db/persistence/persister.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

for (const w of config.warnings) console.warn(`WARNING: ${w}`);
for (const n of config.notes) console.log(n);

let persister = null;
let deps;
if (config.db) {
  // Load the saved data BEFORE listening; the demo business is seeded only when nothing was saved.
  // If the database is down, the app still starts: memory-only, writes off, retrying the load.
  const { createMysqlAdapter } = await import('./db/persistence/mysqlAdapter.js');
  const registry = createRegistry({ maxBusinesses: config.maxBusinesses, onChange: () => persister?.markDirty() });
  const adapter = await createMysqlAdapter(config.db);
  persister = createPersister({
    registry,
    adapter,
    debounceMs: 1000,
    afterLoad: () => {
      registry.addDemo(config);
      const n = recoverInterrupted(registry);
      if (n) console.warn(`Persistence: ${n} send(s) were interrupted by the last restart and are marked failed.`);
    },
  });
  await persister.loadWithin(3000); // a slow database must not keep the site from starting
  deps = buildDeps(config, { registry, persistence: persister });
} else {
  console.log(`Persistence: ${config.dbOff ?? 'DB_HOST is not set'}. Data is in memory only and resets when the app restarts.`);
  deps = buildDeps(config);
}

const server = createApp(config, deps).listen(config.port, () => {
  console.log(`Liaisa listening on port ${config.port} (${config.env})`);
});

let stopping = false;
function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: saving and stopping.`);
  server.close();
  (persister ? persister.close() : Promise.resolve()).finally(() => process.exit(0));
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
