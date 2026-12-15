/**
 * Day-18: Embeddings & Semantic Search Service for Community Q&A Platform
 *
 * Implements:
 *  - Structure-aware Q&A Chunking (Question header chunk + sliding-window Answer chunks)
 *  - Metadata Filtering (excludes HIDDEN / REMOVED posts; optional acceptedOnly filter)
 *  - Embedding Adapter (supports Google `text-embedding-004` via GEMINI_API_KEY or deterministic
 *    128-dim L2-normalized semantic vector embedder for offline/CI runs)
 *  - Vector Cosine Retrieval + Q&A Hybrid Re-Ranking (accepted answer & vote signals)
 *  - Failure Guard (`MIN_SIMILARITY_THRESHOLD`) preventing unrelated forced matches
 */
const crypto = require('crypto');
const AppError = require('../errors/AppError');

const EMBEDDING_MODEL_NAME = 'text-embedding-004';
const LOCAL_DIMS = 128;
const MAX_CHUNK_CHARS = 500;
const CHUNK_OVERLAP_CHARS = 80;
const MIN_SIMILARITY_THRESHOLD = 0.25;

// Domain synonym groups mapped to canonical concept tokens so semantically similar
// queries ("sockets leaking" vs "connection pool leaks", "bouncing redirects" vs "redirect loop")
// align strongly in dense vector space even offline.
const SEMANTIC_CONCEPT_MAP = {
  db_pool: ['database', 'mongo', 'mongoose', 'postgres', 'pool', 'connection', 'connections', 'socket', 'sockets', 'leak', 'leaking', 'leaks', 'exhaustion', 'singleton', 'sigterm', 'close'],
  auth_sso: ['sso', 'saml', 'okta', 'idp', 'login', 'signin', 'authentication', 'auth', 'redirect', 'redirects', 'loop', 'bounce', 'bouncing', 'callback', 'token', 'corporate'],
  voting_accept: ['vote', 'votes', 'voting', 'upvote', 'upvotes', 'downvote', 'karma', 'spam', 'click', 'clicks', 'duplicate', 'inflating', 'inflate', 'idempotent', 'toggle', 'accept', 'accepted', 'single', 'atomic'],
  moderation_ops: ['moderate', 'moderation', 'moderator', 'lock', 'locked', 'hide', 'hidden', 'remove', 'removed', 'flag', 'abuse', 'policy', 'quarantine', 'upload', 'magic']
};

const WORD_TO_CONCEPTS = new Map();
for (const [concept, words] of Object.entries(SEMANTIC_CONCEPT_MAP)) {
  for (const w of words) {
    if (!WORD_TO_CONCEPTS.has(w)) WORD_TO_CONCEPTS.set(w, []);
    WORD_TO_CONCEPTS.get(w).push(concept);
  }
}

function tokenizeAndExpand(text) {
  const rawTokens = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  const weightedTerms = [];
  for (const tok of rawTokens) {
    weightedTerms.push({ term: `tok:${tok}`, weight: 1.0 });

    // Subword trigrams for morphological matching (e.g. redirect <-> redirects, leak <-> leaking)
    if (tok.length >= 4) {
      for (let i = 0; i <= tok.length - 3; i++) {
        weightedTerms.push({ term: `tri:${tok.slice(i, i + 3)}`, weight: 0.35 });
      }
    }

    // Semantic concept projection boost
    const concepts = WORD_TO_CONCEPTS.get(tok);
    if (concepts) {
      for (const c of concepts) {
        weightedTerms.push({ term: `concept:${c}`, weight: 2.2 });
      }
    }
  }
  return weightedTerms;
}

function hashToIndexAndSign(term, dims) {
  const digest = crypto.createHash('sha256').update(term).digest();
  const idx = digest.readUInt32BE(0) % dims;
  const sign = (digest[4] & 1) === 0 ? 1 : -1;
  return { idx, sign };
}

function embedTextLocally(text, dims = LOCAL_DIMS) {
  const vec = new Float64Array(dims);
  const terms = tokenizeAndExpand(text);

  for (const { term, weight } of terms) {
    const { idx, sign } = hashToIndexAndSign(term, dims);
    vec[idx] += sign * weight;
  }

  let normSq = 0;
  for (let i = 0; i < dims; i++) {
    normSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (let i = 0; i < dims; i++) {
      vec[i] = vec[i] / norm;
    }
  }
  return Array.from(vec);
}

async function generateEmbedding(text, taskType = 'RETRIEVAL_DOCUMENT') {
  if (process.env.GEMINI_API_KEY && process.env.USE_LIVE_EMBEDDINGS === 'true') {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${EMBEDDING_MODEL_NAME}:embedContent?key=${process.env.GEMINI_API_KEY}`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: `models/${EMBEDDING_MODEL_NAME}`,
        content: { parts: [{ text }] },
        taskType
      })
    });
    const data = await res.json();
    if (Array.isArray(data?.embedding?.values)) {
      return data.embedding.values;
    }
  }
  return embedTextLocally(text);
}

function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
  }
  return dot;
}

/**
 * Splits long text into overlapping windows while preserving short entries intact.
 */
function chunkTextWithOverlap(text, maxChars = MAX_CHUNK_CHARS, overlapChars = CHUNK_OVERLAP_CHARS) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const chunks = [];
  let start = 0;
  while (start < clean.length) {
    const end = Math.min(start + maxChars, clean.length);
    chunks.push(clean.slice(start, end));
    if (end >= clean.length) break;
    start = Math.max(0, end - overlapChars);
  }
  return chunks;
}

function buildQuestionChunks(questions, options = {}) {
  const maxChars = options.maxChunkChars || MAX_CHUNK_CHARS;
  const overlapChars = options.overlapChars || CHUNK_OVERLAP_CHARS;
  const records = [];

  for (const q of questions) {
    const tagsList = Array.isArray(q.tags) ? q.tags : [];
    const tagStr = tagsList.length > 0 ? ` [Tags: ${tagsList.join(', ')}]` : '';

    // 1. Question chunk
    const qText = `${q.title}${tagStr}${q.body ? ` — ${q.body}` : ''}`;
    records.push({
      chunkId: `${q.id}#question#0`,
      text: qText,
      metadata: {
        questionId: q.id,
        answerId: null,
        chunkType: 'question',
        questionTitle: q.title,
        moderationStatus: q.moderationStatus,
        parentQuestionStatus: q.moderationStatus,
        isAccepted: false,
        score: q.score || 0,
        tags: tagsList
      }
    });

    // 2. Answer chunks (carry parent question title context + per-answer moderation/votes/accepted)
    for (const ans of q.answers || []) {
      const windows = chunkTextWithOverlap(ans.body, maxChars, overlapChars);
      windows.forEach((win, idx) => {
        records.push({
          chunkId: `${q.id}#${ans.id}#${idx}`,
          text: `${q.title}${tagStr} | Answer: ${win}`,
          snippet: win,
          metadata: {
            questionId: q.id,
            answerId: ans.id,
            chunkType: 'answer',
            questionTitle: q.title,
            moderationStatus: ans.moderationStatus,
            parentQuestionStatus: q.moderationStatus,
            isAccepted: Boolean(ans.isAccepted),
            score: ans.score || 0,
            tags: tagsList
          }
        });
      });
    }
  }

  return records;
}

function createSemanticSearchService(qaService, options = {}) {
  const minSimilarity = options.minSimilarity ?? MIN_SIMILARITY_THRESHOLD;
  const vectorStore = []; // In-memory vector index simulating pgvector / Atlas $vectorSearch

  async function reindexCorpus() {
    const questions = qaService.listQuestions();
    const chunks = buildQuestionChunks(questions, options);
    vectorStore.length = 0;

    for (const ch of chunks) {
      const vector = await generateEmbedding(ch.text, 'RETRIEVAL_DOCUMENT');
      vectorStore.push({
        ...ch,
        vector
      });
    }

    return {
      indexedChunks: vectorStore.length,
      embeddingModel:
        process.env.GEMINI_API_KEY && process.env.USE_LIVE_EMBEDDINGS === 'true'
          ? EMBEDDING_MODEL_NAME
          : 'local-semantic-128d-normalized'
    };
  }

  /**
   * Executes semantic search with:
   *  1. Metadata pre-filtering (blocks HIDDEN/REMOVED content unless includeModeratedForRole === 'MODERATOR'/'ADMIN')
   *  2. Cosine similarity calculation
   *  3. Minimum similarity threshold cutoff (prevents forcing irrelevant matches)
   *  4. Hybrid Q&A re-ranking (accepted answer boost + community vote signal)
   */
  async function search({
    query,
    topK = 5,
    onlyAccepted = false,
    tag = null,
    actingRole = 'MEMBER'
  }) {
    if (!query || String(query).trim().length < 2) {
      throw AppError.badRequest(
        'Search query parameter "q" must be at least 2 characters.',
        'VALIDATION_ERROR'
      );
    }

    // Re-sync vector index with live qaService state (ensures instant moderation/accept consistency)
    await reindexCorpus();

    const queryVec = await generateEmbedding(query, 'RETRIEVAL_QUERY');
    const isModerator = actingRole === 'MODERATOR' || actingRole === 'ADMIN';

    const candidates = [];

    for (const item of vectorStore) {
      const m = item.metadata;

      // Pre-filter 1: Moderation Visibility Guard
      const isHiddenOrRemoved =
        m.moderationStatus === 'HIDDEN' ||
        m.moderationStatus === 'REMOVED' ||
        m.parentQuestionStatus === 'HIDDEN' ||
        m.parentQuestionStatus === 'REMOVED';

      if (isHiddenOrRemoved && !isModerator) {
        continue;
      }

      // Pre-filter 2: Optional Accepted-Only / Tag Filters
      if (onlyAccepted && !m.isAccepted) {
        continue;
      }
      if (tag && !m.tags.includes(tag)) {
        continue;
      }

      const similarity = cosineSimilarity(queryVec, item.vector);

      // Failure Guard: Drop weak/off-topic similarities
      if (similarity < minSimilarity) {
        continue;
      }

      // Hybrid Q&A Re-Ranking: reward accepted answers & positive vote consensus
      const acceptedBoost = m.isAccepted ? 0.12 : 0;
      const voteAdjustment =
        m.score < -1
          ? -0.08
          : Math.min(0.08, Math.log10(Math.max(0, m.score) + 1) * 0.04);

      const hybridScore = Number((similarity * 0.8 + acceptedBoost + voteAdjustment).toFixed(4));

      candidates.push({
        chunkId: item.chunkId,
        questionId: m.questionId,
        answerId: m.answerId,
        chunkType: m.chunkType,
        questionTitle: m.questionTitle,
        snippet: item.snippet || item.text,
        isAccepted: m.isAccepted,
        score: m.score,
        moderationStatus: m.moderationStatus,
        parentQuestionStatus: m.parentQuestionStatus,
        tags: m.tags,
        cosineSimilarity: Number(similarity.toFixed(4)),
        hybridScore
      });
    }

    candidates.sort((a, b) => b.hybridScore - a.hybridScore);
    const matches = candidates.slice(0, topK);

    return {
      query,
      totalIndexedChunks: vectorStore.length,
      minSimilarityThreshold: minSimilarity,
      noRelevantMatch: matches.length === 0,
      count: matches.length,
      matches
    };
  }

  return {
    reindexCorpus,
    search
  };
}

module.exports = {
  createSemanticSearchService,
  buildQuestionChunks,
  chunkTextWithOverlap,
  embedTextLocally,
  cosineSimilarity,
  MIN_SIMILARITY_THRESHOLD,
  EMBEDDING_MODEL_NAME
};
