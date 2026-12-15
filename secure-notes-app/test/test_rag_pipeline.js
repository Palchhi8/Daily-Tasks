/**
 * Day-19 Verification Suite: Tiny RAG Mini-Prototype for Secure Notes App
 * Covers chunking, vector retrieval, grounded answer citations, "not found" refusals,
 * and JWT + classification access control over retrieved chunks.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/app');
const { generateToken } = require('../src/middleware/auth');
const {
  SECURITY_KNOWLEDGE_DOCS,
  chunkDocument,
  embedTextLocally,
  createRagService
} = require('../src/services/ragService');

describe('Day-19: Tiny RAG Mini-Prototype — Secure Notes (Encryption & Access Control)', () => {
  const rag = createRagService();
  let server;
  let baseUrl;
  let userToken;
  let adminToken;

  before(async () => {
    userToken = generateToken({
      _id: 'usr_alice_01',
      email: 'alice@securenotes.dev',
      name: 'Alice Member',
      role: 'USER'
    });
    adminToken = generateToken({
      _id: 'usr_admin_99',
      email: 'secops@securenotes.dev',
      name: 'SecOps Admin',
      role: 'ADMIN'
    });

    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  async function postRag(path, { token = null, body = null } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;

    const res = await fetch(`${baseUrl}${path}`, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: res.status, json: await res.json() };
  }

  it('chunks the 4 security knowledge documents and produces L2 unit vectors', () => {
    assert.equal(SECURITY_KNOWLEDGE_DOCS.length, 4);
    const allChunks = SECURITY_KNOWLEDGE_DOCS.flatMap((doc) => chunkDocument(doc));
    assert.ok(allChunks.length >= 4, 'Expected at least 1 chunk per document');

    const vec = embedTextLocally('AES-256-GCM 12-byte IV and Scrypt salt');
    const norm = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0));
    assert.ok(Math.abs(norm - 1.0) < 1e-6, `Expected unit L2 norm, got ${norm}`);
  });

  it('returns retrieved chunks and context-grounded cited answers for encryption & ACL queries', async () => {
    // 1. Encryption concepts query
    const res1 = await rag.ask({
      query: 'How does Secure Notes prevent key or IV reuse across notes?'
    });
    assert.equal(res1.status, 'ANSWERED');
    assert.ok(res1.retrievedChunks.length >= 1);
    assert.equal(res1.retrievedChunks[0].docId, 'doc-crypto-01');
    assert.ok(res1.citations.includes(res1.retrievedChunks[0].chunkId));
    assert.match(res1.answer, /salt|IV|scrypt/i);

    // 2. Access control + Redis cache-aside query
    const res2 = await rag.ask({
      query: 'Are plaintext notes stored in Redis cache, and when is access control checked?'
    });
    assert.equal(res2.status, 'ANSWERED');
    assert.equal(res2.retrievedChunks[0].docId, 'doc-acl-02');
    assert.match(res2.answer, /evaluateNoteAccess|Redis|encrypted|ciphertext/i);

    // 3. Concurrency & key rotation query
    const res3 = await rag.ask({
      query: 'How are blocking scryptSync bottlenecks mitigated during key rotation?'
    });
    assert.equal(res3.status, 'ANSWERED');
    assert.equal(res3.retrievedChunks[0].docId, 'doc-sys-03');
    assert.match(res3.answer, /libuv|worker|re-encryption/i);
  });

  it('returns explicit NOT FOUND when query facts are absent from security docs', async () => {
    // Unsupported authentication feature that shares generic words ("Secure Notes", "login")
    const unsupportedFeature = await rag.ask({
      query: 'Does Secure Notes support WebAuthn FIDO2 passkeys or FaceID login?'
    });
    assert.equal(unsupportedFeature.status, 'NOT_FOUND');
    assert.match(unsupportedFeature.answer, /not found/i);
    assert.deepEqual(unsupportedFeature.retrievedChunks, []);
    assert.deepEqual(unsupportedFeature.citations, []);

    // Completely out-of-domain query
    const offTopic = await rag.ask({
      query: 'What oven temperature is best for baking sourdough bread?'
    });
    assert.equal(offTopic.status, 'NOT_FOUND');
    assert.match(offTopic.answer, /not found/i);
    assert.deepEqual(offTopic.retrievedChunks, []);
  });

  it('enforces JWT authentication and ADMIN_ONLY chunk clearance on POST /api/rag/ask', async () => {
    // 1. Unauthenticated request is rejected
    const unauth = await postRag('/api/rag/ask', {
      body: { query: 'How does AES-256-GCM work?' }
    });
    assert.equal(unauth.status, 401);

    // 2. Regular USER sees only PUBLIC_SECURITY_DOC chunks; ADMIN runbook query returns NOT_FOUND
    const userDocs = await postRag('/api/rag/docs', { token: userToken });
    assert.equal(userDocs.status, 200);
    assert.equal(userDocs.json.count, 3);

    const userIncidentAsk = await postRag('/api/rag/ask', {
      token: userToken,
      body: { query: 'What is the emergency JWT_SECRET rollover containment runbook?' }
    });
    assert.equal(userIncidentAsk.status, 200);
    assert.equal(userIncidentAsk.json.data.status, 'NOT_FOUND');
    assert.match(userIncidentAsk.json.data.answer, /not found/i);

    // 3. ADMIN user CAN retrieve doc-ir-04 and receive the grounded runbook answer
    const adminIncidentAsk = await postRag('/api/rag/ask', {
      token: adminToken,
      body: { query: 'What is the emergency JWT_SECRET rollover containment runbook?' }
    });
    assert.equal(adminIncidentAsk.status, 200);
    assert.equal(adminIncidentAsk.json.data.status, 'ANSWERED');
    assert.equal(adminIncidentAsk.json.data.retrievedChunks[0].docId, 'doc-ir-04');
    assert.equal(adminIncidentAsk.json.data.retrievedChunks[0].classification, 'ADMIN_ONLY');
    assert.match(adminIncidentAsk.json.data.answer, /JWT_SECRET|rollover|vault/i);
  });
});
