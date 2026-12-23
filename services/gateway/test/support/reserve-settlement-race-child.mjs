/**
 * Long-lived racer for reserveSettlement. The parent sends one composite at a time.
 */
import { DurableChallengeStore } from '../../src/x402-durable-store.js';

const file = process.argv[2];
const store = new DurableChallengeStore(file, { createIfMissing: false });

process.on('message', (msg) => {
  if (!msg || (msg.cmd !== 'reserve' && msg.cmd !== 'reserveBare')) return;
  let ok = false;
  let error = null;
  try {
    if (msg.cmd === 'reserveBare') {
      ok = store.reserveTx(msg.bare, msg.auth || null, msg.owner, msg.leaseMs || 60_000) === true;
      if (ok && msg.spend) store.markTxSpent(msg.bare, { owner: msg.owner });
    } else {
      ok = store.reserveSettlement({
        bare: msg.bare,
        composite: msg.composite,
        authKey: msg.auth || null,
        owner: msg.owner,
        leaseMs: msg.leaseMs || 60_000,
      }) === true;
      if (ok && msg.spend) store.markTxSpent(msg.composite, { owner: msg.owner });
    }
  } catch (err) {
    error = err.code || err.message;
  }
  process.send({ id: msg.id, ok, error, owner: msg.owner });
});
