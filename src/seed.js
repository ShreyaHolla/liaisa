// Startup seed (PRD §0, DESIGN §9): demo business, approved pricing config, sample enquiries.
// Runs only when no saved data was loaded (first start, or memory-only mode). Makes no Claude call.
import { randomBytes } from 'node:crypto';
import { createEstimate } from './services/estimates/createEstimate.js';
import { formatDate } from './util/formatDate.js';

/** PRD §7.1: illustrative demo data, not real prices. */
export const DEMO_PRICING_CONFIG = {
  currency: 'INR',
  tax_pct: 5,
  minimum_order: 5000,
  services: [
    { id: 'veg_buffet', name: 'Veg buffet', unit: 'per_person', unit_label: 'Number of guests', price: 450, min_qty: 20, max_qty: 200 },
    { id: 'nonveg_buffet', name: 'Non-veg buffet', unit: 'per_person', unit_label: 'Number of guests', price: 600, min_qty: 20, max_qty: 200 },
    { id: 'live_counter', name: 'Live dosa counter', unit: 'per_hour', unit_label: 'Hours', price: 2500, min_qty: 2 },
  ],
  addons: [
    { id: 'dessert', name: 'Dessert counter', unit: 'per_person', price: 80 },
    { id: 'staff', name: 'Serving staff', unit: 'flat', price: 3000 },
  ],
  surcharges: { weekend_pct: 10 },
  travel: {
    areas: { Koramangala: 5, Indiranagar: 8, Whitefield: 18 },
    bands: [{ max_km: 10, fee: 0 }, { max_km: 25, fee: 1500 }],
  },
  required_fields: ['service_id', 'quantity', 'event_date', 'location'],
};

/** The demo business. "Reset to demo business" on /owner/setup restores these values. */
export const DEMO_BUSINESS = {
  businessName: 'Mehfil Kitchen',
  tagline: 'Home-style catering for Bengaluru celebrations',
  currencySymbol: '₹',
  whatsappNumber: null,
  city: 'Bengaluru',
  bulkApproveLimit: null, // "clean quote" limit in whole rupees; none by default
  autoApprove: false,
  followupAfterDays: 2,
};

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const longDay = (iso) => `${Number(iso.slice(8))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`; // "12 December"

/**
 * Event dates for the sample enquiries, worked out from `now` so they are always still ahead (the app refuses past
 * dates). They keep one fixed spacing, anchored on a Saturday: the first (`neha`) is the next Saturday after today in
 * India, and the others follow at +7 (Sat), +11 (Wed), +14 (Sat), +18 (Wed) and +22 (Sun) days. So Kavita's and
 * Fatima's dates are weekends (weekend surcharge) and Arjun's and Rohan's are weekdays, whatever day it is.
 */
export function seedEventDates(now = new Date()) {
  const ist = new Date(now.getTime() + 5.5 * HOUR);
  const d = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + 1));
  while (d.getUTCDay() !== 6) d.setUTCDate(d.getUTCDate() + 1);
  const at = (plus) => new Date(d.getTime() + plus * DAY).toISOString().slice(0, 10);
  return { neha: at(0), fatima: at(7), arjun: at(11), kavita: at(14), rohan: at(18), sanjay: at(22) };
}

// hoursAgo = when the enquiry arrived. Phones and emails use reserved test values.
const samples = (when) => [
  {
    name: 'Priya Nair', channel: 'whatsapp', phone: '+919800000001', status: 'collecting', hoursAgo: 1,
    text: 'Hi, we are planning a housewarming for about 40 people. Veg food please. Do you do buffets?',
    req: { service_id: 'veg_buffet', quantity: 40 }, missing: ['event_date', 'location'],
    summary: 'Veg buffet for about 40 guests. Date and area still needed.',
  },
  {
    name: 'Arjun Mehta', channel: 'email', status: 'needs_owner', source: 'form', hoursAgo: 5,
    text: `Office lunch for 15 people on ${when.arjun} in Koramangala, non-veg.`,
    req: { service_id: 'nonveg_buffet', quantity: 15, event_date: when.arjun, location: 'Koramangala' },
    summary: 'Small order (15 guests) is below the 20-guest minimum. Needs your review.',
    estimate: true,
  },
  {
    name: 'Kavita Reddy', channel: 'email', status: 'awaiting_approval', hoursAgo: 8,
    text: `My daughter's engagement on ${longDay(when.kavita)} in Indiranagar. 60 guests, veg buffet and a dessert counter.`,
    req: { service_id: 'veg_buffet', quantity: 60, event_date: when.kavita, location: 'Indiranagar', addon_ids: ['dessert'] },
    summary: `Veg buffet for 60 on ${formatDate(when.kavita)} in Indiranagar, plus dessert counter.`,
    estimate: true,
  },
  {
    name: 'Rohan Iyer', channel: 'email', status: 'quoted', hoursAgo: 30,
    text: `Need non-veg catering for a team dinner, 80 people, ${longDay(when.rohan)}, Koramangala. Serving staff too.`,
    req: { service_id: 'nonveg_buffet', quantity: 80, event_date: when.rohan, location: 'Koramangala', addon_ids: ['staff'] },
    summary: `Non-veg buffet for 80 on ${formatDate(when.rohan)} in Koramangala, with serving staff.`,
    estimate: 'sent', emailAgo: 28,
  },
  {
    name: 'Fatima Sheikh', channel: 'whatsapp', phone: '+919800000005', status: 'followed_up', hoursAgo: 96,
    text: `Birthday party in Whitefield on ${longDay(when.fatima)}, 50 guests, non-veg.`,
    req: { service_id: 'nonveg_buffet', quantity: 50, event_date: when.fatima, location: 'Whitefield' },
    summary: `Non-veg buffet for 50 on ${formatDate(when.fatima)} in Whitefield.`,
    estimate: 'sent', emailAgo: 90, followup: 'sent',
  },
  {
    name: 'Sanjay Kulkarni', channel: 'email', status: 'won', hoursAgo: 150,
    text: `Anniversary lunch on ${longDay(when.sanjay)} in Indiranagar for 120 guests. Veg, with dessert and serving staff.`,
    req: { service_id: 'veg_buffet', quantity: 120, event_date: when.sanjay, location: 'Indiranagar', addon_ids: ['dessert', 'staff'] },
    summary: `Veg buffet for 120 on ${formatDate(when.sanjay)} in Indiranagar, with dessert and staff.`,
    estimate: 'sent', emailAgo: 146, response: { type: 'accept', message: 'Looks good, please go ahead.' },
  },
  {
    name: 'Neha Banerjee', channel: 'email', status: 'lost', hoursAgo: 280,
    text: `Looking for non-veg catering, 30 guests, ${longDay(when.neha)}, Whitefield.`,
    req: { service_id: 'nonveg_buffet', quantity: 30, event_date: when.neha, location: 'Whitefield' },
    summary: `Non-veg buffet for 30 on ${formatDate(when.neha)} in Whitefield. No reply after two reminders.`,
    estimate: 'sent', emailAgo: 276, followup: 'sent',
  },
];

/**
 * Fill empty repos with the demo data. `repos` is the object built in container.js.
 * Returns counts for tests and boot logging.
 */
export function seed(repos, { now = new Date() } = {}) {
  repos.businessSettings.save({
    ...DEMO_BUSINESS,
    ownerEmail: 'owner@mehfilkitchen.example',
    followupRulesJson: { steps: [{ step: 1, afterDays: 2 }, { step: 2, afterDays: 5 }] },
    templatesJson: {},
  });
  repos.pricingConfigs.publish(DEMO_PRICING_CONFIG, now);

  const sampleList = samples(seedEventDates(now));
  for (const s of sampleList) {
    const at = (hoursAgo) => new Date(now.getTime() - hoursAgo * HOUR);
    const e = repos.enquiries.create(
      {
        customerName: s.name,
        customerEmail: s.channel === 'email' ? `${s.name.split(' ')[0].toLowerCase()}@example.test` : null,
        customerPhone: s.phone ?? null,
        preferredChannel: s.channel,
        rawText: s.text,
        requirementsJson: s.req,
        missingFieldsJson: s.missing ?? [],
        summaryForOwner: s.summary,
        source: s.source ?? 'ai',
        aiRequestsUsed: s.source === 'form' ? 0 : 2,
        status: s.status,
      },
      at(s.hoursAgo),
    );

    if (e.source === 'ai') {
      repos.aiCalls.create(
        {
          enquiryId: e.id, purpose: 'intake', model: 'claude-haiku-5-5',
          inputTokens: 1800, outputTokens: 320, cacheReadTokens: 1200,
          costUsd: 0.003, latencyMs: 1400, ok: true,
        },
        at(s.hoursAgo),
      );
    }

    let est = null;
    if (s.estimate) {
      est = createEstimate(repos, e.id, { now: at(s.hoursAgo) });
      if (s.estimate === 'sent') {
        repos.estimates.update(est.id, {
          status: 'sent',
          approvedAt: at(s.emailAgo),
          quoteToken: randomBytes(32).toString('base64url'),
          validUntil: new Date(now.getTime() + 14 * DAY).toISOString().slice(0, 10),
        });
        repos.emails.create(
          {
            enquiryId: e.id, type: 'estimate', toAddress: e.customerEmail ?? 'whatsapp-share',
            subject: 'Your estimate from Mehfil Kitchen', status: 'accepted',
          },
          at(s.emailAgo),
        );
      }
    }
    if (s.followup) {
      repos.followups.create(
        { enquiryId: e.id, step: 1, dueAt: at(s.emailAgo - 48), channel: s.channel, status: 'sent', sentAt: at(s.emailAgo - 48), estimateId: est.id },
        at(s.emailAgo),
      );
    }
    if (s.response) repos.customerResponses.create({ enquiryId: e.id, ...s.response }, at(s.emailAgo - 20));
  }

  return { enquiries: sampleList.length };
}
