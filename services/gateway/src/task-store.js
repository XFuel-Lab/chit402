import fs from 'fs';
import path from 'path';
import logger from './logger.js';
import { persistFailed } from './persist-error.js';
import { scrubTaskForDisk } from './v11-seal.js';
import { receiptTaskIdLookupKeys } from './receipt-task-id.js';

/**
 * PersistentTaskStore — a durable, restart-safe task store.
 *
 * Why: tasks (and the public `verify_url` receipt built from them) used to live only
 * in an in-memory Map. A shared verify_url would 404 after a restart, or once a
 * settled task was garbage-collected (~1h after settling). Since verify_url is the
 * centerpiece of the "trust artifact" pitch, a broken link undermines the whole
 * value prop. This store fixes that without changing any call site.
 *
 * How: it subclasses Map, so `set/get/delete/values/entries/size/for..of` all keep
 * working. On top of that it:
 *   - write-throughs a JSON snapshot to disk on `set` (atomic tmp+rename),
 *   - periodically flushes in-place mutations (status → proof → fee_collected),
 *   - RETAINS the snapshot on `delete` (so the hot-map eviction no longer kills the
 *     receipt), and
 *   - lazily rehydrates from disk on a `get` miss — WITHOUT re-inserting into the hot
 *     map, so iteration (webhook dispatcher, GC, /health counts) stays "live tasks
 *     only" and terminal webhooks never re-fire.
 *   - when a receipt read seals an issuer signature onto that rehydrated snapshot,
 *     writes the file immediately and pins the object. `flushAll` only walks the
 *     hot map, so it never sees the read snapshot. ES256 is non-deterministic;
 *     leaving the signature only on the ephemeral object mints a new JWS on every
 *     later GET.
 *
 * Durability model: single-node, one JSON file per task. Matches the Phase-1
 * single-process model; point `dir` at a shared volume or swap for Redis/Postgres
 * to scale horizontally. Scratch tasks (no payment, no signature, not a published
 * terminal status) are pruned after `retentionMs`. A public receipt snapshot is
 * never deleted: the verify_url was already shared, and unlinking the file is a
 * silent 404.
 */

/**
 * A snapshot that backs a public verify_url. Retention must not unlink these.
 * Paid rows, already-signed rows, and published terminal statuses all qualify.
 * @param {object} snap
 * @returns {boolean}
 */
export function isDurableReceiptSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return false;
  const ref = snap.intent?.paymentRef;
  if (typeof ref === 'string' && ref.trim()) return true;
  const sig = snap.issuerSignature || snap.issuer_signature;
  if (sig && typeof sig === 'object' && (sig.jws || sig.payload_version != null)) return true;
  const status = String(snap.status || '');
  return status === 'completed' || status === 'fee_collected' || status === 'settled';
}

/** JSON.stringify that won't throw on BigInt task fields (serialized as strings). */
function safeStringify(obj) {
  return JSON.stringify(obj, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
}

export class PersistentTaskStore extends Map {
  /**
   * @param {Object} [opts]
   * @param {string}  [opts.dir]          durable snapshot directory
   * @param {boolean} [opts.persist=true] false → behave as a plain in-memory Map
   * @param {number}  [opts.autoFlushMs]  periodic flush interval (0 → disabled)
   * @param {number}  [opts.retentionMs]  prune non-receipt scratch older than this.
   *   Public receipt snapshots are kept regardless of age.
   */
  constructor({ dir, persist = true, autoFlushMs = 10000, retentionMs = 30 * 24 * 3600 * 1000 } = {}) {
    super();
    this.dir = dir || null;
    this.persist = !!(persist && this.dir);
    this.retentionMs = retentionMs;
    this._flushTimer = null;
    this._gcTimer = null;
    this._refIndex = new Map();
    // Disk-only snapshots whose issuer signature was sealed on read.
    // Not part of the hot map: webhook scan, GC, and /health stay live-only.
    this._pinnedReads = new Map();

    if (this.persist) {
      try {
        fs.mkdirSync(this.dir, { recursive: true });
      } catch (err) {
        throw err?.code === 'persist_failed' ? err : persistFailed(err, 'task-store: mkdir failed');
      }
    }
    if (this.persist) {
      if (autoFlushMs > 0) {
        this._flushTimer = setInterval(() => this.flushAll(), autoFlushMs);
        this._flushTimer.unref?.();
      }
      // Hourly prune of non-receipt scratch past retention. Receipt snapshots
      // are kept. Unref'd so the timer never holds the process open on its own.
      this._gcTimer = setInterval(() => this.gcPersisted(), 3600_000);
      this._gcTimer.unref?.();
      // Rebuild the payment ref index from persisted snapshots on startup.
      this._rebuildRefIndex();
    }
  }

  /**
   * Rebuild the payment ref → taskId index from persisted snapshots.
   * Called once on startup when persistence is enabled.
   */
  _rebuildRefIndex() {
    if (!this.persist) return;
    let files;
    try {
      files = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      try {
        const snap = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
        if (snap?.taskId) {
          this._indexPaymentRef(snap);
        }
      } catch {
        // Skip unreadable files.
      }
    }
    logger.info({ indexSize: this._refIndex.size }, 'task-store: rebuilt payment ref index');
  }

  /**
   * Index a task's payment ref(s) for reverse lookup.
   * Supports both `intent.paymentRef` and Solana tx signatures.
   */
  _indexPaymentRef(task) {
    if (!task?.taskId) return;
    const ref = task.intent?.paymentRef;
    if (ref && typeof ref === 'string') {
      // Index the full ref (network:txHash)
      this._refIndex.set(ref, task.taskId);
      // Also index just the tx hash/signature for Solana lookups
      const colonIdx = ref.indexOf(':');
      if (colonIdx > 0) {
        const txOnly = ref.slice(colonIdx + 1);
        if (txOnly) this._refIndex.set(txOnly, task.taskId);
      }
    }
  }

  _fileFor(taskId) {
    return path.join(this.dir, `${encodeURIComponent(taskId)}.json`);
  }

  _writeSnapshot(task) {
    if (!this.persist || !task || !task.taskId) return;
    try {
      const target = this._fileFor(task.taskId);
      const tmp = `${target}.tmp-${process.pid}`;
      const disk = scrubTaskForDisk(task);
      if (disk.meta && Object.prototype.hasOwnProperty.call(disk.meta, 'receiptTrack')) {
        delete disk.meta.receiptTrack;
      }
      const track = task?.meta?.receiptTrack;
      if (track === 'v13' || track === 'legacy') {
        disk.meta = disk.meta || {};
        disk.meta.receiptTrack = track;
      }
      if (disk.meta && Object.prototype.hasOwnProperty.call(disk.meta, 'pendingId')) {
        delete disk.meta.pendingId;
      }
      if (disk.meta && Object.prototype.hasOwnProperty.call(disk.meta, 'v13VerifyUrl')) {
        delete disk.meta.v13VerifyUrl;
      }
      const pendingId = task?.meta?.pendingId;
      if (typeof pendingId === 'string' && /^[0-9a-f]{32}$/.test(pendingId)) {
        disk.meta = disk.meta || {};
        disk.meta.pendingId = pendingId;
      }
      const verifyUrl = task?.meta?.v13VerifyUrl;
      if (
        typeof pendingId === 'string'
        && typeof verifyUrl === 'string'
        && verifyUrl.endsWith(`/receipt/${pendingId}`)
      ) {
        disk.meta = disk.meta || {};
        disk.meta.v13VerifyUrl = verifyUrl;
      }
      fs.writeFileSync(tmp, safeStringify(disk));
      fs.renameSync(tmp, target); // atomic replace
    } catch (err) {
      throw err?.code === 'persist_failed' ? err : persistFailed(err, 'task-store: snapshot write failed');
    }
  }

  _readSnapshot(taskId) {
    if (!this.persist) return undefined;
    try {
      return JSON.parse(fs.readFileSync(this._fileFor(taskId), 'utf8'));
    } catch {
      return undefined; // unknown/expired task
    }
  }

  /** Write-through: keep the live reference, persist a snapshot, and index payment ref. */
  set(taskId, task) {
    this._pinnedReads.delete(taskId);
    this._attachSignaturePersist(task);
    const previous = super.get(taskId);
    super.set(taskId, task);
    try {
      this._writeSnapshot(task);
    } catch (err) {
      if (previous === undefined) super.delete(taskId);
      else super.set(taskId, previous);
      throw err;
    }
    this._indexPaymentRef(task);
    return this;
  }

  /**
   * Live reference if active; else a pinned read (signature sealed after eviction);
   * else the durable snapshot. A disk hit is not inserted into the hot map.
   */
  get(taskId) {
    for (const key of receiptTaskIdLookupKeys(taskId)) {
      const live = super.get(key);
      if (live !== undefined) return live;
      const pinned = this._pinnedReads.get(key);
      if (pinned) return pinned;
      const snap = this._readSnapshot(key);
      if (snap && typeof snap === 'object') {
        this._attachSignaturePersist(snap);
        return snap;
      }
    }
    return undefined;
  }

  /**
   * Non-enumerable hook so `buildReceipt({ persistSignature: true })` can write
   * an issuer JWS that was sealed onto a snapshot `flushAll` will never visit.
   * Redefined on each store so a task moved between stores does not write to the old one.
   * @param {object} task
   */
  _attachSignaturePersist(task) {
    if (!this.persist || !task || typeof task !== 'object') return task;
    Object.defineProperty(task, 'persistSignatureSnapshot', {
      value: () => this._persistSignatureSnapshot(task),
      enumerable: false,
      configurable: true,
      writable: true,
    });
    return task;
  }

  /**
   * Write the signature that was just attached. A hot-map task is flushed in
   * place (the 10s timer is not required for the JWS to survive a restart).
   * A rehydrated task stays out of the hot map and is pinned so the next `get`
   * returns those same JWS bytes instead of parsing a pre-signature file.
   * @param {object} task
   */
  _persistSignatureSnapshot(task) {
    if (!this.persist || !task?.taskId) return;
    const live = super.get(task.taskId);
    if (live !== undefined && live !== task) return;
    this._writeSnapshot(task);
    if (live === undefined) this._pinnedReads.set(task.taskId, task);
  }

  /**
   * Look up a task by payment ref (tx signature or network:txHash).
   * Returns the task object or undefined if not found.
   * This enables receipt lookup by Solana tx signature when task ID is unknown.
   */
  getByPaymentRef(ref) {
    if (!ref || typeof ref !== 'string') return undefined;
    const taskId = this._refIndex.get(ref);
    if (taskId) return this.get(taskId);
    // Try scanning persisted snapshots if not in index (fallback for pre-index tasks)
    if (this.persist) {
      const task = this._scanForPaymentRef(ref);
      if (task) {
        this._indexPaymentRef(task);
        return task;
      }
    }
    return undefined;
  }

  /**
   * Scan persisted snapshots for a task with the given payment ref.
   * Expensive fallback for tasks created before the index existed.
   */
  _scanForPaymentRef(ref) {
    if (!this.persist) return undefined;
    let files;
    try {
      files = fs.readdirSync(this.dir);
    } catch {
      return undefined;
    }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      try {
        const snap = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
        const taskRef = snap?.intent?.paymentRef;
        if (!taskRef) continue;
        // Match full ref or just the tx part
        const colonIdx = taskRef.indexOf(':');
        const txOnly = colonIdx > 0 ? taskRef.slice(colonIdx + 1) : '';
        if (taskRef !== ref && txOnly !== ref) continue;
        const pinned = snap.taskId ? this._pinnedReads.get(snap.taskId) : null;
        if (pinned) return pinned;
        return this._attachSignaturePersist(snap);
      } catch {
        // Skip unreadable files.
      }
    }
    return undefined;
  }

  /**
   * Evict from the hot map but RETAIN the durable snapshot, so the receipt/verify_url
   * still resolves after the listener GCs a settled task. Flushes a final snapshot
   * first to capture any last mutation.
   */
  delete(taskId) {
    const live = super.get(taskId);
    if (live !== undefined) this._writeSnapshot(live);
    this._pinnedReads.delete(taskId);
    return super.delete(taskId);
  }

  /** Persist every live task (captures in-place status/proof mutations). */
  flushAll() {
    if (!this.persist) return;
    for (const task of super.values()) this._writeSnapshot(task);
  }

  /**
   * All known tasks for aggregation/telemetry: the union of durable snapshots on
   * disk and the live hot map, with the live copy winning (it's the freshest).
   * Restart-surviving — the basis for real usage stats. Read-only; never mutate the
   * returned objects (disk copies aren't tracked).
   * @returns {Array<Object>}
   */
  allSnapshots() {
    const byId = new Map();
    if (this.persist) {
      let files = [];
      try {
        files = fs.readdirSync(this.dir);
      } catch {
        files = [];
      }
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        try {
          const snap = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
          if (snap && snap.taskId) byId.set(snap.taskId, snap);
        } catch {
          // Skip unreadable/partial files.
        }
      }
    }
    // Live entries override the on-disk snapshot (may hold newer in-place mutations).
    for (const [id, task] of super.entries()) byId.set(id, task);
    return [...byId.values()];
  }

  /**
   * Task ids known to this store, including snapshots retained after hot-map
   * eviction. Reads directory names only, so a public short-id lookup does not
   * parse every retained receipt.
   * @returns {string[]}
   */
  listTaskIds() {
    const ids = new Set(super.keys());
    for (const id of this._pinnedReads.keys()) ids.add(id);
    if (!this.persist) return [...ids];
    let files = [];
    try {
      files = fs.readdirSync(this.dir);
    } catch {
      return [...ids];
    }
    for (const f of files) {
      if (!f.endsWith('.json') || f.includes('.tmp-')) continue;
      try {
        const id = decodeURIComponent(f.slice(0, -5));
        if (id) ids.add(id);
      } catch {
        // Skip a name that is not a stored task id.
      }
    }
    return [...ids];
  }

  /**
   * Prune non-receipt scratch older than `maxAgeMs` (by updatedAt/createdAt).
   * Public receipt snapshots are kept at any age. `TASK_STORE_RETENTION_MS`
   * does not apply to them.
   * @returns {number} files removed
   */
  gcPersisted(maxAgeMs = this.retentionMs) {
    if (!this.persist) return 0;
    let removed = 0;
    const now = Date.now();
    let files;
    try {
      files = fs.readdirSync(this.dir);
    } catch {
      return 0;
    }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const fp = path.join(this.dir, f);
      try {
        const snap = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (isDurableReceiptSnapshot(snap)) continue;
        const ts = snap.updatedAt || snap.createdAt || 0;
        if (now - ts > maxAgeMs) {
          fs.unlinkSync(fp);
          removed++;
        }
      } catch {
        // Unreadable/partial file — leave it; a later flush may repair it.
      }
    }
    if (removed) logger.info({ removed, dir: this.dir }, 'task-store: pruned expired non-receipt tasks');
    return removed;
  }

  /** Stop background timers (tests / graceful shutdown). */
  destroy() {
    if (this._flushTimer) clearInterval(this._flushTimer);
    if (this._gcTimer) clearInterval(this._gcTimer);
    this._flushTimer = null;
    this._gcTimer = null;
    this._pinnedReads.clear();
  }
}

/** Factory reading defaults from config.taskStore (overridable for tests). */
export function createTaskStore(opts = {}) {
  return new PersistentTaskStore(opts);
}

export default { PersistentTaskStore, createTaskStore };
