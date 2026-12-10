const express = require('express');
const router = express.Router();
const Note = require('../models/Note');
const { authenticateToken } = require('../middleware/auth');
const { checkNoteAccess, evaluateNoteAccess } = require('../middleware/noteAccess');
const { encryptNoteAsync, decryptNoteAsync } = require('../services/cryptoService');
const {
  getCachedNote,
  setCachedNote,
  invalidateNoteCache,
  recordMongoQuery,
  getCacheMetrics,
  resetCacheMetrics
} = require('../services/cacheService');
const { z } = require('zod');

// All note endpoints require valid JWT authentication
router.use(authenticateToken);

const createNoteSchema = z.object({
  title: z.string().min(1).max(200),
  content: z.string().min(1),
  category: z.string().optional(),
  tags: z.array(z.string()).optional()
});

const updateNoteSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  content: z.string().min(1).optional(),
  category: z.string().optional(),
  tags: z.array(z.string()).optional()
});

/**
 * POST /api/notes
 * Creates note: Encrypts plaintext content with AES-256-GCM before saving to DB
 */
router.post('/', async (req, res, next) => {
  try {
    const parse = createNoteSchema.safeParse(req.body);
    if (!parse.success) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        details: parse.error.issues
      });
    }

    const { title, content, category, tags } = parse.data;

    // Encrypt sensitive content with non-blocking async AES-256-GCM + libuv Scrypt KDF
    const encryptedEnvelope = await encryptNoteAsync(content);

    const note = await Note.create({
      title,
      encryptedContent: encryptedEnvelope,
      category: category || 'General',
      tags: tags || [],
      userId: req.user.id,
      isEncrypted: true
    });

    res.status(201).json({
      success: true,
      message: 'Note created and encrypted with AES-256-GCM.',
      data: {
        id: note._id,
        title: note.title,
        content, // Returned to creator in cleartext on creation
        category: note.category,
        tags: note.tags,
        isEncrypted: true,
        createdAt: note.createdAt,
        cryptoMetadata: {
          algorithm: encryptedEnvelope.algorithm,
          ivLength: encryptedEnvelope.iv.length,
          authTagLength: encryptedEnvelope.authTag.length
        }
      }
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/notes
 * Lists all notes accessible to requesting user. Decrypts content on the fly.
 */
router.get('/', async (req, res, next) => {
  try {
    const notes = await Note.find({
      $or: [{ userId: req.user.id }, { 'collaborators.userId': req.user.id }]
    }).sort({ createdAt: -1 });

    const decryptedNotes = await Promise.all(
      notes.map(async (note) => {
        let content = null;
        let decryptionError = null;

        try {
          content = await decryptNoteAsync(note.encryptedContent);
        } catch (err) {
          decryptionError = 'Tamper detection failed or decryption error: ' + err.message;
        }

        return {
          id: note._id,
          title: note.title,
          content,
          decryptionError,
          category: note.category,
          tags: note.tags,
          isOwner: note.userId.toString() === req.user.id.toString(),
          createdAt: note.createdAt,
          updatedAt: note.updatedAt
        };
      })
    );

    res.status(200).json({
      success: true,
      count: decryptedNotes.length,
      data: decryptedNotes
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/notes/cache/metrics
 * Inspects live Redis cache hits, misses, invalidations, and saved MongoDB queries
 */
router.get('/cache/metrics', (req, res) => {
  res.status(200).json({
    success: true,
    data: getCacheMetrics()
  });
});

/**
 * POST /api/notes/cache/reset-metrics
 * Resets in-memory cache telemetry counters for benchmarking runs
 */
router.post('/cache/reset-metrics', (req, res) => {
  resetCacheMetrics();
  res.status(200).json({
    success: true,
    message: 'Cache metrics reset successfully.'
  });
});

/**
 * GET /api/notes/:id
 * Read-heavy single-note retrieval backed by Redis Cache-Aside.
 * - Stores ONLY AES-256-GCM ciphertext + ACL metadata in Redis (zero plaintext at rest)
 * - Enforces evaluateNoteAccess BEFORE decrypting on both HIT and MISS paths
 */
router.get('/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    const forceBypass = req.query.bypassCache === 'true';

    let cacheLookup = { status: 'BYPASS', data: null, key: `secure_notes:v1:note:${id}` };
    if (!forceBypass) {
      cacheLookup = await getCachedNote(id);
    }

    let noteRecord = cacheLookup.data;
    let dataSource = 'redis';

    if (!noteRecord) {
      dataSource = 'mongodb';
      recordMongoQuery();
      noteRecord = await Note.findById(id);

      if (!noteRecord) {
        return res.status(404).json({
          success: false,
          error: 'NotFound',
          message: `Note '${id}' was not found.`
        });
      }
    }

    // Enforce access control BEFORE decrypting or warming cache
    const decision = evaluateNoteAccess(noteRecord, req.user, 'READ');
    if (!decision.allowed) {
      res.setHeader('X-Cache', cacheLookup.status);
      return res.status(decision.status).json({
        success: false,
        error: decision.error,
        message: decision.message
      });
    }

    // Populate Redis only AFTER authorized MongoDB miss
    if (cacheLookup.status === 'MISS') {
      await setCachedNote(noteRecord);
    }

    const content = await decryptNoteAsync(noteRecord.encryptedContent);

    res.setHeader('X-Cache', cacheLookup.status);
    res.setHeader('X-Cache-Key', cacheLookup.key);
    res.setHeader('X-Data-Source', dataSource);

    res.status(200).json({
      success: true,
      cacheStatus: cacheLookup.status,
      dataSource,
      data: {
        id: noteRecord._id,
        title: noteRecord.title,
        content,
        category: noteRecord.category,
        tags: noteRecord.tags,
        userId: noteRecord.userId,
        isEncrypted: true,
        createdAt: noteRecord.createdAt,
        updatedAt: noteRecord.updatedAt
      }
    });
  } catch (err) {
    next(err);
  }
});

/**
 * PATCH /api/notes/:id
 * Updates note (re-encrypts content if modified) and immediately invalidates Redis cache
 */
router.patch('/:id', checkNoteAccess('WRITE'), async (req, res, next) => {
  try {
    const parse = updateNoteSchema.safeParse(req.body);
    if (!parse.success) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        details: parse.error.issues
      });
    }

    const note = req.note;
    const { title, content, category, tags } = parse.data;

    if (title !== undefined) note.title = title;
    if (category !== undefined) note.category = category;
    if (tags !== undefined) note.tags = tags;
    if (content !== undefined) {
      note.encryptedContent = await encryptNoteAsync(content);
    }

    await note.save();

    // Explicit write-invalidation to prevent stale encrypted ciphertext reads
    const invalidated = await invalidateNoteCache(note._id);
    res.setHeader('X-Cache-Invalidated', String(invalidated));

    res.status(200).json({
      success: true,
      message: 'Note updated, re-encrypted, and Redis cache invalidated.',
      cacheInvalidated: invalidated,
      data: {
        id: note._id,
        title: note.title,
        category: note.category,
        tags: note.tags,
        updatedAt: note.updatedAt
      }
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/notes/:id/raw-storage
 * Diagnostic endpoint: Shows the actual encrypted bytes/hex stored in MongoDB at rest.
 * Proves that MongoDB stores only ciphertext and cryptographic metadata, never cleartext!
 */
router.get('/:id/raw-storage', checkNoteAccess('READ'), async (req, res) => {
  const note = req.note;
  res.status(200).json({
    success: true,
    message: 'Inspecting raw MongoDB database storage (encryption at rest evidence)',
    data: {
      id: note._id,
      title: note.title,
      storedEncryptedContent: {
        algorithm: note.encryptedContent.algorithm,
        ciphertext: note.encryptedContent.ciphertext,
        iv: note.encryptedContent.iv,
        authTag: note.encryptedContent.authTag,
        salt: note.encryptedContent.salt
      },
      cleartextExposedInDb: false
    }
  });
});

/**
 * DELETE /api/notes/:id
 * Deletes note with ownership verification and immediately invalidates Redis cache
 */
router.delete('/:id', checkNoteAccess('WRITE'), async (req, res, next) => {
  try {
    await Note.findByIdAndDelete(req.params.id);
    const invalidated = await invalidateNoteCache(req.params.id);
    res.setHeader('X-Cache-Invalidated', String(invalidated));
    res.status(200).json({
      success: true,
      cacheInvalidated: invalidated,
      message: `Note '${req.params.id}' successfully deleted and evicted from cache.`
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
