/**
 * Day-15 System Design Verification:
 *  - Measures Node.js Event Loop Blocking Bottleneck (`scryptSync` vs `scryptAsync` on libuv worker pool)
 *  - Verifies Failure Boundaries (MongoDB 503 health isolation, ACL-before-Crypto CPU DoS guard, GCM Tamper isolation)
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const app = require('../src/app');
const Note = require('../src/models/Note');
const { generateToken } = require('../src/middleware/auth');
const { encryptNote, decryptNote, decryptNoteAsync } = require('../src/services/cryptoService');
const { setRedisClientForTest } = require('../src/config/redis');

describe('Secure Notes App — System Design Bottleneck & Failure Boundaries', () => {
  let server;
  let baseUrl;
  let origFind;
  let origFindById;

  const aliceId = new mongoose.Types.ObjectId().toString();
  const bobId = new mongoose.Types.ObjectId().toString();
  const note1Id = new mongoose.Types.ObjectId().toString();
  const note2Id = new mongoose.Types.ObjectId().toString();

  const aliceToken = generateToken({ _id: aliceId, email: 'alice@vault.io', name: 'Alice', role: 'USER' });
  const bobToken = generateToken({ _id: bobId, email: 'bob@vault.io', name: 'Bob', role: 'USER' });

  let notesFixture;

  before(async () => {
    const validEnv = encryptNote('Confidential Architecture Keys');
    const tamperedEnv = { ...encryptNote('Untouched'), authTag: '00'.repeat(16) };

    notesFixture = [
      {
        _id: note1Id,
        title: 'Valid Note',
        encryptedContent: validEnv,
        category: 'General',
        tags: [],
        userId: aliceId,
        collaborators: [],
        createdAt: new Date(),
        updatedAt: new Date()
      },
      {
        _id: note2Id,
        title: 'Tampered Note',
        encryptedContent: tamperedEnv,
        category: 'General',
        tags: [],
        userId: aliceId,
        collaborators: [],
        createdAt: new Date(),
        updatedAt: new Date()
      }
    ];

    origFind = Note.find;
    origFindById = Note.findById;

    Note.find = () => ({
      sort: async () => notesFixture
    });
    Note.findById = async (id) => notesFixture.find((n) => n._id === id) || null;

    setRedisClientForTest(null, false);
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    Note.find = origFind;
    Note.findById = origFindById;
    if (server) await new Promise((r) => server.close(r));
  });

  it('BOTTLENECK MITIGATION: async libuv Scrypt KDF prevents blocking concurrent requests & improves batch throughput', async () => {
    const sampleEnvelopes = Array.from({ length: 8 }, () => encryptNote('Benchmark payload for Scrypt KDF concurrency test'));

    // 1. Measure wall-clock time & concurrent timer drift during synchronous 8-note decryption loop
    let syncTimerJitterMs = 0;
    const syncTimerStart = process.hrtime.bigint();
    const syncTimerPromise = new Promise((resolve) => {
      setTimeout(() => {
        syncTimerJitterMs = Number(process.hrtime.bigint() - syncTimerStart) / 1e6;
        resolve();
      }, 5);
    });
    const syncStart = process.hrtime.bigint();
    for (const env of sampleEnvelopes) {
      decryptNote(env);
    }
    const syncBatchMs = Number(process.hrtime.bigint() - syncStart) / 1e6;
    await syncTimerPromise;

    // 2. Measure wall-clock time & concurrent timer drift during async libuv-offloaded 8-note decryption
    let asyncTimerJitterMs = 0;
    const asyncTimerStart = process.hrtime.bigint();
    const asyncTimerPromise = new Promise((resolve) => {
      setTimeout(() => {
        asyncTimerJitterMs = Number(process.hrtime.bigint() - asyncTimerStart) / 1e6;
        resolve();
      }, 5);
    });
    const asyncStart = process.hrtime.bigint();
    await Promise.all(sampleEnvelopes.map((env) => decryptNoteAsync(env)));
    const asyncBatchMs = Number(process.hrtime.bigint() - asyncStart) / 1e6;
    await asyncTimerPromise;

    console.log(
      `\n[BOTTLENECK METRIC] 8-Note Decrypt Batch: Sync=${syncBatchMs.toFixed(2)}ms (5ms timer stalled to ${syncTimerJitterMs.toFixed(2)}ms) vs Async(libuv)=${asyncBatchMs.toFixed(2)}ms (5ms timer fired in ${asyncTimerJitterMs.toFixed(2)}ms)\n`
    );

    assert.ok(
      asyncTimerJitterMs < syncTimerJitterMs,
      `Async Scrypt must unblock event loop timer (${asyncTimerJitterMs.toFixed(2)}ms < ${syncTimerJitterMs.toFixed(2)}ms)`
    );
    assert.ok(
      asyncBatchMs < syncBatchMs,
      `Parallel libuv Scrypt must improve batch latency (${asyncBatchMs.toFixed(2)}ms < ${syncBatchMs.toFixed(2)}ms)`
    );
  });

  it('FAILURE BOUNDARY 1: MongoDB outage triggers 503 unhealthy on /health for clean LB drain', async () => {
    // By default in unit mode mongoose.connection.readyState === 0 (disconnected)
    const res = await fetch(`${baseUrl}/health`);
    const json = await res.json();
    assert.equal(res.status, 503);
    assert.equal(json.status, 'unhealthy');
    assert.equal(json.database, 'disconnected');
  });

  it('FAILURE BOUNDARY 2: Tampered GCM authTag isolates failure to affected note without crashing list endpoint', async () => {
    const res = await fetch(`${baseUrl}/api/notes`, {
      headers: { Authorization: `Bearer ${aliceToken}` }
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.count, 2);

    const valid = json.data.find((n) => n.id === note1Id);
    const tampered = json.data.find((n) => n.id === note2Id);
    assert.equal(valid.content, 'Confidential Architecture Keys');
    assert.equal(valid.decryptionError, null);
    assert.equal(tampered.content, null);
    assert.match(tampered.decryptionError, /Tamper detection failed/);
  });

  it('FAILURE BOUNDARY 3: Unauthorized caller is rejected (403) BEFORE Scrypt CPU runs (anti-DoS guard)', async () => {
    const start = process.hrtime.bigint();
    const res = await fetch(`${baseUrl}/api/notes/${note1Id}`, {
      headers: { Authorization: `Bearer ${bobToken}` }
    });
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    assert.equal(res.status, 403);
    assert.ok(elapsedMs < 20, `Expected fast ACL rejection without Scrypt CPU burn (<20ms), took ${elapsedMs.toFixed(2)}ms`);
  });
});
