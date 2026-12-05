const { getRedisClient, isRedisReady } = require('../config/redis');

const KEY_PREFIX = 'secure_notes:v1:note:';
const BASE_TTL_SECONDS = parseInt(process.env.REDIS_NOTE_TTL_SECONDS || '300', 10);
const JITTER_MAX_SECONDS = 30;

const metrics = {
  cacheHits: 0,
  cacheMisses: 0,
  cacheInvalidations: 0,
  cacheBypasses: 0,
  mongoQueriesExecuted: 0
};

function getNoteCacheKey(noteId) {
  return `${KEY_PREFIX}${noteId.toString()}`;
}

function computeTtlSeconds() {
  const jitter = Math.floor(Math.random() * (JITTER_MAX_SECONDS + 1));
  return BASE_TTL_SECONDS + jitter;
}

/**
 * Retrieves an encrypted note envelope + ACL metadata from Redis.
 * Returns null on cache miss or Redis outage (graceful bypass).
 */
async function getCachedNote(noteId) {
  if (!isRedisReady()) {
    metrics.cacheBypasses += 1;
    return { status: 'BYPASS', data: null, key: getNoteCacheKey(noteId) };
  }

  const key = getNoteCacheKey(noteId);
  try {
    const raw = await getRedisClient().get(key);
    if (!raw) {
      metrics.cacheMisses += 1;
      return { status: 'MISS', data: null, key };
    }

    metrics.cacheHits += 1;
    return { status: 'HIT', data: JSON.parse(raw), key };
  } catch (err) {
    console.warn(`[REDIS WARN] GET failed for ${key}: ${err.message}`);
    metrics.cacheBypasses += 1;
    return { status: 'BYPASS', data: null, key };
  }
}

/**
 * Caches ONLY the AES-256-GCM encrypted envelope and ACL metadata.
 * SECURITY INVARIANT: Plaintext note content is NEVER written to Redis.
 */
async function setCachedNote(noteDoc) {
  if (!isRedisReady() || !noteDoc) return false;

  const key = getNoteCacheKey(noteDoc._id || noteDoc.id);
  const ttl = computeTtlSeconds();

  const safeEncryptedPayload = {
    _id: (noteDoc._id || noteDoc.id).toString(),
    title: noteDoc.title,
    encryptedContent: {
      ciphertext: noteDoc.encryptedContent.ciphertext,
      iv: noteDoc.encryptedContent.iv,
      authTag: noteDoc.encryptedContent.authTag,
      salt: noteDoc.encryptedContent.salt,
      algorithm: noteDoc.encryptedContent.algorithm
    },
    category: noteDoc.category,
    tags: noteDoc.tags || [],
    userId: noteDoc.userId.toString(),
    collaborators: (noteDoc.collaborators || []).map((c) => ({
      userId: c.userId.toString(),
      permission: c.permission
    })),
    isEncrypted: true,
    createdAt: noteDoc.createdAt,
    updatedAt: noteDoc.updatedAt
  };

  try {
    await getRedisClient().set(key, JSON.stringify(safeEncryptedPayload), { EX: ttl });
    return true;
  } catch (err) {
    console.warn(`[REDIS WARN] SET failed for ${key}: ${err.message}`);
    return false;
  }
}

/**
 * Explicit cache invalidation upon mutation (update, collaborator change, or delete).
 */
async function invalidateNoteCache(noteId) {
  if (!isRedisReady()) return false;

  const key = getNoteCacheKey(noteId);
  try {
    const deleted = await getRedisClient().del(key);
    if (deleted > 0) {
      metrics.cacheInvalidations += 1;
    }
    return true;
  } catch (err) {
    console.warn(`[REDIS WARN] DEL failed for ${key}: ${err.message}`);
    return false;
  }
}

function recordMongoQuery() {
  metrics.mongoQueriesExecuted += 1;
}

function getCacheMetrics() {
  const totalLookups = metrics.cacheHits + metrics.cacheMisses;
  const hitRatioPercent =
    totalLookups === 0 ? 0 : Number(((metrics.cacheHits / totalLookups) * 100).toFixed(2));

  return {
    ...metrics,
    totalLookups,
    hitRatioPercent,
    baseTtlSeconds: BASE_TTL_SECONDS,
    jitterWindowSeconds: JITTER_MAX_SECONDS,
    keyPrefix: KEY_PREFIX,
    redisConnected: isRedisReady()
  };
}

function resetCacheMetrics() {
  metrics.cacheHits = 0;
  metrics.cacheMisses = 0;
  metrics.cacheInvalidations = 0;
  metrics.cacheBypasses = 0;
  metrics.mongoQueriesExecuted = 0;
}

module.exports = {
  getNoteCacheKey,
  getCachedNote,
  setCachedNote,
  invalidateNoteCache,
  recordMongoQuery,
  getCacheMetrics,
  resetCacheMetrics,
  KEY_PREFIX,
  BASE_TTL_SECONDS
};
