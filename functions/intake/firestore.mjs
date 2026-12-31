import { WINDOW_MS, MAX_PER_IP, MAX_PER_DAY, LEASE_MS } from './core.mjs';
import { validProviderId } from './resend.mjs';

// Inject FieldValue operations so storage transactions can be tested without a live project.
export function createFirestoreStore(db, fieldValue) {
  const messages = db.collection('contactMessages');
  const limits = db.collection('contactRateLimits');

  return {
    async receive(input, ipHash, now) {
      const limitRef = limits.doc(ipHash);
      const globalRef = limits.doc('_vercel_daily');
      const messageRef = messages.doc();
      const day = new Date(now).toISOString().slice(0, 10);
      return db.runTransaction(async tx => {
        const [ipSnap, globalSnap] = await Promise.all([tx.get(limitRef), tx.get(globalRef)]);
        const ip = ipSnap.data();
        const global = globalSnap.data();
        const currentWindow = Number.isFinite(ip?.windowStart) && now >= ip.windowStart && now - ip.windowStart < WINDOW_MS;
        const ipCount = currentWindow && Number.isFinite(ip?.count) ? ip.count : 0;
        const globalCount = global?.day === day && Number.isFinite(global.count) ? global.count : 0;
        if (ipCount >= MAX_PER_IP || globalCount >= MAX_PER_DAY) return null;
        const windowStart = currentWindow ? ip.windowStart : now;
        tx.set(limitRef, { windowStart, count: ipCount + 1, expiresAt: new Date(windowStart + WINDOW_MS) });
        tx.set(globalRef, { day, count: globalCount + 1 });
        tx.create(messageRef, {
          ...input, ipHash, createdAt: fieldValue.serverTimestamp(), status: 'received',
          honeypotHit: false, notificationAttempts: 0, nextAttemptAt: now
        });
        return messageRef.id;
      });
    },

    async due(now, limit) {
      // Single-field index only. Sent/invalid documents have this field removed.
      const snap = await messages.where('nextAttemptAt', '<=', now).orderBy('nextAttemptAt').limit(limit).get();
      return snap.docs.map(doc => doc.id);
    },

    async claim(id, token, now) {
      const ref = messages.doc(id);
      return db.runTransaction(async tx => {
        const snap = await tx.get(ref);
        const data = snap.data();
        if (!data || data.status !== 'received' || !Number.isFinite(data.nextAttemptAt) || data.nextAttemptAt > now) return null;
        const attempts = (Number.isFinite(data.notificationAttempts) ? data.notificationAttempts : 0) + 1;
        tx.update(ref, {
          notificationLease: token, nextAttemptAt: now + LEASE_MS, notificationAttempts: attempts
        });
        return { ...data, notificationAttempts: attempts };
      });
    },

    async finish(id, token, outcome, now) {
      const ref = messages.doc(id);
      return db.runTransaction(async tx => {
        const snap = await tx.get(ref);
        const data = snap.data();
        if (!data || data.notificationLease !== token || data.status !== 'received') return false;
        const fields = { notificationLease: fieldValue.delete() };
        if (outcome.kind === 'sent') {
          Object.assign(fields, { status: 'notification_sent', notifiedAt: fieldValue.serverTimestamp(), nextAttemptAt: fieldValue.delete(), lastNotificationErrorCode: fieldValue.delete() });
          if (validProviderId(outcome.providerId)) {
            Object.assign(fields, { notificationProvider: 'resend', notificationProviderId: outcome.providerId });
          }
        } else if (outcome.kind === 'invalid') {
          Object.assign(fields, { status: 'invalid', nextAttemptAt: fieldValue.delete() });
        } else {
          Object.assign(fields, { nextAttemptAt: now + outcome.delay, lastNotificationErrorCode: outcome.code || 'notification_unknown' });
        }
        tx.update(ref, fields);
        return true;
      });
    },

    async pruneRateLimits(now, limit) {
      // Firestore TTL deletes require billing. Prune expired counters ourselves,
      // re-checking expiry in a transaction so a concurrently renewed counter survives.
      const snap = await limits.where('expiresAt', '<=', new Date(now)).limit(limit).get();
      await Promise.all(snap.docs.map(doc => db.runTransaction(async tx => {
        const fresh = await tx.get(doc.ref);
        const expiry = fresh.data()?.expiresAt;
        const date = expiry instanceof Date ? expiry : expiry?.toDate?.();
        if (date instanceof Date && date.getTime() <= now) tx.delete(doc.ref);
      })));
    }
  };
}
