/* Pure trip data logic: parts, ops, replay, merge rules, normalising and fingerprints.
   No browser or network access. Money maths stays in money.js. */
const Core = (() => {
  const M = (typeof Money !== 'undefined') ? Money : require('./money.js').Money;

  const DEFAULT_CURRENCY = 'AUD';
  const SPLIT_MODES = ['equal', 'exact', 'percent', 'shares'];
  const DAY_MS = 24 * 60 * 60 * 1000;
  const RESTORE_DAYS = 30;

  const clone = x => JSON.parse(JSON.stringify(x));
  // Key order differs between devices and the server, so compare with sorted keys.
  function stable(x) {
    if (Array.isArray(x)) return '[' + x.map(stable).join(',') + ']';
    if (x && typeof x === 'object') return '{' + Object.keys(x).sort().map(k => JSON.stringify(k) + ':' + stable(x[k])).join(',') + '}';
    return JSON.stringify(x === undefined ? null : x);
  }
  const same = (a, b) => stable(a) === stable(b);

  const isObj = x => !!x && typeof x === 'object' && !Array.isArray(x);
  const isId = x => typeof x === 'string' && x !== '' && x.length <= 64;
  const isPosInt = n => Number.isSafeInteger(n) && n > 0;
  const isNonNegInt = n => Number.isSafeInteger(n) && n >= 0;

  function validCurrency(code) {
    try { new Intl.NumberFormat('en', { style: 'currency', currency: code }); return /^[A-Z]{3}$/.test(code); }
    catch (e) { return false; }
  }

  // ---------- Parts ----------
  const EXPENSE_PARTS = ['description', 'date', 'categoryId', 'money'];
  const PAYMENT_PARTS = ['money', 'date'];

  function partsOf(kind, r) {
    if (kind === 'expense') {
      return {
        description: r.description, date: r.date || '', categoryId: r.categoryId || null,
        money: { amount: r.amount, payers: r.payers, split: r.split },
      };
    }
    return { money: { from: r.from, to: r.to, amount: r.amount }, date: r.date || '' };
  }

  function changedParts(kind, oldRec, newRec) {
    const a = partsOf(kind, oldRec), b = partsOf(kind, newRec), out = {};
    Object.keys(b).forEach(k => { if (!same(a[k], b[k])) out[k] = b[k]; });
    return out;
  }

  // Builds the op for saving a record. Returns null when nothing changed.
  // Edits carry only the changed parts, plus the server time of each part when the edit began.
  function putOp(kind, oldRec, newRec, opId) {
    const t = kind + '.put';
    if (!oldRec) return { opId, t, id: newRec.id, create: true, createdAt: newRec.createdAt, parts: partsOf(kind, newRec), base: {} };
    const parts = changedParts(kind, oldRec, newRec);
    if (!Object.keys(parts).length) return null;
    const base = {};
    Object.keys(parts).forEach(k => { base[k] = (oldRec.at && oldRec.at[k]) || null; });
    return { opId, t, id: newRec.id, create: false, parts, base };
  }

  // ---------- Applying ops ----------
  // ctx.ts is the server time (null while an op is still waiting to be sent). ctx.by is the user.
  function listFor(data, kind) { return kind === 'expense' ? data.expenses : data.payments; }

  function applyPut(data, kind, op, ctx) {
    const list = listFor(data, kind);
    let rec = list.find(r => r.id === op.id);
    if (!rec) {
      if (!op.create) return;                      // edit of a record this device has never seen
      rec = { id: op.id, createdAt: op.createdAt || ctx.ts || new Date(0).toISOString(), deletedAt: null, at: {}, by: {} };
      list.push(rec);
    } else if (rec.deletedAt) {
      return;                                      // a delete beats an edit
    }
    Object.keys(op.parts).forEach(k => {
      const v = op.parts[k];
      if (k === 'money') {
        if (kind === 'expense') { rec.amount = v.amount; rec.payers = clone(v.payers); rec.split = clone(v.split); }
        else { rec.from = v.from; rec.to = v.to; rec.amount = v.amount; }
      } else if (k === 'categoryId') rec.categoryId = v || null;
      else rec[k] = v;
      rec.at[k] = ctx.ts; rec.by[k] = ctx.by || null;
    });
  }

  function applyOp(data, op, ctx) {
    ctx = ctx || { ts: null, by: null };
    switch (op.t) {
      case 'expense.put': applyPut(data, 'expense', op, ctx); break;
      case 'payment.put': applyPut(data, 'payment', op, ctx); break;
      case 'expense.delete': case 'payment.delete': {
        const r = listFor(data, op.t.split('.')[0]).find(x => x.id === op.id);
        if (r && !r.deletedAt) r.deletedAt = ctx.ts || op.at || new Date().toISOString();
        break;
      }
      case 'expense.restore': case 'payment.restore': {
        const r = listFor(data, op.t.split('.')[0]).find(x => x.id === op.id);
        // Items deleted more than RESTORE_DAYS ago cannot be restored.
        if (r && r.deletedAt && (ctx.ts ? Date.parse(ctx.ts) : Date.now()) - Date.parse(r.deletedAt) > RESTORE_DAYS * DAY_MS) break;
        if (r) r.deletedAt = null;
        break;
      }
      case 'person.add':
        if (!data.people.some(p => p.id === op.id)) data.people.push({ id: op.id, name: op.name, position: op.position, archived: false, at: {}, by: {} });
        break;
      case 'person.rename': {
        const p = data.people.find(x => x.id === op.id);
        if (p) { p.name = op.name; p.at.name = ctx.ts; p.by.name = ctx.by || null; }
        break;
      }
      case 'person.archive': {
        const p = data.people.find(x => x.id === op.id);
        if (p) p.archived = !!op.archived;
        break;
      }
      case 'cat.add':
        if (!data.categories.some(c => c.id === op.id)) data.categories.push({ id: op.id, name: op.name, emoji: op.emoji, archived: false });
        break;
      case 'cat.archive': {
        const c = data.categories.find(x => x.id === op.id);
        if (c) c.archived = !!op.archived;
        break;
      }
      case 'trip.set':
        if (typeof op.name === 'string' && op.name) data.name = op.name;
        if (op.currency && !hasEntries(data) && validCurrency(op.currency)) data.currency = op.currency;
        break;
    }
    return data;
  }

  // What this device shows: the last server copy with every unsent op applied on top.
  function replay(base, ops) {
    const d = clone(base);
    (ops || []).forEach(op => applyOp(d, op, { ts: null, by: null }));
    return d;
  }

  // ---------- Views ----------
  const byPosition = (a, b) => (a.position - b.position) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  // Shape the money module expects: people in one fixed order, no deleted entries.
  function view(data) {
    return {
      id: data.id, name: data.name, currency: data.currency, createdAt: data.createdAt,
      people: data.people.slice().sort(byPosition),
      categories: data.categories,
      expenses: data.expenses.filter(e => !e.deletedAt),
      payments: data.payments.filter(p => !p.deletedAt),
    };
  }

  // The currency is fixed once any entry exists, including deleted ones that could be restored.
  const hasEntries = d => d.expenses.length > 0 || d.payments.length > 0;

  function deletedRecent(data, now) {
    const limit = (now || Date.now()) - RESTORE_DAYS * DAY_MS;
    const f = (kind, list) => list.filter(r => r.deletedAt && Date.parse(r.deletedAt) >= limit).map(r => ({ kind, rec: r }));
    return f('expense', data.expenses).concat(f('payment', data.payments))
      .sort((a, b) => b.rec.deletedAt.localeCompare(a.rec.deletedAt));
  }

  // Payments with the same from, to and amount recorded within a day of an earlier one.
  function duplicatePayments(v) {
    const flagged = new Set();
    const list = v.payments.slice().sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0));
    list.forEach((p, i) => {
      for (let j = 0; j < i; j++) {
        const q = list[j];
        if (q.from === p.from && q.to === p.to && q.amount === p.amount
          && Math.abs((Date.parse(p.createdAt) || 0) - (Date.parse(q.createdAt) || 0)) <= DAY_MS) { flagged.add(p.id); break; }
      }
    });
    return flagged;
  }

  const pendingIds = ops => new Set((ops || []).map(o => o.id).filter(Boolean));

  // Balances, settle-up and totals as one comparable string. Used by the migration check.
  function fingerprint(data) {
    const v = view(data), bal = M.balances(v);
    return stable({ bal, settle: M.settleUp(v.people, bal), total: M.tripTotal(v), cats: M.categoryTotals(v), cur: v.currency });
  }

  // ---------- Normalising ----------
  // Never drops anything. Entries that cannot be read go to the quarantine list instead.
  // People that entries point to but that are missing are added as archived placeholders.
  function normaliseTrip(raw) {
    const quarantine = [], warnings = [];
    if (!isObj(raw) || !isId(raw.id)) return { trip: null, quarantine: [{ kind: 'trip', item: raw, reason: 'Trip has no usable id.' }], warnings };
    const q = (kind, item, reason) => quarantine.push({ tripId: raw.id, kind, item, reason });
    const list = x => (Array.isArray(x) ? x : []);

    const people = [], seenP = new Set();
    const rawPeople = list(raw.people);
    const hasPos = rawPeople.some(p => isObj(p) && Number.isFinite(p.position));
    rawPeople.forEach((p, i) => {
      if (!isObj(p) || !isId(p.id) || typeof p.name !== 'string') return q('person', p, 'Person is not readable.');
      if (seenP.has(p.id)) return q('person', p, 'Duplicate person id.');
      seenP.add(p.id);
      people.push({ id: p.id, name: p.name, position: hasPos && Number.isFinite(p.position) ? p.position : i, archived: !!p.archived, at: {}, by: {} });
    });

    const categories = [], seenC = new Set();
    list(raw.categories).forEach(c => {
      if (!isObj(c) || !isId(c.id) || typeof c.name !== 'string' || typeof c.emoji !== 'string') return q('category', c, 'Category is not readable.');
      if (seenC.has(c.id)) return q('category', c, 'Duplicate category id.');
      seenC.add(c.id);
      categories.push({ id: c.id, name: c.name, emoji: c.emoji, archived: !!c.archived });
    });

    const expenses = [], seenE = new Set();
    list(raw.expenses).forEach(e => {
      const ok = isObj(e) && isId(e.id) && typeof e.description === 'string' && isPosInt(e.amount)
        && Array.isArray(e.payers) && e.payers.length > 0
        && e.payers.every(p => isObj(p) && isId(p.personId) && isNonNegInt(p.amount))
        && isObj(e.split) && SPLIT_MODES.includes(e.split.mode) && Array.isArray(e.split.parts)
        && e.split.parts.every(p => isObj(p) && isId(p.personId) && (e.split.mode === 'equal' || isNonNegInt(p.value)));
      if (!ok) return q('expense', e, 'Expense is not readable.');
      if (seenE.has(e.id)) return q('expense', e, 'Duplicate expense id.');
      seenE.add(e.id);
      expenses.push({
        id: e.id, createdAt: typeof e.createdAt === 'string' ? e.createdAt : new Date(0).toISOString(),
        description: e.description, amount: e.amount, date: typeof e.date === 'string' ? e.date : '',
        categoryId: isId(e.categoryId) ? e.categoryId : null,
        payers: e.payers.map(p => ({ personId: p.personId, amount: p.amount })),
        split: { mode: e.split.mode, parts: e.split.parts.map(p => (e.split.mode === 'equal' ? { personId: p.personId } : { personId: p.personId, value: p.value })) },
        deletedAt: null, at: {}, by: {},
      });
    });

    const payments = [], seenY = new Set();
    list(raw.payments).forEach(p => {
      const ok = isObj(p) && isId(p.id) && isId(p.from) && isId(p.to) && isPosInt(p.amount);
      if (!ok) return q('payment', p, 'Payment is not readable.');
      if (seenY.has(p.id)) return q('payment', p, 'Duplicate payment id.');
      seenY.add(p.id);
      payments.push({
        id: p.id, createdAt: typeof p.createdAt === 'string' ? p.createdAt : new Date(0).toISOString(),
        from: p.from, to: p.to, amount: p.amount, date: typeof p.date === 'string' ? p.date : '', deletedAt: null, at: {}, by: {},
      });
    });

    const refs = new Set();
    expenses.forEach(e => { e.payers.forEach(p => refs.add(p.personId)); e.split.parts.forEach(p => refs.add(p.personId)); });
    payments.forEach(p => { refs.add(p.from); refs.add(p.to); });
    let pos = people.reduce((m, p) => Math.max(m, p.position), -1) + 1;
    refs.forEach(id => {
      if (!seenP.has(id)) { people.push({ id, name: 'Unknown person', position: pos++, archived: true, at: {}, by: {} }); warnings.push('Added a placeholder for a person that entries refer to.'); }
    });

    let currency = raw.currency;
    if (!validCurrency(currency)) { warnings.push(`Currency "${raw.currency}" is not valid. ${DEFAULT_CURRENCY} was used.`); currency = DEFAULT_CURRENCY; }

    return {
      trip: { id: raw.id, name: String(raw.name || 'Untitled trip'), currency, createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(), people, categories, expenses, payments },
      quarantine, warnings,
    };
  }

  // Ops that add whatever the server copy lacks (by id), people first. Existing entries are never changed.
  function missingOps(serverData, localData, uid) {
    const ops = [];
    const has = (list, id) => list.some(x => x.id === id);
    localData.people.forEach(p => { if (!has(serverData.people, p.id)) ops.push({ opId: uid(), t: 'person.add', id: p.id, name: p.name, position: p.position }); });
    localData.people.forEach(p => { if (p.archived && !has(serverData.people, p.id)) ops.push({ opId: uid(), t: 'person.archive', id: p.id, archived: true }); });
    localData.categories.forEach(c => { if (!has(serverData.categories, c.id)) ops.push({ opId: uid(), t: 'cat.add', id: c.id, name: c.name, emoji: c.emoji }); });
    localData.expenses.forEach(e => { if (!e.deletedAt && !has(serverData.expenses, e.id)) ops.push(putOp('expense', null, e, uid())); });
    localData.payments.forEach(p => { if (!p.deletedAt && !has(serverData.payments, p.id)) ops.push(putOp('payment', null, p, uid())); });
    return ops;
  }

  // Notes for the "Sam changed this while you were offline" message, taken from the server's reply.
  function conflictText(name) { return `${name || 'Another member'} changed this while you were offline.`; }

  return {
    DEFAULT_CURRENCY, SPLIT_MODES, RESTORE_DAYS, EXPENSE_PARTS, PAYMENT_PARTS,
    clone, stable, same, validCurrency, partsOf, changedParts, putOp, applyOp, replay, view, hasEntries,
    deletedRecent, duplicatePayments, pendingIds, fingerprint, normaliseTrip, missingOps, conflictText,
  };
})();

if (typeof module !== 'undefined') module.exports = { Core };
