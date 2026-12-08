// Write-through snapshots. Memory is the working copy; every change marks it dirty and a debounced flush saves
// the whole state as one JSON snapshot. Rules that protect the data:
//   * Nothing is ever written before a load has succeeded (or has confirmed the table is empty).
//   * Every write is the next revision (rev + 1). If another process already wrote it, we stop writing.
//   * A lost revision race (conflict) is recovered by reloading and adopting the newest snapshot, at most 3 times
//     a minute; after that writes stay off.
//   * The first load is capped (loadWithin): if it is slow we boot memory-only and the load carries on as a retry.
//   * If the database or table is unavailable we run memory-only with writes disabled, keep retrying the load,
//     and never merge: a later load is adopted only if nothing changed in memory since boot.
import { encode, decode } from './codec.js';
import { recoverInterrupted } from './recover.js';

const WARN_BYTES = 3_000_000; // below MySQL's older default max_allowed_packet (4 MB)

/**
 * adapter: { loadAll(): Promise<[{rev, payload}]> newest first (throws {code:'NO_TABLE'} when the table is missing),
 *            save({rev, payload}): Promise<boolean> (false = that rev already exists), close() }
 */
export function createPersister({ registry, adapter, afterLoad = () => {}, debounceMs = 1000, retryMs = 5000, maxRetryMs = 60000, maxRecoveries = 3, recoveryWindowMs = 60000, now = () => Date.now(), log = console }) {
  let status = 'starting'; // starting | ok | no_table | unavailable | corrupt | conflict
  let loaded = false;
  let bootDone = false; // afterLoad (seed, demo owner) has run once
  let gaveUp = false; // the capped first load timed out: from then on any result is treated as a retry
  let rev = 0;
  let dirty = false;
  let changes = 0; // counts every change in memory
  let baseline = 0; // value of `changes` once boot (including the seed) is done
  let savedMark = 0; // value of `changes` when memory last matched the database
  let timer = null;
  let retryTimer = null;
  let retryDelay = retryMs;
  let loading = null;
  let flushing = null;
  let again = false;
  let warnedAt = WARN_BYTES;
  let closed = false;
  const recoveries = []; // times of recent conflict recoveries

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

  function retryLater(fn = () => load({ retry: true })) {
    if (retryTimer || closed) return;
    retryTimer = setTimeout(() => { retryTimer = null; fn(); }, retryDelay);
    retryTimer.unref?.();
    retryDelay = Math.min(retryDelay * 2, maxRetryMs);
  }

  /** First time only: run the seed / demo-owner step on whatever memory holds, and remember where "unchanged" is. */
  function finishBoot(empty) {
    if (bootDone) return;
    bootDone = true;
    afterLoad({ empty });
    baseline = changes;
  }

  /** Newest snapshot that decodes. `corrupt` = rows exist but none can be read: never overwrite those. */
  function pick(rows) {
    for (const row of rows) {
      try { return { rev: Number(row.rev), state: decode(row.payload) }; } catch { /* try the older one */ }
    }
    return null;
  }

  function load(opts = {}) {
    loading ??= doLoad(opts).finally(() => { loading = null; });
    return loading;
  }

  /** Cap the FIRST load. If it is slow, boot memory-only (writes off) and let it finish later as a retry. */
  async function loadWithin(ms = 3000) {
    let t;
    const slow = new Promise((resolve) => { t = setTimeout(() => resolve('slow'), ms); t.unref?.(); });
    const result = await Promise.race([load(), slow]);
    clearTimeout(t);
    if (result === 'slow') {
      gaveUp = true;
      status = 'unavailable';
      log.warn(`Persistence: the first load took more than ${ms} ms. Starting in memory only; nothing is saved until it finishes.`);
      finishBoot(true);
      return status;
    }
    return result;
  }

  async function doLoad({ retry = false } = {}) {
    let rows;
    try {
      rows = await adapter.loadAll();
    } catch (err) {
      status = err?.code === 'NO_TABLE' ? 'no_table' : 'unavailable';
      log.warn(status === 'no_table'
        ? 'Persistence: the snapshot table does not exist (import the SQL in docs/PERSISTENCE.md). Running in memory only; nothing is saved.'
        : `Persistence: database unavailable (${err?.code ?? 'error'}). Running in memory only; nothing is saved. Retrying.`);
      finishBoot(true);
      retryLater();
      return status;
    }
    const isRetry = retry || gaveUp;
    const found = pick(rows);
    if (rows.length && !found) {
      status = 'corrupt';
      log.error('Persistence: snapshots exist but none can be read. Running in memory only; nothing is saved. Restore from a backup.');
      finishBoot(true);
      return status;
    }
    if (isRetry && found && changes !== baseline) {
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
    if (!bootDone) finishBoot(!found);
    else if (found) afterLoad({ empty: false });
    baseline = changes;
    savedMark = changes;
    // An empty database gets whatever is in memory (the seed) as its first snapshot.
    if (!found) markDirty();
    log.log(`Persistence: ${found ? `loaded snapshot ${rev}` : 'database is empty, starting from the seed'}.`);
    schedule();
    return status;
  }

  /**
   * Another process saved our revision first. Reload the newest readable snapshot, adopt it (our unsaved local
   * changes are dropped, and counted in the log) and carry on saving. Limited, so two live instances cannot
   * keep overwriting each other: after the limit, writes stay off.
   */
  async function recoverFromConflict() {
    const t = now();
    while (recoveries.length && t - recoveries[0] > recoveryWindowMs) recoveries.shift();
    if (recoveries.length >= maxRecoveries) {
      status = 'conflict';
      log.error(`Persistence: ${maxRecoveries} conflict recoveries in the last minute. Another instance is probably writing to the same table (use a different DB_TABLE per environment). Writes are OFF for this process until it is restarted.`);
      return false;
    }
    recoveries.push(t);
    status = 'conflict';
    let rows;
    try {
      rows = await adapter.loadAll();
    } catch (err) {
      log.warn(`Persistence: conflict, and the reload failed (${err?.code ?? 'error'}). Writes stay off; will try again.`);
      retryLater(() => { flush(); });
      dirty = true;
      return false;
    }
    const found = pick(rows);
    if (!found) {
      log.error('Persistence: conflict, and no readable snapshot to adopt. Writes stay off.');
      return false;
    }
    const dropped = changes - savedMark;
    registry.restore(found.state);
    rev = found.rev;
    dirty = false;
    status = 'ok';
    retryDelay = retryMs;
    afterLoad({ empty: false });
    baseline = changes;
    savedMark = changes;
    log.warn(`Persistence: conflict recovered. Adopted snapshot ${rev} saved by another process and dropped ${dropped} local change(s).`);
    schedule();
    return true;
  }

  async function flushOnce() {
    if (loaded && status === 'conflict') return recoverFromConflict(); // retry after a failed or refused recovery
    if (!loaded || status !== 'ok' || !dirty) return true;
    dirty = false;
    const mark = changes;
    const payload = encode(registry.snapshot());
    if (payload.length > warnedAt) {
      log.warn(`Persistence: the snapshot is ${sizeNote(payload.length)} (aiCalls, emails and activity grow without limit). Plan to prune or move to real tables.`);
      warnedAt = payload.length * 2;
    }
    try {
      const ok = await adapter.save({ rev: rev + 1, payload });
      if (!ok) {
        log.error('Persistence: another process has saved a newer snapshot.');
        return recoverFromConflict();
      }
      rev += 1;
      savedMark = mark;
      retryDelay = retryMs;
      return true;
    } catch (err) {
      dirty = true;
      log.warn(`Persistence: save failed (${err?.code ?? 'error'}); will retry.`);
      retryLater(() => { schedule(); flush(); });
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
    loadWithin,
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
