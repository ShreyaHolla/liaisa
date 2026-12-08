# Persistence (saved snapshots)

Liaisa keeps its working data in memory and saves the whole state to MySQL as one JSON snapshot. Code: `src/db/persistence/`.

## One-off setup: create the table

Save the statement below as a `.sql` file and upload it with **Import SQL** on the app's **Hosted Database** settings page. The app never creates or alters tables itself. To use another table name, change it in the file and set `DB_TABLE` to match.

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

`DB_TABLE` is optional (default `liaisa_snapshots`). It goes into SQL text, so it must match `/^[a-z][a-z0-9_]{0,40}$/`. If it does not, the app logs a warning and runs memory-only (persistence is not started).

### Preview and publish share one database

The preview and the published site use the same database. Two instances writing the same table would fight over revisions, so **give PREVIEW its own table**: set `DB_TABLE=liaisa_snapshots_preview` there, and import a second `.sql` file that creates that table (same statement, new name). Leave `DB_TABLE` unset (or `liaisa_snapshots`) for publish.

## How it behaves

- **Boot:** the latest readable snapshot is loaded *before* the server listens, but the first load is capped at about 3 seconds. If it is slower, the app starts memory-only (writes off) and the load carries on in the background with the usual backoff and the same never-merge rule. The demo business is seeded only when no snapshot exists. The demo owner is always re-read from the environment.
- **Saving:** every change marks the state dirty; one second later the whole state is saved as the next revision (`rev + 1`). The three newest snapshots are kept. A final save runs on SIGTERM and SIGINT.
- **Revision check:** `rev` is the primary key. If another process already saved that revision, this process reloads the newest readable snapshot, adopts it, and resumes saving. It logs how many local changes were dropped. At most 3 such recoveries per minute; after that writes stay off and it logs an error (restart the app; check that no other instance uses the same table).
- **Nothing is written before a load has succeeded.** If MySQL is down, the table is missing, or no snapshot can be read, the app serves from memory with writes off and keeps retrying the load. It never merges: a later load is adopted only if nothing changed in memory since boot; otherwise restart the app.
- **Interrupted sends:** follow-ups and outreach messages left in `sending`, and contact messages left `pending`, are marked `failed` at boot so the owner can retry.
- **Not saved:** sessions (owners log in again after a restart), rate-limit counters, in-flight send locks.
- **Size:** the snapshot grows with `aiCalls`, `emails` and `activity`. A warning is logged at 3 MB and each time it doubles. There is no pruning.
- **`/healthz`:** `db` is `true` only while saving works.

## If the log says `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`

MySQL 8 sometimes asks for full password authentication, and the driver refuses to fetch the server's RSA key over an unencrypted connection. Set one of these as environment variables, in this order:

1. `DB_SSL=no-verify` encrypts the connection but does not check the server certificate (managed databases often use a private certificate authority).
2. `DB_SSL=require` encrypts and checks the certificate.
3. `DB_ALLOW_PUBLIC_KEY=true` only if TLS does not work. The password is then protected on the network only by the provider's private network.

Prefer TLS: the snapshot contains customer details and password hashes, and it travels over this connection.

## Reading a snapshot

```sql
SELECT rev, saved_at, LENGTH(payload) AS bytes FROM liaisa_snapshots ORDER BY rev DESC;
```
`payload` is JSON; a Date is written as `{"$date":"<ISO time>"}`.

## Before you deploy

Take a copy of the newest snapshot in the SQL console (export the `liaisa_snapshots` table). There is no backup script.
