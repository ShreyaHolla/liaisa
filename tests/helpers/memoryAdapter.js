// A fake snapshot adapter for tests: same contract as db/persistence/mysqlAdapter.js, no database.
export function memoryAdapter({ keep = 3 } = {}) {
  const a = {
    rows: [], // { rev, payload }, oldest first
    mode: 'ok', // ok | down | no_table
    saves: 0,
    async loadAll() {
      if (a.mode === 'down') throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
      if (a.mode === 'no_table') throw Object.assign(new Error('no table'), { code: 'NO_TABLE' });
      return a.rows.slice(-keep).reverse().map((r) => ({ ...r }));
    },
    async save({ rev, payload }) {
      if (a.mode === 'down') throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
      if (a.rows.some((r) => r.rev === rev)) return false;
      a.rows.push({ rev, payload });
      a.saves += 1;
      a.rows = a.rows.slice(-keep);
      return true;
    },
    close() {},
  };
  return a;
}
export const quiet = { log() {}, warn() {}, error() {} };
