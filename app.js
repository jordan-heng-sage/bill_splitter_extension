/* Tab: screens and events. Trip data rules live in merge.js, sending in sync.js. */
const CURRENCIES = ['AUD', 'NZD', 'USD', 'CAD', 'EUR', 'GBP', 'CHF', 'JPY', 'CNY', 'HKD', 'SGD', 'KRW', 'THB', 'IDR', 'MYR', 'PHP', 'VND', 'INR', 'AED', 'ZAR', 'SEK', 'NOK', 'DKK', 'MXN', 'BRL'];
const DEFAULT_CURRENCY = 'AUD';
const STARTER = [
  { id: 'food', name: 'Food', emoji: '🍽️' },
  { id: 'drinks', name: 'Drinks', emoji: '🍹' },
  { id: 'transport', name: 'Transport', emoji: '🚕' },
  { id: 'lodging', name: 'Lodging', emoji: '🏨' },
  { id: 'activities', name: 'Activities', emoji: '🎟️' },
  { id: 'shopping', name: 'Shopping', emoji: '🛍️' },
  { id: 'other', name: 'Other', emoji: '📦' },
];
const DEFAULT_EMOJI = '🏷️';

const uid = () => (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
  ? crypto.randomUUID()
  : Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

// ---------- State ----------
const app = document.getElementById('app');
const dlg = document.getElementById('dlg');
let store = null;          // everything saved on this phone (tab.store.v2)
let snapshot = null;       // { trip, at } or { error } when showing an old #view= link
const ui = { tab: 'expenses', filter: 'all' };
let form = null;           // state of the open expense or payment form
let dlgResolve = null;     // resolver for ask()
let swReg = null, updateReady = false;

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const fmt = (minor, trip) => Money.format(minor, trip.currency);

function save() {
  if (!Store.save(localStorage, store)) notice('Changes could not be saved on this device. Storage may be full or blocked.');
}
const curRec = () => (snapshot ? null : store.trips.find(t => t.id === store.activeTripId) || null);
// The trip as shown: the last server copy plus any unsent changes.
function curTrip() {
  if (snapshot) return snapshot.trip;
  const r = curRec();
  return r ? Store.view(r) : null;
}
const curData = () => { const r = curRec(); return r ? Store.data(r) : null; };
const canEdit = () => { const r = curRec(); return !!r && Store.canEdit(r); };
const isOwner = r => r && (r.mode === 'local' || r.mode === 'new' || r.role === 'owner');

const personName = (trip, id) => (trip.people.find(p => p.id === id) || { name: 'Unknown' }).name;
const allCategories = trip => STARTER.concat(trip.categories);
const findCategory = (trip, id) => allCategories(trip).find(c => c.id === id) || null;
const activePeople = (trip, keep) => trip.people.filter(p => !p.archived || (keep && keep.includes(p.id)));
const activeCategories = (trip, keep) => allCategories(trip).filter(c => !c.archived || c.id === keep);

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function niceDate(iso) {
  const [y, m, d] = String(iso || '').split('-').map(Number);
  if (!y || !m || !d) return '';
  const opts = { day: 'numeric', month: 'short' };
  if (y !== new Date().getFullYear()) opts.year = 'numeric';
  return new Intl.DateTimeFormat(undefined, opts).format(new Date(y, m - 1, d));
}
function currencyOptions(selected) {
  const list = CURRENCIES.includes(selected) ? CURRENCIES : [selected].concat(CURRENCIES);
  return list.map(c => `<option value="${c}"${c === selected ? ' selected' : ''}>${c}</option>`).join('');
}
function personOptions(trip, selected) {
  return activePeople(trip, [selected]).map(p => `<option value="${esc(p.id)}"${p.id === selected ? ' selected' : ''}>${esc(p.name)}${p.archived ? ' (archived)' : ''}</option>`).join('');
}

// Sends a change: direct trips change at once, shared trips queue it and try to send.
function dispatch(op) {
  const r = curRec();
  if (!r || !op || !Store.canEdit(r)) return;
  Store.commit(r, op);
  save(); render();
  if (r.mode === 'shared' || r.mode === 'new') Sync.kick();
}
const op = (t, extra) => Object.assign({ opId: uid(), t }, extra);

// Names of other members, for "edited by" and conflict notes.
function memberName(rec, userId) {
  const m = (rec.members || []).find(x => x.userId === userId);
  const p = m && m.personId && rec.base.people.find(x => x.id === m.personId);
  return p ? p.name : null;
}
function editedBy(rec, r) {
  if (!rec || !r.by || !r.at) return '';
  const me = (rec.members || []).find(m => m.isMe);
  let best = null;
  Object.keys(r.by).forEach(k => { if (r.by[k] && (!best || String(r.at[k]) > String(r.at[best]))) best = k; });
  if (!best || !me || r.by[best] === me.userId) return '';
  return `Edited by ${memberName(rec, r.by[best]) || 'another member'}`;
}

// ---------- Dialogs ----------
function showDialog(html) {
  dlg.innerHTML = html;
  if (!dlg.open) dlg.showModal();
  const first = dlg.querySelector('[autofocus]');
  if (first) first.focus();
}
function closeDialog() { if (dlg.open) dlg.close(); }
// The "X changed this while you were offline" note for the item in the open form.
function clashNote(rec, id) {
  const n = id && rec && rec.notes.find(x => x.id === id);
  return n ? `<p class="note">${esc(Core.conflictText(n.byName || memberName(rec, n.by)))}</p>` : '';
}
dlg.addEventListener('close', () => {
  if (dlg.open) return;
  const rec = curRec();
  if (form && form.id && rec && rec.notes.some(n => n.id === form.id)) { rec.notes = rec.notes.filter(n => n.id !== form.id); save(); render(); }
  form = null;
  if (dlgResolve) { const r = dlgResolve; dlgResolve = null; r(null); }
});
function ask(message, choices) {
  return new Promise(resolve => {
    showDialog(`<div class="sheet"><p>${esc(message)}</p><div class="actions">${choices.map(c =>
      `<button type="button" class="btn ${c.kind || ''}" data-action="choice" data-value="${esc(c.value)}">${esc(c.label)}</button>`).join('')}</div></div>`);
    dlgResolve = resolve;
  });
}
const notice = message => ask(message, [{ label: 'OK', value: 'ok', kind: 'primary' }]);
const confirmBox = (message, label, kind) => ask(message, [{ label: 'Cancel', value: 'no' }, { label, value: 'yes', kind: kind || 'primary' }]).then(v => v === 'yes');

function promptText(title, value, label) {
  return new Promise(resolve => {
    showDialog(`<form class="sheet" data-form="prompt"><h2>${esc(title)}</h2>
      <label>${esc(label || 'Name')}<input name="text" required maxlength="40" value="${esc(value || '')}" autofocus></label>
      <div class="actions"><button type="button" class="btn" data-action="close">Cancel</button><button class="btn primary">Save</button></div></form>`);
    dlgResolve = resolve;
  });
}

function friendlyError(e) {
  const m = (e && e.message) || '';
  if (/APP_TOO_OLD/.test(m)) return 'Please update the app.';
  if (/BAD_CODE/.test(m)) return 'That invite link is not valid, or it has been replaced. Ask for a new one.';
  if (/LAST_OWNER/.test(m)) return 'There must be at least one owner. Make someone else an owner first.';
  if (/NOT_OWNER/.test(m)) return 'Only an owner can do that.';
  if (/CANNOT_REMOVE/.test(m)) return 'That device cannot be removed. Owners must step down first.';
  if (/captcha|turnstile/i.test(m)) return 'The security check did not pass. Please try again.';
  if (/NOT_MEMBER/.test(m)) return 'You are not a member of this trip.';
  if (e && e.kind === 'paused') return 'The server is paused. Ask the trip owner to resume it.';
  if (e && (e.kind === 'offline' || e.kind === 'unreachable')) return "Can't reach the server right now. Try again when you are online.";
  return m || 'Something went wrong.';
}

// ---------- Connecting (sign-in with a CAPTCHA) ----------
let tsLoading = null;
function loadTurnstile() {
  if (window.turnstile) return Promise.resolve();
  if (!tsLoading) {
    tsLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      s.onload = resolve; s.onerror = () => { tsLoading = null; reject(new Error('offline')); };
      document.head.appendChild(s);
    });
  }
  return tsLoading;
}

// Resolves true once this phone has a session. Shows the CAPTCHA only when one is needed.
async function ensureSession() {
  if (!Sync.available()) { await notice('Sharing is not set up in this copy of the app.'); return false; }
  if (await Sync.hasSession()) return true;
  if (!navigator.onLine) { await notice('Connect to the internet to join or share a trip.'); return false; }
  const site = (window.TAB_CONFIG || {}).TURNSTILE_SITE_KEY;
  if (!site) { await notice('Sharing is not fully set up: the Turnstile site key is missing.'); return false; }
  try { await loadTurnstile(); } catch (e) { await notice("Can't reach the security check. Try again when you are online."); return false; }
  return new Promise(resolve => {
    showDialog(`<div class="sheet"><h2>Quick check</h2><p class="muted small">This confirms you are a person before this phone connects.</p>
      <div id="ts-box" class="ts-box"></div><p class="err" id="ts-err"></p>
      <div class="actions"><button type="button" class="btn" data-action="close">Cancel</button></div></div>`);
    dlgResolve = () => resolve(false);
    window.turnstile.render('#ts-box', {
      sitekey: site,
      callback: async token => {
        try {
          await Sync.signIn(token);
          dlgResolve = null; closeDialog(); resolve(true);
        } catch (e) { const el = document.getElementById('ts-err'); if (el) el.textContent = friendlyError(e); }
      },
    });
  });
}

// ---------- Export and import ----------
function plainTrip(trip) {
  return {
    id: trip.id, name: trip.name, currency: trip.currency, createdAt: trip.createdAt,
    people: trip.people.map(p => ({ id: p.id, name: p.name, position: p.position, archived: !!p.archived })),
    categories: trip.categories.map(c => ({ id: c.id, name: c.name, emoji: c.emoji, archived: !!c.archived })),
    expenses: trip.expenses.map(e => ({ id: e.id, createdAt: e.createdAt, description: e.description, amount: e.amount, date: e.date, categoryId: e.categoryId, payers: e.payers, split: e.split })),
    payments: trip.payments.map(p => ({ id: p.id, createdAt: p.createdAt, from: p.from, to: p.to, amount: p.amount, date: p.date })),
  };
}
function download(name, obj) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' }));
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function exportTrips(recs) {
  download(`tab-backup-${today()}.json`, { app: 'tab', version: 1, exportedAt: new Date().toISOString(), trips: recs.map(r => plainTrip(Store.view(r))), unreadable: store.quarantine });
}

async function importFile(file) {
  let trips;
  try {
    const data = JSON.parse(await file.text());
    trips = Array.isArray(data) ? data : data && data.trips;
    if (!Array.isArray(trips)) throw new Error('no trips');
  } catch (e) { await notice('This file is not a valid Tab backup.'); return; }

  const counts = { added: 0, merged: 0, replaced: 0, skipped: 0, unreadable: 0 };
  for (const raw of trips) {
    const r = Core.normaliseTrip(raw);
    Store.addQuarantine(store, r.quarantine);
    counts.unreadable += r.quarantine.length;
    if (!r.trip) { counts.skipped++; continue; }
    const t = r.trip, have = store.trips.find(x => x.id === t.id);
    if (!have) { store.trips.push(Store.newRec(t, Sync.configured() ? 'new' : 'local')); counts.added++; continue; }
    const mergeOps = () => Core.missingOps(Store.data(have), t, uid);
    if (have.mode === 'shared') {
      // Shared trips only take new entries from a backup. They are never replaced.
      mergeOps().forEach(o => Store.commit(have, o)); counts.merged++;
    } else if (have.mode === 'local' || have.mode === 'new') {
      const choice = await ask(`The trip "${have.base.name}" already exists on this device. Merge the backup into it, or replace it with the backup?`, [
        { label: 'Merge', value: 'merge' }, { label: 'Replace', value: 'replace', kind: 'danger' }]);
      if (choice === 'merge') { mergeOps().forEach(o => Store.commit(have, o)); counts.merged++; }
      else if (choice === 'replace') { have.base = t; counts.replaced++; }
      else counts.skipped++;
    } else counts.skipped++;
  }
  if (!curRec() && store.trips.length) store.activeTripId = store.trips[0].id;
  save(); render(); Sync.kick();
  const parts = [];
  if (counts.added) parts.push(`${counts.added} added`);
  if (counts.merged) parts.push(`${counts.merged} merged`);
  if (counts.replaced) parts.push(`${counts.replaced} replaced`);
  if (counts.skipped) parts.push(`${counts.skipped} skipped`);
  let msg = parts.length ? `Import complete: ${parts.join(', ')}.` : 'The backup contained no trips.';
  if (counts.unreadable) msg += ` ${plural(counts.unreadable, 'entry', 'entries')} could not be read and ${counts.unreadable === 1 ? 'was' : 'were'} kept aside, not deleted.`;
  await notice(msg);
}

// ---------- Old read-only share links ----------
function fromB64url(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function unpackTrip(data) {
  const stream = new Blob([fromB64url(data)]).stream().pipeThrough(new DecompressionStream('deflate'));
  const obj = JSON.parse(await new Response(stream).text());
  const r = Core.normaliseTrip(obj && obj.trip);
  if (!r.trip) throw new Error('bad snapshot');
  return { trip: Core.view(r.trip), at: obj.at };
}

// ---------- Rendering ----------
function render() {
  try { draw(); }
  catch (e) { console.error(e); app.innerHTML = '<header class="top"><span class="brand">Tab</span></header><div class="card empty">Something went wrong showing this trip. Reload the page, or open Settings and export a backup.</div>'; }
}
function stripHtml() {
  let html = '';
  if (updateReady) html += '<button type="button" class="update-bar" data-action="apply-update">Update ready – tap to reload</button>';
  const s = snapshot || !store ? null : Sync.status();
  if (s) html += `<div class="strip ${esc(s.kind)}" role="status">${esc(s.text)}</div>`;
  else if (store && Sync.available() && store.trips.some(t => t.mode === 'new' || t.mode === 'shared') && !Sync.signedIn()) {
    html += '<div class="strip" role="status">Not connected yet. <button type="button" class="link" data-action="connect">Connect to sync</button></div>';
  }
  return html;
}
function updateStrip() { const el = document.getElementById('strip'); if (el) el.innerHTML = stripHtml(); }

function draw() {
  if (snapshot) {
    app.innerHTML = `<div id="strip">${stripHtml()}</div><header class="top"><span class="brand">Tab</span></header>` + (snapshot.error
      ? '<div class="card empty">This share link could not be opened. Ask for a new link.</div>'
      : renderShared());
    return;
  }
  let rec = curRec();
  if (!rec && store.trips.length) { store.activeTripId = store.trips[0].id; rec = store.trips[0]; }
  app.innerHTML = `<div id="strip">${stripHtml()}</div>` + renderTopBar() + renderQuarantine() + (rec ? renderTrip(rec) : renderWelcome());
}

function renderQuarantine() {
  const n = store.quarantine.length;
  return n ? `<div class="banner">${plural(n, 'entry', 'entries')} could not be read and ${n === 1 ? 'was' : 'were'} kept aside, not deleted.
    <button type="button" class="link" data-action="export-unreadable">Export them</button>
    <button type="button" class="link" data-action="dismiss-unreadable">Dismiss</button></div>` : '';
}

function renderTopBar() {
  const picker = store.trips.length
    ? `<select data-change="switch-trip" aria-label="Current trip">${store.trips.map(t =>
        `<option value="${esc(t.id)}"${t.id === store.activeTripId ? ' selected' : ''}>${esc(t.base.name)}</option>`).join('')}</select>`
    : '<span class="grow"></span>';
  return `<header class="top"><span class="brand">Tab</span>${picker}
    <button type="button" class="btn icon-btn" data-action="new-trip" aria-label="New trip" title="New trip">+</button>
    <button type="button" class="btn icon-btn" data-action="menu" aria-label="Settings" title="Settings">⋯</button></header>`;
}

function renderWelcome() {
  return `<div class="card empty"><h2>No trips yet</h2><p>Create a trip, add the people on it, then log expenses as you go.</p>
    <button type="button" class="btn primary" data-action="new-trip">Create a trip</button></div>`;
}

function renderShared() {
  const { trip, at } = snapshot;
  const d = new Date(at);
  const when = isNaN(d) ? 'an unknown time' : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(d);
  return `<div class="banner">View only · snapshot from ${esc(when)}</div>` + renderTripBody(null, trip, true);
}

function modeLabel(rec) {
  return { local: 'On this phone only', new: 'Waiting to upload', shared: 'Shared', readonly: 'Read-only copy', foreign: 'Shared trip' }[rec.mode];
}

function accessBanner(rec) {
  if (rec.mode === 'readonly') {
    const unsent = rec.ops.length;
    return `<div class="banner">${rec.lostReason === 'removed' ? 'You no longer have access to this trip.' : 'This is a read-only copy.'}
      ${unsent ? `${plural(unsent, 'change', 'changes')} not sent.` : ''}
      <button type="button" class="link" data-action="export-trip">Export</button>
      <button type="button" class="link" data-action="forget-trip">Remove from this phone</button></div>`;
  }
  if (rec.mode === 'foreign') {
    return `<div class="banner">Shared trip – ask for the invite link. Your copy stays here, read-only, until you join.
      <button type="button" class="link" data-action="export-trip">Export</button></div>`;
  }
  if (rec.syncError) return `<div class="banner">This trip could not be sent: ${esc(friendlyError({ message: rec.syncError }))}</div>`;
  const rejected = rec.notes.filter(n => n.rejected);
  if (rejected.length) {
    return `<div class="banner">${plural(rejected.length, 'change was', 'changes were')} not accepted by the server.
      <button type="button" class="link" data-action="dismiss-rejected">Dismiss</button></div>`;
  }
  return '';
}

function renderTrip(rec) {
  const trip = Store.view(rec);
  return accessBanner(rec) + renderTripBody(rec, trip, false);
}

function renderTripBody(rec, trip, snapshotMode) {
  const ro = snapshotMode || !rec || !Store.canEdit(rec);
  const shareable = rec && (rec.mode === 'shared' || rec.mode === 'new');
  const tabs = [['expenses', 'Expenses'], ['summary', 'Summary']].concat(snapshotMode ? [] : [['trip', 'Trip']]);
  if (snapshotMode && ui.tab === 'trip') ui.tab = 'expenses';
  const body = ui.tab === 'summary' ? renderSummary(rec, trip, ro) : ui.tab === 'trip' ? renderTripTab(rec, trip) : renderExpenses(rec, trip, ro);
  return `<section class="card">
      <div class="trip-head"><div><h1>${esc(trip.name)}</h1>
        <div class="muted small">${esc(trip.currency)} · ${plural(trip.people.filter(p => !p.archived).length, 'person', 'people')}${rec ? ' · ' + esc(modeLabel(rec)) : ''}</div></div>
        ${shareable ? '<button type="button" class="btn small" data-action="invite">Invite</button>' : ''}</div>
      <div class="total">${fmt(Money.tripTotal(trip), trip)}</div><div class="muted small">Trip total</div>
      ${rec ? renderOwe(rec, trip) : ''}
    </section>
    <nav class="tabs" role="tablist">${tabs.map(([k, label]) =>
      `<button type="button" role="tab" aria-selected="${ui.tab === k}" data-action="tab" data-tab="${k}">${label}</button>`).join('')}</nav>
    ${body}`;
}

// "You owe" line, using the person this phone is set to.
function renderOwe(rec, trip) {
  if (!rec.myPersonId || !trip.people.some(p => p.id === rec.myPersonId)) return '';
  const n = (Money.balances(trip)[rec.myPersonId] || { net: 0 }).net;
  if (!n) return '<div class="owe muted small">You are square.</div>';
  return `<div class="owe ${n > 0 ? 'pos' : 'neg'}">${n > 0 ? 'You are owed ' : 'You owe '}${fmt(Math.abs(n), trip)}</div>`;
}

function renderExpenses(rec, trip, ro) {
  let top = '';
  const active = activePeople(trip);
  if (!ro) {
    top = active.length
      ? `<div class="toolbar"><button type="button" class="btn primary" data-action="add-expense">Add expense</button>
          <button type="button" class="btn" data-action="add-payment"${active.length < 2 ? ' disabled' : ''}>Add payment</button></div>`
      : `<div class="card empty">Add the people on this trip before logging expenses.<br><br>
          <button type="button" class="btn primary" data-action="tab" data-tab="trip">Add people</button></div>`;
  }
  if (ui.filter !== 'all' && !findCategory(trip, ui.filter)) ui.filter = 'all';
  const filter = `<select data-change="filter" aria-label="Filter by category">
      <option value="all">All categories</option>
      ${allCategories(trip).map(c => `<option value="${esc(c.id)}"${ui.filter === c.id ? ' selected' : ''}>${esc(c.emoji)} ${esc(c.name)}</option>`).join('')}
    </select>`;
  const pending = rec ? Core.pendingIds(rec.ops) : new Set();
  const dups = Core.duplicatePayments(trip);
  const items = trip.expenses
    .filter(e => ui.filter === 'all' || e.categoryId === ui.filter)
    .map(e => ({ date: e.date || '', created: e.createdAt || '', html: expenseItem(rec, trip, e, ro, pending) }))
    .concat(ui.filter === 'all' ? trip.payments.map(p => ({ date: p.date || '', created: p.createdAt || '', html: paymentItem(rec, trip, p, ro, pending, dups) })) : [])
    .sort((a, b) => b.date.localeCompare(a.date) || b.created.localeCompare(a.created));
  const list = items.length
    ? `<ul class="list">${items.map(i => `<li>${i.html}</li>`).join('')}</ul>`
    : `<div class="empty">${ui.filter === 'all' ? 'No expenses yet.' : 'No expenses in this category.'}</div>`;
  return top + `<div class="toolbar">${filter}</div>` + list;
}

function itemFlags(rec, r, pending, extra) {
  if (!rec) return extra || '';
  let html = '';
  if (rec.mode === 'readonly' && pending.has(r.id)) html += '<span class="flag info">not sent</span>';
  rec.notes.filter(n => n.id === r.id).slice(0, 1).forEach(n => {
    html += `<span class="flag info">${esc(Core.conflictText(n.byName || memberName(rec, n.by)))}</span>`;
  });
  const by = editedBy(rec, r);
  if (by) html += `<span class="flag info">${esc(by)}</span>`;
  return html + (extra || '');
}

function expenseItem(rec, trip, e, ro, pending) {
  const cat = findCategory(trip, e.categoryId);
  const meta = [niceDate(e.date), cat ? cat.name : '', 'Paid by ' + e.payers.map(p => personName(trip, p.personId)).join(', ')].filter(Boolean).join(' · ');
  const dot = pending.has(e.id) && rec && rec.mode !== 'readonly' ? '<span class="dot" role="img" aria-label="Not sent yet" title="Not sent yet"></span>' : '';
  const inner = `<span class="em" aria-hidden="true">${cat ? esc(cat.emoji) : '🧾'}</span>
    <span class="body"><span class="title">${esc(e.description)}${dot}</span><span class="meta">${esc(meta)}</span>${itemFlags(rec, e, pending)}</span>
    <span class="amt">${fmt(e.amount, trip)}</span>`;
  return ro ? `<div class="item">${inner}</div>` : `<button type="button" class="item" data-action="edit-expense" data-id="${esc(e.id)}">${inner}</button>`;
}

function paymentItem(rec, trip, p, ro, pending, dups) {
  const meta = ['Repayment', niceDate(p.date)].filter(Boolean).join(' · ');
  const dot = pending.has(p.id) && rec && rec.mode !== 'readonly' ? '<span class="dot" role="img" aria-label="Not sent yet" title="Not sent yet"></span>' : '';
  const dupFlag = dups.has(p.id) && !ro
    ? `<span class="flag">Looks like this was recorded twice<button type="button" class="link" data-action="delete-dup" data-id="${esc(p.id)}">Delete</button></span>` : '';
  const inner = `<span class="em" aria-hidden="true">⇄</span>
    <span class="body"><span class="title">${esc(personName(trip, p.from))} paid ${esc(personName(trip, p.to))}${dot}</span><span class="meta">${esc(meta)}</span>${itemFlags(rec, p, pending)}</span>
    <span class="amt">${fmt(p.amount, trip)}</span>`;
  // The duplicate delete sits outside the edit button so each is a separate control.
  if (ro) return `<div class="item payment">${inner}</div>`;
  return `<div class="item payment" style="padding:0;display:block"><button type="button" class="item payment" style="margin:0;border:0" data-action="edit-payment" data-id="${esc(p.id)}">${inner}</button>${dupFlag ? `<div style="padding:0 12px 10px">${dupFlag}</div>` : ''}</div>`;
}

function renderSummary(rec, trip, ro) {
  const bal = Money.balances(trip);
  const netCell = n => `<td class="${n > 0 ? 'pos' : n < 0 ? 'neg' : ''}">${n > 0 ? '+' : ''}${fmt(n, trip)}</td>`;
  const peopleRows = trip.people.map(p => {
    const b = bal[p.id];
    return `<tr><td>${esc(p.name)}${p.archived ? ' <span class="tag muted small">(archived)</span>' : ''}</td><td>${fmt(b.paid, trip)}</td><td>${fmt(b.share, trip)}</td>${netCell(b.net)}</tr>`;
  }).join('');
  const peopleCard = `<section class="card"><h2>People</h2>${trip.people.length
    ? `<table><thead><tr><th>Person</th><th>Paid</th><th>Share</th><th>Net</th></tr></thead><tbody>${peopleRows}</tbody></table>
       <p class="note">Net includes repayments. A positive net means the person is owed money. Archived people stay in the totals.</p>`
    : '<p class="muted">No people yet.</p>'}</section>`;

  const totals = Money.categoryTotals(trip);
  const catRows = allCategories(trip).filter(c => totals[c.id])
    .map(c => `<tr><td>${esc(c.emoji)} ${esc(c.name)}</td><td>${fmt(totals[c.id], trip)}</td></tr>`)
    .concat(totals[''] ? [`<tr><td>No category</td><td>${fmt(totals[''], trip)}</td></tr>`] : []).join('');
  const catCard = `<section class="card"><h2>Spent by category</h2>${catRows
    ? `<table><thead><tr><th>Category</th><th>Spent</th></tr></thead><tbody>${catRows}</tbody></table>`
    : '<p class="muted">No spending yet.</p>'}</section>`;

  const transfers = Money.settleUp(trip.people, bal);
  const settleCard = `<section class="card"><h2>Settle up</h2>${transfers.length
    ? transfers.map(t => `<div class="transfer"><div class="body"><strong>${esc(personName(trip, t.from))}</strong> pays
        <strong>${esc(personName(trip, t.to))}</strong> ${fmt(t.amount, trip)}</div>
        ${ro ? '' : `<button type="button" class="btn small" data-action="mark-paid" data-from="${esc(t.from)}" data-to="${esc(t.to)}" data-amount="${t.amount}">Mark as paid</button>`}</div>`).join('')
    : '<p class="muted">Everyone is square.</p>'}</section>`;
  return peopleCard + catCard + settleCard;
}

function renderTripTab(rec, trip) {
  if (!Store.canEdit(rec)) {
    return `<section class="card"><h2>This copy</h2><p class="muted small">${rec.mode === 'foreign'
      ? 'Ask a member of this trip for the invite link. Open it on this phone to join.'
      : 'You can still read and export this trip.'}</p>
      <div class="actions"><button type="button" class="btn" data-action="export-trip">Export</button>
      <button type="button" class="btn danger" data-action="forget-trip">Remove from this phone</button></div></section>`;
  }
  const data = Store.data(rec), shared = rec.mode === 'shared' || rec.mode === 'new';
  const locked = Core.hasEntries(data);
  const details = `<section class="card"><h2>Trip details</h2>
    <form data-form="trip-details">
      <label>Name<input name="name" required maxlength="80" value="${esc(trip.name)}"></label>
      <label>Currency<select name="currency"${locked || !isOwner(rec) ? ' disabled' : ''}>${currencyOptions(trip.currency)}</select></label>
      ${locked ? '<p class="note">The currency is fixed once the trip has expenses or payments.</p>' : ''}
      <div class="actions"><button class="btn primary">Save details</button></div>
    </form></section>`;

  const me = shared || rec.myPersonId ? `<section class="card"><h2>This phone is</h2>
    <label>I'm<select data-change="my-person"><option value="">Not chosen</option>${activePeople(trip, [rec.myPersonId]).map(p =>
      `<option value="${esc(p.id)}"${p.id === rec.myPersonId ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}<option value="__new">I'm not listed</option></select></label>
    <p class="note">Used for the default payer and the "you owe" line. It does not change what you can do.</p></section>` : '';

  const people = `<section class="card"><h2>People</h2>
    <div class="chips">${trip.people.filter(p => !p.archived).map(p => `<span class="chip">${esc(p.name)}
      <button type="button" data-action="rename-person" data-id="${esc(p.id)}" aria-label="Rename ${esc(p.name)}" title="Rename">✎</button>
      <button type="button" data-action="archive-person" data-id="${esc(p.id)}" aria-label="Archive ${esc(p.name)}" title="Archive">×</button></span>`).join('') || '<span class="muted">No people yet.</span>'}</div>
    ${trip.people.some(p => p.archived) ? `<p class="note">Archived (hidden from new expenses, still counted in balances)</p><div class="chips">${trip.people.filter(p => p.archived).map(p => `<span class="chip archived">${esc(p.name)}
      <button type="button" data-action="restore-person" data-id="${esc(p.id)}" aria-label="Restore ${esc(p.name)}" title="Restore">↺</button></span>`).join('')}</div>` : ''}
    <form class="inline-form" data-form="add-person"><input name="name" placeholder="Name" maxlength="40" aria-label="Person's name" required>
      <button class="btn primary">Add</button></form></section>`;

  const customActive = trip.categories.filter(c => !c.archived), customOld = trip.categories.filter(c => c.archived);
  const categories = `<section class="card"><h2>Categories</h2>
    <div class="chips">${STARTER.map(c => `<span class="chip fixed">${esc(c.emoji)} ${esc(c.name)}</span>`).join('')}
    ${customActive.map(c => `<span class="chip">${esc(c.emoji)} ${esc(c.name)}
      <button type="button" data-action="archive-category" data-id="${esc(c.id)}" aria-label="Archive ${esc(c.name)}" title="Archive">×</button></span>`).join('')}</div>
    ${customOld.length ? `<p class="note">Archived</p><div class="chips">${customOld.map(c => `<span class="chip archived">${esc(c.emoji)} ${esc(c.name)}
      <button type="button" data-action="restore-category" data-id="${esc(c.id)}" aria-label="Restore ${esc(c.name)}" title="Restore">↺</button></span>`).join('')}</div>` : ''}
    <form class="inline-form" data-form="add-category">
      <input class="emoji" name="emoji" placeholder="${DEFAULT_EMOJI}" maxlength="8" aria-label="Emoji (optional)">
      <input name="name" placeholder="New category" maxlength="30" aria-label="Category name" required>
      <button class="btn primary">Add</button></form>
    <p class="note">Custom categories belong to this trip only.</p></section>`;

  const deleted = Core.deletedRecent(data);
  const recent = deleted.length ? `<section class="card"><h2>Recently deleted</h2>
    <p class="note">Anyone on the trip can restore these for ${Core.RESTORE_DAYS} days.</p>
    ${deleted.map(({ kind, rec: r }) => `<div class="row"><span class="grow">${kind === 'expense' ? esc(r.description) + ' · ' + fmt(r.amount, trip)
      : esc(personName(trip, r.from)) + ' paid ' + esc(personName(trip, r.to)) + ' · ' + fmt(r.amount, trip)}</span>
      <button type="button" class="btn small" data-action="restore-entry" data-kind="${kind}" data-id="${esc(r.id)}">Restore</button></div>`).join('')}</section>` : '';

  const members = rec.mode === 'shared' ? renderMembers(rec, trip) : '';

  const owner = isOwner(rec);
  const protect = rec.mode === 'shared' && owner && Sync.available() ? `<section class="card"><h2>Protect my owner access</h2>
    <p class="muted small">Link an email address to this phone so you can recover owner access if the phone is lost. Optional.</p>
    <button type="button" class="btn" data-action="protect">Protect my owner access</button></section>` : '';

  const leaveBtn = rec.mode === 'shared' ? '<button type="button" class="btn" data-action="leave-trip">Leave trip</button>' : '';
  const danger = `<section class="card"><h2>${shared ? 'Leave or delete' : 'Delete trip'}</h2>
    <p class="muted small">${shared ? 'Leaving removes the trip from this phone. Entries you added stay in the trip.' : 'Removes this trip and everything in it from this device.'}</p>
    <div class="actions">${leaveBtn}${owner ? `<button type="button" class="btn danger" data-action="delete-trip">Delete trip${shared ? ' for everyone' : ''}</button>` : ''}</div></section>`;

  return details + me + people + categories + recent + members + protect + danger;
}

function renderMembers(rec, trip) {
  const owner = isOwner(rec), owners = rec.members.filter(m => m.role === 'owner').length;
  const rows = rec.members.map(m => {
    const label = memberName(rec, m.userId) || m.device || 'Member';
    const btns = [];
    if (owner && !m.isMe && m.role === 'member') {
      btns.push(`<button type="button" class="btn small" data-action="promote" data-user="${esc(m.userId)}">Make owner</button>`);
      btns.push(`<button type="button" class="btn small danger" data-action="remove-member" data-user="${esc(m.userId)}">Remove</button>`);
    }
    if (owner && m.isMe && owners > 1) btns.push('<button type="button" class="btn small" data-action="step-down">Step down</button>');
    return `<div class="row"><span class="grow">${esc(label)}${m.isMe ? ' (this phone)' : ''} <span class="pill">${m.role === 'owner' ? 'Owner' : 'Member'}</span></span>${btns.join('')}</div>`;
  }).join('');
  return `<section class="card"><h2>Members</h2>${rows}
    <p class="note">Each phone that joined is listed. Remove a device if a friend lost their phone.</p></section>`;
}

// ---------- Trip dialogs ----------
function openNewTrip() {
  showDialog(`<form class="sheet" data-form="new-trip"><h2>New trip</h2>
    <label>Name<input name="name" required maxlength="80" autofocus></label>
    <label>Currency<select name="currency">${currencyOptions(DEFAULT_CURRENCY)}</select></label>
    <div class="actions"><button type="button" class="btn" data-action="close">Cancel</button><button class="btn primary">Create trip</button></div>
  </form>`);
}

function hasLegacy() { return store.trips.some(t => t.mode === 'local'); }

function openMenu() {
  const canMove = Sync.available() && hasLegacy();
  showDialog(`<div class="sheet"><h2>Settings</h2>
    <div class="menu-list">
      ${canMove ? '<button type="button" class="btn primary" data-action="move-trips">Move my trips</button>' : ''}
      <button type="button" class="btn" data-action="export"${store.trips.length ? '' : ' disabled'}>Export all</button>
      <button type="button" class="btn" data-action="import">Import</button>
    </div>
    ${canMove ? '<p class="note">Move my trips puts the trips on this phone onto the server so friends can join. Your old data stays on this phone as a backup.</p>' : ''}
    <p class="note">Export all downloads every trip on this device as a JSON backup. Import adds the trips in a backup file. Shared trips only take new entries from an import.</p>
    <div class="actions"><button type="button" class="btn" data-action="close">Close</button></div></div>`);
}

async function inviteDialog() {
  const rec = curRec();
  if (!rec) return;
  if (!rec.joinCode) {
    await notice(rec.mode === 'new' ? 'The invite link appears once this trip has been uploaded. Connect to the internet and try again.' : 'The invite link is not available yet. Try again in a moment.');
    return;
  }
  const url = location.href.split('#')[0] + '#join=' + rec.joinCode;
  showDialog(`<div class="sheet"><h2>Invite</h2>
    <p class="muted small">Anyone with this link can join "${esc(rec.base.name)}" and add or edit entries. Share it only with people on the trip.</p>
    <input readonly id="share-url" value="${esc(url)}" aria-label="Invite link">
    ${location.protocol === 'file:' ? '<p class="note">This page is open from a file on this device, so the link only works here. Host the app online for friends to open it.</p>' : ''}
    <div class="actions">${isOwner(rec) ? '<button type="button" class="btn" data-action="rotate-code">Make a new link</button>' : ''}<span class="spacer"></span>
      <button type="button" class="btn" data-action="close">Close</button><button type="button" class="btn primary" data-action="copy-link">Copy link</button></div></div>`);
}

async function copyLink(btn) {
  const input = document.getElementById('share-url');
  try { await navigator.clipboard.writeText(input.value); }
  catch (e) { input.select(); document.execCommand('copy'); }
  btn.textContent = 'Copied';
}

async function removeTripFromPhone(rec) {
  Sync.unsubscribe(rec.id);
  store.trips = store.trips.filter(t => t.id !== rec.id);
  store.activeTripId = store.trips.length ? store.trips[0].id : null;
  ui.tab = 'expenses'; ui.filter = 'all';
  save(); render();
}

async function deleteTrip(rec) {
  const shared = rec.mode === 'shared';
  const ok = await confirmBox(shared
    ? `Delete "${rec.base.name}" for everyone? Every member loses access and all entries are removed. This cannot be undone.`
    : `Delete "${rec.base.name}" and all of its expenses and payments? This cannot be undone.`, 'Delete trip', 'danger');
  if (!ok) return;
  if (shared) {
    try { await Sync.deleteTrip(rec.id); } catch (e) { await notice(friendlyError(e)); return; }
  }
  closeDialog();
  await removeTripFromPhone(rec);
}

async function leaveTrip(rec) {
  const ok = await confirmBox(`Leave "${rec.base.name}"? It is removed from this phone. Your entries stay in the trip. Anything not sent yet is lost.`, 'Leave trip', 'danger');
  if (!ok) return;
  try { await Sync.leave(rec.id); } catch (e) { await notice(friendlyError(e)); return; }
  closeDialog();
  await removeTripFromPhone(rec);
}

// ---------- Joining ----------
async function chooseWhoIAm(rec) {
  const trip = Store.view(rec);
  const options = activePeople(trip).map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  const choice = await new Promise(resolve => {
    showDialog(`<form class="sheet" data-form="whoami"><h2>Which one are you?</h2>
      ${options ? `<label>I'm<select name="who">${options}</select></label>` : '<p class="muted">Nobody is listed yet.</p>'}
      <div class="actions"><button type="button" class="btn" data-action="whoami-new">I'm not listed</button>
        ${options ? '<button class="btn primary">That is me</button>' : ''}</div></form>`);
    dlgResolve = resolve;
    dlg.dataset.whoami = '1';
  });
  delete dlg.dataset.whoami;
  if (!choice) return;
  let id = choice;
  if (choice === '__new') {
    const name = await promptText('Add yourself', '', 'Your name');
    if (!name) return;
    id = uid();
    const pos = Store.data(rec).people.reduce((m, p) => Math.max(m, p.position), -1) + 1;
    Store.commit(rec, op('person.add', { id, name: name.trim(), position: pos }));
  }
  rec.myPersonId = id;
  save(); render();
  Sync.kick();
  Sync.syncAll().then(() => Sync.setMyPerson(rec.id, id).catch(() => {}));
}

async function handleJoin(code) {
  if (!Sync.configured()) { await notice('Sharing is not set up in this copy of the app, so this invite cannot be used.'); return; }
  const go = await confirmBox('Join this trip? You will be able to see it and add or edit entries.', 'Join trip');
  if (!go) return;
  if (!(await ensureSession())) return;
  let d;
  try { d = await Sync.join(code, navigator.userAgent.includes('Mobile') ? 'Phone' : 'Computer'); }
  catch (e) { await notice(friendlyError(e)); return; }
  const base = Sync.pickData(d);
  const old = store.trips.find(t => t.id === base.id);
  const rec = Store.newRec(base, 'shared');
  Sync.applyServerCopy(rec, d);
  // A copy of this trip held on the phone adds whatever the server lacks, as in Merge.
  if (old && old.mode !== 'shared') rec.ops = Core.missingOps(base, Store.data(old), uid);
  else if (old) { rec.ops = old.ops; rec.myPersonId = old.myPersonId || rec.myPersonId; }
  store.trips = store.trips.filter(t => t.id !== base.id).concat([rec]);
  store.activeTripId = rec.id; ui.tab = 'expenses';
  history.replaceState(null, '', location.pathname + location.search);
  save(); render();
  Sync.subscribe(rec); Sync.kick();
  if (!rec.myPersonId) await chooseWhoIAm(rec);
}

// ---------- Moving old trips ----------
async function moveTrips() {
  const local = store.trips.filter(t => t.mode === 'local');
  const choice = await ask(`Move ${plural(local.length, 'trip', 'trips')} to the server? You become the owner and can then invite friends. The trips stay saved on this phone too. Export a backup first if you like.`, [
    { label: 'Cancel', value: 'no' }, { label: 'Export first', value: 'export' }, { label: 'Move my trips', value: 'go', kind: 'primary' }]);
  if (choice === 'export') { exportTrips(local); return moveTrips(); }
  if (choice !== 'go') return;
  if (!(await ensureSession())) return;
  showDialog('<div class="sheet"><h2>Moving trips</h2><p>Please keep this page open.</p></div>');
  const results = await Migrate.moveAll(store, {
    getTrip: Sync.getTrip, tripExists: Sync.tripExists, createTrip: Sync.createTrip, deleteTrip: Sync.deleteTrip,
    pickData: Sync.pickData, applyServerCopy: Sync.applyServerCopy,
  });
  save(); closeDialog(); render();
  const words = { moved: 'moved', foreign: 'kept here: this trip is already shared, ask for the invite link', kept: 'kept on this phone', failed: 'not moved' };
  await notice(results.length ? results.map(r => `${r.name}: ${words[r.result]}${r.detail ? ' (' + r.detail + ')' : ''}.`).join(' ') : 'There was nothing to move.');
  Sync.kick();
}

// ---------- Expense form ----------
const MODES = [['equal', 'Equal'], ['exact', 'Exact'], ['percent', '%'], ['shares', 'Shares']];

function openExpense(id) {
  const rec = curRec(), trip = curTrip();
  const e = id ? trip.expenses.find(x => x.id === id) : null;
  if (id && !e) return;
  const cur = trip.currency;
  const keep = e ? e.payers.map(p => p.personId).concat(e.split.parts.map(p => p.personId)) : [];
  const values = { equal: {}, exact: {}, percent: {}, shares: {} };
  trip.people.forEach(p => {
    values.equal[p.id] = !e && !p.archived;
    values.exact[p.id] = '';
    values.percent[p.id] = '';
    values.shares[p.id] = e ? '' : (p.archived ? '' : '1');
  });
  if (e) {
    const m = e.split.mode;
    if (m !== 'shares') trip.people.forEach(p => { values.shares[p.id] = p.archived ? '' : '1'; });
    e.split.parts.forEach(p => {
      if (m === 'equal') values.equal[p.personId] = true;
      else if (m === 'exact') values.exact[p.personId] = Money.toInput(p.value, cur);
      else values[m][p.personId] = Money.fromScaled(p.value, 2);
    });
  }
  const mine = rec && trip.people.find(p => p.id === rec.myPersonId && !p.archived);
  const firstPayer = (mine || activePeople(trip)[0]).id;
  form = {
    kind: 'expense', id: e ? e.id : null, createdAt: e ? e.createdAt : null, keep,
    description: e ? e.description : '',
    amount: e ? Money.toInput(e.amount, cur) : '',
    date: e ? (e.date || '') : today(),
    categoryId: e ? (e.categoryId || '') : '',
    payers: e ? e.payers.map(p => ({ personId: p.personId, amount: Money.toInput(p.amount, cur) })) : [{ personId: firstPayer, amount: '' }],
    mode: e ? e.split.mode : 'equal',
    values,
  };
  renderExpenseForm(!e);
}

function renderExpenseForm(focusDescription) {
  const trip = curTrip(), f = form, multi = f.payers.length > 1;
  const cats = activeCategories(trip, f.categoryId).map(c => `<option value="${esc(c.id)}"${c.id === f.categoryId ? ' selected' : ''}>${esc(c.emoji)} ${esc(c.name)}</option>`).join('');
  const payerRows = f.payers.map((p, i) => `<div class="prow">
      <select data-payer="${i}" data-pf="personId" aria-label="Payer">${personOptions(trip, p.personId)}</select>
      ${multi ? `<input data-payer="${i}" data-pf="amount" inputmode="decimal" placeholder="Amount" aria-label="Amount paid" value="${esc(p.amount)}">
        <button type="button" class="btn icon-btn" data-action="remove-payer" data-i="${i}" aria-label="Remove payer">×</button>` : ''}
    </div>`).join('');
  const v = f.values[f.mode];
  const unit = { exact: trip.currency, percent: '%', shares: 'shares' }[f.mode];
  const shown = activePeople(trip, f.keep.concat(f.payers.map(p => p.personId)));
  const splitRows = shown.map(p => f.mode === 'equal'
    ? `<label class="srow"><input type="checkbox" data-split="${esc(p.id)}"${v[p.id] ? ' checked' : ''}><span class="name">${esc(p.name)}</span></label>`
    : `<label class="srow"><span class="name">${esc(p.name)}</span><input data-split="${esc(p.id)}" inputmode="decimal" placeholder="0" value="${esc(v[p.id])}" aria-label="${esc(p.name)}"><span class="unit">${esc(unit)}</span></label>`).join('');

  showDialog(`<form class="sheet" data-form="expense" novalidate>
    <h2>${f.id ? 'Edit expense' : 'Add expense'}</h2>
    ${clashNote(curRec(), f.id)}
    <label>Description<input data-f="description" maxlength="80" value="${esc(f.description)}"${focusDescription ? ' autofocus' : ''}></label>
    <div class="row2">
      <label>Amount (${esc(trip.currency)})<input data-f="amount" inputmode="decimal" placeholder="0" value="${esc(f.amount)}"></label>
      <label>Date<input type="date" data-f="date" value="${esc(f.date)}"></label>
    </div>
    <label>Category<select data-f="categoryId"><option value="">No category</option>${cats}</select></label>
    <fieldset><legend>Paid by</legend>${payerRows}
      ${f.payers.length < activePeople(trip).length ? '<button type="button" class="link" data-action="add-payer">+ Add payer</button>' : ''}
      <p class="hint" id="payer-hint"></p></fieldset>
    <fieldset><legend>Split</legend>
      <div class="seg" role="group" aria-label="Split mode">${MODES.map(([k, label]) =>
        `<button type="button" data-action="mode" data-mode="${k}" aria-pressed="${f.mode === k}">${label}</button>`).join('')}</div>
      ${splitRows}
      <p class="hint" id="split-hint"></p></fieldset>
    <p class="err" id="form-err"></p>
    <div class="actions">${f.id ? '<button type="button" class="btn danger" data-action="delete-expense">Delete</button><span class="spacer"></span>' : ''}
      <button type="button" class="btn" data-action="close">Cancel</button><button class="btn primary" id="form-save">Save</button></div>
  </form>`);
  updateExpenseHints();
}

function remainingHint(rem, show) {
  if (rem > 0) return { text: `${show(rem)} left to assign`, cls: 'warn' };
  if (rem < 0) return { text: `${show(-rem)} over the total`, cls: 'warn' };
  return { text: 'All assigned', cls: 'good' };
}

// Reads the form and returns the expense to save, live hints and any blocking problems.
function evaluateExpense(trip) {
  const f = form, cur = trip.currency, show = x => Money.format(x, cur);
  const errors = [];
  const amount = Money.toMinor(f.amount, cur);
  const amountOk = Number.isSafeInteger(amount) && amount > 0;
  if (!f.description.trim()) errors.push('Enter a description.');
  if (!amountOk) errors.push(f.amount.trim() ? 'Enter a valid amount.' : 'Enter an amount.');
  const total = amountOk ? amount : 0;

  let payers, payerHint = null;
  const ids = f.payers.map(p => p.personId);
  if (new Set(ids).size !== ids.length) errors.push('Each person can only be listed once as a payer.');
  if (f.payers.length === 1) {
    payers = [{ personId: ids[0], amount: total }];
  } else {
    payers = f.payers.map(p => ({ personId: p.personId, amount: p.amount.trim() === '' ? 0 : Money.toMinor(p.amount, cur) }));
    if (payers.some(p => !Number.isSafeInteger(p.amount))) {
      payerHint = { text: 'Check the payer amounts.', cls: 'warn' };
      errors.push('Check the payer amounts.');
    } else if (amountOk) {
      const rem = Money.payersRemaining(total, payers);
      payerHint = remainingHint(rem, show);
      if (rem !== 0) errors.push('Payer amounts must add up to the total.');
    }
    payers = payers.filter(p => p.amount > 0);
  }

  const v = f.values[f.mode];
  let parts, bad = false, splitHint = null;
  if (f.mode === 'equal') {
    parts = trip.people.filter(p => v[p.id]).map(p => ({ personId: p.id }));
  } else {
    const dp = f.mode === 'exact' ? Money.digits(cur) : 2;
    parts = [];
    trip.people.forEach(p => {
      const s = String(v[p.id] || '').trim();
      if (!s) return;
      const n = Money.parseScaled(s, dp);
      if (!Number.isSafeInteger(n)) bad = true;
      else if (n > 0) parts.push({ personId: p.id, value: n });
    });
  }
  const split = { mode: f.mode, parts };
  const res = bad ? { error: 'invalid' } : Money.splitShares(total, split);

  if (bad) {
    splitHint = { text: 'Check the split values.', cls: 'warn' };
    errors.push('Check the split values.');
  } else if (f.mode === 'equal') {
    if (res.error) { splitHint = { text: 'Choose at least one person.', cls: 'warn' }; errors.push('Choose at least one person to split with.'); }
    else {
      const amounts = Object.values(res.shares);
      const lo = Math.min(...amounts), hi = Math.max(...amounts);
      splitHint = { text: `Split between ${plural(parts.length, 'person', 'people')}` + (amountOk ? `, ${lo === hi ? show(lo) : show(lo) + ' to ' + show(hi)} each` : ''), cls: '' };
    }
  } else if (f.mode === 'exact') {
    if (amountOk) splitHint = remainingHint(res.remaining, show);
    if (res.error) errors.push('The split must add up to the total.');
  } else if (f.mode === 'percent') {
    splitHint = remainingHint(res.remaining, x => Money.fromScaled(x, 2) + '%');
    if (res.error) errors.push('Percentages must add up to 100%.');
  } else if (f.mode === 'shares') {
    const sum = parts.reduce((a, p) => a + p.value, 0);
    splitHint = sum > 0 ? { text: `${Money.fromScaled(sum, 2)} shares in total`, cls: '' } : { text: 'Give at least one person a share.', cls: 'warn' };
    if (res.error) errors.push('Give at least one person a share.');
  }

  const expense = {
    id: f.id || uid(), createdAt: f.createdAt || new Date().toISOString(),
    description: f.description.trim(), amount: total, date: f.date || '',
    categoryId: f.categoryId || null, payers, split,
  };
  return { errors, payerHint, splitHint, expense };
}

function setHint(id, hint) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = hint ? hint.text : '';
  el.className = 'hint' + (hint && hint.cls ? ' ' + hint.cls : '');
}

function updateExpenseHints() {
  const r = evaluateExpense(curTrip());
  setHint('payer-hint', r.payerHint);
  setHint('split-hint', r.splitHint);
  document.getElementById('form-err').textContent = r.errors[0] || '';
  document.getElementById('form-save').disabled = r.errors.length > 0;
  return r;
}

function saveExpense() {
  const data = curData();
  const r = updateExpenseHints();
  if (r.errors.length) return;
  const old = data.expenses.find(x => x.id === r.expense.id) || null;
  closeDialog();
  dispatch(Core.putOp('expense', old, r.expense, uid()));
}

// ---------- Payment form ----------
function openPayment(id) {
  const rec = curRec(), trip = curTrip();
  const p = id ? trip.payments.find(x => x.id === id) : null;
  const act = activePeople(trip);
  form = {
    kind: 'payment', id: p ? p.id : null, createdAt: p ? p.createdAt : null,
    from: p ? p.from : act[0].id,
    to: p ? p.to : act[1].id,
    amount: p ? Money.toInput(p.amount, trip.currency) : '',
    date: p ? (p.date || '') : today(),
  };
  showDialog(`<form class="sheet" data-form="payment" novalidate>
    <h2>${p ? 'Edit payment' : 'Add payment'}</h2>
    ${clashNote(rec, form.id)}
    <p class="muted small">Record money one person paid back to another.</p>
    <div class="row2">
      <label>From<select data-f="from">${personOptions(trip, form.from)}</select></label>
      <label>To<select data-f="to">${personOptions(trip, form.to)}</select></label>
    </div>
    <div class="row2">
      <label>Amount (${esc(trip.currency)})<input data-f="amount" inputmode="decimal" placeholder="0" value="${esc(form.amount)}"${p ? '' : ' autofocus'}></label>
      <label>Date<input type="date" data-f="date" value="${esc(form.date)}"></label>
    </div>
    <p class="err" id="form-err"></p>
    <div class="actions">${p ? '<button type="button" class="btn danger" data-action="delete-payment">Delete</button><span class="spacer"></span>' : ''}
      <button type="button" class="btn" data-action="close">Cancel</button><button class="btn primary" id="form-save">Save</button></div>
  </form>`);
  updatePaymentHints();
}

function updatePaymentHints() {
  const trip = curTrip(), f = form;
  const amount = Money.toMinor(f.amount, trip.currency);
  const errors = [];
  if (f.from === f.to) errors.push('Choose two different people.');
  if (!(Number.isSafeInteger(amount) && amount > 0)) errors.push(f.amount.trim() ? 'Enter a valid amount.' : 'Enter an amount.');
  document.getElementById('form-err').textContent = errors[0] || '';
  document.getElementById('form-save').disabled = errors.length > 0;
  return { errors, payment: { id: f.id || uid(), createdAt: f.createdAt || new Date().toISOString(), from: f.from, to: f.to, amount, date: f.date || '' } };
}

function savePayment() {
  const data = curData();
  const r = updatePaymentHints();
  if (r.errors.length) return;
  const old = data.payments.find(x => x.id === r.payment.id) || null;
  closeDialog();
  dispatch(Core.putOp('payment', old, r.payment, uid()));
}

// ---------- Events ----------
document.addEventListener('click', async ev => {
  const el = ev.target.closest('[data-action]');
  if (!el) return;
  const a = el.dataset.action;
  const rec = snapshot ? null : (store ? curRec() : null);
  const trip = snapshot ? snapshot.trip : (rec ? Store.view(rec) : null);

  try {
    switch (a) {
      case 'close': closeDialog(); break;
      case 'choice': {
        const r = dlgResolve; dlgResolve = null;
        closeDialog();
        if (r) r(el.dataset.value);
        break;
      }
      case 'whoami-new': { const r = dlgResolve; dlgResolve = null; closeDialog(); if (r) r('__new'); break; }
      case 'tab': ui.tab = el.dataset.tab; render(); break;
      case 'new-trip': openNewTrip(); break;
      case 'menu': openMenu(); break;
      case 'export': exportTrips(store.trips); closeDialog(); break;
      case 'export-trip': exportTrips([rec]); break;
      case 'import': closeDialog(); document.getElementById('import-file').click(); break;
      case 'export-unreadable': download(`tab-unreadable-${today()}.json`, { app: 'tab', unreadable: store.quarantine }); break;
      case 'dismiss-unreadable': store.quarantine = []; save(); render(); break;
      case 'dismiss-rejected': rec.notes = rec.notes.filter(n => !n.rejected); save(); render(); break;
      case 'forget-trip': if (await confirmBox('Remove this copy from this phone?', 'Remove', 'danger')) { closeDialog(); await removeTripFromPhone(rec); } break;
      case 'move-trips': closeDialog(); moveTrips(); break;
      case 'connect': if (await ensureSession()) Sync.kick(); updateStrip(); break;
      case 'invite': inviteDialog(); break;
      case 'copy-link': copyLink(el); break;
      case 'rotate-code':
        if (await confirmBox('Make a new invite link? The old link stops working. Current members stay.', 'Make new link')) {
          try { rec.joinCode = await Sync.rotateCode(rec.id); save(); inviteDialog(); } catch (e) { await notice(friendlyError(e)); }
        } else inviteDialog();
        break;
      case 'apply-update':
        if (swReg && swReg.waiting) { swReg.waiting.postMessage('SKIP_WAITING'); el.textContent = 'Updating…'; } else location.reload();
        break;
      case 'add-expense': openExpense(null); break;
      case 'edit-expense': openExpense(el.dataset.id); break;
      case 'add-payment': openPayment(null); break;
      case 'edit-payment': openPayment(el.dataset.id); break;
      case 'mark-paid':
        dispatch(Core.putOp('payment', null, { id: uid(), createdAt: new Date().toISOString(), from: el.dataset.from, to: el.dataset.to, amount: Number(el.dataset.amount), date: today() }, uid()));
        break;
      case 'delete-dup': dispatch(op('payment.delete', { id: el.dataset.id })); break;
      case 'restore-entry': dispatch(op(el.dataset.kind + '.restore', { id: el.dataset.id })); break;
      case 'rename-person': {
        const name = await promptText('Rename person', personName(trip, el.dataset.id));
        if (name && name.trim()) dispatch(op('person.rename', { id: el.dataset.id, name: name.trim() }));
        break;
      }
      case 'archive-person': dispatch(op('person.archive', { id: el.dataset.id, archived: true })); break;
      case 'restore-person': dispatch(op('person.archive', { id: el.dataset.id, archived: false })); break;
      case 'archive-category': if (ui.filter === el.dataset.id) ui.filter = 'all'; dispatch(op('cat.archive', { id: el.dataset.id, archived: true })); break;
      case 'restore-category': dispatch(op('cat.archive', { id: el.dataset.id, archived: false })); break;
      case 'delete-trip': deleteTrip(rec); break;
      case 'leave-trip': leaveTrip(rec); break;
      case 'promote':
        try { await Sync.promote(rec.id, el.dataset.user); await Sync.syncAll(); } catch (e) { await notice(friendlyError(e)); }
        break;
      case 'remove-member':
        if (await confirmBox('Remove this device from the trip? Entries it added stay in the trip.', 'Remove', 'danger')) {
          try { await Sync.removeMember(rec.id, el.dataset.user); await Sync.syncAll(); } catch (e) { await notice(friendlyError(e)); }
        }
        break;
      case 'step-down':
        try { await Sync.stepDown(rec.id); await Sync.syncAll(); } catch (e) { await notice(friendlyError(e)); }
        break;
      case 'protect': {
        const email = await promptText('Protect my owner access', '', 'Email address');
        if (!email) break;
        try {
          await Sync.protectOwner(email.trim());
          await notice('Check that inbox and confirm the address. The default email service only delivers to people on the project team, so the owner may need custom email set up first.');
        } catch (e) { await notice(friendlyError(e)); }
        break;
      }

      // Expense form controls
      case 'add-payer': {
        const used = new Set(form.payers.map(p => p.personId));
        const next = activePeople(trip).find(p => !used.has(p.id));
        if (!next) break;
        if (form.payers.length === 1) form.payers[0].amount = form.amount;
        form.payers.push({ personId: next.id, amount: '' });
        renderExpenseForm();
        break;
      }
      case 'remove-payer': form.payers.splice(Number(el.dataset.i), 1); renderExpenseForm(); break;
      case 'mode': form.mode = el.dataset.mode; renderExpenseForm(); break;
      case 'delete-expense': { const id = form.id; closeDialog(); dispatch(op('expense.delete', { id })); break; }
      case 'delete-payment': { const id = form.id; closeDialog(); dispatch(op('payment.delete', { id })); break; }
    }
  } catch (e) { console.error(e); }
});

function onFormInput(ev) {
  const t = ev.target;
  if (!form || !dlg.contains(t)) return;
  if (t.dataset.f) form[t.dataset.f] = t.value;
  else if (t.dataset.payer !== undefined) form.payers[Number(t.dataset.payer)][t.dataset.pf] = t.value;
  else if (t.dataset.split) form.values[form.mode][t.dataset.split] = t.type === 'checkbox' ? t.checked : t.value;
  else return;
  if (form.kind === 'expense') updateExpenseHints(); else updatePaymentHints();
}
document.addEventListener('input', onFormInput);
document.addEventListener('change', onFormInput);

document.addEventListener('change', async ev => {
  const t = ev.target;
  if (t.dataset.change === 'switch-trip') {
    store.activeTripId = t.value; ui.filter = 'all';
    save(); render();
  } else if (t.dataset.change === 'filter') {
    ui.filter = t.value; render();
  } else if (t.dataset.change === 'my-person') {
    const rec = curRec();
    let id = t.value;
    if (id === '__new') {
      const name = await promptText('Add yourself', '', 'Your name');
      if (!name) { render(); return; }
      id = uid();
      const pos = Store.data(rec).people.reduce((m, p) => Math.max(m, p.position), -1) + 1;
      Store.commit(rec, op('person.add', { id, name: name.trim(), position: pos }));
    }
    rec.myPersonId = id || null;
    save(); render(); Sync.kick();
    if (rec.mode === 'shared' && id) Sync.syncAll().then(() => Sync.setMyPerson(rec.id, id).catch(() => {}));
  } else if (t.id === 'import-file' && t.files[0]) {
    const file = t.files[0];
    t.value = '';
    importFile(file);
  }
});

document.addEventListener('submit', ev => {
  ev.preventDefault();
  const f = ev.target, kind = f.dataset.form, fd = new FormData(f);
  const rec = snapshot ? null : curRec();
  if (kind === 'expense') saveExpense();
  else if (kind === 'payment') savePayment();
  else if (kind === 'prompt') { const r = dlgResolve; dlgResolve = null; closeDialog(); if (r) r(String(fd.get('text') || '')); }
  else if (kind === 'whoami') { const r = dlgResolve; dlgResolve = null; closeDialog(); if (r) r(String(fd.get('who') || '')); }
  else if (kind === 'new-trip') {
    const name = String(fd.get('name') || '').trim();
    if (!name) return;
    const data = { id: uid(), name, currency: String(fd.get('currency')), createdAt: new Date().toISOString(), people: [], categories: [], expenses: [], payments: [] };
    const r = Store.newRec(data, Sync.configured() ? 'new' : 'local');
    r.role = 'owner';
    store.trips.push(r);
    store.activeTripId = data.id;
    ui.tab = 'trip'; ui.filter = 'all';
    save(); closeDialog(); render();
    Sync.kick();
  } else if (kind === 'trip-details') {
    const name = String(fd.get('name') || '').trim();
    if (!name) return;
    const data = Store.data(rec), extra = {};
    // Name and currency go as separate changes, so a refused currency does not drop the rename.
    if (name !== data.name) dispatch(op('trip.set', { name }));
    if (isOwner(rec) && !Core.hasEntries(data) && fd.get('currency') && fd.get('currency') !== data.currency) dispatch(op('trip.set', { currency: String(fd.get('currency')) }));
  } else if (kind === 'add-person') {
    const name = String(fd.get('name') || '').trim();
    if (!name) return;
    const pos = Store.data(rec).people.reduce((m, p) => Math.max(m, p.position), -1) + 1;
    dispatch(op('person.add', { id: uid(), name, position: pos }));
    const input = app.querySelector('[data-form="add-person"] input');
    if (input) input.focus();
  } else if (kind === 'add-category') {
    const name = String(fd.get('name') || '').trim();
    if (!name) return;
    dispatch(op('cat.add', { id: uid(), name, emoji: String(fd.get('emoji') || '').trim() || DEFAULT_EMOJI }));
  }
});

// ---------- Start-up ----------
function registerWorker() {
  if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
  navigator.serviceWorker.register('sw.js').then(reg => {
    swReg = reg;
    const check = () => { if (reg.waiting && navigator.serviceWorker.controller) { updateReady = true; updateStrip(); } };
    check();
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      if (w) w.addEventListener('statechange', () => { if (w.state === 'installed') check(); });
    });
  }).catch(() => { /* the app still works without offline caching */ });
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloading && updateReady) { reloading = true; location.reload(); } });
}

async function start() {
  const hash = location.hash;
  const view = hash.match(/^#view=([A-Za-z0-9_-]+)$/);
  const join = hash.match(/^#join=([A-Za-z0-9_-]+)$/);
  if (view) {
    try { snapshot = await unpackTrip(view[1]); } catch (e) { snapshot = { error: true }; }
    ui.tab = 'expenses'; ui.filter = 'all';
  } else {
    snapshot = null;
  }
  closeDialog();
  render();
  if (join) await handleJoin(join[1]);
}

function boot() {
  store = Store.load(localStorage);
  // Bring trips saved by the old app across. The old data is read only, never changed.
  if (!store.migration.legacyImported) {
    const report = Migrate.importLegacy(store, Store.readV1(localStorage));
    store.migration.legacyImported = true;
    if (!store.activeTripId && store.trips.length) store.activeTripId = store.trips[0].id;
    save();
    if (report.quarantined) console.warn('Some old entries could not be read and were kept aside.');
  }
  Sync.init({ store: () => store, save, render, status: updateStrip });
  registerWorker();
  window.addEventListener('hashchange', start);
  start().then(() => Sync.kick());
}
boot();
