/**
 * Integration Tests: Safe File Upload & Storage for Community Q&A Platform
 * Covers:
 *  - Type allowlist, byte-size cap (413), and magic-byte spoofing rejection (415)
 *  - Non-user-controlled CSPRNG storage keys & quarantine/objects directory separation
 *  - Author-only upload ACL, moderation lock/hide download blocking, and sandboxed headers
 *  - Failure Case: Disk/promotion failure rollback leaving zero orphan files or broken metadata
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp, DEFAULT_SEED_QUESTIONS } = require('../../src/app');
const AppError = require('../../src/errors/AppError');

// Minimal valid 1x1 PNG binary (signature + IHDR + IDAT + IEND)
const VALID_PNG_BUFFER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82
]);

describe('Community Q&A — Safe File Upload & Storage Integration Tests', () => {
  let tmpStorage;
  let app;
  let server;
  let baseUrl;

  before(async () => {
    tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-upload-test-'));
    app = createApp(null, { storageRoot: tmpStorage, maxBytesOverride: 1024 });
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  beforeEach(() => {
    app.locals.qaService.seed(DEFAULT_SEED_QUESTIONS);
    for (const sub of ['quarantine', 'objects']) {
      const dir = path.join(tmpStorage, sub);
      for (const f of fs.readdirSync(dir)) {
        fs.unlinkSync(path.join(dir, f));
      }
    }
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    fs.rmSync(tmpStorage, { recursive: true, force: true });
  });

  it('stores valid PNG with opaque UUID name outside src/, sanitizes path traversal display name, and serves with hardened headers', async () => {
    const res = await fetch(`${baseUrl}/api/questions/q_101/attachments`, {
      method: 'POST',
      headers: {
        'x-user-id': 'user_asker_alice',
        'content-type': 'image/png',
        'x-file-name': '../../evil/../../architecture diagram.png'
      },
      body: VALID_PNG_BUFFER
    });

    assert.equal(res.status, 201);
    const json = await res.json();
    assert.equal(json.data.mimeType, 'image/png');
    assert.equal(json.data.displayName, 'architecture diagram.png');
    assert.equal(json.data.storageKey, undefined, 'Internal storageKey must not be leaked in API JSON');
    assert.match(json.data.attachmentId, /^att_[0-9a-f-]{36}$/);

    // Verify storage separation: quarantine empty, 1 opaque PNG in objects/
    const quarantineFiles = fs.readdirSync(path.join(tmpStorage, 'quarantine'));
    const objectFiles = fs.readdirSync(path.join(tmpStorage, 'objects'));
    assert.equal(quarantineFiles.length, 0);
    assert.equal(objectFiles.length, 1);
    assert.equal(objectFiles[0], `${json.data.attachmentId}.png`);

    // Download and verify security headers
    const dl = await fetch(`${baseUrl}/api/questions/q_101/attachments/${json.data.attachmentId}`);
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(dl.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.equal(dl.headers.get('content-disposition'), 'attachment; filename="architecture diagram.png"');
    const downloadedBuf = Buffer.from(await dl.arrayBuffer());
    assert.deepEqual(downloadedBuf, VALID_PNG_BUFFER);
  });

  it('rejects magic-byte spoofed payloads (415) and cleans up quarantine staging', async () => {
    const spoofedExe = Buffer.from('MZ\x90\x00<script>alert(1)</script>');
    const res = await fetch(`${baseUrl}/api/questions/q_101/attachments`, {
      method: 'POST',
      headers: {
        'x-user-id': 'user_asker_alice',
        'content-type': 'image/png',
        'x-file-name': 'fake-screenshot.png'
      },
      body: spoofedExe
    });

    assert.equal(res.status, 415);
    const json = await res.json();
    assert.equal(json.code, 'MAGIC_BYTE_MISMATCH');
    assert.equal(fs.readdirSync(path.join(tmpStorage, 'quarantine')).length, 0);
    assert.equal(fs.readdirSync(path.join(tmpStorage, 'objects')).length, 0);
  });

  it('rejects unsupported MIME types (400) and oversized uploads exceeding byte ceiling (413)', async () => {
    const badMime = await fetch(`${baseUrl}/api/questions/q_101/attachments`, {
      method: 'POST',
      headers: {
        'x-user-id': 'user_asker_alice',
        'content-type': 'text/html',
        'x-file-name': 'xss.html'
      },
      body: '<script>alert(1)</script>'
    });
    assert.equal(badMime.status, 400);
    assert.equal((await badMime.json()).code, 'UNSUPPORTED_FILE_TYPE');

    // Exceed 1024-byte limit
    const oversized = Buffer.concat([VALID_PNG_BUFFER, Buffer.alloc(1500, 0x41)]);
    const tooLarge = await fetch(`${baseUrl}/api/questions/q_101/attachments`, {
      method: 'POST',
      headers: {
        'x-user-id': 'user_asker_alice',
        'content-type': 'image/png',
        'x-file-name': 'huge.png'
      },
      body: oversized
    });
    assert.equal(tooLarge.status, 413);
    assert.equal((await tooLarge.json()).code, 'FILE_TOO_LARGE');
    assert.equal(fs.readdirSync(path.join(tmpStorage, 'quarantine')).length, 0);
    assert.equal(fs.readdirSync(path.join(tmpStorage, 'objects')).length, 0);
  });

  it('enforces upload ownership and blocks member download of attachments on HIDDEN answers (only MODERATOR allowed)', async () => {
    // Non-author Eve cannot upload onto Alice's question
    const unauthorizedUpload = await fetch(`${baseUrl}/api/questions/q_101/attachments`, {
      method: 'POST',
      headers: {
        'x-user-id': 'user_eve',
        'content-type': 'image/png',
        'x-file-name': 'unauth.png'
      },
      body: VALID_PNG_BUFFER
    });
    assert.equal(unauthorizedUpload.status, 403);
    assert.equal((await unauthorizedUpload.json()).code, 'ATTACHMENT_FORBIDDEN');

    // Answer author Bob attaches error log snippet to ans_1 -> 201 Created
    const bobUpload = await fetch(`${baseUrl}/api/questions/q_101/attachments?answerId=ans_1`, {
      method: 'POST',
      headers: {
        'x-user-id': 'user_dev_bob',
        'content-type': 'text/plain',
        'x-file-name': 'pool-error.log'
      },
      body: 'MongoPoolClearedError: connection pool closed'
    });
    assert.equal(bobUpload.status, 201);
    const attId = (await bobUpload.json()).data.attachmentId;

    // Moderator hides ans_1
    const modHide = await fetch(`${baseUrl}/api/questions/q_101/moderate`, {
      method: 'PATCH',
      headers: {
        'x-user-id': 'mod_1',
        'x-user-role': 'MODERATOR',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ answerId: 'ans_1', status: 'HIDDEN', reason: 'PII inside log' })
    });
    assert.equal(modHide.status, 200);

    // Regular MEMBER download of hidden answer attachment -> 403 Forbidden
    const memberDl = await fetch(`${baseUrl}/api/questions/q_101/attachments/${attId}`, {
      headers: { 'x-user-role': 'MEMBER' }
    });
    assert.equal(memberDl.status, 403);
    assert.equal((await memberDl.json()).code, 'ATTACHMENT_MODERATED');

    // MODERATOR download for audit inspection -> 200 OK
    const modDl = await fetch(`${baseUrl}/api/questions/q_101/attachments/${attId}`, {
      headers: { 'x-user-role': 'MODERATOR' }
    });
    assert.equal(modDl.status, 200);
    assert.equal(await modDl.text(), 'MongoPoolClearedError: connection pool closed');

    // Moderator locks question -> further uploads rejected with 409 Conflict
    await fetch(`${baseUrl}/api/questions/q_101/moderate`, {
      method: 'PATCH',
      headers: {
        'x-user-id': 'mod_1',
        'x-user-role': 'MODERATOR',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ status: 'LOCKED', reason: 'Thread archived' })
    });
    const lockedUpload = await fetch(`${baseUrl}/api/questions/q_101/attachments`, {
      method: 'POST',
      headers: {
        'x-user-id': 'user_asker_alice',
        'content-type': 'image/png',
        'x-file-name': 'late.png'
      },
      body: VALID_PNG_BUFFER
    });
    assert.equal(lockedUpload.status, 409);
    assert.equal((await lockedUpload.json()).code, 'POST_MODERATED_OR_LOCKED');
  });

  it('FAILURE CASE: rolls back quarantine staging and metadata atomically when storage promotion fails', async () => {
    const faultyStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-upload-fail-'));
    const failingApp = createApp(null, {
      storageRoot: faultyStorage,
      promoteHook: async () => {
        throw new AppError('Simulated object storage write failure (ENOSPC)', 500, 'STORAGE_PROMOTION_FAILED');
      }
    });
    const failSrv = failingApp.listen(0, '127.0.0.1');
    await new Promise((r) => failSrv.once('listening', r));

    try {
      const port = failSrv.address().port;
      const res = await fetch(`http://127.0.0.1:${port}/api/questions/q_101/attachments`, {
        method: 'POST',
        headers: {
          'x-user-id': 'user_asker_alice',
          'content-type': 'image/png',
          'x-file-name': 'diagram.png'
        },
        body: VALID_PNG_BUFFER
      });

      assert.equal(res.status, 500);
      assert.equal((await res.json()).code, 'STORAGE_PROMOTION_FAILED');
      assert.equal(fs.readdirSync(path.join(faultyStorage, 'quarantine')).length, 0, 'Staging file must be cleaned up');
      assert.equal(fs.readdirSync(path.join(faultyStorage, 'objects')).length, 0, 'No partial file in objects/');
      const q = failingApp.locals.qaService.getQuestion('q_101');
      assert.equal((q.attachments || []).length, 0, 'Metadata must NOT be committed on storage failure');
    } finally {
      await new Promise((r) => failSrv.close(r));
      fs.rmSync(faultyStorage, { recursive: true, force: true });
    }
  });
});
