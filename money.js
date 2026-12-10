/* MONEY-LOGIC-START */
// ---------- Money logic ----------
// Pure functions. All money is held as integer minor units (cents, yen, etc.).
const Money = (() => {
  const digitCache = {};
  function digits(cur) {
    if (!(cur in digitCache)) {
      digitCache[cur] = new Intl.NumberFormat('en', { style: 'currency', currency: cur }).resolvedOptions().maximumFractionDigits;
    }
    return digitCache[cur];
  }

  // Parse non-negative decimal text into an integer scaled by 10^dp. NaN when invalid.
  function parseScaled(text, dp) {
    const s = String(text == null ? '' : text).replace(/[\s,]/g, '');
    if (s === '' || s === '.' || !/^\d*(\.\d*)?$/.test(s)) return NaN;
    const [whole, frac = ''] = s.split('.');
    if (frac.length > dp) return NaN;
    const n = Number((whole || '0') + frac.padEnd(dp, '0'));
    return Number.isSafeInteger(n) ? n : NaN;
  }

  // Inverse of parseScaled. Trailing zeros are trimmed (used for percentages and shares).
  function fromScaled(n, dp) {
    if (dp === 0) return String(n);
    const s = String(Math.abs(n)).padStart(dp + 1, '0');
    const frac = s.slice(-dp).replace(/0+$/, '');
    return (n < 0 ? '-' : '') + s.slice(0, -dp) + (frac ? '.' + frac : '');
  }

  const toMinor = (text, cur) => parseScaled(text, digits(cur));

  // Minor units to input text with the currency's full decimals, e.g. 1250 -> "12.50".
  function toInput(minor, cur) {
    const dp = digits(cur);
    if (dp === 0) return String(minor);
    const s = String(Math.abs(minor)).padStart(dp + 1, '0');
    return (minor < 0 ? '-' : '') + s.slice(0, -dp) + '.' + s.slice(-dp);
  }

  function format(minor, cur) {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: cur }).format(minor / 10 ** digits(cur));
  }

  // Split a total by integer weights. Each share is rounded down, then leftover
  // units go one at a time to people with a non-zero weight, in list order.
  function allocate(total, weights) {
    const sum = weights.reduce((a, w) => a + w, 0);
    if (sum <= 0) return weights.map(() => 0);
    const T = BigInt(total), S = BigInt(sum);
    const out = weights.map(w => Number((T * BigInt(w)) / S));
    let left = total - out.reduce((a, b) => a + b, 0);
    for (let i = 0; left > 0; i = (i + 1) % weights.length) {
      if (weights[i] > 0) { out[i]++; left--; }
    }
    return out;
  }

  // split = { mode: 'equal' | 'exact' | 'percent' | 'shares', parts: [{ personId, value }] }
  // exact values are minor units, percent values are basis points (100% = 10000),
  // shares values are hundredths of a share. Equal parts need no value.
  // Returns { shares: { personId: minor } | null, remaining, error: null | 'empty' | 'invalid' | 'remaining' }.
  function splitShares(total, split) {
    const parts = (split && split.parts) || [];
    const mode = split && split.mode;
    if (!parts.length) return { shares: null, remaining: 0, error: 'empty' };
    const values = parts.map(p => (mode === 'equal' ? 1 : p.value));
    if (values.some(v => !Number.isSafeInteger(v) || v < 0)) return { shares: null, remaining: NaN, error: 'invalid' };
    const sum = values.reduce((a, b) => a + b, 0);
    const build = amounts => {
      const shares = {};
      parts.forEach((p, i) => { shares[p.personId] = (shares[p.personId] || 0) + amounts[i]; });
      return shares;
    };
    if (mode === 'equal') return { shares: build(allocate(total, values)), remaining: 0, error: null };
    if (mode === 'exact') {
      const remaining = total - sum;
      return remaining === 0 ? { shares: build(values), remaining, error: null } : { shares: null, remaining, error: 'remaining' };
    }
    if (mode === 'percent') {
      const remaining = 10000 - sum;
      return remaining === 0 ? { shares: build(allocate(total, values)), remaining, error: null } : { shares: null, remaining, error: 'remaining' };
    }
    if (mode === 'shares') {
      return sum > 0 ? { shares: build(allocate(total, values)), remaining: 0, error: null } : { shares: null, remaining: 0, error: 'empty' };
    }
    return { shares: null, remaining: 0, error: 'invalid' };
  }

  const payersRemaining = (total, payers) => total - payers.reduce((a, p) => a + p.amount, 0);

  // Per person: paid (expenses), share (expenses), sent and received (repayments), net.
  // Positive net means the person is owed money.
  function balances(trip) {
    const b = {};
    const get = id => b[id] || (b[id] = { paid: 0, share: 0, sent: 0, received: 0, net: 0 });
    trip.people.forEach(p => get(p.id));
    trip.expenses.forEach(e => {
      e.payers.forEach(p => { get(p.personId).paid += p.amount; });
      const s = splitShares(e.amount, e.split).shares || {};
      Object.keys(s).forEach(id => { get(id).share += s[id]; });
    });
    trip.payments.forEach(p => { get(p.from).sent += p.amount; get(p.to).received += p.amount; });
    Object.values(b).forEach(x => { x.net = x.paid - x.share + x.sent - x.received; });
    return b;
  }

  // Greedy settle-up: repeatedly match the largest debtor with the largest creditor.
  function settleUp(people, bal) {
    const debtors = [], creditors = [];
    people.forEach((p, i) => {
      const n = (bal[p.id] && bal[p.id].net) || 0;
      if (n < 0) debtors.push({ id: p.id, amt: -n, i });
      else if (n > 0) creditors.push({ id: p.id, amt: n, i });
    });
    const order = (a, b) => b.amt - a.amt || a.i - b.i;
    const out = [];
    while (debtors.length && creditors.length) {
      debtors.sort(order); creditors.sort(order);
      const d = debtors[0], c = creditors[0], amount = Math.min(d.amt, c.amt);
      out.push({ from: d.id, to: c.id, amount });
      d.amt -= amount; c.amt -= amount;
      if (!d.amt) debtors.shift();
      if (!c.amt) creditors.shift();
    }
    return out;
  }

  const tripTotal = trip => trip.expenses.reduce((a, e) => a + e.amount, 0);

  // Spend per category ID. Expenses without a category are keyed by ''.
  function categoryTotals(trip) {
    const t = {};
    trip.expenses.forEach(e => { const k = e.categoryId || ''; t[k] = (t[k] || 0) + e.amount; });
    return t;
  }

  return { digits, parseScaled, fromScaled, toMinor, toInput, format, allocate, splitShares, payersRemaining, balances, settleUp, tripTotal, categoryTotals };
})();
/* MONEY-LOGIC-END */

if (typeof module !== "undefined") module.exports = { Money };
