# Day-19: Tiny RAG Mini-Prototype — Secure Notes App

> **Context:** Secure notes app (`AES-256-GCM` encryption concepts and access control)  
> **Endpoints:** `POST /api/rag/ask`, `GET /api/rag/docs` (protected by JWT `authenticateToken`)  
> **Service Module:** [`src/services/ragService.js`](./src/services/ragService.js)  
> **Verification Suite:** [`test/test_rag_pipeline.js`](./test/test_rag_pipeline.js)

---

## 1. Architecture & Data Flow

```
Authenticated Caller (JWT: req.user.role = USER | ADMIN)
   │
   ▼  POST /api/rag/ask { query, topK }
┌─────────────────────────────────────────────────────────────┐
│  1. Access Control Pre-Filter (ACL Before Scoring)          │
│     - Excludes classification === "ADMIN_ONLY" if !ADMIN    │
│  2. Vector Retrieval (128-d L2 dense or text-embedding-004) │
│     - Cosine similarity >= 0.28 + domain-grounding check    │
│  3. Grounded Synthesis / Refusal Guard                      │
│     - 0 retrieved chunks -> "Not found..." (NOT_FOUND)      │
│     - >=1 chunks -> Cited excerpt answer ([doc-id#cN])      │
└─────────────────────────────────────────────────────────────┘
```

---

## 2. Knowledge Corpus (4 Security Architecture Documents)

| Doc ID | Title | Classification | Key Concepts Covered |
| :--- | :--- | :--- | :--- |
| `doc-crypto-01` | AES-256-GCM Encryption & Per-Note Scrypt Key Derivation | `PUBLIC_SECURITY_DOC` | 16-byte CSPRNG salt, 12-byte IV, per-note Scrypt key, 128-bit `authTag` |
| `doc-acl-02` | Access Control (ACL) & Zero-Plaintext Redis Cache-Aside | `PUBLIC_SECURITY_DOC` | `evaluateNoteAccess` before decryption, encrypted cache envelopes, 300s + jitter TTL |
| `doc-sys-03` | Event-Loop Scrypt Concurrency & Key Rotation Worker Design | `PUBLIC_SECURITY_DOC` | Non-blocking `libuv` worker Scrypt (`encryptNoteAsync`), batch key-version workers |
| `doc-ir-04` | Admin Runbook: Compromised Key Containment & JWT Rollover | `ADMIN_ONLY` | Emergency `JWT_SECRET` rotation, key-version sweep, raw DB audit |

---

## 3. Setup & Quick Test

```bash
cd secure-notes-app
npm install
npm run test:rag
```

### Live API Example
```bash
# Ask a grounded security question with a valid JWT token
curl -X POST http://localhost:3000/api/rag/ask \
  -H "Authorization: Bearer <YOUR_JWT_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"query":"How does Secure Notes prevent key or IV reuse across notes?"}'
```

Optional live Gemini mode (falls back cleanly to deterministic offline embeddings & extractive citation synthesis when omitted):
```bash
USE_LIVE_RAG=true
GEMINI_API_KEY=<your-gemini-api-key>   # never commit real keys
```

---

## 4. Design Decisions & Trade-Offs

1. **ACL Pre-Filtering Before Vector Scoring (Instead of Post-Filtering):**
   - *Decision:* `retrieve()` skips `ADMIN_ONLY` chunks (`doc-ir-04`) **before** cosine scoring when `actingRole !== 'ADMIN'`.
   - *Trade-off:* Slightly filters the candidate pool per query rather than using a single global index scan, preventing metadata leakage or accidental top-k slot starvation by confidential docs that non-admins cannot read.
2. **Sliding-Window Paragraph Chunking (`340` chars / `60` overlap):**
   - *Decision:* Group sentences/paragraphs up to `340` chars instead of indexing whole documents.
   - *Trade-off:* More chunks to embed (`~2–3` per doc), but retrieved context is focused cleanly on the exact security invariant needed for `[chunkId]` inline citations.
3. **Dual Threshold + Domain Grounding Guard (Strict `"Not Found"` Behavior):**
   - *Decision:* Require **both** `cosineSimilarity >= 0.28` **and** `hasDomainGrounding(query, chunk)` (ignoring boilerplate stop-words like `"secure"`, `"notes"`, `"login"`).
   - *Why:* Naive cosine thresholds can be tricked by app names (`"Does Secure Notes support FaceID login?"` matches `"Secure Notes"`). Combining stop-word stripping with lexical/concept grounding guarantees unsupported features cleanly return `"Not found..."` instead of hallucinating.
4. **Extractive Grounded Fallback vs Mandatory External LLM Call:**
   - *Decision:* Sentence-level extractive citation synthesis runs locally when `USE_LIVE_RAG !== 'true'`, while `gemini-2.5-flash` can be enabled in production via environment variables.
   - *Trade-off:* Offline answers read slightly more concisely than generative prose, yet every CI run stays deterministic, zero-cost, and mathematically incapable of inventing facts outside the retrieved chunks.

---

## 5. Verified Sample Outputs & `"Not Found"` Case

1. **Grounded Question:** `"How does Secure Notes prevent key or IV reuse across notes?"`
   - **Retrieved Chunks:** `doc-crypto-01#c0` (highest similarity), plus follow-up chunk(s).
   - **Grounded Answer:** Cites 16-byte random salt, 12-byte IV via `crypto.randomBytes`, and per-note Scrypt KDF from `ENCRYPTION_MASTER_KEY` with `[doc-crypto-01#c0]`.
2. **`"Not Found"` Case:** `"Does Secure Notes support WebAuthn FIDO2 passkeys or FaceID login?"`
   - **Retrieved Chunks:** `[]`
   - **Answer:** `"Not found in the indexed Secure Notes security documentation for your access level."` (`status: "NOT_FOUND"`).
3. **Access-Controlled `"Not Found"` Case:** Regular `USER` querying `"What is the emergency JWT_SECRET rollover containment runbook?"` receives `status: "NOT_FOUND"` because `doc-ir-04` is classified `ADMIN_ONLY`; an `ADMIN` caller receives the grounded runbook steps with citation `[doc-ir-04#c0]`.
