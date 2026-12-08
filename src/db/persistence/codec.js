// JSON with tagged Dates: a Date is written as {"$date":"<ISO>"} and comes back as a Date. Everything else in
// the state is plain JSON (usedLinks is an array of pairs, counters a plain object). Human-readable on purpose.
export const FORMAT = 1;

export function encode(state) {
  return JSON.stringify({ format: FORMAT, state }, function replacer(key, value) {
    // JSON.stringify has already called Date#toJSON by now, so look at the raw property instead (not `instanceof`,
    // which fails for a Date from another realm or a replaced global Date).
    const raw = this[key];
    return Object.prototype.toString.call(raw) === '[object Date]' ? { $date: Number.isNaN(raw.getTime()) ? null : raw.toISOString() } : value;
  });
}

export function decode(text) {
  const parsed = JSON.parse(text, (key, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value) && '$date' in value && Object.keys(value).length === 1) {
      return value.$date === null ? new Date(NaN) : new Date(value.$date);
    }
    return value;
  });
  if (!parsed || parsed.format !== FORMAT || typeof parsed.state !== 'object' || parsed.state === null) {
    throw new Error('unsupported snapshot format');
  }
  return parsed.state;
}
