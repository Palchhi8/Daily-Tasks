const Note = require('../models/Note');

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

      const userId = req.user.id.toString();
      const isOwner = note.userId.toString() === userId;
      const isAdmin = req.user.role === 'ADMIN';

      if (isOwner || isAdmin) {
        req.note = note;
        return next();
      }

      // Check collaborator permissions
      const collaborator = note.collaborators.find(
        (c) => c.userId.toString() === userId
      );

      if (!collaborator) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden',
          message: 'Access denied: You do not have permission to view or modify this note.'
        });
      }

      if (requiredPermission === 'WRITE' && collaborator.permission !== 'WRITE') {
        return res.status(403).json({
          success: false,
          error: 'Forbidden',
          message: 'Access denied: Write permission required.'
        });
      }

      req.note = note;
      next();
    } catch (err) {
      next(err);
    }
  };
}

module.exports = { checkNoteAccess };
