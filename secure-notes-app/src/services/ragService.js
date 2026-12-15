/**
 * Day-19: Tiny RAG (Retrieval-Augmented Generation) Service
 * Context: Secure Notes App (AES-256-GCM encryption concepts & ACL access control)
 *
 * Pipeline stages:
 *   1. Corpus Ingestion & Sliding-Window Chunking (with doc classification metadata)
 *   2. Embedding Adapter (Google text-embedding-004 when live, or 128-d L2-normalized semantic vectors)
 *   3. ACL Pre-Filter & Cosine Similarity Retrieval (MIN_SIMILARITY_THRESHOLD + lexical anchor guard)
 *   4. Context-Grounded Synthesis with strict "Not found" refusal when unsupported
 */
const crypto = require('crypto');

const EMBEDDING_MODEL_NAME = 'text-embedding-004';
const GENERATION_MODEL_NAME = 'gemini-2.5-flash';
const LOCAL_DIMS = 128;
const MAX_CHUNK_CHARS = 340;
const CHUNK_OVERLAP_CHARS = 60;
const MIN_SIMILARITY_THRESHOLD = 0.28;

// 4 authoritative security architecture documents grounded directly in Secure Notes App
const SECURITY_KNOWLEDGE_DOCS = [
  {
    id: 'doc-crypto-01',
    title: 'AES-256-GCM Encryption & Per-Note Scrypt Key Derivation',
    classification: 'PUBLIC_SECURITY_DOC',
    tags: ['aes-256-gcm', 'scrypt', 'iv', 'authTag', 'salt', 'encryption'],
    content: [
      'Every note in Secure Notes is encrypted at rest using AES-256-GCM authenticated encryption before being written to MongoDB.',
      'To guarantee that two notes never share the same key or initialization vector, encryptNote generates a fresh 16-byte (128-bit) random salt and a unique 12-byte (96-bit) IV per note using crypto.randomBytes.',
      'A dedicated 32-byte (256-bit) encryption key is derived per note from ENCRYPTION_MASTER_KEY and the note salt via Scrypt KDF, preventing cross-note key reuse.',
      'During decryption, decryptNote passes the stored 128-bit GCM authTag to decipher.setAuthTag; if ciphertext, IV, or authTag is tampered with, decryption throws immediately before exposing plaintext.'
    ].join('\n\n')
  },
  {
    id: 'doc-acl-02',
    title: 'Access Control (ACL) & Zero-Plaintext Redis Cache-Aside',
    classification: 'PUBLIC_SECURITY_DOC',
    tags: ['acl', 'rbac', 'redis', 'cache', 'collaborators', 'permissions'],
    content: [
      'Access control is enforced via evaluateNoteAccess before any note decryption runs, both on primary database reads and on Redis cache hits.',
      'Note owners and ADMIN users are granted full READ and WRITE permissions. Shared collaborators listed in note.collaborators must match req.user.id and hold WRITE permission to modify a note.',
      'Redis Cache-Aside on GET /api/notes/:id stores only the AES-256-GCM encrypted JSON envelope (ciphertext, iv, authTag, salt) and note ACL metadata, never decrypted plaintext.',
      'Cached note entries use a 300-second base TTL plus 0-30 seconds random jitter to avoid cache stampedes, and PATCH or DELETE operations immediately evict the cache key.'
    ].join('\n\n')
  },
  {
    id: 'doc-sys-03',
    title: 'Event-Loop Scrypt Concurrency & Key Rotation Worker Design',
    classification: 'PUBLIC_SECURITY_DOC',
    tags: ['scryptSync', 'libuv', 'worker', 'rotation', 'scalability', 'bottleneck'],
    content: [
      'Synchronous crypto.scryptSync blocks Node.js event-loop execution for roughly 25-45 ms per call under heavy concurrent note reads.',
      'To keep API latency predictable, encryptNoteAsync and decryptNoteAsync offload Scrypt key derivation onto libuv worker threads via util.promisify(crypto.scrypt).',
      'ENCRYPTION_MASTER_KEY rotation is handled asynchronously by background re-encryption workers consuming batched jobs, decrypting with the previous master key version and re-encrypting with fresh random IV and salt without API downtime.'
    ].join('\n\n')
  },
  {
    id: 'doc-ir-04',
    title: 'Admin Runbook: Compromised Key Containment & JWT Rollover',
    classification: 'ADMIN_ONLY',
    tags: ['incident', 'revocation', 'jwt', 'rollover', 'admin', 'runbook'],
    content: [
      'Restricted Admin Incident Procedure: if ENCRYPTION_MASTER_KEY or JWT_SECRET exposure is suspected, rotate JWT_SECRET immediately in the vault to invalidate active sessions.',
      'Schedule an emergency key-version sweep via the admin re-encryption queue and audit MongoDB raw-storage access logs for anomalous decryption bursts by privileged accounts.'
    ].join('\n\n')
  }
];

// Domain boilerplate & common interrogative words ignored so they cannot inflate false matches
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'had', 'her',
  'was', 'one', 'our', 'out', 'has', 'have', 'how', 'what', 'when', 'where',
  'why', 'who', 'which', 'does', 'did', 'will', 'with', 'from', 'that', 'this',
  'into', 'onto', 'upon', 'only', 'also', 'before', 'after', 'each', 'both',
  'secure', 'notes', 'note', 'app', 'application', 'system', 'support', 'using'
]);

const SEMANTIC_CONCEPTS = {
  crypto_gcm: [
    'aes', 'gcm', '256', 'encrypt', 'encrypted', 'encryption', 'decrypt',
    'decryption', 'ciphertext', 'plaintext', 'iv', 'nonce', 'salt', 'scrypt',
    'kdf', 'derive', 'derived', 'authtag', 'tamper', 'tampered', 'integrity',
    'reuse', 'key', 'keys', 'master'
  ],
  access_acl: [
    'acl', 'rbac', 'access', 'permission', 'permissions', 'owner', 'admin',
    'collaborator', 'collaborators', 'shared', 'read', 'write', 'authorize',
    'authorized', 'authorization', 'forbidden', 'role'
  ],
  redis_cache: [
    'redis', 'cache', 'cached', 'aside', 'ttl', 'jitter', 'stampede', 'evict',
    'eviction', 'invalidation', 'hit', 'miss', 'envelope', 'cleartext'
  ],
  async_rotation: [
    'event', 'loop', 'block', 'blocking', 'async', 'libuv', 'worker', 'workers',
    'thread', 'threads', 'bottleneck', 'rotation', 'rotate', 'queue', 'latency',
    'concurrent', 'concurrency'
  ],
  admin_incident: [
    'incident', 'compromised', 'containment', 'rollover', 'jwt', 'secret',
    'revoke', 'revocation', 'sweep', 'audit', 'privileged', 'runbook'
  ]
};

const WORD_TO_CONCEPTS = new Map();
for (const [concept, words] of Object.entries(SEMANTIC_CONCEPTS)) {
  for (const w of words) {
    if (!WORD_TO_CONCEPTS.has(w)) WORD_TO_CONCEPTS.set(w, []);
    WORD_TO_CONCEPTS.get(w).push(concept);
  }
}

function extractMeaningfulTokens(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

function tokenizeAndExpand(text) {
  const tokens = extractMeaningfulTokens(text);
  const terms = [];

  for (const tok of tokens) {
    terms.push({ term: `tok:${tok}`, weight: 1.0 });

    if (tok.length >= 4) {
      for (let i = 0; i <= tok.length - 3; i += 1) {
        terms.push({ term: `tri:${tok.slice(i, i + 3)}`, weight: 0.35 });
      }
    }

    const concepts = WORD_TO_CONCEPTS.get(tok);
    if (concepts) {
      for (const c of concepts) {
        terms.push({ term: `concept:${c}`, weight: 2.0 });
      }
    }
  }

  return terms;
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
  for (let i = 0; i < dims; i += 1) {
    normSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (let i = 0; i < dims; i += 1) {
      vec[i] /= norm;
    }
  }
  return Array.from(vec);
}

async function generateEmbedding(text, taskType = 'RETRIEVAL_DOCUMENT') {
  if (process.env.GEMINI_API_KEY && process.env.USE_LIVE_RAG === 'true') {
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
    if (!res.ok) {
      throw new Error(`Gemini embedding request failed (${res.status})`);
    }
    const payload = await res.json();
    if (payload?.embedding?.values) {
      return payload.embedding.values;
    }
  }
  return embedTextLocally(text);
}

function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
  }
  return dot;
}

/**
 * Splits a document into sliding overlapping chunks on paragraph/word boundaries.
 */
function chunkDocument(doc, maxChars = MAX_CHUNK_CHARS, overlapChars = CHUNK_OVERLAP_CHARS) {
  const clean = String(doc.content || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];

  const paragraphs = clean.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let buffer = '';

  const pushWindow = (text) => {
    if (text.length <= maxChars) {
      chunks.push(text);
      return;
    }
    let start = 0;
    while (start < text.length) {
      let end = Math.min(text.length, start + maxChars);
      if (end < text.length) {
        const lastSpace = text.lastIndexOf(' ', end);
        if (lastSpace > start + Math.floor(maxChars * 0.5)) end = lastSpace;
      }
      chunks.push(text.slice(start, end).trim());
      if (end >= text.length) break;
      start = Math.max(start + 1, end - overlapChars);
    }
  };

  for (const para of paragraphs) {
    if (!buffer) {
      buffer = para;
    } else if (buffer.length + 2 + para.length <= maxChars) {
      buffer = `${buffer}\n\n${para}`;
    } else {
      pushWindow(buffer);
      buffer = para;
    }
  }
  if (buffer) {
    pushWindow(buffer);
  }

  return chunks.map((snippet, idx) => ({
    chunkId: `${doc.id}#c${idx}`,
    docId: doc.id,
    docTitle: doc.title,
    classification: doc.classification || 'PUBLIC_SECURITY_DOC',
    tags: Array.isArray(doc.tags) ? doc.tags : [],
    snippet,
    indexText: `${doc.title} [${(doc.tags || []).join(', ')}] — ${snippet}`
  }));
}

/**
 * Checks whether at least one meaningful domain term or concept from the query actually
 * connects to the candidate chunk (blocks false positives when none of the query subjects exist).
 */
function hasDomainGrounding(query, chunk) {
  const qTokens = extractMeaningfulTokens(query);
  if (qTokens.length === 0) return false;

  const chunkLower = `${chunk.docTitle} ${chunk.tags.join(' ')} ${chunk.snippet}`.toLowerCase();
  const chunkTokens = new Set(extractMeaningfulTokens(chunkLower));

  let directOrConceptOverlap = 0;
  for (const tok of qTokens) {
    if (chunkTokens.has(tok) || chunkLower.includes(tok)) {
      directOrConceptOverlap += 1;
      continue;
    }
    const qConcepts = WORD_TO_CONCEPTS.get(tok) || [];
    const chunkHasConcept = qConcepts.some((c) => {
      const conceptWords = SEMANTIC_CONCEPTS[c] || [];
      return conceptWords.some((cw) => chunkTokens.has(cw));
    });
    if (chunkHasConcept) {
      directOrConceptOverlap += 1;
    }
  }

  // Require a meaningful overlap ratio so a single accidental word does not bypass "not found"
  return directOrConceptOverlap >= 1 && directOrConceptOverlap / qTokens.length >= 0.25;
}

/**
 * Synthesizes a strictly context-grounded answer with inline [chunkId] citations.
 */
async function synthesizeGroundedAnswer(query, retrievedChunks) {
  if (process.env.GEMINI_API_KEY && process.env.USE_LIVE_RAG === 'true') {
    const contextBlock = retrievedChunks
      .map((c) => `[${c.chunkId}] (${c.docTitle}): ${c.snippet}`)
      .join('\n\n');

    const prompt = [
      'You are the Secure Notes security assistant.',
      'Answer the user question ONLY using facts explicitly stated in the CONTEXT below.',
      'Cite supporting chunks inline like [doc-crypto-01#c0].',
      'If the context does not contain the answer, respond strictly with: "Not found in the indexed security knowledge base."',
      '',
      `CONTEXT:\n${contextBlock}`,
      '',
      `QUESTION: ${query}`
    ].join('\n');

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GENERATION_MODEL_NAME}:generateContent?key=${process.env.GEMINI_API_KEY}`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
    });
    if (res.ok) {
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text) return text.trim();
    }
  }

  // Deterministic grounded extractive synthesizer (100% reproducible offline & zero hallucination)
  const qVec = embedTextLocally(query);
  const scoredSentences = [];

  for (const chunk of retrievedChunks) {
    const sentences = chunk.snippet
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const sentence of sentences) {
      const sVec = embedTextLocally(`${chunk.docTitle} ${sentence}`);
      const score = cosineSimilarity(qVec, sVec);
      scoredSentences.push({
        sentence,
        chunkId: chunk.chunkId,
        score
      });
    }
  }

  scoredSentences.sort((a, b) => b.score - a.score);
  const selected = [];
  const seen = new Set();

  for (const item of scoredSentences) {
    if (!seen.has(item.sentence)) {
      seen.add(item.sentence);
      selected.push(`${item.sentence} [${item.chunkId}]`);
    }
    if (selected.length >= 2) break;
  }

  return selected.join(' ');
}

function createRagService(docs = SECURITY_KNOWLEDGE_DOCS, options = {}) {
  const minSimilarity = options.minSimilarity ?? MIN_SIMILARITY_THRESHOLD;
  const maxChars = options.maxChars ?? MAX_CHUNK_CHARS;
  const overlapChars = options.overlapChars ?? CHUNK_OVERLAP_CHARS;

  const indexedChunks = [];
  let isIndexed = false;

  async function ensureIndexed() {
    if (isIndexed) return;
    indexedChunks.length = 0;
    for (const doc of docs) {
      const chunks = chunkDocument(doc, maxChars, overlapChars);
      for (const ch of chunks) {
        const vector = await generateEmbedding(ch.indexText, 'RETRIEVAL_DOCUMENT');
        indexedChunks.push({ ...ch, vector });
      }
    }
    isIndexed = true;
  }

  async function retrieve({ query, topK = 3, actingRole = 'USER' }) {
    if (!query || String(query).trim().length < 3) {
      const err = new Error('Question must be at least 3 characters.');
      err.statusCode = 400;
      throw err;
    }

    await ensureIndexed();

    const queryVec = await generateEmbedding(query, 'RETRIEVAL_QUERY');
    const isAdmin = String(actingRole).toUpperCase() === 'ADMIN';

    const matches = [];
    for (const chunk of indexedChunks) {
      // Security boundary: enforce document classification BEFORE similarity scoring
      if (chunk.classification === 'ADMIN_ONLY' && !isAdmin) {
        continue;
      }

      const similarity = cosineSimilarity(queryVec, chunk.vector);
      if (similarity < minSimilarity || !hasDomainGrounding(query, chunk)) {
        continue;
      }

      matches.push({
        chunkId: chunk.chunkId,
        docId: chunk.docId,
        docTitle: chunk.docTitle,
        classification: chunk.classification,
        snippet: chunk.snippet,
        cosineSimilarity: Number(similarity.toFixed(4))
      });
    }

    matches.sort((a, b) => b.cosineSimilarity - a.cosineSimilarity);
    return matches.slice(0, topK);
  }

  async function ask({ query, topK = 3, actingRole = 'USER' }) {
    const retrievedChunks = await retrieve({ query, topK, actingRole });

    if (retrievedChunks.length === 0) {
      return {
        query,
        status: 'NOT_FOUND',
        grounded: true,
        answer:
          'Not found in the indexed Secure Notes security documentation for your access level.',
        retrievedChunks: [],
        citations: [],
        stats: {
          totalCorpusDocs: docs.length,
          totalIndexedChunks: indexedChunks.length,
          minSimilarityThreshold: minSimilarity
        }
      };
    }

    const answer = await synthesizeGroundedAnswer(query, retrievedChunks);
    const citations = [...new Set(retrievedChunks.map((c) => c.chunkId))];

    return {
      query,
      status: 'ANSWERED',
      grounded: true,
      answer,
      retrievedChunks,
      citations,
      stats: {
        totalCorpusDocs: docs.length,
        totalIndexedChunks: indexedChunks.length,
        minSimilarityThreshold: minSimilarity
      }
    };
  }

  return {
    ensureIndexed,
    retrieve,
    ask,
    getCorpusSummary: () =>
      docs.map((d) => ({
        id: d.id,
        title: d.title,
        classification: d.classification,
        tags: d.tags
      }))
  };
}

module.exports = {
  SECURITY_KNOWLEDGE_DOCS,
  MIN_SIMILARITY_THRESHOLD,
  EMBEDDING_MODEL_NAME,
  GENERATION_MODEL_NAME,
  chunkDocument,
  embedTextLocally,
  cosineSimilarity,
  hasDomainGrounding,
  createRagService
};
