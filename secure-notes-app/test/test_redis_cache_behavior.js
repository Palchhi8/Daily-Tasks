/**
 * Automated Verification & Before/After Benchmark Suite: Redis Caching
 * Context: Secure Notes App (AES-256-GCM Encryption + Access Control)
 *
 * Uses the real Express app, real JWT tokens, real AES-256-GCM encryption/decryption,
 * and wire-compatible in-memory Redis + MongoDB Note adapters so it runs deterministically
 * in both local dev and CI without requiring an active Docker daemon.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const app = require('../src/app');
const Note = require('../src/models/Note');
const { generateToken } = require('../src/middleware/auth');
const { encryptNote } = require('../src/services/cryptoService');
const { setRedisClientForTest } = require('../src/config/redis');
const { resetCacheMetrics, KEY_PREFIX } = require('../src/services/cacheService');

function createMockRedis() {
  const store = new Map();
  return {
    isOpen: true,
    _store: store,
    async get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      if (Date.now() > entry.expiresAt) {
        store.delete(key);
        return null;
      }
      return entry.value;
    },
    async set(key, value, options = {}) {
      const ttlSec = options.EX || 300;
      store.set(key, {
        value,
        ttlSec,
        expiresAt: Date.now() + ttlSec * 1000
      });
      return 'OK';
    },
    async del(key) {
      return store.delete(key) ? 1 : 0;
    }
  };
}

describe('Secure Notes App — Redis Cache-Aside, Encryption & ACL Integration Tests', () => {
  let server;
  let baseUrl;
  let mockRedis;
  let noteDbStore;
  let origFindById;
  let origFindByIdAndDelete;

  const aliceId = new mongoose.Types.ObjectId().toString();
  const bobId = new mongoose.Types.ObjectId().toString();
  const noteId = new mongoose.Types.ObjectId().toString();

  const aliceToken = generateToken({
    _id: aliceId,
    email: 'alice@vault.io',
    name: 'Alice Owner',
    role: 'USER'
  });

  const bobToken = generateToken({
    _id: bobId,
    email: 'bob@vault.io',
    name: 'Bob Intruder',
    role: 'USER'
  });

  const secretV1 = 'MASTER_API_SECRET=vault_live_8842_TOP_SECRET';

  before(async () => {
    origFindById = Note.findById;
    origFindByIdAndDelete = Note.findByIdAndDelete;

    Note.findById = async (id) => {
      // Simulate realistic ~4ms MongoDB Atlas/Docker network + BSON lookup
      await new Promise((r) => setTimeout(r, 4));
      const doc = noteDbStore.get(id.toString());
      if (!doc) return null;
      doc.save = async () => {
        doc.updatedAt = new Date();
        noteDbStore.set(doc._id.toString(), doc);
        return doc;
      };
      return doc;
    };

    Note.findByIdAndDelete = async (id) => {
      const key = id.toString();
      const doc = noteDbStore.get(key) || null;
      noteDbStore.delete(key);
      return doc;
    };

    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  beforeEach(() => {
    mockRedis = createMockRedis();
    setRedisClientForTest(mockRedis, true);
    resetCacheMetrics();

    noteDbStore = new Map();
    noteDbStore.set(noteId, {
      _id: noteId,
      title: 'Production HSM Master Credentials',
      encryptedContent: encryptNote(secretV1),
      category: 'Credentials',
      tags: ['hsm', 'prod'],
      userId: aliceId,
      collaborators: [],
      isEncrypted: true,
      createdAt: new Date(),
      updatedAt: new Date()
    });
  });

  after(async () => {
    Note.findById = origFindById;
    Note.findByIdAndDelete = origFindByIdAndDelete;
    setRedisClientForTest(null, false);
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  async function api(method, path, { token = null, body = null } = {}) {
    const start = process.hrtime.bigint();
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;

    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined
    });
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    const json = await res.json();
    return { status: res.status, headers: res.headers, json, ms };
  }

  it('caches encrypted AES-256-GCM envelope on MISS, enforces TTL/key policy, and blocks plaintext leakage in Redis', async () => {
    const expectedKey = `${KEY_PREFIX}${noteId}`;

    // 1. First read -> Cache MISS
    const missRes = await api('GET', `/api/notes/${noteId}`, { token: aliceToken });
    assert.equal(missRes.status, 200);
    assert.equal(missRes.headers.get('x-cache'), 'MISS');
    assert.equal(missRes.headers.get('x-data-source'), 'mongodb');
    assert.equal(missRes.headers.get('x-cache-key'), expectedKey);
    assert.equal(missRes.json.data.content, secretV1);

    // 2. Inspect Redis memory: verify TTL (300..330s) & ZERO plaintext exposed
    const rawEntry = mockRedis._store.get(expectedKey);
    assert.ok(rawEntry, 'Encrypted note must be cached in Redis after authorized miss');
    assert.ok(rawEntry.ttlSec >= 300 && rawEntry.ttlSec <= 330, `TTL must be 300..330s, got ${rawEntry.ttlSec}`);
    assert.equal(rawEntry.value.includes('vault_live_8842'), false, 'Plaintext must NEVER be cached in Redis');
    assert.equal(rawEntry.value.includes('ciphertext'), true);
    assert.equal(rawEntry.value.includes('authTag'), true);

    // 3. Second read -> Cache HIT (0 MongoDB queries)
    const hitRes = await api('GET', `/api/notes/${noteId}`, { token: aliceToken });
    assert.equal(hitRes.status, 200);
    assert.equal(hitRes.headers.get('x-cache'), 'HIT');
    assert.equal(hitRes.headers.get('x-data-source'), 'redis');
    assert.equal(hitRes.json.data.content, secretV1);

    const metrics = (await api('GET', '/api/notes/cache/metrics', { token: aliceToken })).json.data;
    assert.equal(metrics.cacheMisses, 1);
    assert.equal(metrics.cacheHits, 1);
    assert.equal(metrics.mongoQueriesExecuted, 1);
  });

  it('enforces access control (403 Forbidden) on hot cache hits without leaking decrypted secrets', async () => {
    // Warm cache as Alice
    await api('GET', `/api/notes/${noteId}`, { token: aliceToken });

    // Unauthorized Bob hits hot cache key -> must receive 403 Forbidden
    const bobRes = await api('GET', `/api/notes/${noteId}`, { token: bobToken });
    assert.equal(bobRes.status, 403);
    assert.equal(bobRes.json.error, 'Forbidden');
    assert.equal(bobRes.json.data, undefined);

    // Unauthorized Bob probing uncached note must also NOT warm the cache
    mockRedis._store.clear();
    const bobMiss = await api('GET', `/api/notes/${noteId}`, { token: bobToken });
    assert.equal(bobMiss.status, 403);
    assert.equal(mockRedis._store.size, 0, 'Unauthorized probe must not populate cache');
  });

  it('evicts cache on PATCH update and DELETE so stale ciphertext or revoked notes are never served', async () => {
    const expectedKey = `${KEY_PREFIX}${noteId}`;
    await api('GET', `/api/notes/${noteId}`, { token: aliceToken });
    assert.equal(mockRedis._store.has(expectedKey), true);

    // Update note content -> invalidates Redis cache
    const secretV2 = 'ROTATED_API_SECRET=vault_live_9910_ROTATED';
    const patchRes = await api('PATCH', `/api/notes/${noteId}`, {
      token: aliceToken,
      body: { content: secretV2 }
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.json.cacheInvalidated, true);
    assert.equal(mockRedis._store.has(expectedKey), false);

    // Next read -> MISS, refreshes Redis with rotated ciphertext
    const freshRead = await api('GET', `/api/notes/${noteId}`, { token: aliceToken });
    assert.equal(freshRead.headers.get('x-cache'), 'MISS');
    assert.equal(freshRead.json.data.content, secretV2);
    assert.equal(mockRedis._store.has(expectedKey), true);

    // Delete note -> evicts cache and subsequent GET returns 404
    const delRes = await api('DELETE', `/api/notes/${noteId}`, { token: aliceToken });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.cacheInvalidated, true);
    assert.equal(mockRedis._store.has(expectedKey), false);

    const afterDel = await api('GET', `/api/notes/${noteId}`, { token: aliceToken });
    assert.equal(afterDel.status, 404);
  });

  it('degrades gracefully to MongoDB (X-Cache: BYPASS) when Redis is unavailable', async () => {
    setRedisClientForTest(null, false);

    const res = await api('GET', `/api/notes/${noteId}`, { token: aliceToken });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-cache'), 'BYPASS');
    assert.equal(res.headers.get('x-data-source'), 'mongodb');
    assert.equal(res.json.data.content, secretV1);
  });

  it('measures Before vs After database calls across 20 read-heavy requests', async () => {
    // Warm cache once
    await api('GET', `/api/notes/${noteId}`, { token: aliceToken });

    // BEFORE: 20 uncached reads bypassing Redis
    await api('POST', '/api/notes/cache/reset-metrics', { token: aliceToken });
    const beforeStart = process.hrtime.bigint();
    for (let i = 0; i < 20; i++) {
      const r = await api('GET', `/api/notes/${noteId}?bypassCache=true`, { token: aliceToken });
      assert.equal(r.headers.get('x-data-source'), 'mongodb');
    }
    const beforeTotalMs = Number(process.hrtime.bigint() - beforeStart) / 1e6;
    const beforeMetrics = (await api('GET', '/api/notes/cache/metrics', { token: aliceToken })).json.data;

    // AFTER: 20 cached reads served from Redis
    await api('POST', '/api/notes/cache/reset-metrics', { token: aliceToken });
    const afterStart = process.hrtime.bigint();
    for (let i = 0; i < 20; i++) {
      const r = await api('GET', `/api/notes/${noteId}`, { token: aliceToken });
      assert.equal(r.headers.get('x-cache'), 'HIT');
      assert.equal(r.headers.get('x-data-source'), 'redis');
    }
    const afterTotalMs = Number(process.hrtime.bigint() - afterStart) / 1e6;
    const afterMetrics = (await api('GET', '/api/notes/cache/metrics', { token: aliceToken })).json.data;

    console.log(
      `\n[BENCHMARK BEFORE] 20 Uncached Reads -> MongoDB Queries: ${beforeMetrics.mongoQueriesExecuted} | Total: ${beforeTotalMs.toFixed(2)}ms | Avg: ${(beforeTotalMs / 20).toFixed(2)}ms/req`
    );
    console.log(
      `[BENCHMARK AFTER]  20 Redis Reads    -> MongoDB Queries: ${afterMetrics.mongoQueriesExecuted}  | Cache Hits: ${afterMetrics.cacheHits} | Total: ${afterTotalMs.toFixed(2)}ms | Avg: ${(afterTotalMs / 20).toFixed(2)}ms/req\n`
    );

    assert.equal(beforeMetrics.mongoQueriesExecuted, 20);
    assert.equal(afterMetrics.mongoQueriesExecuted, 0);
    assert.equal(afterMetrics.cacheHits, 20);
    assert.equal(afterMetrics.hitRatioPercent, 100);
  });
});
