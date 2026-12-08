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
async function boot(adapter, { debounceMs = 10, cfg = config } = {}) {
  let persister;
  const registry = createRegistry({ onChange: () => persister?.markDirty() });
  persister = createPersister({ registry, adapter, debounceMs, retryMs: 20, maxRetryMs: 20, log: quiet, afterLoad: () => { registry.addDemo(cfg); recoverInterrupted(registry); } });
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

test('rev conflict (another process saved first): this process stops writing', async () => {
  const adapter = memoryAdapter();
  const a = await boot(adapter);
  await a.persister.flush();
  const rev = adapter.rows.at(-1).rev;
  adapter.rows.push({ rev: rev + 1, payload: adapter.rows.at(-1).payload }); // someone else
  a.demo().enquiries.create({ customerName: 'late', status: 'collecting' });
  const ok = await a.persister.flush();
  assert.equal(ok, false);
  assert.equal(a.persister.status(), 'conflict');
  a.demo().enquiries.create({ customerName: 'later', status: 'collecting' });
  await a.persister.flush();
  assert.equal(adapter.rows.length, 2);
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
