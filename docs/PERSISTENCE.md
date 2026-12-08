# Persistence (saved snapshots)

Liaisa keeps its working data in memory and saves the whole state to MySQL as one JSON snapshot. Code: `src/db/persistence/`.

## One-off setup: create the table

Run this once in the GoDaddy SQL console, on the database named in `DB_NAME`. The app never creates or alters tables itself.

```sql
CREATE TABLE IF NOT EXISTS liaisa_snapshots (
  rev          BIGINT UNSIGNED NOT NULL,
  format       SMALLINT        NOT NULL,
  node_version VARCHAR(8)      NOT NULL,
  payload      LONGTEXT        NOT NULL,
  saved_at     DATETIME        NOT NULL,
  PRIMARY KEY (rev)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

Set `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD` and `DB_NAME` as environment variables on the host (never in the repo). With `DB_HOST` unset the app runs in memory only.

## How it behaves

- **Boot:** the latest readable snapshot is loaded *before* the server listens. The demo business is seeded only when no snapshot exists. The demo owner is always re-read from the environment.
- **Saving:** every change marks the state dirty; one second later the whole state is saved as the next revision (`rev + 1`). The three newest snapshots are kept. A final save runs on SIGTERM and SIGINT.
- **Revision check:** `rev` is the primary key. If another process already saved that revision, this process stops writing (it logs an error).
- **Nothing is written before a load has succeeded.** If MySQL is down, the table is missing, or no snapshot can be read, the app serves from memory with writes off and keeps retrying the load. It never merges: a later load is adopted only if nothing changed in memory since boot; otherwise restart the app.
- **Interrupted sends:** follow-ups and outreach messages left in `sending`, and contact messages left `pending`, are marked `failed` at boot so the owner can retry.
- **Not saved:** sessions (owners log in again after a restart), rate-limit counters, in-flight send locks.
- **Size:** the snapshot grows with `aiCalls`, `emails` and `activity`. A warning is logged at 3 MB and each time it doubles. There is no pruning.
- **`/healthz`:** `db` is `true` only while saving works.

## Reading a snapshot

```sql
SELECT rev, saved_at, LENGTH(payload) AS bytes FROM liaisa_snapshots ORDER BY rev DESC;
```
`payload` is JSON; a Date is written as `{"$date":"<ISO time>"}`.

## Before you deploy

Take a copy of the newest snapshot in the SQL console (export the `liaisa_snapshots` table). There is no backup script.
