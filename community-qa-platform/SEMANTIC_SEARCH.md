# Day-18: Embeddings & Semantic Search — Community Q&A Platform

> **Context:** Community Q&A platform (`moderation`, `voting`, and `accepted answers`)  
> **Live API Endpoint:** `GET /api/questions/search?q=<query>&topK=5&onlyAccepted=false&tag=<tag>`  
> **Service Module:** [`src/services/semanticSearchService.js`](./src/services/semanticSearchService.js)

---

## 1. Architecture & Pipeline Overview

```
Question + Answers (Live Store)
   │
   ▼  Structure-Aware Chunking (src/services/semanticSearchService.js)
┌─────────────────────────────────────────────────────────────┐
│  1. Question Chunk: "<title> [Tags: ...] — <body>"          │
│  2. Answer Chunks: 500-char sliding window (80-char overlap)│
│     prefixed with parent "<title> [Tags: ...] | Answer: ..."│
└─────────────────────────────────────────────────────────────┘
   │
   ▼  Embedding Model
   ├─ Online:  Google `text-embedding-004` (`GEMINI_API_KEY` + `USE_LIVE_EMBEDDINGS=true`)
   │           with `taskType: RETRIEVAL_DOCUMENT` / `RETRIEVAL_QUERY`
   └─ Offline: Deterministic 128-dim L2-normalized semantic vector (`embedTextLocally`)
               for reproducible CI/unit verification
   │
   ▼  Metadata Pre-Filter + Cosine Retrieval + Hybrid Q&A Re-Ranker
   ├─ Filter 1: Drop `HIDDEN` / `REMOVED` posts for `MEMBER` requests
   ├─ Filter 2: Optional `onlyAccepted=true` and `tag` filters
   ├─ Guard:    Drop chunks with `cosineSimilarity < 0.25` (`MIN_SIMILARITY_THRESHOLD`)
   └─ Re-Rank:  `hybridScore = 0.8 * cosine + (isAccepted ? 0.12 : 0) + voteBoost`
```

---

## 2. Semantic Search Design Specifications

### A. Source Text
Each Q&A thread produces two structured source text types instead of flattening an entire long thread into one muddy vector:
1. **Question Header Chunk (`<questionId>#question#0`)**: Concatenates `title`, `[Tags: ...]`, and `body`.
2. **Context-Preserving Answer Chunks (`<questionId>#<answerId>#<windowIdx>`)**: Prefixes each answer window with the parent `question.title` and `tags` (`"<title> [Tags: ...] | Answer: <window>"`) so standalone answers (for example, *"Enable app.set('trust proxy', 1)"*) retain what problem they solve.
- **Excluded fields:** Internal moderation notes (`moderationReason`), raw per-user vote maps (`votes`), and reporter/author PII (`authorId`) are never embedded so sensitive operational metadata cannot surface in vector matches.

### B. Chunking Strategy
- **Policy:** `MAX_CHUNK_CHARS = 500` (~125 tokens) with `CHUNK_OVERLAP_CHARS = 80` sliding overlap on word boundaries via `chunkTextWithOverlap(text, maxChars, overlapChars)`.
- **Why overlapping windows?** Prevents multi-paragraph troubleshooting explanations or configuration steps from splitting an important diagnostic phrase right at a hard boundary.

### C. Stored Chunk Metadata
Every indexed vector carries structured filter/re-rank metadata:
```json
{
  "questionId": "q_102",
  "answerId": "ans_201",
  "chunkType": "answer",
  "questionTitle": "Why does SAML SSO redirect back to /login in an endless loop behind Nginx?",
  "moderationStatus": "ACTIVE",
  "parentQuestionStatus": "ACTIVE",
  "isAccepted": true,
  "score": 12,
  "tags": ["sso", "saml", "oauth", "nginx", "auth"]
}
```

### D. Embedding Model
- **Primary Model:** `text-embedding-004` via Gemini API (`taskType: RETRIEVAL_DOCUMENT` for indexing, `taskType: RETRIEVAL_QUERY` for search queries).
- **Offline / CI Parity Model:** Deterministic 128-dimensional L2-normalized vector (`embedTextLocally`, projecting normalized tokens, 3-char subword trigrams, and domain semantic concept groups) used automatically when live API credentials are omitted.

### E. Vector Retrieval & Q&A Hybrid Re-Ranking
1. **Moderation Pre-Filter:** Chunks where `moderationStatus` or `parentQuestionStatus` is `HIDDEN` or `REMOVED` are excluded **before scoring** unless `x-user-role` is `MODERATOR` or `ADMIN`.
2. **Optional Facet Filters:** Supports `onlyAccepted=true` (returns verified solutions only) and `tag=<tag>`.
3. **Similarity Cutoff (`MIN_SIMILARITY_THRESHOLD = 0.25`):** Queries below threshold return `noRelevantMatch: true` and `matches: []`.
4. **Hybrid Q&A Re-Ranker:** Combines semantic closeness with community consensus:
   $$\text{hybridScore} = 0.8 \cdot \text{cosineSimilarity} + (\text{isAccepted} ? 0.12 : 0) + \text{voteAdjustment}$$
   (Downvoted answers below `-1` receive `-0.08`; positively voted answers gain up to `+0.08` logarithmically via $\min(0.08, \log_{10}(\max(0, \text{score}) + 1) \cdot 0.04)$.)

---

## 3. Three Evaluation Queries & Expected Matches

| # | Paraphrased Query | Expected Top Match | Verified Outcome |
| :--- | :--- | :--- | :--- |
| **1** | `"database sockets leaking when shutting down API"` | `q_101` (`ans_1` / `ans_2` / `q_101#question#0`) | Matched `q_101` (`cosine >= 0.25`, graceful `SIGTERM` / singleton pool advice) |
| **2** | `"corporate signin keeps bouncing back to Okta IdP"` | `q_102#ans_201#0` (`isAccepted: true`, `score: 12`) | Matched `q_102` / `ans_201` ranked `#1` (`trust proxy` + `SameSite=None; Secure`) |
| **3** | `"prevent spam clicks from inflating answer karma"` (`onlyAccepted=true`) | `q_103#ans_301#0` (`isAccepted: true`, `score: 8`) | Matched `q_103` / `ans_301` (`onlyAccepted=true` filter verified across all returned chunks) |

---

## 4. Assumptions & Failure Cases

### Assumptions
1. All active Q&A content is public or role-gated at moderation level (`ACTIVE` / `LOCKED` vs `HIDDEN` / `REMOVED`).
2. `GET /api/questions/search` is mounted **before** `GET /api/questions/:questionId` in `src/routes/qaRoutes.js` so `"search"` is not parsed as a `:questionId`.
3. Re-indexing happens in-sync with `qaService.listQuestions()` in the prototype; in production, writes (`moderatePost`, `castVote`, `acceptAnswer`) emit incremental vector upsert/metadata-patch jobs.

### Documented Failure Cases (Verified in Automated Tests)
1. **Failure Case A — Low-Similarity Hallucination Guard & Bad Query Validation:**
   - Searching an off-topic query (`"best sourdough pizza dough hydration ratio"`) returns `200 OK` with `noRelevantMatch: true` and `matches: []` instead of forcing an unrelated Q&A thread above the fold.
   - Queries under 2 characters (`?q=a`) fail fast with `400 VALIDATION_ERROR`.
2. **Failure Case B — Moderated (`HIDDEN`) Content Leakage Prevention:**
   - Once a moderator hides `q_102`, regular `MEMBER` semantic searches exclude all `q_102` question and answer chunks (verified via `parentQuestionStatus` & `moderationStatus`), whereas `MODERATOR` audit searches (`x-user-role: MODERATOR`) retain visibility.

---

## 5. How Results Were Tested

Run ESLint and the semantic search test suite:
```bash
cd community-qa-platform
npm run lint
npm run test:search
npm test
```

Latest verification (`2026-12-15`):
- `npm run lint` (`eslint src test`) -> **0 warnings / 0 errors**
- `npm test` -> **19 / 19 tests passing** across 7 suites (`test/unit/qaDomainRules.test.js`, `test/integration/qaRoutes.test.js`, `test/integration/uploadSecurity.test.js`, `test/integration/semanticSearch.test.js`)
