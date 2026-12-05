# Day-11 — Redis Caching: Secure Notes App (Encryption & Access Control)

Redis Cache-Aside implementation for the read-heavy single-note endpoint (`GET /api/notes/:id`) inside the **Secure Notes App**, engineered specifically around **zero-plaintext-at-rest** and **access-control isolation**.

---

## 1. Cache Architecture & Request Flow

```mermaid
sequenceDiagram
    autonumber
    actor Client as Authenticated User (JWT)
    participant API as Express API (`GET /api/notes/:id`)
    participant Redis as Redis 7 Cache (`secure_notes:v1:note:<id>`)
    participant ACL as `evaluateNoteAccess()`
    participant Crypto as AES-256-GCM Decrypt
    participant DB as MongoDB (`Note`)

    Client->>API: GET /api/notes/:id + Bearer JWT
    API->>Redis: GET secure_notes:v1:note:<id>
    alt Cache HIT (Encrypted Envelope Found)
        Redis-->>API: {encryptedContent, userId, collaborators}
        API->>ACL: Check Owner / Admin / Collaborator BEFORE Decrypt
        alt Unauthorized
            ACL-->>Client: 403 Forbidden (Zero plaintext leaked)
        else Authorized
            ACL->>Crypto: decryptNote(encryptedContent)
            Crypto-->>Client: 200 OK (X-Cache: HIT, X-Data-Source: redis)
        end
    else Cache MISS (or Redis Bypass)
        Redis-->>API: null
        API->>DB: Note.findById(id)
        DB-->>API: Encrypted Document
        API->>ACL: Check Owner / Admin / Collaborator
        ACL->>Redis: SET secure_notes:v1:note:<id> <Encrypted JSON> EX 300+jitter
        ACL->>Crypto: decryptNote(encryptedContent)
        Crypto-->>Client: 200 OK (X-Cache: MISS, X-Data-Source: mongodb)
    end
```

---

## 2. Caching Design Specifications

| Dimension | Decision & Implementation |
| :--- | :--- |
| **Target Endpoint** | `GET /api/notes/:id` (read-heavy note inspection endpoint in the dashboard). |
| **Cache Key Schema** | `secure_notes:v1:note:<noteId>` (versioned prefix `v1` allows seamless schema/cipher migrations without flush collisions). |
| **TTL & Stampede Guard** | `300s` base (`REDIS_NOTE_TTL_SECONDS`) + `0..30s` random jitter so shared notes do not expire simultaneously and trigger a thundering herd against MongoDB. |
| **Encryption Invariant** | **Plaintext is NEVER cached in Redis.** Redis stores only the AES-256-GCM envelope (`ciphertext`, `iv`, `authTag`, `salt`) and ACL metadata (`userId`, `collaborators`). If Redis memory or AOF snapshots leak, zero decrypted notes are exposed. |
| **Access Control Safety** | `evaluateNoteAccess()` runs identically on **both** `HIT` and `MISS` paths *before* `decryptNote()`. An unauthorized caller receives `403 Forbidden` even if the target note is hot in Redis. |
| **Cache-Miss Behavior** | Look up Redis -> miss (`X-Cache: MISS`) -> query MongoDB -> verify ACL (`403` early return without caching unauthorized probes, `404` without negative-cache pollution) -> store encrypted envelope in Redis -> decrypt and return. |
| **Graceful Degradation** | If Redis is unreachable, [`src/config/redis.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/secure-notes-app/src/config/redis.js) logs a warning and [`getCachedNote()`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/secure-notes-app/src/services/cacheService.js) returns `BYPASS`, falling back to MongoDB seamlessly. |
| **Invalidation Strategy** | Explicit write-eviction (`DEL secure_notes:v1:note:<id>`) on `PATCH /api/notes/:id` and `DELETE /api/notes/:id` right after MongoDB commits, preventing stale ciphertexts or revoked access within the 5-minute TTL window. |

---

## 3. Measured Before vs. After Calls & Trade-Off Analysis

Verified via [`test/test_redis_cache_behavior.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/secure-notes-app/test/test_redis_cache_behavior.js) (`npm test` using real Express routes, JWT auth, AES-256-GCM Scrypt KDF decryption, and wire-compatible Redis/Mongo adapters):

| Metric (20 Read-Heavy `GET /api/notes/:id` Requests) | Before (Uncached `?bypassCache=true`) | After (Warm Redis Cache) | Delta |
| :--- | :---: | :---: | :---: |
| **MongoDB Queries Executed** | `20` | `0` | **-100% DB load** |
| **Redis Cache Hits** | `0` | `20` (`100%` hit ratio) | **+20 hits** |
| **Total Wall-Clock Time** | `668.88 ms` | `518.39 ms` | **`-150.49 ms` (~22.5% faster)** |
| **Average Latency / Request** | `33.44 ms` | `25.92 ms` | **`-7.52 ms/req` saved** |

### Why ~25.9ms Remains on Warm Cache Hits (Security vs. Latency Trade-Off)
- Rather than caching plaintext notes in Redis (which could drop response latency to `< 2ms` but exposes user secrets if Redis memory or snapshots leak), we intentionally cache only the **AES-256-GCM ciphertext envelope**.
- Consequently, `crypto.scryptSync()` key derivation (~25ms per call) still executes inside the trusted Express API after `evaluateNoteAccess()` passes.
- Against a remote MongoDB Atlas cluster (where network RTT + BSON read is 40–100ms per query), eliminating all `20` MongoDB calls yields an even larger production latency drop while preserving zero-plaintext-in-Redis security.

---

## 4. Setup & Verification Commands

```bash
cd secure-notes-app

# 1. Offline/CI automated Redis Cache-Aside + ACL + Benchmark tests
npm test

# 2. Full Docker Compose stack (MongoDB 7.0 + Redis 7 Alpine + Express API)
cp .env.example .env
docker compose up -d --build
npm run test:redis
```

![Redis Caching Verification Screenshot](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/secure-notes-app/redis_caching_screenshot.png)
