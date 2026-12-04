/**
 * API Integration Tests: Express Router + Auth + Zod Validation + Error Envelope
 * Exercises live HTTP requests against the Community Q&A Express server.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createApp, DEFAULT_SEED_QUESTIONS } = require('../../src/app');

describe('Community Q&A API Integration Tests — Voting, Accepting & Moderation Routes', () => {
  let app;
  let server;
  let baseUrl;

  before(async () => {
    app = createApp();
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  beforeEach(() => {
    app.locals.qaService.seed(DEFAULT_SEED_QUESTIONS);
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  async function request(method, path, { headers = {}, body = null } = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined
    });
    const json = await res.json();
    return { status: res.status, headers: res.headers, json };
  }

  it('executes full vote -> accept -> moderation lock lifecycle over HTTP with proper statuses', async () => {
    // 1. Unauthenticated request is blocked (401)
    const unauth = await request('POST', '/api/questions/q_101/answers/ans_1/vote', {
      body: { value: 1 }
    });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.json.code, 'AUTH_REQUIRED');
    assert.ok(unauth.headers.get('x-request-id'));

    // 2. Invalid Zod payload (vote value: 5) returns 400
    const invalidPayload = await request('POST', '/api/questions/q_101/answers/ans_1/vote', {
      headers: { 'x-user-id': 'user_dave' },
      body: { value: 5 }
    });
    assert.equal(invalidPayload.status, 400);
    assert.equal(invalidPayload.json.code, 'VALIDATION_ERROR');

    // 3. Valid upvote succeeds (200) and updates answer score (3 -> 4)
    const upvote = await request('POST', '/api/questions/q_101/answers/ans_1/vote', {
      headers: { 'x-user-id': 'user_dave' },
      body: { value: 1 }
    });
    assert.equal(upvote.status, 200);
    assert.equal(upvote.json.data.score, 4);
    assert.equal(upvote.json.data.action, 'CAST');

    // 4. Question author Alice accepts ans_1, then switches acceptance to ans_2
    const accept1 = await request('POST', '/api/questions/q_101/accept', {
      headers: { 'x-user-id': 'user_asker_alice' },
      body: { answerId: 'ans_1' }
    });
    assert.equal(accept1.status, 200);
    assert.equal(accept1.json.data.acceptedCount, 1);

    const accept2 = await request('POST', '/api/questions/q_101/accept', {
      headers: { 'x-user-id': 'user_asker_alice' },
      body: { answerId: 'ans_2' }
    });
    assert.equal(accept2.status, 200);
    assert.equal(accept2.json.data.acceptedAnswerId, 'ans_2');
    assert.equal(accept2.json.data.acceptedCount, 1);

    // 5. Moderator locks question q_101 -> subsequent vote is blocked (409 Conflict)
    const lockRes = await request('PATCH', '/api/questions/q_101/moderate', {
      headers: { 'x-user-id': 'mod_1', 'x-user-role': 'MODERATOR' },
      body: { status: 'LOCKED', reason: 'Resolved and archived' }
    });
    assert.equal(lockRes.status, 200);
    assert.equal(lockRes.json.data.moderationStatus, 'LOCKED');

    const voteAfterLock = await request('POST', '/api/questions/q_101/answers/ans_2/vote', {
      headers: { 'x-user-id': 'user_eve' },
      body: { value: 1 }
    });
    assert.equal(voteAfterLock.status, 409);
    assert.equal(voteAfterLock.json.code, 'POST_MODERATED_OR_LOCKED');

    // 6. Verify persisted state via GET /api/questions/q_101
    const getRes = await request('GET', '/api/questions/q_101');
    assert.equal(getRes.status, 200);
    assert.equal(getRes.json.data.acceptedAnswerId, 'ans_2');
    assert.equal(getRes.json.data.moderationStatus, 'LOCKED');
    assert.equal(getRes.json.data.answers.filter((a) => a.isAccepted).length, 1);
  });
});
