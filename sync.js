/* Talks to Supabase: sign-in, sending the outbox, fetching trips, live updates, status.
   Written for supabase-js v2 loaded from a CDN as the global "supabase". */
const Sync = (() => {
  const cfg = window.TAB_CONFIG || {};
  const C = Core, OB = Outbox, S = Store;
  const state = { error: null, sending: false, signedIn: false };
  let client = null, hooks = null, running = false, again = false, timer = null, touched = false;
  const channels = new Map();
  const STOPPING = ['paused', 'update', 'offline', 'unreachable'];   // errors that end the whole sync run

  const configured = () => !!(cfg.SUPABASE_URL && cfg.SUPABASE_KEY);
  const available = () => configured() && !!client;
  const online = () => (typeof navigator === 'undefined' ? true : navigator.onLine);

  // Watches every response so an HTTP 540 (paused project) can be told apart from a dead connection.
  async function trackedFetch(...args) {
    const res = await fetch(...args);
    if (res.status === 540) state.error = 'paused';
    else if (state.error === 'paused') state.error = null;   // paused follows the latest response only
    return res;
  }

  function init(h) {
    hooks = h;
    if (!configured() || typeof supabase === 'undefined') return;
    client = supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_KEY, { global: { fetch: trackedFetch } });
    window.addEventListener('online', () => { state.error = null; kick(); });
    window.addEventListener('offline', () => hooks.status());
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') kick(); });
    timer = setInterval(() => { if (state.error || pendingTotal()) kick(); }, 30000); if (timer && timer.unref) timer.unref();
    client.auth.getSession().then(({ data }) => { state.signedIn = !!(data && data.session); kick(); });
  }

  const pendingTotal = () => OB.pendingCount(hooks.store().trips);

  async function call(fn, args) {
    const { data, error, status } = await client.rpc(fn, args);
    if (error) {
      const kind = OB.classify({ status: status === undefined ? 0 : status, message: error.message, online: online() });
      const e = new Error(error.message || 'Request failed');
      e.kind = state.error === 'paused' ? 'paused' : kind;
      throw e;
    }
    return data;
  }
  const V = () => cfg.APP_VERSION;
  const uid = () => crypto.randomUUID();

  function setError(e) {
    state.error = (e && STOPPING.includes(e.kind)) ? e.kind : state.error;
    hooks.status();
  }

  async function signIn(captchaToken) {
    const { data, error } = await client.auth.signInAnonymously({ options: { captchaToken } });
    if (error) { const e = new Error(error.message); e.kind = OB.classify({ status: error.status || 0, message: error.message, online: online() }); throw e; }
    state.signedIn = !!(data && data.session);
    state.error = null;
    return state.signedIn;
  }
  const hasSession = async () => { const { data } = await client.auth.getSession(); state.signedIn = !!(data && data.session); return state.signedIn; };

  const pickData = d => ({ id: d.id, name: d.name, currency: d.currency, createdAt: d.createdAt, people: d.people, categories: d.categories, expenses: d.expenses, payments: d.payments });

  function nameOfUser(rec, userId) {
    const m = (rec.members || []).find(x => x.userId === userId);
    const p = m && rec.base.people.find(x => x.id === m.personId);
    return p ? p.name : null;
  }

  function applyServerCopy(rec, d) {
    rec.base = pickData(d);
    rec.members = d.members || [];
    const me = rec.members.find(m => m.isMe);
    rec.role = me ? me.role : rec.role;
    if (me) rec.myPersonId = me.personId || rec.myPersonId;
    rec.joinCode = d.joinCode || rec.joinCode;
    const owner = rec.members.find(m => m.role === 'owner');
    rec.ownerName = (owner && nameOfUser(rec, owner.userId)) || null;
    rec.lastSync = d.serverTime;
  }

  async function pull(rec) {
    try {
      applyServerCopy(rec, await call('get_trip', { p_trip: rec.id, p_version: V() }));
    } catch (e) {
      if (/NOT_MEMBER/.test(e.message)) { rec.mode = 'readonly'; rec.lostReason = 'removed'; unsubscribe(rec.id); return; }
      throw e;
    }
  }

  async function push(rec) {
    while (rec.ops.length) {
      const batch = OB.nextBatch(rec);
      const res = await call('apply_ops', { p_trip: rec.id, p_ops: batch, p_version: V() });
      const done = (res.applied || []).concat((res.rejected || []).map(r => r.opId));
      OB.ack(rec, done);
      (res.conflicts || []).forEach(c => rec.notes.push({ kind: c.kind, id: c.id, part: c.part, by: c.by, at: new Date().toISOString() }));
      (res.rejected || []).forEach(r => rec.notes.push({ rejected: true, reason: r.reason, at: new Date().toISOString() }));
      if (!done.length) break;
      hooks.save(); hooks.render();
    }
  }

  async function syncTrip(rec) {
    if (rec.mode === 'new') {
      if (await call('trip_exists', { p_id: rec.id })) {
        // Already on the server (an imported copy, or a create whose reply was lost).
        let server = null;
        try { server = await call('get_trip', { p_trip: rec.id, p_version: V() }); }
        catch (e) { if (!/NOT_MEMBER/.test(e.message)) throw e; }
        if (!server) { rec.mode = 'foreign'; return; }
        const local = C.clone(rec.base);
        applyServerCopy(rec, server);
        rec.ops = C.missingOps(rec.base, local, uid);
        rec.mode = 'shared';
      } else {
        const res = await call('create_trip', { p_snapshot: rec.base, p_version: V() });
        rec.mode = 'shared'; rec.role = 'owner'; rec.joinCode = res.joinCode;
      }
    }
    if (rec.mode !== 'shared') return;
    try { await push(rec); await pull(rec); }
    catch (e) {
      // Removed from the trip, or the trip was deleted: keep a read-only copy and any unsent changes.
      if (/NOT_MEMBER/.test(e.message)) { rec.mode = 'readonly'; rec.lostReason = 'removed'; unsubscribe(rec.id); return; }
      throw e;
    }
    // Names in conflict notes need the member list, so they are resolved after the pull.
    rec.notes.forEach(n => { if (n.by && !n.byName) n.byName = nameOfUser(rec, n.by); });
  }

  async function syncAll() {
    if (!available()) return;
    if (running) { again = true; return; }
    running = true;
    try {
      do {
        again = false;
        const store = hooks.store();
        const work = store.trips.filter(t => t.mode === 'shared' || t.mode === 'new');
        if (!work.length) break;
        touched = true;
        state.error = null;                                          // each attempt starts clean
        if (!online()) { state.error = 'offline'; break; }
        if (!(await hasSession())) break;                            // sign-in needs a person (CAPTCHA)
        if (pendingTotal() || work.some(t => t.mode === 'new')) { state.sending = true; hooks.status(); }
        for (const rec of work) {
          try { await syncTrip(rec); state.error = null; rec.syncError = null; subscribe(rec); }
          catch (e) {
            setError(e);
            if (e && STOPPING.includes(e.kind)) break;
            rec.syncError = (e && e.message) || 'Request failed';   // this trip only: the others still sync
          }
          finally { hooks.save(); }
        }
      } while (again);
    } finally { running = false; state.sending = false; if (touched) { touched = false; hooks.save(); hooks.render(); } hooks.status(); }
  }

  let kickTimer = null;
  function kick() { clearTimeout(kickTimer); kickTimer = setTimeout(syncAll, 300); }

  // Live updates: any change to the trip tells this phone to refetch.
  async function subscribe(rec) {
    if (!available() || channels.has(rec.id) || rec.mode !== 'shared') return;
    try {
      await client.realtime.setAuth();
      const ch = client.channel(`trip:${rec.id}`, { config: { private: true } });
      ['INSERT', 'UPDATE', 'DELETE'].forEach(ev => ch.on('broadcast', { event: ev }, () => kick()));
      ch.subscribe();
      channels.set(rec.id, ch);
    } catch (e) { /* live updates are a bonus: refresh on open and on return still work */ }
  }
  function unsubscribe(id) { const ch = channels.get(id); if (ch) { client.removeChannel(ch); channels.delete(id); } }

  // ---------- Joining, trip actions ----------
  async function join(code, label) {
    const res = await call('join_trip', { p_code: code, p_label: label || null, p_version: V() });
    const d = await call('get_trip', { p_trip: res.tripId, p_version: V() });
    return d;
  }
  const tripExists = id => call('trip_exists', { p_id: id });
  const getTrip = id => call('get_trip', { p_trip: id, p_version: V() });
  const createTrip = snap => call('create_trip', { p_snapshot: snap, p_version: V() });
  const deleteTrip = id => call('delete_trip', { p_trip: id });
  const setMyPerson = (id, person) => call('set_my_person', { p_trip: id, p_person: person });
  const rotateCode = id => call('rotate_join_code', { p_trip: id });
  const promote = (id, user) => call('promote_member', { p_trip: id, p_user: user });
  const stepDown = id => call('step_down', { p_trip: id });
  const removeMember = (id, user) => call('remove_member', { p_trip: id, p_user: user });
  const leave = id => call('leave_trip', { p_trip: id });

  // Optional: link an email to this anonymous account so an owner can recover access later.
  // Supabase sends a confirmation email. The default mail service only reaches the project team.
  async function protectOwner(email) {
    const { error } = await client.auth.updateUser({ email });
    if (error) throw new Error(error.message);
  }

  function status() {
    const store = hooks.store();
    const active = store.trips.find(t => t.id === store.activeTripId) || store.trips.find(t => t.mode === 'shared');
    return OB.statusStrip({
      configured: configured(), online: online(), error: state.error, sending: state.sending,
      pending: pendingTotal(), ownerName: active && active.ownerName,
    });
  }

  return {
    configured, available, signedIn: () => state.signedIn, init, kick, syncAll, status, signIn, hasSession, join, tripExists, getTrip, createTrip, deleteTrip,
    setMyPerson, rotateCode, promote, stepDown, removeMember, leave, protectOwner, pickData, applyServerCopy, unsubscribe, subscribe,
  };
})();
