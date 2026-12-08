// Write-through snapshots. Memory is the working copy; every change marks it dirty and a debounced flush saves
// the whole state as one JSON snapshot. Rules that protect the data:
//   * Nothing is ever written before a load has succeeded (or has confirmed the table is empty).
//   * Every write is the next revision (rev + 1). If another process already wrote it, we stop writing.
//   * If the database or table is unavailable we run memory-only with writes disabled, keep retrying the load,
//     and never merge: a later load is adopted only if nothing changed in memory since boot.
import { encode, decode } from './codec.js';
import { recoverInterrupted } from './recover.js';

const WARN_BYTES = 3_000_000; // below MySQL's older default max_allowed_packet (4 MB)

/**
 * adapter: { loadAll(): Promise<[{rev, payload}]> newest first (throws {code:'NO_TABLE'} when the table is missing),
 *            save({rev, payload}): Promise<boolean> (false = that rev already exists), close() }
 */
export function createPersister({ registry, adapter, afterLoad = () => {}, debounceMs = 1000, retryMs = 5000, maxRetryMs = 60000, log = console }) {
  let status = 'starting'; // starting | ok | no_table | unavailable | corrupt | conflict
  let loaded = false;
  let rev = 0;
  let dirty = false;
  let changes = 0; // counts every change in memory
  let baseline = 0; // value of `changes` once boot (including the seed) is done
  let timer = null;
  let retryTimer = null;
  let retryDelay = retryMs;
  let flushing = null;
  let again = false;
  let warnedAt = WARN_BYTES;
  let closed = false;

  const sizeNote = (n) => `${(n / 1e6).toFixed(1)} MB`;

  function schedule() {
    if (timer || !loaded || closed || status !== 'ok') return;
    timer = setTimeout(() => { timer = null; flush(); }, debounceMs);
    timer.unref?.();
  }

  function markDirty() {
    changes += 1;
    dirty = true;
    schedule();
  }

  function retryLater() {
    if (retryTimer || closed) return;
    retryTimer = setTimeout(() => { retryTimer = null; load({ retry: true }); }, retryDelay);
    retryTimer.unref?.();
    retryDelay = Math.min(retryDelay * 2, maxRetryMs);
  }

  /** Newest snapshot that decodes. `corrupt` = rows exist but none can be read: never overwrite those. */
  function pick(rows) {
    for (const row of rows) {
      try { return { rev: Number(row.rev), state: decode(row.payload) }; } catch { /* try the older one */ }
    }
    return null;
  }

  async function load({ retry = false } = {}) {
    let rows;
    try {
      rows = await adapter.loadAll();
    } catch (err) {
      status = err?.code === 'NO_TABLE' ? 'no_table' : 'unavailable';
      log.warn(status === 'no_table'
        ? 'Persistence: the snapshot table does not exist (run the CREATE TABLE in docs/PERSISTENCE.md). Running in memory only; nothing is saved.'
        : `Persistence: database unavailable (${err?.code ?? 'error'}). Running in memory only; nothing is saved. Retrying.`);
      if (!retry) { afterLoad({ empty: true }); baseline = changes; }
      retryLater();
      return status;
    }
    const found = pick(rows);
    if (rows.length && !found) {
      status = 'corrupt';
      log.error('Persistence: snapshots exist but none can be read. Running in memory only; nothing is saved. Restore from a backup.');
      if (!retry) { afterLoad({ empty: true }); baseline = changes; }
      return status;
    }
    if (retry && found && changes !== baseline) {
      // Memory has moved on while the database was away. Never merge: keep the database's snapshot untouched.
      status = 'unavailable';
      log.error('Persistence: the database has saved data, but this process changed data while it was away. Not merging; writes stay off. Restart the app to load the saved data.');
      return status;
    }
    if (found) {
      registry.restore(found.state);
      rev = found.rev;
    } else {
      rev = 0;
    }
    loaded = true;
    status = 'ok';
    retryDelay = retryMs;
    if (!retry || found) { afterLoad({ empty: !found }); }
    baseline = changes;
    // An empty database gets whatever is in memory (the seed) as its first snapshot.
    if (!found) markDirty();
    log.log(`Persistence: ${found ? `loaded snapshot ${rev}` : 'database is empty, starting from the seed'}.`);
    schedule();
    return status;
  }

  async function flushOnce() {
    if (!loaded || status !== 'ok' || !dirty) return true;
    dirty = false;
    const payload = encode(registry.snapshot());
    if (payload.length > warnedAt) {
      log.warn(`Persistence: the snapshot is ${sizeNote(payload.length)} (aiCalls, emails and activity grow without limit). Plan to prune or move to real tables.`);
      warnedAt = payload.length * 2;
    }
    try {
      const ok = await adapter.save({ rev: rev + 1, payload });
      if (!ok) {
        status = 'conflict';
        log.error('Persistence: another process has saved a newer snapshot. Writes are off for this process.');
        return false;
      }
      rev += 1;
      retryDelay = retryMs;
      return true;
    } catch (err) {
      dirty = true;
      log.warn(`Persistence: save failed (${err?.code ?? 'error'}); will retry.`);
      if (!retryTimer && !closed) {
        retryTimer = setTimeout(() => { retryTimer = null; schedule(); flush(); }, retryDelay);
        retryTimer.unref?.();
        retryDelay = Math.min(retryDelay * 2, maxRetryMs);
      }
      return false;
    }
  }

  /** Save now. Overlapping calls share one run; changes made during a run get a second run straight after. */
  async function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (flushing) { again = true; return flushing; }
    flushing = (async () => {
      try {
        let ok = await flushOnce();
        while (ok && again) { again = false; ok = await flushOnce(); }
        return ok;
      } finally { flushing = null; again = false; }
    })();
    return flushing;
  }

  return {
    load,
    markDirty,
    flush,
    /** True while changes are being saved. This is what /healthz reports as `db`. */
    isHealthy: () => loaded && status === 'ok',
    status: () => status,
    /** Final flush for shutdown; never waits longer than `timeoutMs`. */
    async close(timeoutMs = 3000) {
      closed = true;
      clearTimeout(timer); clearTimeout(retryTimer);
      timer = null; retryTimer = null;
      await Promise.race([flush(), new Promise((r) => { setTimeout(r, timeoutMs).unref?.(); })]);
      await adapter.close?.();
    },
  };
}

export { recoverInterrupted };
