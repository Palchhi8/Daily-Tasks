/**
 * Day-18 Tests: Semantic Search, Chunking, Moderation Filtering & Evaluation Queries
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createApp, DEFAULT_SEED_QUESTIONS } = require('../../src/app');
const {
  chunkTextWithOverlap,
  embedTextLocally,
  MIN_SIMILARITY_THRESHOLD
} = require('../../src/services/semanticSearchService');

describe('Day-18: Embeddings & Semantic Search for Community Q&A', () => {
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

  it('produces L2 unit vectors and overlapping sliding-window chunks for long answers', () => {
    const vec = embedTextLocally('Prevent MongoDB socket leaks during Express shutdown');
    assert.equal(vec.length, 128);
    const l2Norm = Math.sqrt(vec.reduce((sum, v) => sum + v * v, 0));
    assert.ok(Math.abs(l2Norm - 1.0) < 1e-6, `Expected unit L2 norm, got ${l2Norm}`);

    const longAnswer = `${'word '.repeat(120)}end_marker`;
    const chunks = chunkTextWithOverlap(longAnswer, 200, 40);
    assert.ok(chunks.length >= 3, 'Expected long answer to split into multiple overlapping chunks');
    assert.ok(chunks[chunks.length - 1].includes('end_marker'));
  });

  it('evaluates all 3 domain benchmark queries and ranks accepted answers highest', async () => {
    // Evaluation Query 1: Paraphrased database connection leak + graceful shutdown
    const eval1 = await request(
      'GET',
      '/api/questions/search?q=database%20sockets%20leaking%20when%20shutting%20down%20API&topK=3'
    );
    assert.equal(eval1.status, 200);
    assert.equal(eval1.json.data.noRelevantMatch, false);
    assert.equal(eval1.json.data.matches[0].questionId, 'q_101');
    assert.ok(eval1.json.data.matches[0].cosineSimilarity >= MIN_SIMILARITY_THRESHOLD);

    // Evaluation Query 2: Paraphrased corporate Okta SAML SSO redirect loop
    const eval2 = await request(
      'GET',
      '/api/questions/search?q=corporate%20signin%20keeps%20bouncing%20back%20to%20Okta%20IdP&topK=3'
    );
    assert.equal(eval2.status, 200);
    assert.equal(eval2.json.data.matches[0].questionId, 'q_102');
    assert.equal(eval2.json.data.matches[0].answerId, 'ans_201');
    assert.equal(eval2.json.data.matches[0].isAccepted, true);

    // Evaluation Query 3: Paraphrased duplicate vote spam / idempotent voting + accepted answer
    const eval3 = await request(
      'GET',
      '/api/questions/search?q=prevent%20spam%20clicks%20from%20inflating%20answer%20karma&topK=3&onlyAccepted=true'
    );
    assert.equal(eval3.status, 200);
    assert.equal(eval3.json.data.matches[0].questionId, 'q_103');
    assert.equal(eval3.json.data.matches[0].answerId, 'ans_301');
    assert.ok(eval3.json.data.matches.every((m) => m.isAccepted === true));
  });

  it('Failure Case A: rejects off-topic queries below similarity threshold with noRelevantMatch=true', async () => {
    const res = await request(
      'GET',
      '/api/questions/search?q=best%20sourdough%20pizza%20dough%20hydration%20ratio'
    );
    assert.equal(res.status, 200);
    assert.equal(res.json.data.noRelevantMatch, true);
    assert.equal(res.json.data.count, 0);
    assert.deepEqual(res.json.data.matches, []);
    assert.equal(res.json.data.minSimilarityThreshold, MIN_SIMILARITY_THRESHOLD);

    // Also validates short queries fail fast with 400
    const badQuery = await request('GET', '/api/questions/search?q=a');
    assert.equal(badQuery.status, 400);
    assert.equal(badQuery.json.code, 'VALIDATION_ERROR');
  });

  it('Failure Case B: excludes HIDDEN moderated questions/answers from regular member search', async () => {
    // Moderator hides q_102 due to policy review
    const modRes = await request('PATCH', '/api/questions/q_102/moderate', {
      headers: { 'x-user-id': 'mod_elena', 'x-user-role': 'MODERATOR' },
      body: { status: 'HIDDEN', reason: 'Pending PII redaction in Nginx logs' }
    });
    assert.equal(modRes.status, 200);

    // Member search for SSO redirect must NOT leak any q_102 chunks
    const memberSearch = await request(
      'GET',
      '/api/questions/search?q=corporate%20signin%20keeps%20bouncing%20back%20to%20Okta%20IdP'
    );
    assert.equal(memberSearch.status, 200);
    assert.ok(
      memberSearch.json.data.matches.every((m) => m.questionId !== 'q_102'),
      'Expected HIDDEN question q_102 to be filtered from MEMBER semantic search'
    );

    // Moderator audit search CAN still retrieve moderated chunks
    const modSearch = await request(
      'GET',
      '/api/questions/search?q=corporate%20signin%20keeps%20bouncing%20back%20to%20Okta%20IdP',
      { headers: { 'x-user-role': 'MODERATOR' } }
    );
    assert.equal(modSearch.status, 200);
    assert.equal(modSearch.json.data.matches[0].questionId, 'q_102');
    assert.equal(modSearch.json.data.matches[0].parentQuestionStatus, 'HIDDEN');
  });
});
