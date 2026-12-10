/* Outbox: the queue of unsent changes for a shared trip, and the status strip text.
   Pure logic. Sending happens in sync.js. */
const Outbox = (() => {
  const BATCH = 40;

  const enqueue = (rec, op) => { rec.ops.push(op); };
  const nextBatch = rec => rec.ops.slice(0, BATCH);
  // Removes acknowledged ops. Ops added while a send was in flight stay queued.
  const ack = (rec, opIds) => { const done = new Set(opIds); rec.ops = rec.ops.filter(o => !done.has(o.opId)); };
  const pendingCount = trips => trips.reduce((n, t) => n + (t.ops ? t.ops.length : 0), 0);

  // Turns a failed request into one of the states the app shows.
  // status is the HTTP status when a response arrived. message is the server error text.
  function classify({ status, message, online }) {
    if (status === 540) return 'paused';
    if (message && /APP_TOO_OLD/.test(message)) return 'update';
    if (online === false) return 'offline';
    if (status === undefined || status === 0 || status >= 500) return 'unreachable';
    return 'rejected';
  }

  // Returns null when fully synced, otherwise { kind, text }.
  function statusStrip({ configured, online, error, sending, pending, ownerName }) {
    if (!configured) return null;
    if (error === 'paused') return { kind: 'paused', text: `Server paused. Ask ${ownerName || 'the trip owner'} to resume it.` };
    if (error === 'update') return { kind: 'update-needed', text: 'Please update the app. Your changes are waiting.' };
    if (online === false || error === 'offline') return { kind: 'offline', text: pending ? `Offline. ${pending} ${pending === 1 ? 'change' : 'changes'} waiting.` : 'Offline.' };
    if (error === 'unreachable') return { kind: 'unreachable', text: pending ? `Can't reach server. ${pending} ${pending === 1 ? 'change' : 'changes'} waiting.` : "Can't reach server." };
    if (sending) return { kind: 'sending', text: 'Sending...' };
    if (pending) return { kind: 'sending', text: `${pending} ${pending === 1 ? 'change' : 'changes'} waiting to send.` };
    return null;
  }

  return { BATCH, enqueue, nextBatch, ack, pendingCount, classify, statusStrip };
})();

if (typeof module !== 'undefined') module.exports = { Outbox };
