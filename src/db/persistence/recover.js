// Sends that were in flight when the process stopped have no process left to finish them. Mark them failed so the
// owner can retry, instead of leaving them "sending" for ever. Run once at boot, after a snapshot is loaded.
export function recoverInterrupted(registry) {
  let n = 0;
  for (const repos of registry.businesses().map((b) => registry.repos(b.id))) {
    for (const f of repos.followups.all().filter((r) => r.status === 'sending')) { repos.followups.update(f.id, { status: 'failed' }); n += 1; }
    for (const o of repos.outreach.all().filter((r) => r.status === 'sending')) { repos.outreach.update(o.id, { status: 'failed' }); n += 1; }
    for (const m of repos.contactMessages.all().filter((r) => r.emailStatus === 'pending')) {
      void repos.contactMessages.setStatus(m.id, 'failed', { error: 'interrupted: the app restarted before the email finished' });
      n += 1;
    }
  }
  return n;
}
