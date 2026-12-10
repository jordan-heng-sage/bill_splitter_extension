/* "Move my trips": copies trips saved by the old app (tab.store.v1) onto the server.
   Nothing is uploaded until the person taps the button. The old data is never changed. */
const Migrate = (() => {
  const C = (typeof Core !== 'undefined') ? Core : require('./merge.js').Core;
  const S = (typeof Store !== 'undefined') ? Store : require('./store.js').Store;

  // Step 1 (no network): bring every old trip into the new store as a phone-only trip.
  // Nothing is dropped. Entries that cannot be read go to the quarantine list.
  function importLegacy(store, rawTrips) {
    const report = { added: 0, skipped: 0, quarantined: 0, warnings: [] };
    rawTrips.forEach(raw => {
      const r = C.normaliseTrip(raw);
      S.addQuarantine(store, r.quarantine);
      report.quarantined += r.quarantine.length;
      report.warnings.push(...r.warnings);
      if (!r.trip) { report.skipped++; return; }
      if (store.trips.some(t => t.id === r.trip.id)) { report.skipped++; return; }
      store.trips.push(S.newRec(r.trip, 'local'));
      report.added++;
    });
    return report;
  }

  // Step 2: move one phone-only trip to the server. It switches over only if balances and
  // settle-up from the server copy equal the local ones to the cent. Otherwise it stays local.
  // Returns { id, name, result: 'moved' | 'foreign' | 'kept' | 'failed', detail }.
  async function moveOne(rec, api) {
    const out = { id: rec.id, name: rec.base.name, result: 'failed', detail: '' };
    try {
      let server = null;
      try { server = await api.getTrip(rec.id); } catch (e) { if (!/NOT_MEMBER/.test(e.message)) throw e; }
      if (server) {            // already ours (an earlier run got this far)
        if (C.fingerprint(api.pickData(server)) !== C.fingerprint(rec.base)) {
          out.result = 'kept'; out.detail = 'Balances did not match the server copy, so the trip stays on this phone.';
          return out;
        }
        api.applyServerCopy(rec, server); rec.mode = 'shared'; out.result = 'moved'; return out;
      }
      if (await api.tripExists(rec.id)) { rec.mode = 'foreign'; out.result = 'foreign'; return out; }

      const before = C.fingerprint(rec.base);
      await api.createTrip(rec.base);
      const copy = await api.getTrip(rec.id);
      if (C.fingerprint(api.pickData(copy)) !== before) {
        await api.deleteTrip(rec.id);
        out.result = 'kept'; out.detail = 'Balances did not match after the round trip, so the trip stays on this phone.';
        return out;
      }
      api.applyServerCopy(rec, copy);
      rec.mode = 'shared'; rec.role = 'owner'; out.result = 'moved';
      return out;
    } catch (e) {
      out.detail = e.message;
      return out;
    }
  }

  async function moveAll(store, api, progress) {
    const results = [];
    for (const rec of store.trips.filter(t => t.mode === 'local')) {
      const r = await moveOne(rec, api);
      results.push(r);
      if (progress) progress(r);
      if (r.result === 'failed') break;     // connection trouble: stop and let the person retry
    }
    store.migration.done = !store.trips.some(t => t.mode === 'local');
    return results;
  }

  return { importLegacy, moveOne, moveAll };
})();
if (typeof module !== 'undefined') module.exports = { Migrate };
