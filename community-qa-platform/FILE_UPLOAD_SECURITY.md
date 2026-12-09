# Day-14 — Safe File Upload & Storage: Community Q&A Platform

Safe attachment pipeline for **screenshots, diagrams, and error logs** attached to Community Q&A **questions and answers**, tightly integrated with **post ownership**, **moderation locks/hiding**, and **atomic failure rollback**.

---

## 1. Safe File Upload Flow Diagram

```mermaid
flowchart TD
    A[Authenticated User<br>POST /api/questions/:qId/attachments] --> B{MIME Allowlist?<br>png, jpg, webp, txt}
    B -- No --> R1[400 UNSUPPORTED_FILE_TYPE]
    B -- Yes --> C{Author or MODERATOR?<br>Post ACTIVE?}
    C -- Non-Owner --> R2[403 ATTACHMENT_FORBIDDEN]
    C -- LOCKED/HIDDEN --> R3[409 POST_MODERATED_OR_LOCKED]
    C -- Allowed --> D[Stream to Separated Staging:<br>storage/quarantine/stg_uuid.part]
    D --> E{Stream <= Size Limit?<br>2MB images / 256KB txt}
    E -- Exceeded --> F1[Destroy Stream + Unlink Staging] --> R4[413 FILE_TOO_LARGE]
    E -- OK --> G{Verify Magic Bytes!<br>PNG/JPEG/WEBP/Clean UTF-8}
    G -- Spoofed EXE/HTML --> F2[Unlink Staging File] --> R5[415 MAGIC_BYTE_MISMATCH]
    G -- Valid --> H[Generate Opaque Key:<br>att_uuid.ext + Sanitize Display Name]
    H --> I[Promote Staging -> storage/objects/att_uuid.ext]
    I -- Disk/Rename Error --> F3[Unlink Staging + Abort Metadata] --> R6[500 STORAGE_PROMOTION_FAILED]
    I -- Success --> J[Save Attachment Metadata<br>201 Created without storageKey]
```

---

## 2. Security Controls Applied to Community Q&A

| Security Requirement | Implementation ([`attachmentStorageService.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/community-qa-platform/src/services/attachmentStorageService.js), [`qaService.js`](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/community-qa-platform/src/services/qaService.js)) |
| :--- | :--- |
| **Type & Size Validation** | Allowlist limited to `image/png`, `image/jpeg`, `image/webp` (`<= 2MB`) and `text/plain` (`<= 256KB`). Stream counter aborts oversized uploads mid-flight (`413`). Actual binary headers (`89 50 4E 47` PNG, `FF D8 FF` JPEG, `RIFF....WEBP`, NUL-free/no-`<script>` text) are inspected via `verifyMagicBytes()`. |
| **Non-User-Controlled Names** | Disk filename is strictly CSPRNG `att_<uuid>.<canonicalExt>`. User-supplied `../../evil/../../architecture diagram.png` is stripped via `path.basename()` + regex into `displayName` metadata only—never used for filesystem paths. |
| **Storage Separation** | Incoming streams land in `storage/quarantine/`, separate from verified files in `storage/objects/`, and both sit completely outside `src/` with no static file server (`express.static`) exposed. |
| **Access Checks (Moderation + Ownership)** | • **Upload:** Only the post's author or `MODERATOR`/`ADMIN` can upload (`403`), and `LOCKED`/`HIDDEN`/`REMOVED` threads reject uploads (`409`).<br>• **Download (`GET /api/questions/:qId/attachments/:attId`):** If the parent question or answer is `HIDDEN`/`REMOVED`, regular `MEMBER` requests return `403 ATTACHMENT_MODERATED`; only `MODERATOR`/`ADMIN` can audit hidden evidence. Downloads enforce `X-Content-Type-Options: nosniff`, `Content-Disposition: attachment`, and `Content-Security-Policy: default-src 'none'; sandbox`. |
| **Failure Handling** | Any stream abort, magic-byte rejection, or promotion failure invokes `safeUnlink(stagingPath)` and avoids committing attachment metadata, preventing orphaned disk artifacts or broken Q&A links. |

---

## 3. Documented Assumptions & Failure Case

### Assumptions
1. **Upstream Identity Headers:** `x-user-id` and `x-user-role` represent verified claims from an upstream JWT/session gateway.
2. **Synchronous Stream Ingestion vs. Presigned URLs:** For uploads `<= 2MB`, Node streams directly into local isolated `quarantine/`. At scale, production should offload large objects to S3/GCS via short-lived presigned `PUT` URLs with an asynchronous AV-scanner worker before promoting to the clean bucket.
3. **Single-Region POSIX Storage:** `fs.renameSync` is atomic when `quarantine/` and `objects/` reside on the same filesystem partition.

### Documented Failure Cases Tested
1. **Spoofed Payload (`415 MAGIC_BYTE_MISMATCH`):** Uploading Windows PE/script bytes (`MZ\x90\x00<script>alert(1)</script>`) claiming `Content-Type: image/png` is caught by `verifyMagicBytes()`, deletes the temp file, and leaves `0` files in `quarantine/` and `objects/`.
2. **Storage Promotion Failure (`500 STORAGE_PROMOTION_FAILED`):** Using `promoteHook` to simulate a disk write/`ENOSPC` error right before promoting from `quarantine/` to `objects/` triggers automatic rollback: `quarantine/` is unlinked (`0` files), `objects/` stays empty (`0` files), and `q_101.attachments` remains untouched (`0` records).

---

## 4. Verification Output (`npm run test:upload` / `npm test`)

```bash
cd community-qa-platform
npm run lint
npm test
```
- **Result:** ESLint `0` errors; **`15/15` tests passing** (`9` unit domain tests + `1` Q&A route integration test + `5` upload security & rollback tests in `392ms`).

![Safe File Upload Verification Screenshot](file:///c:/Users/jainp/OneDrive/Desktop/Daily-Tasks/community-qa-platform/file_upload_security_screenshot.png)
