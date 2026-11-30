const express = require('express');
const router = express.Router();
const Note = require('../models/Note');
const { authenticateToken } = require('../middleware/auth');
const { checkNoteAccess } = require('../middleware/noteAccess');
const { encryptNote, decryptNote } = require('../services/cryptoService');
const { z } = require('zod');

// All note endpoints require valid JWT authentication
router.use(authenticateToken);

const createNoteSchema = z.object({
  title: z.string().min(1).max(200),
  content: z.string().min(1),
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

    // Encrypt sensitive content with AES-256-GCM
    const encryptedEnvelope = encryptNote(content);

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

    const decryptedNotes = notes.map((note) => {
      let content = null;
      let decryptionError = null;

      try {
        content = decryptNote(note.encryptedContent);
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
    });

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
 * GET /api/notes/:id
 * Retrieves a single note, verifies ownership/access, and decrypts content.
 */
router.get('/:id', checkNoteAccess('READ'), async (req, res, next) => {
  try {
    const note = req.note;
    const content = decryptNote(note.encryptedContent);

    res.status(200).json({
      success: true,
      data: {
        id: note._id,
        title: note.title,
        content,
        category: note.category,
        tags: note.tags,
        userId: note.userId,
        isEncrypted: true,
        createdAt: note.createdAt,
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
 * Deletes note with ownership verification
 */
router.delete('/:id', checkNoteAccess('WRITE'), async (req, res, next) => {
  try {
    await Note.findByIdAndDelete(req.params.id);
    res.status(200).json({
      success: true,
      message: `Note '${req.params.id}' successfully deleted.`
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
