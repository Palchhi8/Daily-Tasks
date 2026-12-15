# 🔐 Secure Notes App — Docker Compose, Dependency Readiness & Data Persistence

A production-grade, multi-container Docker Compose setup for a **Secure Notes Application** featuring authenticated **AES-256-GCM encryption at rest**, Role & User-based access control, health checks, dependency readiness, and named volume persistence.

---

## 📌 Table of Contents
1. [Overview & Security Context](#-overview--security-context)
2. [Multi-Container Architecture](#-multi-container-architecture)
3. [Docker Compose Core Concepts & Design Decisions](#-docker-compose-core-concepts--design-decisions)
   - [Environment Variables](#1-environment-variables--secret-isolation)
   - [Named Volume & Persistence](#2-named-volume--persistence)
   - [Healthchecks & Container Probes](#3-healthchecks--container-probes)
   - [Dependency Readiness](#4-dependency-readiness-condition-service_healthy)
4. [Cryptographic Architecture (AES-256-GCM)](#-cryptographic-architecture-aes-256-gcm)
5. [Verification & Persistence Proof](#-verification--persistence-proof)
6. [API Endpoints](#-api-endpoints)
7. [Quick Start & Setup](#-quick-start--setup)

---

## 🛡 Overview & Security Context

The **Secure Notes App** protects sensitive user information (API credentials, private keys, personal journals) using modern zero-knowledge principles:
- **Zero Plaintext at Rest:** Note content is encrypted with `AES-256-GCM` before it reaches MongoDB. Even with full database access, an attacker only sees ciphertext, an initialization vector (IV), an authentication tag, and a cryptographic salt.
- **Access Control:** User identity is verified through cryptographically signed JWT tokens. A user can only read, decrypt, or delete their own notes unless explicit collaborator permissions are granted.
- **Tamper Detection:** Galois/Counter Mode (GCM) produces a 128-bit authentication tag. If any byte in the stored ciphertext is manipulated, decryption aborts immediately (`Unsupported state or unable to authenticate data`).

---

## 📐 Multi-Container Architecture

```mermaid
graph TD
    Client[Client / Web Browser / API Consumer] -->|Port 4000: HTTP REST| AppService[App Container: secure_notes_api_app<br>Node.js 20 Alpine / Express / AES-256-GCM]
    
    subgraph Isolated Docker Network [secure_notes_isolated_network]
        AppService -->|Internal Port 27017: MongoDB Auth URI| DBService[Database Container: secure_notes_mongo_db<br>mongo:7.0]
        DBService -->|Mount: /data/db| NamedVol[(Named Docker Volume:<br>secure_notes_db_volume)]
    end

    AppService -.->|Dependency Condition: service_healthy| DBService
```

---

## ⚙ Docker Compose Core Concepts & Design Decisions

### 1. Environment Variables & Secret Isolation
- **Pattern:** Secrets (`MONGO_ROOT_USER`, `MONGO_ROOT_PASS`, `ENCRYPTION_MASTER_KEY`, `JWT_SECRET`) are sequestered in `.env` (strictly blacklisted in `.gitignore` and `.dockerignore`).
- **Template:** A sanitized `.env.example` is committed to source control for reproducibility without compromising live secrets.
- **Compose Parameterization:** Docker Compose dynamically interpolates variables:
  ```yaml
  MONGO_URI: mongodb://${MONGO_ROOT_USER:-notes_admin}:${MONGO_ROOT_PASS:-SecureMongoPassword987!}@db:27017/${MONGO_DB_NAME:-secure_notes_db}?authSource=admin
  ```

### 2. Named Volume & Persistence
- **Trade-off:** Anonymous volumes or bind mounts tied to host relative paths introduce filesystem permission mismatches across host OS platforms.
- **Decision:** A top-level named volume `notes-db-data` mapped to `/data/db` inside MongoDB:
  ```yaml
  volumes:
    notes-db-data:
      name: secure_notes_db_volume
  ```
- **Guaranteed Durability:** When containers are stopped and destroyed (`docker compose down`), the named volume remains intact on Docker host storage. When containers are recreated (`docker compose up -d`), all existing collections, users, and encrypted records persist seamlessly.

### 3. Healthchecks & Container Probes
- **Database Probe:**
  ```yaml
  healthcheck:
    test: ["CMD-SHELL", "mongosh --eval 'db.runCommand(\"ping\").ok' --quiet || exit 1"]
    interval: 5s
    timeout: 5s
    retries: 5
    start_period: 10s
  ```
- **Application Probe:**
  ```yaml
  healthcheck:
    test: ["CMD-SHELL", "curl -f http://localhost:4000/health || exit 1"]
    interval: 5s
    timeout: 3s
    retries: 4
    start_period: 10s
  ```
  The app `/health` endpoint checks both server uptime and database connectivity (`mongoose.connection.readyState === 1`).

### 4. Dependency Readiness (`condition: service_healthy`)
- **The Problem:** Standard `depends_on: [db]` only waits until the `db` container starts executing its entrypoint script, NOT until the database engine is actually ready to accept socket connections. This causes race-condition connection crashes on startup.
- **The Solution:**
  ```yaml
  depends_on:
    db:
      condition: service_healthy
  ```
  Docker Compose delays starting the `app` container until MongoDB's internal ping probe succeeds.

---

## 🔒 Cryptographic Architecture (AES-256-GCM)

```mermaid
sequenceDiagram
    autonumber
    actor User as User / Client
    participant App as Express API Container
    participant Crypto as AES-256-GCM Crypto Engine
    participant DB as Mongo Container (Named Volume)

    User->>App: POST /api/notes {title, content: "Secret Password"} + JWT
    App->>Crypto: encryptNote(content)
    Crypto->>Crypto: crypto.randomBytes(16) -> salt
    Crypto->>Crypto: crypto.randomBytes(12) -> iv
    Crypto->>Crypto: crypto.scryptSync(MasterKey, salt, 32) -> per-note key
    Crypto->>Crypto: cipher.update(content) -> ciphertext
    Crypto->>Crypto: cipher.getAuthTag() -> authTag (128-bit)
    Crypto-->>App: {ciphertext, iv, authTag, salt, algorithm: "aes-256-gcm"}
    App->>DB: Note.create({title, encryptedContent, userId})
    DB-->>App: 201 Created
    App-->>User: 201 Created (Plaintext never written to DB!)
```

### Raw Database Storage At Rest:
Inspect via `GET /api/notes/:id/raw-storage`:
```json
{
  "success": true,
  "message": "Inspecting raw MongoDB database storage (encryption at rest evidence)",
  "data": {
    "title": "Project Obsidian: Production Vault Secrets",
    "storedEncryptedContent": {
      "algorithm": "aes-256-gcm",
      "ciphertext": "287236e9a48e166379b39fe6d1b09c402b8d00ee...",
      "iv": "71f0859a02e5097356b162d5",
      "authTag": "01a19f9e48618c4d4a7fded0e29901d2",
      "salt": "31b9d40b979493630f9a2d04a60b9437"
    },
    "cleartextExposedInDb": false
  }
}
```

---

## 🧪 Verification & Persistence Proof

The automated test runner [`test/verify_docker_compose.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/secure-notes-app/test/verify_docker_compose.js) verified all 8 integration phases:

```text
================================================================================
   DOCKER COMPOSE & DEPENDENCY READINESS VERIFICATION — SECURE NOTES APP         
================================================================================

► STEP 1: Docker Compose Build & Up (Clean Baseline)
  Tearing down any existing containers...
  Building and launching services with `docker compose up -d --build`...

► STEP 2: Dependency Readiness & Container Health Checks
  ✔ PASS [Step 1]: Both db and app services reached `healthy` status via healthchecks
         Dependency readiness verified: App waited for DB healthy status before starting

► STEP 3: Express Service & Database Connectivity Health Verification
  ✔ PASS [Step 2]: HTTP /health endpoint returned 200 OK with connected database
         Uptime: 6s, DB State: connected

► STEP 4: Access Control — User Registration & JWT Authentication
  ✔ PASS [Step 3]: Registered user and received signed JWT token
         User ID: 6b0cf7c829cf9dcf039cf38f, Email: alice.security@enterprise.io

► STEP 5: AES-256-GCM Note Encryption at Rest
  ✔ PASS [Step 4]: Created note with authenticated AES-256-GCM encryption envelope
         Note ID: 6b0cf7c829cf9dcf039cf390, Algorithm: aes-256-gcm

► STEP 6: Verify Database Storage At Rest (Zero Plaintext Exposure)
  ✔ PASS [Step 5]: MongoDB stores strictly ciphertext + IV + AuthTag + Salt (No cleartext in DB)
         Ciphertext: 287236e9a48e166379b39fe6d1b09c40... (len: 188), IV: 71f0859a02e5097356b162d5, Tag: 01a19f9e48618c4d4a7fded0e29901d2

► STEP 7: Authorized Decryption Verification
  ✔ PASS [Step 6]: Authorized user successfully retrieved and decrypted note content
         Content decrypted: "CRITICAL INFRASTRUCTURE KEY: 9f8261e479a..."

► STEP 8: Docker Named Volume Persistence Verification
  Stopping and removing containers with `docker compose down` (preserving volume)...
  Containers stopped. Re-launching with `docker compose up -d`...
  Waiting for services to recover healthy status...
  ✔ PASS [Step 7]: Services recovered and reached healthy status after container recreation
         Named volume 'secure_notes_db_volume' remained attached

► STEP 9: Data Integrity & Decryption Across Container Teardown
  ✔ PASS [Step 8]: Data persisted across complete container teardown and decrypted with 100% integrity!
         Persisted Note: "Project Obsidian: Production Vault Secrets" | Decrypted match: TRUE

================================================================================
   SUMMARY: 8/8 DOCKER COMPOSE & PERSISTENCE TESTS PASSED!   
================================================================================
```

### Visual Verification Artifact:
![Docker Compose Verification Terminal](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/secure-notes-app/docker_compose_verification_screenshot.png)

---

## 📡 API Endpoints

| Method | Endpoint | Auth Required | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | No | Container healthcheck probe (uptime & db state) |
| `POST` | `/api/auth/register` | No | Register new user account |
| `POST` | `/api/auth/login` | No | Login and obtain signed JWT token |
| `GET` | `/api/auth/me` | Bearer Token | View current user profile |
| `POST` | `/api/notes` | Bearer Token | Create note (Encrypts with AES-256-GCM) |
| `GET` | `/api/notes` | Bearer Token | List all user notes (Decrypts on the fly) |
| `GET` | `/api/notes/:id` | Bearer Token | Retrieve single note with decrypted content (Redis Cache-Aside) |
| `PATCH` | `/api/notes/:id` | Bearer Token | Update/re-encrypt note and invalidate Redis cache |
| `GET` | `/api/notes/cache/metrics` | Bearer Token | Inspect Redis hit/miss/invalidation telemetry |
| `GET` | `/api/notes/:id/raw-storage` | Bearer Token | Inspect raw encrypted payload in database |
| `DELETE` | `/api/notes/:id` | Bearer Token | Delete note and evict Redis cache (Owner permission enforced) |

---

## 🚀 Quick Start & Setup

### Prerequisites
- Docker Engine 24+ & Docker Compose v2.20+ / v5+

### 1. Clone & Configure Environment
```bash
cp .env.example .env
```

### 2. Build & Launch Containers
```bash
docker compose up -d --build
```

### 3. Check Service Status & Health
```bash
docker compose ps
```
Both containers will display `Up (healthy)`.

### 4. Run Automated Verification Suite
```bash
node test/verify_docker_compose.js
```

### 5. Tear Down
```bash
# Stop containers (preserves database volume)
docker compose down

# Stop containers AND delete database volume
docker compose down -v
```

---

## ⚡ Day-11 — Redis Caching Design & Verification

`GET /api/notes/:id` uses a **Redis Cache-Aside** layer (`redis:7-alpine`) storing **only AES-256-GCM encrypted envelopes** (zero plaintext in Redis) with `300s + 0..30s jitter` TTL, fresh ACL verification on every cache hit, and explicit eviction on `PATCH` / `DELETE`.

Run `npm test` (offline Redis/Mongo behavioral & benchmark suite) or `npm run test:redis` (live Compose stack). Full architecture, decisions, and measured before/after metrics are in [REDIS_CACHING.md](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/secure-notes-app/REDIS_CACHING.md).

---

## 🏗 Day-15 — System Design Fundamentals

Component-level architecture (API, MongoDB, Redis Cache, Async Re-Encryption Queue), non-blocking `crypto.scrypt` bottleneck mitigation, failure boundaries, and horizontal scaling decisions are documented in [SYSTEM_DESIGN.md](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/secure-notes-app/SYSTEM_DESIGN.md). Run `npm run test:sysdesign` to verify bottleneck metrics and failure boundaries.

---

## 🤖 Day-19 — Tiny RAG Mini-Prototype (Encryption & Access Control Q&A)

An authenticated RAG pipeline (`POST /api/rag/ask`, `GET /api/rag/docs`) indexes 4 Secure Notes security architecture documents (`AES-256-GCM & Scrypt KDF`, `Zero-Plaintext Redis ACL`, `Libuv Scrypt & Key Rotation`, and an `ADMIN_ONLY` `Incident Rollover Runbook`), enforces RBAC clearance **before** similarity ranking, returns retrieved chunks with inline `[doc-id#cN]` citations, and strictly refuses unsupported questions with `"Not found..."`:

```bash
npm run test:rag
```

![Secure Notes RAG Mini-Prototype Screenshot](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/secure-notes-app/rag_prototype_screenshot.png)

See setup instructions, architecture, trade-offs, and verified `"Not found"` cases in [RAG_DESIGN.md](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/secure-notes-app/RAG_DESIGN.md).
