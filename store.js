/* Local storage. The old key tab.store.v1 is only ever read, never written or removed. */
const Store = (() => {
  const C = (typeof Core !== 'undefined') ? Core : require('./merge.js').Core;
  const OB = (typeof Outbox !== 'undefined') ? Outbox : require('./outbox.js').Outbox;

  const KEY_V1 = 'tab.store.v1';
  const KEY_V2 = 'tab.store.v2';

  // Trip modes:
  //   local    on this phone only (not moved yet, or sync is not set up)
  //   new      created on this phone, uploads when the server can be reached
  //   shared   on the server, edits go through the outbox
  //   readonly access lost, read-only copy
  //   foreign  same trip id exists on the server but this phone has not joined
  const DIRECT = ['local', 'new', 'foreign'];

  const emptyStore = () => ({ version: 2, activeTripId: null, trips: [], quarantine: [], migration: { done: false } });

  function newRec(data, mode) {
    return { id: data.id, mode, base: data, ops: [], role: null, myPersonId: null, members: [], notes: [], joinCode: null, ownerName: null, lastSync: null, lostReason: null };
  }

  function load(storage) {
    try {
      const raw = JSON.parse(storage.getItem(KEY_V2) || 'null');
      if (raw && raw.version === 2 && Array.isArray(raw.trips)) {
        raw.quarantine = Array.isArray(raw.quarantine) ? raw.quarantine : [];
        raw.migration = raw.migration || { done: false };
        raw.trips.forEach(t => { t.ops = t.ops || []; t.notes = t.notes || []; t.members = t.members || []; });
        return raw;
      }
    } catch (e) { /* fall through to a new store */ }
    return emptyStore();
  }

  function save(storage, store) {
    try { storage.setItem(KEY_V2, JSON.stringify(store)); return true; }
    catch (e) { return false; }
  }

  // Reads the old store untouched. Returns the raw trips so nothing is lost to older checks.
  function readV1(storage) {
    try {
      const raw = JSON.parse(storage.getItem(KEY_V1) || 'null');
      if (raw && Array.isArray(raw.trips)) return raw.trips;
    } catch (e) { /* ignore */ }
    return [];
  }

  const data = rec => C.replay(rec.base, rec.ops);
  const view = rec => C.view(data(rec));
  const isDirect = rec => DIRECT.includes(rec.mode);
  const canEdit = rec => rec.mode === 'local' || rec.mode === 'new' || rec.mode === 'shared';

  // Applies an op. Direct trips change at once. Shared trips queue it for sending.
  function commit(rec, op) {
    if (!op || !canEdit(rec)) return;
    if (isDirect(rec)) C.applyOp(rec.base, op, { ts: new Date().toISOString(), by: null });
    else OB.enqueue(rec, op);
  }

  // Adds trips from normalised data. Trips already held are left to the caller.
  function addQuarantine(store, items) { (items || []).forEach(i => store.quarantine.push(i)); }

  return { KEY_V1, KEY_V2, emptyStore, newRec, load, save, readV1, data, view, isDirect, canEdit, commit, addQuarantine };
})();

if (typeof module !== 'undefined') module.exports = { Store };
