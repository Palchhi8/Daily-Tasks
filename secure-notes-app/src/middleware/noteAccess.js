const Note = require('../models/Note');

/**
 * Pure ACL evaluator working uniformly on both Mongoose documents and Redis-cached JSON envelopes.
 * Ensures access control is strictly enforced BEFORE AES-256-GCM decryption, even on cache hits.
 *
 * @param {Object} note - Mongoose Note document or Redis-cached encrypted note envelope
 * @param {Object} reqUser - Decoded JWT payload ({ id, role })
 * @param {'READ' | 'WRITE'} requiredPermission
 */
function evaluateNoteAccess(note, reqUser, requiredPermission = 'READ') {
  const userId = reqUser.id.toString();
  const isOwner = note.userId.toString() === userId;
  const isAdmin = reqUser.role === 'ADMIN';

  if (isOwner || isAdmin) {
    return { allowed: true };
  }

  const collaborator = (note.collaborators || []).find(
    (c) => c.userId.toString() === userId
  );

  if (!collaborator) {
    return {
      allowed: false,
      status: 403,
      error: 'Forbidden',
      message: 'Access denied: You do not have permission to view or modify this note.'
    };
  }

  if (requiredPermission === 'WRITE' && collaborator.permission !== 'WRITE') {
    return {
      allowed: false,
      status: 403,
      error: 'Forbidden',
      message: 'Access denied: Write permission required.'
    };
  }

  return { allowed: true };
}

/**
 * Access Control Middleware:
 * Ensures the requesting user is either the owner of the note
 * or an authorized collaborator.
 *
 * @param {'READ' | 'WRITE'} requiredPermission
 */
function checkNoteAccess(requiredPermission = 'READ') {
  return async (req, res, next) => {
    try {
      const { id } = req.params;
      const note = await Note.findById(id);

      if (!note) {
        return res.status(404).json({
          success: false,
          error: 'NotFound',
          message: `Note '${id}' was not found.`
        });
      }

      const decision = evaluateNoteAccess(note, req.user, requiredPermission);
      if (!decision.allowed) {
        return res.status(decision.status).json({
          success: false,
          error: decision.error,
          message: decision.message
        });
      }

      req.note = note;
      next();
    } catch (err) {
      next(err);
    }
  };
}

module.exports = { checkNoteAccess, evaluateNoteAccess };
