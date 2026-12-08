// Event dates for tests that go through the app's past-date guard, which uses the real clock. A fixed calendar date
// goes stale the day it passes, so these are computed from today in India (the same day todayIST() gives).
// The labels are built here, not by the app's formatDate, so a bug in formatDate cannot hide itself.
import { todayIST } from '../../src/services/agent/runTurn.js';
import { seedEventDates } from '../../src/seed.js';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** YYYY-MM-DD of the next `weekday` (0 = Sunday) at least `minDaysAhead` days after today (IST). The gap keeps a run that crosses midnight safe. */
export function upcoming(weekday, minDaysAhead = 2) {
  const d = new Date(`${todayIST(new Date())}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + minDaysAhead);
  while (d.getUTCDay() !== weekday) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

const parts = (iso) => { const d = new Date(`${iso}T00:00:00Z`); return { day: DAYS[d.getUTCDay()], n: d.getUTCDate(), mon: MONTHS[d.getUTCMonth()] }; };
/** "13 Dec" */
export const dayMonth = (iso) => { const p = parts(iso); return `${p.n} ${p.mon}`; };
/** "Sun 13 Dec" */
export const label = (iso) => { const p = parts(iso); return `${p.day} ${p.n} ${p.mon}`; };

export const SUNDAY = upcoming(0); // a weekend date, like the old 13 Dec
export const SATURDAY = upcoming(6); // like the old 5 Dec
export const TUESDAY = upcoming(2); // a weekday (no weekend surcharge), like the old 15 Dec

/** What the mock AI "finishes" with: the same request as src/ai/mockClient.js REQ_READY, on a date that is still ahead. */
export const REQ_READY = { service_id: 'veg_buffet', quantity: 40, event_date: SUNDAY, location: 'Koramangala' };

/** Event dates of the seeded sample enquiries (ISO), worked out from today like the seed does: neha, fatima, arjun, kavita, rohan, sanjay. */
export const SEEDED = seedEventDates(new Date());
