# Day-15 — System Design Fundamentals: Secure Notes App

Component-level system design, bottleneck optimization, failure boundaries, and scaling strategy tailored to the **Secure Notes App** (AES-256-GCM authenticated encryption + JWT/ACL access control).

---

## 1. Component-Level Architecture Diagram

```mermaid
flowchart TB
    Client[Web / Mobile Clients] -->|HTTPS / TLS 1.3| LB[L7 Reverse Proxy & Rate Limiter<br>NGINX / TLS Termination]

    subgraph Stateless Compute Tier [Stateless Express API Replicas xN]
        LB --> API[Express REST API<br>/api/auth, /api/notes, /health]
        API --> Auth[JWT Auth + evaluateNoteAccess ACL]
        Auth --> Pool[libuv Worker Pool<br>Async scrypt KDF + AES-256-GCM]
    end

    subgraph Data & Messaging Tier
        API -->|Cache-Aside: Encrypted JSON + ACL<br>EX 300s + jitter| Redis[(Redis 7 Alpine<br>Zero Plaintext)]
        API -->|Primary Read/Write + Persistence<br>Named Volume| Mongo[(MongoDB 7.0<br>Ciphertext + IV + Tag + Salt)]
        API -.->|Async Enqueue: Key Rotation / Audit| Queue[[Job Queue<br>Redis Streams / BullMQ]]
        Queue --> Worker[Background Crypto & Audit Worker]
        Worker --> Mongo
    end
```

---

## 2. Component Choices & Justifications

| Component | Role in Secure Notes App | Justification |
| :--- | :--- | :--- |
| **API Tier** (`src/app.js`, `noteRoutes.js`) | Stateless Express HTTP layer handling JWT auth, Zod validation, `evaluateNoteAccess()` ACL, and async AES-256-GCM encryption/decryption. | Stateless JWT + externalized Redis/Mongo allows adding horizontal API replicas with zero sticky sessions. |
| **Database** (`MongoDB 7.0` + `notes-db-data`) | Primary source of truth for `User` (bcrypt hashes) and `Note` (`encryptedContent: { ciphertext, iv, authTag, salt }`, `userId`, `collaborators`). | Document model atomically stores each note's per-record cryptographic envelope and ACL array together in one BSON read, avoiding joins. |
| **Cache** (`Redis 7 Alpine` — Justified) | Cache-Aside for read-heavy `GET /api/notes/:id` (`secure_notes:v1:note:<id>`). | **Justified:** Cuts MongoDB reads by 100% (`20 -> 0` on warm reads) while storing **only AES-256-GCM ciphertext** and running ACL checks before decryption. |
| **Queue** (`Async Re-Encryption & Audit Worker` — Justified) | Background queue (e.g., Redis Streams / BullMQ) for **master key rotation** (`ENCRYPTION_MASTER_KEY` rotation across all notes) and **compliance audit log shipping**. | **Justified:** Re-encrypting 100k+ notes synchronously during an HTTP request would hit `504` gateway timeouts and saturate CPU; a queue applies backpressure and retries safely. |

---

## 3. Primary Bottleneck & Measured Mitigation

### The Bottleneck: Synchronous `crypto.scryptSync` Blocks the Event Loop
Each note encryption/decryption runs a per-note Scrypt KDF (`~25ms` CPU per note). Previously, `cryptoService.js` called synchronous `crypto.scryptSync()`, which froze the single Node.js event loop thread—stalling unrelated `/health` checks and fast `403` denials behind decrypt workloads.

### Fix Implemented ([`src/services/cryptoService.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/secure-notes-app/src/services/cryptoService.js) & [`src/routes/noteRoutes.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/secure-notes-app/src/routes/noteRoutes.js))
- Added `encryptNoteAsync` and `decryptNoteAsync` backed by promisified `crypto.scrypt`, offloading KDF work to Node's multi-threaded **libuv worker pool**, and parallelized `GET /api/notes` via `Promise.all`.
- **Measured Result (`npm run test:sysdesign` — 8-Note Decrypt Batch):**
  - **Before (`scryptSync`):** `205.64 ms` batch time; concurrent `5ms` timer stalled to **`206.79 ms`**.
  - **After (`scryptAsync` on libuv):** **`81.80 ms`** batch time (**2.5x faster**); concurrent `5ms` timer fired in **`4.60 ms`** (zero event-loop freeze).

---

## 4. Failure Boundaries & Isolation

1. **Redis Outage Boundary (`X-Cache: BYPASS`):** If Redis drops, [`cacheService.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/secure-notes-app/src/services/cacheService.js) catches errors and degrades cleanly to MongoDB (`200 OK`) rather than failing user reads.
2. **MongoDB Outage Boundary (`/health -> 503`):** [`healthRoutes.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/secure-notes-app/src/routes/healthRoutes.js) returns `503 unhealthy` whenever `mongoose.connection.readyState !== 1`, letting Docker/L7 load balancers drain traffic immediately.
3. **Tampered Ciphertext Boundary (Per-Note Isolation):** In `GET /api/notes`, a corrupted GCM `authTag` throws inside a per-item `try/catch`, isolating `decryptionError` to that single record instead of crashing the entire list (`200 OK`).
4. **ACL-Before-Crypto CPU DoS Boundary:** [`evaluateNoteAccess()`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/secure-notes-app/src/middleware/noteAccess.js) runs *before* `decryptNoteAsync()` on both `HIT` and `MISS` paths, rejecting unauthorized requests in **`2.92 ms`** (`403 Forbidden`) without burning Scrypt CPU.

---

## 5. Scaling Option & Justification

- **Chosen Scaling Option: Horizontal Stateless API Replicas (`--scale app=N`) + `UV_THREADPOOL_SIZE` Tuning**
  - *Why API Scaling First (before DB sharding):* Because Redis already eliminates hot note reads from MongoDB and Scrypt/AES-256-GCM CPU is the dominant cost (`~25ms/decrypt`), adding stateless Express containers behind NGINX linearly scales cryptographic throughput (`N × CPU cores`), while raising `UV_THREADPOOL_SIZE` (e.g., `8–16` on multi-core hosts) lets each container execute more concurrent async `scrypt` derivations.
  - *Secondary Trigger:* Once write throughput (`POST`/`PATCH`) saturates primary MongoDB IOPS, promote a **MongoDB Replica Set** (primary writes + secondary reads on uncached lists) without changing application semantics.

---

## 6. Verification Evidence

```bash
cd secure-notes-app
npm run test:local
npm test
```

![System Design Bottleneck and Boundaries Screenshot](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/secure-notes-app/system_design_screenshot.png)
