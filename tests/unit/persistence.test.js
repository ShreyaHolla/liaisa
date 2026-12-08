import test from 'node:test';
import assert from 'node:assert/strict';
import { encode, decode } from '../../src/db/persistence/codec.js';
import { createPersister } from '../../src/db/persistence/persister.js';
import { recoverInterrupted } from '../../src/db/persistence/recover.js';
import { createRegistry } from '../../src/db/registry.js';
import { DEMO_SLUG } from '../../src/db/repos/index.js';
import { memoryAdapter, quiet } from '../helpers/memoryAdapter.js';

const config = { ownerEnabled: true, ownerPasswordHash: '$2a$12$' + 'a'.repeat(53), ownerEmail: 'demo@example.test' };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** One "process": a registry wired to a persister over the shared adapter, booted the way server.js does. */
async function boot(adapter, { debounceMs = 10, cfg = config, log = quiet } = {}) {
  let persister;
  const registry = createRegistry({ onChange: () => persister?.markDirty() });
  persister = createPersister({ registry, adapter, debounceMs, retryMs: 20, maxRetryMs: 20, log, afterLoad: () => { registry.addDemo(cfg); recoverInterrupted(registry); } });
  await persister.load();
  return { registry, persister, demo: () => registry.bySlug(DEMO_SLUG) };
}

test('codec: Dates, nested data and counters round-trip', () => {
  const state = { at: new Date('2026-12-01T10:00:00Z'), rows: [{ when: new Date('2026-12-02T00:00:00Z'), tags: ['a'], n: null }], links: [['x', new Date('2026-12-03T00:00:00Z')]] };
  const back = decode(encode(state));
  assert.deepEqual(back, state);
  assert.ok(back.at instanceof Date && back.links[0][1] instanceof Date);
  assert.throws(() => decode('{"format":99,"state":{}}'), /format/);
});

test('first boot seeds and saves; a restart loads the same data and does not re-seed', async () => {
  const adapter = memoryAdapter();
  const a = await boot(adapter);
  const seeded = a.demo().enquiries.list().length;
  const e = a.demo().enquiries.create({ customerName: 'Zed', status: 'collecting', businessId: 1 });
  await a.persister.flush();

  const b = await boot(adapter);
  assert.equal(b.demo().enquiries.list().length, seeded + 1);
  assert.equal(b.demo().enquiries.get(e.id).customerName, 'Zed');
  assert.equal(Object.prototype.toString.call(b.demo().enquiries.get(e.id).createdAt), '[object Date]');
  // Ids keep counting from where they were: no collision with restored rows.
  const next = b.demo().enquiries.create({ customerName: 'Next', status: 'collecting' });
  assert.ok(next.id > e.id);
});

test('registry state survives: signup owners, business ids, slugs, usedLinks, contact messages, settings', async () => {
  const adapter = memoryAdapter();
  const a = await boot(adapter);
  const { repos, owner } = a.registry.signup({ businessName: 'Priya Bakes', ownerName: 'Priya', email: 'Priya@Example.test', passwordHash: 'hash', city: 'Pune' });
  repos.usedLinks.add('link-1');
  await a.demo().contactMessages.save({ name: 'N', email: 'n@example.test', message: 'hi', emailStatus: 'accepted' });
  await a.persister.flush();

  const b = await boot(adapter);
  assert.equal(b.registry.ownerByEmail('priya@example.test').id, owner.id);
  assert.equal(b.registry.bySlug('priya-bakes').business.id, repos.business.id);
  assert.equal(b.registry.bySlug('priya-bakes').usedLinks.has('link-1'), true);
  assert.equal(b.registry.bySlug('priya-bakes').business.name, 'Priya Bakes'); // live getter rebuilt
  assert.equal(b.demo().contactMessages.all().length, 1);
  const again = b.registry.signup({ businessName: 'Another', ownerName: 'A', email: 'a@example.test', passwordHash: 'h' });
  assert.ok(again.owner.id > owner.id && again.repos.business.id > repos.business.id);
});

test('demo owner is re-read from the environment on every start (no duplicate)', async () => {
  const adapter = memoryAdapter();
  const a = await boot(adapter);
  await a.persister.flush();
  const b = await boot(adapter, { cfg: { ...config, ownerEmail: 'new@example.test', ownerPasswordHash: '$2a$12$' + 'b'.repeat(53) } });
  assert.equal(b.registry.owners().length, 1);
  assert.equal(b.registry.ownerByEmail('new@example.test').passwordHash, '$2a$12$' + 'b'.repeat(53));
  assert.equal(b.registry.ownerByEmail('demo@example.test'), null);
});

test('flush is debounced: many changes make one save', async () => {
  const adapter = memoryAdapter();
  const a = await boot(adapter, { debounceMs: 40 });
  await a.persister.flush();
  const before = adapter.saves;
  for (let i = 0; i < 5; i += 1) a.demo().enquiries.create({ customerName: `c${i}`, status: 'collecting' });
  assert.equal(adapter.saves, before);
  await sleep(120);
  assert.equal(adapter.saves, before + 1);
});

test('close() saves pending changes (SIGTERM path); only the 3 newest snapshots are kept', async () => {
  const adapter = memoryAdapter();
  const a = await boot(adapter, { debounceMs: 60000 });
  await a.persister.flush();
  for (let i = 0; i < 4; i += 1) { a.demo().enquiries.create({ customerName: `c${i}`, status: 'collecting' }); await a.persister.flush(); }
  a.demo().enquiries.create({ customerName: 'last', status: 'collecting' });
  await a.persister.close();
  assert.equal(adapter.rows.length, 3);
  const b = await boot(adapter);
  assert.ok(b.demo().enquiries.list().some((e) => e.customerName === 'last'));
});

test('database down at boot: memory-only, nothing written, never merged; same-state retry then adopts', async () => {
  const adapter = memoryAdapter();
  const seed = await boot(adapter);
  seed.demo().enquiries.create({ customerName: 'Saved', status: 'collecting' });
  await seed.persister.flush();
  const savedRev = adapter.rows.at(-1).rev;

  adapter.mode = 'down';
  const b = await boot(adapter);
  assert.equal(b.persister.status(), 'unavailable');
  assert.equal(b.persister.isHealthy(), false);
  assert.ok(b.demo(), 'still serves from memory (seeded)');
  await b.persister.flush();
  assert.equal(adapter.saves, 1, 'no writes while the load never succeeded');

  adapter.mode = 'ok';
  await sleep(80); // retry fires, nothing changed since boot -> adopt the saved data
  assert.equal(b.persister.status(), 'ok');
  assert.ok(b.demo().enquiries.list().some((e) => e.customerName === 'Saved'));
  assert.ok(adapter.rows.at(-1).rev >= savedRev);
});

test('database down, memory changed, then it returns with saved data: not merged, writes stay off', async () => {
  const adapter = memoryAdapter();
  const first = await boot(adapter);
  await first.persister.flush();
  const rowsBefore = JSON.stringify(adapter.rows);

  adapter.mode = 'down';
  const b = await boot(adapter);
  b.demo().enquiries.create({ customerName: 'Memory only', status: 'collecting' });
  adapter.mode = 'ok';
  await sleep(80);
  assert.equal(b.persister.isHealthy(), false);
  await b.persister.flush();
  assert.equal(JSON.stringify(adapter.rows), rowsBefore, 'the saved snapshot is untouched');
});

test('database empty after a failed boot: memory becomes the first snapshot', async () => {
  const adapter = memoryAdapter();
  adapter.mode = 'down';
  const b = await boot(adapter);
  adapter.mode = 'ok';
  await sleep(80);
  assert.equal(b.persister.isHealthy(), true);
  await b.persister.flush();
  assert.equal(adapter.rows.length, 1);
});

test('missing table: warns, memory-only, writes disabled', async () => {
  const adapter = memoryAdapter();
  adapter.mode = 'no_table';
  const b = await boot(adapter);
  assert.equal(b.persister.status(), 'no_table');
  b.demo().enquiries.create({ customerName: 'x', status: 'collecting' });
  await b.persister.flush();
  assert.equal(adapter.saves, 0);
});

test('unreadable snapshots are never overwritten', async () => {
  const adapter = memoryAdapter();
  adapter.rows.push({ rev: 5, payload: 'not json' });
  const b = await boot(adapter);
  assert.equal(b.persister.status(), 'corrupt');
  b.demo().enquiries.create({ customerName: 'x', status: 'collecting' });
  await b.persister.flush();
  assert.deepEqual(adapter.rows, [{ rev: 5, payload: 'not json' }]);
});

test('falls back to an older snapshot when the newest is unreadable', async () => {
  const adapter = memoryAdapter();
  const a = await boot(adapter);
  await a.persister.flush();
  adapter.rows.push({ rev: adapter.rows.at(-1).rev + 1, payload: '{broken' });
  const b = await boot(adapter);
  assert.equal(b.persister.status(), 'ok');
  assert.ok(b.demo().enquiries.list().length > 0);
});

test('conflict, and the reload fails: nothing is written, then it recovers when the database answers', async () => {
  const adapter = memoryAdapter();
  const a = await boot(adapter);
  await a.persister.flush();
  adapter.rows.push({ rev: adapter.rows.at(-1).rev + 1, payload: adapter.rows.at(-1).payload }); // someone else
  const realLoad = adapter.loadAll;
  adapter.loadAll = async () => { throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' }); };
  a.demo().enquiries.create({ customerName: 'late', status: 'collecting' });
  assert.equal(await a.persister.flush(), false);
  assert.equal(a.persister.isHealthy(), false);
  const rows = JSON.stringify(adapter.rows);
  assert.equal(JSON.stringify(adapter.rows), rows);
  adapter.loadAll = realLoad;
  await sleep(100); // the retry reloads and adopts
  assert.equal(a.persister.status(), 'ok');
});

test('a failed save keeps the changes dirty and retries', async () => {
  const adapter = memoryAdapter();
  const a = await boot(adapter);
  await a.persister.flush();
  adapter.mode = 'down';
  a.demo().enquiries.create({ customerName: 'retry me', status: 'collecting' });
  assert.equal(await a.persister.flush(), false);
  assert.equal(a.persister.status(), 'ok');
  adapter.mode = 'ok';
  await sleep(100);
  const b = await boot(adapter);
  assert.ok(b.demo().enquiries.list().some((e) => e.customerName === 'retry me'));
});

test('sends interrupted by a restart are marked failed at boot', async () => {
  const adapter = memoryAdapter();
  const a = await boot(adapter);
  const d = a.demo();
  const f = d.followups.create({ enquiryId: 1, step: 99, channel: 'email', status: 'sending' });
  const o = d.outreach.create({ subjectType: 'lead', channel: 'email', status: 'sending' });
  await d.contactMessages.save({ name: 'N', email: 'n@example.test', message: 'm', emailStatus: 'pending' });
  await a.persister.flush();
  const b = await boot(adapter);
  assert.equal(b.demo().followups.get(f.id).status, 'failed');
  assert.equal(b.demo().outreach.get(o.id).status, 'failed');
  assert.equal(b.demo().contactMessages.all()[0].emailStatus, 'failed');
});

// --- conflict recovery, boot cap, DB_TABLE ---

test('conflict then recover: adopts the other process\'s snapshot, drops local changes, resumes saving', async () => {
  const adapter = memoryAdapter();
  const warns = [];
  const a = await bootWith(adapter, { log: { log() {}, warn: (m) => warns.push(m), error() {} } });
  await a.persister.flush();
  // another process saves the next revision, with a new enquiry in it
  const other = await boot(memoryAdapter());
  other.demo().enquiries.create({ customerName: 'FromOther', status: 'collecting' });
  adapter.rows.push({ rev: adapter.rows.at(-1).rev + 1, payload: encodeOf(other) });

  a.demo().enquiries.create({ customerName: 'Lost', status: 'collecting' });
  assert.equal(await a.persister.flush(), true);
  assert.equal(a.persister.status(), 'ok');
  assert.ok(a.demo().enquiries.list().some((e) => e.customerName === 'FromOther'));
  assert.ok(!a.demo().enquiries.list().some((e) => e.customerName === 'Lost'));
  assert.ok(warns.some((m) => /dropped 1 local change/.test(m)), warns.join('|'));

  a.demo().enquiries.create({ customerName: 'After', status: 'collecting' });
  assert.equal(await a.persister.flush(), true);
  const b = await boot(adapter);
  assert.ok(b.demo().enquiries.list().some((e) => e.customerName === 'After'));
});

test('conflict recovery is limited to 3 a minute, then writes stay off', async () => {
  const adapter = memoryAdapter();
  const errors = [];
  const a = await bootWith(adapter, { log: { log() {}, warn() {}, error: (m) => errors.push(m) } });
  await a.persister.flush();
  const racer = () => adapter.rows.push({ rev: adapter.rows.at(-1).rev + 1, payload: adapter.rows.at(-1).payload });
  for (let i = 0; i < 3; i += 1) {
    racer();
    a.demo().enquiries.create({ customerName: `c${i}`, status: 'collecting' });
    assert.equal(await a.persister.flush(), true, `recovery ${i + 1}`);
  }
  racer();
  a.demo().enquiries.create({ customerName: 'x', status: 'collecting' });
  assert.equal(await a.persister.flush(), false);
  assert.equal(a.persister.status(), 'conflict');
  assert.ok(errors.some((m) => /Writes are OFF/.test(m)));
  const rows = JSON.stringify(adapter.rows);
  a.demo().enquiries.create({ customerName: 'y', status: 'collecting' });
  await a.persister.flush();
  assert.equal(JSON.stringify(adapter.rows), rows, 'nothing written once off');
});

test('slow first load: boots memory-only within the cap, writes off, then adopts the saved data if memory is unchanged', async () => {
  const adapter = memoryAdapter();
  const first = await boot(adapter);
  first.demo().enquiries.create({ customerName: 'Saved', status: 'collecting' });
  await first.persister.flush();

  const slow = { ...adapter, loadAll: () => sleep(120).then(() => adapter.loadAll()) };
  let persister;
  const registry = createRegistry({ onChange: () => persister?.markDirty() });
  persister = createPersister({ registry, adapter: slow, debounceMs: 10, retryMs: 20, maxRetryMs: 20, log: quiet, afterLoad: () => { registry.addDemo(config); } });
  const t0 = Date.now();
  await persister.loadWithin(30);
  assert.ok(Date.now() - t0 < 100, 'did not wait for the slow load');
  assert.equal(persister.isHealthy(), false);
  assert.ok(registry.bySlug(DEMO_SLUG), 'serving from memory (seeded)');
  const savesBefore = adapter.saves;
  await persister.flush();
  assert.equal(adapter.saves, savesBefore, 'no writes while not loaded');
  await sleep(250);
  assert.equal(persister.isHealthy(), true);
  assert.ok(registry.bySlug(DEMO_SLUG).enquiries.list().some((e) => e.customerName === 'Saved'));
});

test('slow first load, memory changed meanwhile: the late result is not merged', async () => {
  const adapter = memoryAdapter();
  const first = await boot(adapter);
  await first.persister.flush();
  const before = JSON.stringify(adapter.rows);
  const slow = { ...adapter, loadAll: () => sleep(100).then(() => adapter.loadAll()) };
  let persister;
  const registry = createRegistry({ onChange: () => persister?.markDirty() });
  persister = createPersister({ registry, adapter: slow, debounceMs: 10, retryMs: 20, maxRetryMs: 20, log: quiet, afterLoad: () => { registry.addDemo(config); } });
  await persister.loadWithin(20);
  registry.bySlug(DEMO_SLUG).enquiries.create({ customerName: 'Mem only', status: 'collecting' });
  await sleep(200);
  assert.equal(persister.isHealthy(), false);
  await persister.flush();
  assert.equal(JSON.stringify(adapter.rows), before);
});

test('DB_TABLE: default, valid names, and invalid names turn persistence off with a warning', async () => {
  const { loadConfig } = await import('../../src/config.js');
  const { isValidTable } = await import('../../src/db/persistence/tableName.js');
  const base = { NODE_ENV: 'test', DB_HOST: 'h', DB_USER: 'u', DB_PASSWORD: 'p', DB_NAME: 'n' };
  assert.equal(loadConfig(base).db.table, 'liaisa_snapshots');
  assert.equal(loadConfig({ ...base, DB_TABLE: 'liaisa_snapshots_preview' }).db.table, 'liaisa_snapshots_preview');
  for (const bad of ['Liaisa', '1abc', 'a-b', 'a b', 'x; DROP TABLE y', 'a`b', 'a'.repeat(42), '_a']) {
    const c = loadConfig({ ...base, DB_TABLE: bad });
    assert.equal(c.db, null, bad);
    assert.match(c.warnings.join(' '), /Persistence is OFF: DB_TABLE is invalid/);
    assert.equal(isValidTable(bad), false);
  }
  assert.equal(isValidTable('a'.repeat(41)), true);
  const { createMysqlAdapter } = await import('../../src/db/persistence/mysqlAdapter.js');
  await assert.rejects(createMysqlAdapter({ host: 'h', table: 'bad name' }), /invalid DB_TABLE/);
});

const bootWith = (adapter, opts) => boot(adapter, opts);
const encodeOf = (proc) => encode(proc.registry.snapshot());

test('mysqlPoolOptions: TLS and public-key retrieval are opt-in', async () => {
  const { mysqlPoolOptions } = await import('../../src/db/persistence/mysqlAdapter.js');
  const db = { host: 'h', port: 3306, user: 'u', password: 'p', name: 'n' };
  const plain = mysqlPoolOptions({ ...db, ssl: 'off', allowPublicKey: false });
  assert.equal(plain.ssl, undefined);
  assert.equal(plain.allowPublicKeyRetrieval, undefined);
  assert.deepEqual(mysqlPoolOptions({ ...db, ssl: 'require' }).ssl, { rejectUnauthorized: true });
  assert.deepEqual(mysqlPoolOptions({ ...db, ssl: 'no-verify' }).ssl, { rejectUnauthorized: false });
  assert.equal(mysqlPoolOptions({ ...db, allowPublicKey: true }).allowPublicKeyRetrieval, true);
  assert.equal(mysqlPoolOptions({ ...db }).database, 'n');
});
