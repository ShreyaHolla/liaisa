// The `contact_messages` table (PRD §7.2), held in memory and saved through src/db/persistence.
// Every business has its own store; the landing-page form belongs to the demo business only.

export const EMAIL_STATUSES = ['pending', 'accepted', 'failed', 'skipped'];

export function createContactMessageStore(scope = {}) {
  const rows = [];
  let nextId = 1;
  const changed = () => scope.onChange?.();
  scope.register?.('contactMessages', {
    snapshot: () => ({ rows: structuredClone(rows), nextId }),
    restore(data) {
      rows.length = 0;
      rows.push(...(data?.rows ?? []));
      nextId = data?.nextId ?? 1;
    },
  });
  const find = (id) => {
    const row = rows.find((r) => r.id === Number(id));
    if (!row) throw new Error('contact message not found');
    return row;
  };
  const check = (s) => {
    if (!EMAIL_STATUSES.includes(s)) throw new Error('invalid email_status');
  };
  return {
    async save({ name, email, message, emailStatus }) {
      check(emailStatus);
      const row = { id: nextId++, name, email, message, emailStatus, emailError: null, readAt: null, createdAt: new Date() };
      rows.push(row);
      changed();
      return { ...row };
    },
    /** `error` is a short code plus reason only: never message content or SMTP output. */
    async setStatus(id, emailStatus, { error = null } = {}) {
      check(emailStatus);
      const row = find(id);
      row.emailStatus = emailStatus;
      row.emailError = error;
      changed();
      return { ...row };
    },
    async list() {
      return rows.map((r) => ({ ...r }));
    },
    /** Newest first. */
    all() {
      return rows.map((r) => ({ ...r })).reverse();
    },
    get(id) {
      const row = rows.find((r) => r.id === Number(id));
      return row ? { ...row } : null;
    },
    markRead(id) {
      const row = find(id);
      row.readAt ??= new Date();
      changed();
      return { ...row };
    },
    markAllRead() {
      for (const r of rows) r.readAt ??= new Date();
      changed();
    },
    unreadCount() {
      return rows.filter((r) => !r.readAt).length;
    },
  };
}
