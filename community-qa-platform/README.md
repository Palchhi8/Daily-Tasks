# Day-10 — Testing Strategy: Community Q&A Platform

A focused Express.js service and test suite for a **Community Q&A Platform** covering **moderation**, **voting**, and **accepted answers**, demonstrating **3 business-rule edge-case unit tests**, **1 HTTP API route integration test**, explicit **assumptions**, and a **reproducible failure case**.

---

## 1. Testing Strategy Overview

Following the **Testing Pyramid**, we separate business-rule verification from HTTP/middleware wiring:
1. **Unit Tests (`test/unit/qaDomainRules.test.js`)**: Exercise pure domain logic inside [`src/services/qaService.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/community-qa-platform/src/services/qaService.js) with zero HTTP server or network overhead (~5ms execution). Fresh fixture state is seeded in `beforeEach`.
2. **API Route Integration Test (`test/integration/qaRoutes.test.js`)**: Spins up the real Express app ([`src/app.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/community-qa-platform/src/app.js)) on an ephemeral port (`127.0.0.1:0`) and dispatches HTTP requests (`fetch`) across middleware (`requireAuth`, Zod validation, `X-Request-Id`, `errorHandler`) and routes (`/api/questions/...`).

---

## 2. The 3 Business-Rule Edge Cases & Bugs Prevented

| Edge Case | Setup & Assertions (`test/unit/qaDomainRules.test.js`) | Bug Prevented |
| :--- | :--- | :--- |
| **1. Voting Integrity** | • `user_bob` voting on `ans_bob` throws `SELF_VOTE_FORBIDDEN` (`403`).<br>• Duplicate `+1` vote toggles off (`6 -> 5`, `REMOVED`); switching `+1` to `-1` applies net `-2` delta (`6 -> 4`, `SWITCHED`).<br>• Voting after `MODERATOR` sets `LOCKED` throws `POST_MODERATED_OR_LOCKED` (`409`). | Prevents self-karma inflation, double-click score duplication, stale `-1` switch math bugs, and brigading locked threads. |
| **2. Accepted Answer Atomicity** | • `user_bob` attempting to accept on Alice's question throws `ONLY_QUESTION_AUTHOR_CAN_ACCEPT` (`403`).<br>• Accepting a `HIDDEN` answer throws `CANNOT_ACCEPT_MODERATED_ANSWER` (`409`).<br>• Accepting `ans_carol` when `ans_bob` was accepted clears `ans_bob.isAccepted` (`acceptedCount === 1`). | Prevents answer-hijacking by non-authors, stops hidden spam from getting an Accepted badge, and avoids dual-accepted split-brain UI state. |
| **3. Moderation Guards** | • `MEMBER` calling `moderatePost` throws `MODERATION_FORBIDDEN` (`403`).<br>• Reopening a `REMOVED` post throws `CANNOT_RESTORE_REMOVED_POST` (`409`).<br>• Hiding an accepted answer clears `question.acceptedAnswerId` to `null`. | Prevents privilege escalation by regular members, keeps deleted spam closed, and ensures moderated content does not stay pinned as accepted. |

---

## 3. API Route Integration Test

[`test/integration/qaRoutes.test.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/community-qa-platform/test/integration/qaRoutes.test.js) tests the live Express pipeline end-to-end:
1. `POST /api/questions/q_101/answers/ans_1/vote` without `x-user-id` → **`401 AUTH_REQUIRED`** + `X-Request-Id` header.
2. Invalid vote `{ value: 5 }` → **`400 VALIDATION_ERROR`** via Zod schema.
3. Valid upvote by `user_dave` → **`200 OK`** (`score: 4`, `action: 'CAST'`).
4. Question author `user_asker_alice` accepts `ans_1` then switches to `ans_2` via `POST /api/questions/q_101/accept` → **`200 OK`** (`acceptedCount: 1`).
5. `MODERATOR` locks `q_101` via `PATCH /api/questions/q_101/moderate` → subsequent vote returns **`409 POST_MODERATED_OR_LOCKED`**.
6. `GET /api/questions/q_101` confirms persisted final state (`acceptedAnswerId: 'ans_2'`, `moderationStatus: 'LOCKED'`, `1` accepted answer).

---

## 4. Documented Assumptions & Trade-Offs

- **Identity Context:** The Express router assumes an upstream API gateway/JWT middleware passes verified `x-user-id` and `x-user-role` headers (`MEMBER`, `MODERATOR`, `ADMIN`).
- **In-Memory Store vs. Real DB:** Using a resettable `Map` with `structuredClone` makes unit & HTTP integration tests sub-2-second and deterministic without external DB flakiness; in production, a separate database integration test should still verify Mongoose/Postgres unique partial indexes (`UNIQUE(questionId) WHERE isAccepted = true`).
- **Reputation Scope:** Voting tests validate post score arithmetic (`+1`/`-1`/`-2` delta) directly; asynchronous user-karma ledger fan-out is treated as an out-of-scope downstream concern.

---

## 5. Failure Case Demonstration & How It Was Tested

Running `npm run test:fail-demo` ([`test/simulate_failure_case.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/community-qa-platform/test/simulate_failure_case.js)) simulates a regression in `acceptAnswer()` where marking a new accepted answer forgets to clear `isAccepted = false` on the previously accepted answer:

- **Observed Failure Output (`exit code 1`):**
  ```text
  ✖ atomically unmarks prior accepted answer when author accepts a better answer
    AssertionError: Exactly 1 answer must remain accepted (2 !== 1)

  ✖ executes full vote -> accept -> moderation lock lifecycle over HTTP with proper statuses
    AssertionError: 2 !== 1
  ```
- **How Tested:**
  - `npm run lint` — ESLint static check (`0` errors).
  - `npm test` — Node built-in test runner (`node --test`) executing all **9 unit tests** + **1 multi-step HTTP integration test** (**10/10 passing**).
  - `npm run test:fail-demo` — Verified regression fails cleanly with exit code `1`, then reverts cleanly to exit code `0`.

![Community Q&A Testing Strategy Screenshot](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/community-qa-platform/qa_testing_strategy_screenshot.png)

---

## 6. Day-14 — Safe File Upload & Storage

Attachments (screenshots, diagrams, error logs) are validated by MIME allowlist, streaming size limit, and **magic-byte signature**, staged in `storage/quarantine/`, promoted to `storage/objects/` under opaque CSPRNG `att_<uuid>.<ext>` keys, and protected by moderation/ownership checks:

```bash
npm run test:upload
```

See the full flow diagram, assumptions, rollback failure case, and verification results in [FILE_UPLOAD_SECURITY.md](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/community-qa-platform/FILE_UPLOAD_SECURITY.md).

---

## 7. Day-18 — Embeddings & Semantic Search

Semantic search across Q&A threads is exposed via `GET /api/questions/search?q=<query>&topK=5&onlyAccepted=false&tag=<tag>` with structure-aware Q&A chunking (`500` chars / `80` overlap), `HIDDEN`/`REMOVED` moderation pre-filtering, a `0.25` similarity threshold guard, and hybrid Q&A re-ranking (accepted answers + community votes):

```bash
npm run test:search
```

![Community Q&A Semantic Search Screenshot](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/community-qa-platform/semantic_search_screenshot.png)

See the full design, chunk schema, 3 evaluation queries, assumptions, failure cases, and verification results in [SEMANTIC_SEARCH.md](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/community-qa-platform/SEMANTIC_SEARCH.md).
