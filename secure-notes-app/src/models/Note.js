const mongoose = require('mongoose');

const encryptedContentSchema = new mongoose.Schema(
  {
    ciphertext: { type: String, required: true },
    iv: { type: String, required: true },
    authTag: { type: String, required: true },
    salt: { type: String, required: true },
    algorithm: { type: String, default: 'aes-256-gcm' }
  },
  { _id: false }
);

const noteSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: true,
      trim: true
    },
    encryptedContent: {
      type: encryptedContentSchema,
      required: true
    },
    category: {
      type: String,
      default: 'General'
    },
    tags: [
      {
        type: String,
        trim: true
      }
    ],
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    collaborators: [
      {
        userId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'User'
        },
        permission: {
          type: String,
          enum: ['READ', 'WRITE'],
          default: 'READ'
        }
      }
    ],
    isEncrypted: {
      type: Boolean,
      default: true
    }
  },
  {
    timestamps: true
  }
);

// Compound index for user query efficiency
noteSchema.index({ userId: 1, createdAt: -1 });

const Note = mongoose.model('Note', noteSchema);
module.exports = Note;
