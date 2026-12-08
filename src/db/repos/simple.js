// Repos for the remaining PRD §7.2 tables. Each is a thin table with the enum checks from the DDL.
// Held in memory and saved through src/db/persistence (see table.js).
import { createTable } from './table.js';

const byEnquiry = (t) => (enquiryId) => t.find((r) => r.enquiryId === enquiryId);

export function createFollowupStore(scope) {
  const t = createTable({ name: 'followups', scope,
    enums: {
      channel: ['email', 'whatsapp'],
      status: ['pending', 'sending', 'sent', 'awaiting_owner', 'cancelled', 'failed'],
    },
    unique: [['enquiryId', 'step']],
    defaults: { status: 'pending', sentAt: null },
  });
  return { create: t.insert, update: t.update, get: t.get, all: t.all, listByEnquiry: byEnquiry(t) };
}

export function createEmailStore(scope) {
  const t = createTable({ name: 'emails', scope,
    enums: { type: ['estimate', 'followup', 'owner_notice', 'contact', 'outreach'], status: ['accepted', 'failed'] },
    defaults: { enquiryId: null, providerMessageId: null, error: null },
  });
  return { create: t.insert, all: t.all, listByEnquiry: byEnquiry(t) };
}

export function createWhatsappShareStore(scope) {
  const t = createTable({ name: 'whatsappShares', scope, enums: { type: ['estimate', 'followup'] }, defaults: { followupId: null } });
  return { create: t.insert, all: t.all, listByEnquiry: byEnquiry(t) };
}

export function createCustomerResponseStore(scope) {
  const t = createTable({ name: 'customerResponses', scope, enums: { type: ['accept', 'question', 'decline'] }, defaults: { message: null } });
  return { create: t.insert, all: t.all, listByEnquiry: byEnquiry(t) };
}

export function createAiCallStore(scope) {
  const t = createTable({ name: 'aiCalls', scope,
    enums: { purpose: ['intake', 'ratecard', 'outreach', 'discovery'] },
    defaults: { enquiryId: null, cacheReadTokens: 0, cacheWriteTokens: 0, error: null, webSearchRequests: 0, searchCostUsd: 0 },
  });
  return { create: t.insert, all: t.all, listByEnquiry: byEnquiry(t), countSince: (from) => t.count((r) => r.createdAt >= from) };
}

/** Client Finder leads the owner typed in (M10-lite). One at a time; no imports, no scraping. */
export function createLeadStore(scope) {
  const t = createTable({ name: 'leads', scope,
    enums: { status: ['new', 'drafted', 'sent', 'contacted', 'replied', 'not_interested'], kind: ['manual', 'discovered'] },
    defaults: { typedContact: false, email: null, phone: null, note: '', doNotContact: false, status: 'new', kind: 'manual', notes: '', sourceUrl: null, sourceDomain: null, orgType: null, whyFit: null, publicContact: null },
  });
  return { create: t.insert, update: t.update, get: t.get, all: t.all };
}

/** Client Finder messages: a draft, then sent / opened / failed once the owner approves it. */
export function createOutreachStore(scope) {
  const t = createTable({ name: 'outreach', scope,
    enums: {
      subjectType: ['customer', 'lead'],
      channel: ['email', 'whatsapp'],
      status: ['draft', 'sending', 'sent', 'opened', 'failed', 'discarded'],
    },
    defaults: { enquiryId: null, leadId: null, sentAt: null, source: 'ai' },
  });
  return { create: t.insert, update: t.update, get: t.get, all: t.all };
}

/** One "Find clients" run per service+area: powers the 6-hour cache and the daily run cap. */
export function createDiscoveryRunStore(scope) {
  const t = createTable({ name: 'discoveryRuns', scope, defaults: { leadIds: [], searches: 0 } });
  return { create: t.insert, update: t.update, get: t.get, all: t.all };
}

/** Things that happened on an enquiry that no other table records (one-tap links, bulk and automatic approval, decline reasons). */
export function createActivityStore(scope) {
  const t = createTable({ name: 'activity', scope });
  return { create: t.insert, all: t.all, listByEnquiry: byEnquiry(t) };
}

/** One-tap link ids that were already used (single use). Saved as an array of [id, usedAt] pairs. */
export function createUsedLinkStore(scope = {}) {
  const used = new Map();
  scope.register?.('usedLinks', {
    snapshot: () => ({ links: [...used.entries()] }),
    restore(data) {
      used.clear();
      for (const [id, at] of data?.links ?? []) used.set(id, at);
    },
  });
  return {
    has: (id) => used.has(id),
    add: (id, at = new Date()) => { used.set(id, at); scope.onChange?.(); },
    size: () => used.size,
  };
}
