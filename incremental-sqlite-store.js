const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);
const BLOCK_BYTES = 4096;
const hash = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

function validateSqlite(buffer, maxBytes) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 100 || buffer.length > maxBytes ||
      buffer.subarray(0, 16).toString() !== 'SQLite format 3\0') {
    throw new Error('Invalid SQLite snapshot');
  }
}

function changedBlocks(before, after) {
  const pages = {};
  for (let offset = 0; offset < after.length; offset += BLOCK_BYTES) {
    const next = after.subarray(offset, offset + BLOCK_BYTES);
    if (!next.equals(before.subarray(offset, offset + BLOCK_BYTES))) {
      pages[String(offset / BLOCK_BYTES)] = next.toString('base64');
    }
  }
  return pages;
}

// The database RPC commits the changed blocks and version together. Nothing is
// acknowledged from memory alone; restart recovery uses the durable base+pages.
class IncrementalSqliteStore {
  constructor({ rpc, key, readLegacy, maxBytes = 1024 ** 3 }) {
    Object.assign(this, { rpc, key, readLegacy, maxBytes });
    this.cached = null;
    this.cachedHash = null;
    this.base = null;
    this.baseHash = null;
    this.mode = 'unknown';
    this.stats = { writes: 0, noops: 0, uploadBytes: 0, fullBytesAvoided: 0, lastChangedBlocks: 0 };
  }

  async read() {
    const state = await this.rpc('sales_sqlite_read', {
      p_key: this.key, p_known_hash: this.cachedHash,
      p_known_base_hash: this.baseHash,
    });
    this.mode = state?.mode || 'legacy';
    if (this.mode === 'legacy') return null;
    if (!['incremental', 'paused'].includes(this.mode)) {
      const error = new Error('Database storage maintenance; retry shortly');
      error.status = 503;
      throw error;
    }
    // Maintenance blocks writes, but still permits exports and verification.
    if (this.mode === 'paused' && !state.hash) return null;
    if (!state.hash) {
      const initial = await this.readLegacy();
      validateSqlite(initial, this.maxBytes);
      try {
        await this.rpc('sales_sqlite_save', {
          p_key: this.key, p_expected_hash: null, p_hash: hash(initial),
          p_length: initial.length, p_pages: {},
          p_base_gzip: (await gzip(initial)).toString('base64'),
        });
      } catch (error) {
        if (error.status !== 409) throw error; // another process initialized it
      }
      return this.read();
    }
    if (state.unchanged && this.cached && state.hash === this.cachedHash) return this.cached;
    let base = this.base;
    if (state.base_gzip) {
      base = await gunzip(Buffer.from(state.base_gzip, 'base64'), { maxOutputLength: this.maxBytes });
      validateSqlite(base, this.maxBytes);
      if (hash(base) !== state.base_hash) throw new Error('SQLite base checksum mismatch');
    }
    if (!base || (!state.base_gzip && this.baseHash !== state.base_hash)) throw new Error('SQLite base missing');
    if (!Number.isSafeInteger(state.length) || state.length < 100 || state.length > this.maxBytes) throw new Error('Invalid snapshot length');
    const result = Buffer.alloc(state.length);
    base.copy(result);
    for (const [key, encoded] of Object.entries(state.pages || {})) {
      const index = Number(key);
      const page = Buffer.from(encoded, 'base64');
      const offset = index * BLOCK_BYTES;
      if (!Number.isSafeInteger(index) || index < 0 || offset >= result.length ||
          page.length !== Math.min(BLOCK_BYTES, result.length - offset)) throw new Error('Invalid snapshot block');
      page.copy(result, offset);
    }
    validateSqlite(result, this.maxBytes);
    if (hash(result) !== state.hash) throw new Error('SQLite snapshot checksum mismatch');
    this.base = base;
    this.baseHash = state.base_hash;
    this.cached = result;
    this.cachedHash = state.hash;
    // Snapshots are immutable. sql.js callers copy before editing; sharing the
    // buffer avoids multiplying 40 MB copies on Render's 512 MB instances.
    return result;
  }

  async write(after, before) {
    validateSqlite(after, this.maxBytes);
    if (!before) throw new Error('Incremental save requires the original snapshot');
    const expectedHash = hash(before);
    const nextHash = hash(after);
    // Even identical writes are checked by the RPC, so a stale client cannot
    // acknowledge a version that another process already changed.
    const pages = changedBlocks(before, after);
    let baseGzip = null;
    // Large imports use one compressed checkpoint; ordinary picking updates
    // upload only a handful of SQLite blocks. Reset accumulated patches when
    // they exceed half the database, keeping recovery bounded.
    let accumulatedBlocks = 0;
    if (this.base) for (let offset = 0; offset < after.length; offset += BLOCK_BYTES) {
      if (!after.subarray(offset, offset + BLOCK_BYTES).equals(this.base.subarray(offset, offset + BLOCK_BYTES))) accumulatedBlocks++;
    }
    if (Object.keys(pages).length * BLOCK_BYTES > after.length / 2 || accumulatedBlocks * BLOCK_BYTES > after.length / 2) {
      baseGzip = (await gzip(after)).toString('base64');
    }
    const args = {
      p_key: this.key, p_expected_hash: expectedHash, p_hash: nextHash,
      p_length: after.length, p_pages: baseGzip ? {} : pages, p_base_gzip: baseGzip,
    };
    const result = await this.rpc('sales_sqlite_save', args);
    if (result?.hash !== nextHash) throw new Error('Incremental save readback mismatch');
    this.cached = after;
    this.cachedHash = nextHash;
    if (baseGzip) { this.base = after; this.baseHash = nextHash; }
    const bytes = Buffer.byteLength(JSON.stringify(args));
    this.stats.writes += 1;
    this.stats.noops += expectedHash === nextHash ? 1 : 0;
    this.stats.uploadBytes += bytes;
    this.stats.fullBytesAvoided += Math.max(0, after.length - bytes);
    this.stats.lastChangedBlocks = Object.keys(pages).length;
    return result;
  }
}

module.exports = { IncrementalSqliteStore, changedBlocks, hash, BLOCK_BYTES };
