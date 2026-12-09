/**
 * Safe Attachment Storage Service for Community Q&A Platform
 *
 * Security Invariants:
 *  - Separates incoming quarantine staging (`quarantine/`) from verified storage (`objects/`), both outside `src/`.
 *  - Never uses user-controlled filenames on disk; assigns opaque `att_<uuid>.<ext>` keys.
 *  - Validates Content-Type allowlist, streaming byte size ceiling, and binary magic-byte signatures.
 *  - Atomically cleans up quarantine files on validation, authorization, or storage promotion failures.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const AppError = require('../errors/AppError');

const ALLOWED_MIME_TYPES = {
  'image/png': { ext: 'png', maxBytes: 2 * 1024 * 1024 },
  'image/jpeg': { ext: 'jpg', maxBytes: 2 * 1024 * 1024 },
  'image/webp': { ext: 'webp', maxBytes: 2 * 1024 * 1024 },
  'text/plain': { ext: 'txt', maxBytes: 256 * 1024 }
};

function sanitizeDisplayName(rawName, fallbackExt) {
  const base = path.basename(String(rawName || `attachment.${fallbackExt}`));
  let cleaned = '';
  for (let i = 0; i < base.length; i++) {
    const ch = base[i];
    const code = base.charCodeAt(i);
    if (code >= 32 && code !== 127 && /[a-zA-Z0-9._ -]/.test(ch)) {
      cleaned += ch;
    } else {
      cleaned += '_';
    }
  }
  const trimmed = cleaned.trim().slice(0, 80);
  return trimmed || `attachment.${fallbackExt}`;
}

/**
 * Inspects actual binary magic bytes rather than trusting file extension or MIME header.
 */
function verifyMagicBytes(buffer, declaredMime) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return false;
  }

  if (declaredMime === 'image/png') {
    // PNG signature: 89 50 4E 47 0D 0A 1A 0A
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    return buffer.length >= 8 && sig.every((b, idx) => buffer[idx] === b);
  }

  if (declaredMime === 'image/jpeg') {
    // JPEG SOI marker: FF D8 FF
    return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }

  if (declaredMime === 'image/webp') {
    // RIFF....WEBP
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }

  if (declaredMime === 'text/plain') {
    // Reject NUL bytes (binary executable masquerading as text) and obvious HTML scripts
    if (buffer.includes(0x00)) return false;
    const sample = buffer.subarray(0, Math.min(buffer.length, 4096)).toString('utf8').toLowerCase();
    if (sample.includes('<script') || sample.includes('<!doctype html')) {
      return false;
    }
    return true;
  }

  return false;
}

function createAttachmentStorage(options = {}) {
  const storageRoot = options.storageRoot || path.resolve(__dirname, '../../storage');
  const quarantineDir = path.join(storageRoot, 'quarantine');
  const objectsDir = path.join(storageRoot, 'objects');
  const maxBytesOverride = options.maxBytesOverride || null;

  fs.mkdirSync(quarantineDir, { recursive: true });
  fs.mkdirSync(objectsDir, { recursive: true });

  // Optional fault-injection hook for testing atomic rollback on storage promotion failure
  const promoteHook = options.promoteHook || null;

  function safeUnlink(filePath) {
    try {
      if (filePath && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // Best-effort cleanup
    }
  }

  /**
   * Streams incoming HTTP body into separated `quarantine/`, enforces byte limit,
   * validates magic bytes, promotes to `objects/` under opaque CSPRNG name, and rolls back on any error.
   */
  async function ingestUploadStream({ req, declaredMime, rawDisplayName, preCheckFn }) {
    const normalizedMime = String(declaredMime || '').split(';')[0].trim().toLowerCase();
    const policy = ALLOWED_MIME_TYPES[normalizedMime];

    if (!policy) {
      throw AppError.badRequest(
        `Unsupported media type '${normalizedMime || 'unknown'}'. Allowed: ${Object.keys(ALLOWED_MIME_TYPES).join(', ')}.`,
        'UNSUPPORTED_FILE_TYPE'
      );
    }

    // Run domain authorization & moderation checks BEFORE accepting file bytes when possible
    if (preCheckFn) {
      preCheckFn();
    }

    const maxAllowedBytes = maxBytesOverride || policy.maxBytes;
    const stagingPath = path.join(quarantineDir, `stg_${crypto.randomUUID()}.part`);
    const chunks = [];
    let totalBytes = 0;

    try {
      await new Promise((resolve, reject) => {
        const writeStream = fs.createWriteStream(stagingPath, { flags: 'wx' });
        let settled = false;

        const fail = (err) => {
          if (settled) return;
          settled = true;
          writeStream.destroy();
          reject(err);
        };

        req.on('data', (chunk) => {
          if (settled) return;
          totalBytes += chunk.length;
          if (totalBytes > maxAllowedBytes) {
            req.pause();
            return fail(
              new AppError(
                `Uploaded file exceeds maximum allowed size (${maxAllowedBytes} bytes).`,
                413,
                'FILE_TOO_LARGE'
              )
            );
          }
          chunks.push(chunk);
          writeStream.write(chunk);
        });

        req.on('end', () => {
          if (settled) return;
          writeStream.end(() => {
            settled = true;
            resolve();
          });
        });

        req.on('error', fail);
        writeStream.on('error', fail);
      });

      if (totalBytes === 0) {
        throw AppError.badRequest('Uploaded file cannot be empty.', 'EMPTY_FILE');
      }

      const fullBuffer = Buffer.concat(chunks);
      if (!verifyMagicBytes(fullBuffer, normalizedMime)) {
        throw new AppError(
          `File signature does not match declared Content-Type '${normalizedMime}'.`,
          415,
          'MAGIC_BYTE_MISMATCH'
        );
      }

      // Generate strictly non-user-controlled opaque key
      const attachmentId = `att_${crypto.randomUUID()}`;
      const storageKey = `${attachmentId}.${policy.ext}`;
      const objectPath = path.join(objectsDir, storageKey);
      const sha256 = crypto.createHash('sha256').update(fullBuffer).digest('hex');

      if (promoteHook) {
        await promoteHook({ stagingPath, objectPath, storageKey });
      }

      // Promote atomically from quarantine -> verified object storage
      fs.renameSync(stagingPath, objectPath);

      return {
        attachmentId,
        storageKey,
        mimeType: normalizedMime,
        sizeBytes: totalBytes,
        sha256,
        displayName: sanitizeDisplayName(rawDisplayName, policy.ext),
        uploadedAt: new Date().toISOString()
      };
    } catch (err) {
      safeUnlink(stagingPath);
      throw err;
    }
  }

  function resolveVerifiedObjectPath(storageKey) {
    // Defense-in-depth: validate opaque key format & confirm resolved path stays inside objectsDir
    if (!/^att_[0-9a-f-]{36}\.(png|jpg|webp|txt)$/.test(storageKey)) {
      throw AppError.badRequest('Invalid attachment storage key.', 'INVALID_STORAGE_KEY');
    }
    const resolved = path.resolve(objectsDir, storageKey);
    if (!resolved.startsWith(path.resolve(objectsDir) + path.sep)) {
      throw AppError.forbidden('Path traversal detected.', 'PATH_TRAVERSAL_BLOCKED');
    }
    if (!fs.existsSync(resolved)) {
      throw AppError.notFound('Attachment binary not found in object store.', 'OBJECT_NOT_FOUND');
    }
    return resolved;
  }

  function deleteObject(storageKey) {
    const p = path.join(objectsDir, storageKey);
    safeUnlink(p);
  }

  return {
    storageRoot,
    quarantineDir,
    objectsDir,
    ingestUploadStream,
    resolveVerifiedObjectPath,
    deleteObject
  };
}

module.exports = {
  createAttachmentStorage,
  verifyMagicBytes,
  sanitizeDisplayName,
  ALLOWED_MIME_TYPES
};
