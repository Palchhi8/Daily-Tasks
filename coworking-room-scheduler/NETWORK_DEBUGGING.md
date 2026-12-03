# Day-9 — Networking & HTTP Debugging: Coworking Room Scheduler

An end-to-end investigation of the **browser-to-server request path** for the **Coworking Room Scheduler** (resource booking and overlap prevention), covering **DNS**, **TCP/TLS**, **HTTP status semantics**, **CORS preflight**, and live reproduction + diagnosis of a real cross-origin booking failure.

---

## 1. Browser-to-Server Request Path Diagram

```mermaid
sequenceDiagram
    autonumber
    participant Browser as Browser SPA<br>(http://localhost:5173)
    participant DNS as DNS Resolver
    participant TCP as Kernel TCP / TLS 1.3
    participant CORS as Express CORS Middleware
    participant API as Booking Controller & Overlap Service

    Note over Browser,DNS: 1. Name Resolution
    Browser->>DNS: Lookup api.coworking.io / localhost
    DNS-->>Browser: A/AAAA IP (::1 or 127.0.0.1) | Fail: ENOTFOUND

    Note over Browser,TCP: 2. Transport & Encryption
    Browser->>TCP: TCP SYN -> SYN-ACK -> ACK (1.42ms)
    Browser->>TCP: TLS 1.3 Handshake (Cert CN=localhost, TLS_AES_256_GCM_SHA384)
    TCP-->>Browser: Encrypted Tunnel Established (3.67ms)

    Note over Browser,CORS: 3. CORS Preflight (Triggered by Authorization + application/json)
    Browser->>CORS: OPTIONS /api/bookings (Origin: http://localhost:5173)
    CORS-->>Browser: 204 No Content + Access-Control-Allow-Origin/Methods/Headers

    Note over Browser,API: 4. Authenticated Booking & Overlap Prevention
    Browser->>API: POST /api/bookings {roomId, startTime, endTime} + Bearer JWT
    API-->>Browser: 201 Created (Slot free) OR 409 Conflict (s1 < e2 && e1 > s2)
```

---

## 2. Protocol Layers Applied to Coworking Room Scheduler

### A. DNS (Domain Name System)
- Maps human-readable hostnames (e.g., `api.coworking.io` or `cluster0.kwbl0mw.mongodb.net`) to IP addresses (`A`/`AAAA`) or MongoDB replica-set nodes (`SRV` records).
- **Verified Probe:** `dns.lookup('localhost')` resolved to `::1`; `dns.resolveSrv('_mongodb._tcp.cluster0.kwbl0mw.mongodb.net')` returned **3 Atlas shard hosts**; invalid host `api.nonexistent-coworking.invalid` produced **`ENOTFOUND`**.

### B. TCP & TLS (Transport & Cryptographic Security)
- **TCP 3-Way Handshake:** Establishes a reliable byte stream (`SYN`, `SYN-ACK`, `ACK`) between the browser's ephemeral source port (`54328`) and the server socket (`127.0.0.1:54327`, measured `1.42ms`). Closed ports fail immediately at Layer 4 with **`ECONNREFUSED`** before any HTTP bytes are sent.
- **TLS 1.3 Handshake:** Wraps TCP in an encrypted tunnel (`TLSv1.3`, cipher `TLS_AES_256_GCM_SHA384`, `3.67ms`) and validates the server X.509 certificate (`CN=localhost`). Essential because every booking request carries sensitive `Authorization: Bearer <JWT>` tokens and member booking details.

### C. HTTP Status Codes in Context
| HTTP Status | Trigger in Coworking Scheduler | Meaning |
| :---: | :--- | :--- |
| **`200 OK`** | `POST /api/auth/login`, `GET /api/bookings` | Authentication succeeded or booking list returned. |
| **`201 Created`** | `POST /api/bookings` (non-overlapping slot) | New reservation (`bk_b468552d`) persisted to MongoDB Atlas. |
| **`204 No Content`** | `OPTIONS /api/bookings` (CORS preflight) | Preflight approved cleanly without a response body. |
| **`401 Unauthorized`** | `GET /api/bookings` without JWT | Rejected at `authenticateToken` before hitting DB. |
| **`403 Forbidden`** | Disallowed `Origin` on preflight, or IDOR cancel | Blocked by CORS allowlist or `checkBookingOwnership`. |
| **`409 Conflict`** | `POST /api/bookings` on occupied `10:00–12:00` slot | Overlap condition $S_1 < E_2 \land E_1 > S_2$ detected. |

### D. CORS (Cross-Origin Resource Sharing)
- Because the Coworking Scheduler UI (`http://localhost:5173`) and API (`https://localhost:<port>`) differ in scheme/port, browsers enforce the **Same-Origin Policy**.
- Sending `Authorization: Bearer <token>` and `Content-Type: application/json` makes `POST /api/bookings` a **non-simple request**, forcing the browser to send an automatic **`OPTIONS`** preflight first.

---

## 3. Reproduced Failure & Diagnosis

### Symptom
When a member clicked **"Book Apollo Conference Room A"** in the frontend SPA (`http://localhost:5173`), DevTools showed a failed `OPTIONS /api/bookings` request and blocked the booking `POST` from ever reaching the server.

### Root Cause Reproduction (`test/debug_network_http.js`)
Testing against an Express server **without** CORS middleware:
```http
> OPTIONS /api/bookings HTTP/1.1
> Host: localhost
> Origin: http://localhost:5173
> Access-Control-Request-Method: POST
> Access-Control-Request-Headers: authorization,content-type

< HTTP/1.1 404 Not Found
< (No Access-Control-Allow-Origin header present)
```
**Diagnosis:** Express lacked an `OPTIONS` / CORS handler, so the preflight fell through to the 404 catch-all without `Access-Control-Allow-Origin` or `Access-Control-Allow-Headers: Authorization`. The browser aborted the actual `POST /api/bookings` call.

### Fix & Verification ([`src/middleware/cors.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/coworking-room-scheduler/src/middleware/cors.js))
Mounted `corsMiddleware` in [`src/app.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/coworking-room-scheduler/src/app.js) with an explicit origin allowlist (`http://localhost:5173`, `http://127.0.0.1:5173`, `https://scheduler.coworking.io`):

```http
< HTTP/1.1 204 No Content
< Vary: Origin
< Access-Control-Allow-Origin: http://localhost:5173
< Access-Control-Allow-Methods: GET, POST, PATCH, DELETE, OPTIONS
< Access-Control-Allow-Headers: Content-Type, Authorization, X-Request-Id
< Access-Control-Max-Age: 86400
```
Disallowed origins (e.g., `https://evil-phisher.example`) are rejected with `403 CORSOriginDenied` and omit `Access-Control-Allow-Origin`.

---

## 4. Verification Evidence

Run live diagnostics:
```bash
cd coworking-room-scheduler
npm run debug:network
```

![Networking and HTTP Debugging Screenshot](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/coworking-room-scheduler/network_http_debug_screenshot.png)
