// MySQL side of the snapshots. The table is created by hand (docs/PERSISTENCE.md); this code never creates or alters
// anything. `rev` is the primary key, so two writers can never both save the same revision: the loser gets a
// duplicate-key error, which we report as "not saved" (false).
const TABLE = 'liaisa_snapshots';
const KEEP = 3;

export async function createMysqlAdapter(db, { keep = KEEP } = {}) {
  const mysql = await import('mysql2/promise');
  const pool = mysql.createPool({
    host: db.host, port: db.port, user: db.user, password: db.password, database: db.name,
    connectionLimit: 2, connectTimeout: 8000, charset: 'utf8mb4', dateStrings: true,
  });
  return {
    async loadAll() {
      try {
        const [rows] = await pool.query(`SELECT rev, payload FROM ${TABLE} ORDER BY rev DESC LIMIT ?`, [keep]);
        return rows.map((r) => ({ rev: Number(r.rev), payload: String(r.payload) }));
      } catch (err) {
        if (err?.code === 'ER_NO_SUCH_TABLE') throw Object.assign(new Error('no table'), { code: 'NO_TABLE' });
        throw err;
      }
    },
    async save({ rev, payload }) {
      try {
        await pool.query(`INSERT INTO ${TABLE} (rev, format, node_version, payload, saved_at) VALUES (?, 1, ?, ?, NOW())`, [rev, process.versions.node.split('.')[0], payload]);
      } catch (err) {
        if (err?.code === 'ER_DUP_ENTRY') return false;
        throw err;
      }
      // Old snapshots are only a safety net; failing to tidy them is harmless.
      await pool.query(`DELETE FROM ${TABLE} WHERE rev <= ?`, [rev - keep]).catch(() => {});
      return true;
    },
    close: () => pool.end().catch(() => {}),
  };
}
