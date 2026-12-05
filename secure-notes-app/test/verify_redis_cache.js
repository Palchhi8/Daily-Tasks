/**
 * Day-11: Live Redis Caching Verification & Before/After Benchmark
 * Context: Secure Notes App (AES-256-GCM Encryption + Access Control)
 */
const assert = require('assert');
const { execSync } = require('child_process');

const BASE_URL = 'http://127.0.0.1:4000';

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
  red: '\x1b[31m'
};

function redisCli(args) {
  return execSync(`docker exec secure_notes_redis_cache redis-cli ${args}`, {
    encoding: 'utf8'
  }).trim();
}

async function api(method, path, { token = null, body = null } = {}) {
  const start = process.hrtime.bigint();
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  const json = await res.json();
  return { status: res.status, headers: res.headers, json, ms };
}

async function runRedisVerification() {
  console.log(`\n${C.bold}${C.cyan}============================================================================${C.reset}`);
  console.log(`${C.bold}${C.cyan}  DAY-11: REDIS CACHING VERIFICATION — SECURE NOTES APP                     ${C.reset}`);
  console.log(`${C.bold}${C.cyan}============================================================================${C.reset}\n`);

  // 1. Verify Health (MongoDB + Redis)
  const health = await api('GET', '/health');
  assert.strictEqual(health.status, 200);
  assert.strictEqual(health.json.database, 'connected');
  assert.strictEqual(health.json.redis, 'connected');
  console.log(`  ${C.green}✔ [Health]${C.reset} DB: ${health.json.database} | Redis: ${health.json.redis}`);

  // 2. Register Owner (Alice) & Unauthorized User (Bob)
  const suffix = Date.now();
  const aliceReg = await api('POST', '/api/auth/register', {
    name: 'Alice Owner',
    email: `alice.redis.${suffix}@vault.io`,
    password: 'StrongPassword123!'
  });
  const aliceToken = aliceReg.json.data.token;

  const bobReg = await api('POST', '/api/auth/register', {
    name: 'Bob Intruder',
    email: `bob.redis.${suffix}@vault.io`,
    password: 'StrongPassword123!'
  });
  const bobToken = bobReg.json.data.token;

  // 3. Create Encrypted Note
  const secretV1 = 'MASTER_API_SECRET=vault_live_8842_TOP_SECRET';
  const createRes = await api('POST', '/api/notes', {
    token: aliceToken,
    body: {
      title: 'Production HSM Master Credentials',
      content: secretV1,
      category: 'Credentials',
      tags: ['hsm', 'prod']
    }
  });
  assert.strictEqual(createRes.status, 201);
  const noteId = createRes.json.data.id;
  const expectedKey = `secure_notes:v1:note:${noteId}`;
  console.log(`  ${C.green}✔ [Created]${C.reset} Encrypted Note ${noteId} (Key: ${expectedKey})`);

  // Reset metrics before measuring Miss/Hit behavior
  await api('POST', '/api/notes/cache/reset-metrics', { token: aliceToken });

  // 4. First Read -> CACHE MISS (Queries MongoDB + Warms Redis with Ciphertext)
  const missRes = await api('GET', `/api/notes/${noteId}`, { token: aliceToken });
  assert.strictEqual(missRes.status, 200);
  assert.strictEqual(missRes.headers.get('x-cache'), 'MISS');
  assert.strictEqual(missRes.headers.get('x-data-source'), 'mongodb');
  assert.strictEqual(missRes.json.data.content, secretV1);
  console.log(`  ${C.green}✔ [Cache Miss]${C.reset} GET /api/notes/${noteId} -> X-Cache=MISS | Source=mongodb (${missRes.ms.toFixed(2)}ms)`);

  // 5. Inspect Redis Key & Confirm ZERO Plaintext Stored
  const redisTtl = Number(redisCli(`TTL ${expectedKey}`));
  const redisRawValue = redisCli(`GET ${expectedKey}`);
  assert.ok(redisTtl > 0 && redisTtl <= 330, `Expected TTL 1..330s, got ${redisTtl}`);
  assert.ok(!redisRawValue.includes('vault_live_8842'), 'Plaintext must NEVER exist inside Redis!');
  assert.ok(redisRawValue.includes('ciphertext') && redisRawValue.includes('authTag'));
  console.log(`  ${C.green}✔ [Encrypted Cache]${C.reset} Redis TTL=${redisTtl}s | Zero plaintext in Redis (AES-256-GCM ciphertext only)`);

  // 6. Access Control Enforcement on Hot Cache Hit (Unauthorized Bob -> 403)
  const bobRead = await api('GET', `/api/notes/${noteId}`, { token: bobToken });
  assert.strictEqual(bobRead.status, 403);
  console.log(`  ${C.green}✔ [ACL on Cache Hit]${C.reset} Unauthorized user Bob blocked with HTTP 403 even with key hot in Redis!`);

  // 7. Second Read -> CACHE HIT (Zero MongoDB Queries)
  const hitRes = await api('GET', `/api/notes/${noteId}`, { token: aliceToken });
  assert.strictEqual(hitRes.status, 200);
  assert.strictEqual(hitRes.headers.get('x-cache'), 'HIT');
  assert.strictEqual(hitRes.headers.get('x-data-source'), 'redis');
  assert.strictEqual(hitRes.json.data.content, secretV1);
  console.log(`  ${C.green}✔ [Cache Hit]${C.reset} GET /api/notes/${noteId} -> X-Cache=HIT  | Source=redis   (${hitRes.ms.toFixed(2)}ms)`);

  // 8. Before vs After Benchmark (20 Reads)
  console.log(`\n${C.yellow}► BENCHMARK: 20 Read-Heavy Requests (Before Caching vs After Redis Caching)${C.reset}`);
  await api('POST', '/api/notes/cache/reset-metrics', { token: aliceToken });

  const beforeStart = process.hrtime.bigint();
  for (let i = 0; i < 20; i++) {
    const r = await api('GET', `/api/notes/${noteId}?bypassCache=true`, { token: aliceToken });
    assert.strictEqual(r.headers.get('x-data-source'), 'mongodb');
  }
  const beforeTotalMs = Number(process.hrtime.bigint() - beforeStart) / 1e6;
  const beforeMetrics = (await api('GET', '/api/notes/cache/metrics', { token: aliceToken })).json.data;

  await api('POST', '/api/notes/cache/reset-metrics', { token: aliceToken });

  const afterStart = process.hrtime.bigint();
  for (let i = 0; i < 20; i++) {
    const r = await api('GET', `/api/notes/${noteId}`, { token: aliceToken });
    assert.strictEqual(r.headers.get('x-cache'), 'HIT');
    assert.strictEqual(r.headers.get('x-data-source'), 'redis');
  }
  const afterTotalMs = Number(process.hrtime.bigint() - afterStart) / 1e6;
  const afterMetrics = (await api('GET', '/api/notes/cache/metrics', { token: aliceToken })).json.data;

  const speedupPct = (((beforeTotalMs - afterTotalMs) / beforeTotalMs) * 100).toFixed(1);
  console.log(`  Before (20 Uncached Reads): MongoDB Queries=${beforeMetrics.mongoQueriesExecuted} | Total=${beforeTotalMs.toFixed(2)}ms | Avg=${(beforeTotalMs / 20).toFixed(2)}ms/req`);
  console.log(`  After  (20 Redis Reads):    MongoDB Queries=${afterMetrics.mongoQueriesExecuted}  | Hits=${afterMetrics.cacheHits} | Total=${afterTotalMs.toFixed(2)}ms | Avg=${(afterTotalMs / 20).toFixed(2)}ms/req (${speedupPct}% faster, 100% DB load reduction)`);

  assert.strictEqual(beforeMetrics.mongoQueriesExecuted, 20);
  assert.strictEqual(afterMetrics.mongoQueriesExecuted, 0);
  assert.strictEqual(afterMetrics.cacheHits, 20);

  // 9. Cache Invalidation on Update (PATCH) & Delete (DELETE)
  console.log(`\n${C.yellow}► INVALIDATION: Verifying Immediate Cache Eviction on Note Update & Delete${C.reset}`);
  const secretV2 = 'ROTATED_API_SECRET=vault_live_9910_ROTATED';
  const patchRes = await api('PATCH', `/api/notes/${noteId}`, {
    token: aliceToken,
    body: { content: secretV2 }
  });
  assert.strictEqual(patchRes.status, 200);
  assert.strictEqual(patchRes.json.cacheInvalidated, true);
  assert.strictEqual(redisCli(`EXISTS ${expectedKey}`), '0');
  console.log(`  ${C.green}✔ [Update Eviction]${C.reset} PATCH /api/notes/${noteId} -> Cache key evicted (EXISTS=0)`);

  // Read after invalidation -> Cache Miss, returns rotated secret
  const afterUpdateMiss = await api('GET', `/api/notes/${noteId}`, { token: aliceToken });
  assert.strictEqual(afterUpdateMiss.headers.get('x-cache'), 'MISS');
  assert.strictEqual(afterUpdateMiss.json.data.content, secretV2);
  console.log(`  ${C.green}✔ [Fresh Read]${C.reset} Next GET returned X-Cache=MISS with newly re-encrypted secret`);

  // Delete evicts cache
  const delRes = await api('DELETE', `/api/notes/${noteId}`, { token: aliceToken });
  assert.strictEqual(delRes.status, 200);
  assert.strictEqual(redisCli(`EXISTS ${expectedKey}`), '0');

  const afterDelRead = await api('GET', `/api/notes/${noteId}`, { token: aliceToken });
  assert.strictEqual(afterDelRead.status, 404);
  console.log(`  ${C.green}✔ [Delete Eviction]${C.reset} DELETE evicted Redis key; subsequent GET -> HTTP 404\n`);

  console.log(`${C.bold}${C.green}★ ALL REDIS CACHING, ENCRYPTION, ACL & INVALIDATION CHECKS PASSED!${C.reset}\n`);
}

runRedisVerification().catch((err) => {
  console.error(`${C.red}Redis verification failed:${C.reset}`, err);
  process.exit(1);
});
