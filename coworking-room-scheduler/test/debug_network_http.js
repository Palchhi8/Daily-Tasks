/**
 * Day-9: Networking & HTTP Debugging Suite
 * Context: Coworking Room Scheduler (Resource Booking & Overlap Prevention)
 *
 * Exercises and captures live diagnostics across the full browser-to-server request path:
 *  1. DNS resolution (`localhost`, MongoDB Atlas SRV/A lookup, and `ENOTFOUND` failure)
 *  2. TCP 3-way handshake & connection refused (`ECONNREFUSED`) diagnosis
 *  3. TLS 1.3 cryptographic handshake, cipher suite & X.509 certificate verification
 *  4. CORS Preflight Failure Reproduction (404 missing headers) vs Fixed Policy (204 + Allow-*)
 *  5. Live HTTPS Room Booking Lifecycle (201 Created, 409 Conflict overlap, 401/403 Auth)
 */
require('dotenv').config();
const dns = require('dns').promises;
const net = require('net');
const tls = require('tls');
const https = require('https');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const assert = require('assert');
const mongoose = require('mongoose');

const app = require('../src/app');
const connectDB = require('../src/config/db');
const { resetSeedData } = require('../src/controllers/bookingController');

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m'
};

function findOpenSsl() {
  const candidates = [
    'openssl',
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
    'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe'
  ];
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['version'], { stdio: 'ignore' });
      return bin;
    } catch {
      // try next candidate
    }
  }
  throw new Error('OpenSSL binary not found for TLS handshake test');
}

function generateEphemeralCert() {
  const openssl = findOpenSsl();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coworking-tls-'));
  const keyPath = path.join(tmpDir, 'server.key');
  const certPath = path.join(tmpDir, 'server.crt');

  execFileSync(
    openssl,
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      '/CN=localhost/O=CoworkingSchedulerDev',
      '-addext',
      'subjectAltName=DNS:localhost,IP:127.0.0.1'
    ],
    { stdio: 'pipe' }
  );

  return {
    tmpDir,
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath)
  };
}

function rawHttpsRequest({ port, ca, method, reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const start = process.hrtime.bigint();
    const req = https.request(
      {
        host: 'localhost',
        port,
        path: reqPath,
        method,
        ca,
        headers: {
          'Content-Type': 'application/json',
          ...headers
        }
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => {
          const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {
            json = raw;
          }
          resolve({
            status: res.statusCode,
            statusMessage: res.statusMessage,
            headers: res.headers,
            body: json,
            durationMs: durationMs.toFixed(2)
          });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function probeTcpSocket(host, port) {
  return new Promise((resolve) => {
    const start = process.hrtime.bigint();
    const socket = net.createConnection({ host, port });
    socket.on('connect', () => {
      const rttMs = (Number(process.hrtime.bigint() - start) / 1e6).toFixed(2);
      const info = {
        connected: true,
        localAddress: socket.localAddress,
        localPort: socket.localPort,
        remoteAddress: socket.remoteAddress,
        remotePort: socket.remotePort,
        tcpConnectMs: rttMs
      };
      socket.end();
      resolve(info);
    });
    socket.on('error', (err) => {
      resolve({ connected: false, code: err.code, message: err.message });
    });
  });
}

function inspectTlsHandshake(host, port, ca) {
  return new Promise((resolve, reject) => {
    const start = process.hrtime.bigint();
    const socket = tls.connect({ host, port, ca, servername: 'localhost' }, () => {
      const handshakeMs = (Number(process.hrtime.bigint() - start) / 1e6).toFixed(2);
      const cipher = socket.getCipher();
      const protocol = socket.getProtocol();
      const cert = socket.getPeerCertificate();
      const result = {
        authorized: socket.authorized,
        protocol,
        cipherName: cipher.name,
        cipherVersion: cipher.version,
        subjectCN: cert.subject?.CN,
        fingerprint256: cert.fingerprint256,
        handshakeMs
      };
      socket.end();
      resolve(result);
    });
    socket.on('error', reject);
  });
}

async function runNetworkDebuggingLab() {
  console.log(`\n${C.bold}${C.cyan}============================================================================${C.reset}`);
  console.log(`${C.bold}${C.cyan}  DAY-9: NETWORKING & HTTP DEBUGGING — COWORKING ROOM SCHEDULER             ${C.reset}`);
  console.log(`${C.bold}${C.cyan}============================================================================${C.reset}\n`);

  const tlsMaterial = generateEphemeralCert();
  let brokenServer;
  let secureServer;

  try {
    await connectDB();
    await resetSeedData();

    // Start ephemeral unconfigured server (WITHOUT CORS) to reproduce CORS failure
    const unconfiguredApp = express();
    unconfiguredApp.use(express.json());
    unconfiguredApp.post('/api/bookings', (req, res) => res.status(201).json({ ok: true }));
    unconfiguredApp.use((req, res) => {
      res.status(404).json({
        success: false,
        statusCode: 404,
        message: `Endpoint '${req.method} ${req.originalUrl}' does not exist on this server.`
      });
    });

    brokenServer = https.createServer({ key: tlsMaterial.key, cert: tlsMaterial.cert }, unconfiguredApp);
    await new Promise((r) => brokenServer.listen(0, '127.0.0.1', r));
    const brokenPort = brokenServer.address().port;

    // Start fixed Coworking Scheduler HTTPS server (WITH CORS middleware)
    secureServer = https.createServer({ key: tlsMaterial.key, cert: tlsMaterial.cert }, app);
    await new Promise((r) => secureServer.listen(0, '127.0.0.1', r));
    const securePort = secureServer.address().port;

    // -----------------------------------------------------------------------
    // 1. DNS RESOLUTION LAYER
    // -----------------------------------------------------------------------
    console.log(`${C.yellow}► LAYER 1: DNS Resolution Diagnostics${C.reset}`);
    const localDns = await dns.lookup('localhost');
    console.log(`  ✔ DNS lookup('localhost') -> ${localDns.address} (IPv${localDns.family})`);

    try {
      const srvRecords = await dns.resolveSrv('_mongodb._tcp.cluster0.kwbl0mw.mongodb.net');
      console.log(`  ✔ DNS SRV lookup('cluster0.kwbl0mw.mongodb.net') -> ${srvRecords.length} shard hosts (first: ${srvRecords[0].name}:${srvRecords[0].port})`);
    } catch (dnsErr) {
      console.log(`  ℹ SRV lookup fallback: ${dnsErr.code}`);
    }

    let enotfoundCaught = false;
    try {
      await dns.lookup('api.nonexistent-coworking.invalid');
    } catch (err) {
      enotfoundCaught = err.code === 'ENOTFOUND';
      console.log(`  ✔ DNS failure diagnosis ('api.nonexistent-coworking.invalid') -> ${err.code} (${err.message})`);
    }
    assert.strictEqual(enotfoundCaught, true);

    // -----------------------------------------------------------------------
    // 2. TCP SOCKET & TLS HANDSHAKE LAYER
    // -----------------------------------------------------------------------
    console.log(`\n${C.yellow}► LAYER 2: TCP 3-Way Handshake & TLS Inspection${C.reset}`);
    const tcpOk = await probeTcpSocket('127.0.0.1', securePort);
    console.log(`  ✔ TCP Connect (127.0.0.1:${securePort}) -> Connected in ${tcpOk.tcpConnectMs}ms from ephemeral port ${tcpOk.localPort}`);
    assert.strictEqual(tcpOk.connected, true);

    const tcpRefused = await probeTcpSocket('127.0.0.1', 3999);
    console.log(`  ✔ TCP Closed Port Diagnosis (127.0.0.1:3999) -> ${tcpRefused.code} (No process listening)`);
    assert.strictEqual(tcpRefused.connected, false);

    const tlsInfo = await inspectTlsHandshake('localhost', securePort, tlsMaterial.cert);
    console.log(`  ✔ TLS Handshake -> Protocol: ${tlsInfo.protocol}, Cipher: ${tlsInfo.cipherName}, Verified: ${tlsInfo.authorized} (${tlsInfo.handshakeMs}ms)`);
    console.log(`    Cert CN=${tlsInfo.subjectCN} | SHA256=${tlsInfo.fingerprint256.slice(0, 35)}...`);
    assert.strictEqual(tlsInfo.authorized, true);

    // -----------------------------------------------------------------------
    // 3. REPRODUCE CORS PREFLIGHT FAILURE & VERIFY FIX
    // -----------------------------------------------------------------------
    console.log(`\n${C.yellow}► LAYER 3: Reproduce Network/CORS Failure & Verify Diagnosis${C.reset}`);
    const browserOrigin = 'http://localhost:5173';

    const brokenPreflight = await rawHttpsRequest({
      port: brokenPort,
      ca: tlsMaterial.cert,
      method: 'OPTIONS',
      reqPath: '/api/bookings',
      headers: {
        Origin: browserOrigin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,content-type'
      }
    });
    console.log(`  ${C.red}✖ REPRODUCED FAILURE (Unconfigured Server):${C.reset}`);
    console.log(`    OPTIONS /api/bookings (Origin: ${browserOrigin}) -> HTTP ${brokenPreflight.status} ${brokenPreflight.statusMessage}`);
    console.log(`    Access-Control-Allow-Origin: ${brokenPreflight.headers['access-control-allow-origin'] || 'MISSING!'}`);
    console.log(`    Diagnosis: Browser preflight hit Express 404 catch-all without CORS headers -> Browser blocks POST /api/bookings!`);
    assert.strictEqual(brokenPreflight.status, 404);
    assert.strictEqual(brokenPreflight.headers['access-control-allow-origin'], undefined);

    const fixedPreflight = await rawHttpsRequest({
      port: securePort,
      ca: tlsMaterial.cert,
      method: 'OPTIONS',
      reqPath: '/api/bookings',
      headers: {
        Origin: browserOrigin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,content-type'
      }
    });
    console.log(`  ${C.green}✔ VERIFIED FIX (With corsMiddleware):${C.reset}`);
    console.log(`    OPTIONS /api/bookings -> HTTP ${fixedPreflight.status} ${fixedPreflight.statusMessage} (${fixedPreflight.durationMs}ms)`);
    console.log(`    Access-Control-Allow-Origin:  ${fixedPreflight.headers['access-control-allow-origin']}`);
    console.log(`    Access-Control-Allow-Methods: ${fixedPreflight.headers['access-control-allow-methods']}`);
    console.log(`    Access-Control-Allow-Headers: ${fixedPreflight.headers['access-control-allow-headers']}`);
    assert.strictEqual(fixedPreflight.status, 204);
    assert.strictEqual(fixedPreflight.headers['access-control-allow-origin'], browserOrigin);

    const deniedPreflight = await rawHttpsRequest({
      port: securePort,
      ca: tlsMaterial.cert,
      method: 'OPTIONS',
      reqPath: '/api/bookings',
      headers: {
        Origin: 'https://evil-phisher.example',
        'Access-Control-Request-Method': 'POST'
      }
    });
    console.log(`  ✔ Disallowed Origin Blocked: Origin 'https://evil-phisher.example' -> HTTP ${deniedPreflight.status} (${deniedPreflight.body.error})`);
    assert.strictEqual(deniedPreflight.status, 403);
    assert.strictEqual(deniedPreflight.headers['access-control-allow-origin'], undefined);

    // -----------------------------------------------------------------------
    // 4. HTTP STATUS & OVERLAP PREVENTION OVER HTTPS + CORS
    // -----------------------------------------------------------------------
    console.log(`\n${C.yellow}► LAYER 4: HTTP Status & Overlap Semantics Over Verified HTTPS Path${C.reset}`);

    // Login Alice
    const loginRes = await rawHttpsRequest({
      port: securePort,
      ca: tlsMaterial.cert,
      method: 'POST',
      reqPath: '/api/auth/login',
      headers: { Origin: browserOrigin },
      body: { email: 'alice.member@acme.com', password: 'MemberPassword123!' }
    });
    const token = loginRes.body.data.token;
    console.log(`  ✔ POST /api/auth/login -> HTTP ${loginRes.status} | ACAO=${loginRes.headers['access-control-allow-origin']}`);
    assert.strictEqual(loginRes.status, 200);

    // Unauthenticated check -> 401
    const unauthRes = await rawHttpsRequest({
      port: securePort,
      ca: tlsMaterial.cert,
      method: 'GET',
      reqPath: '/api/bookings',
      headers: { Origin: browserOrigin }
    });
    console.log(`  ✔ GET /api/bookings (No Token) -> HTTP ${unauthRes.status} Unauthorized | X-Request-Id=${unauthRes.headers['x-request-id']}`);
    assert.strictEqual(unauthRes.status, 401);

    // Valid Booking -> 201 Created
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const s1 = new Date(tomorrow);
    s1.setHours(9, 0, 0, 0);
    const e1 = new Date(tomorrow);
    e1.setHours(11, 0, 0, 0);

    const bookRes = await rawHttpsRequest({
      port: securePort,
      ca: tlsMaterial.cert,
      method: 'POST',
      reqPath: '/api/bookings',
      headers: { Origin: browserOrigin, Authorization: `Bearer ${token}` },
      body: {
        roomId: 'room_conference_a',
        startTime: s1.toISOString(),
        endTime: e1.toISOString(),
        purpose: 'Architecture Review over HTTPS'
      }
    });
    console.log(`  ✔ POST /api/bookings (09:00-11:00) -> HTTP ${bookRes.status} Created | BookingId=${bookRes.body.data.bookingId}`);
    assert.strictEqual(bookRes.status, 201);

    // Overlapping Booking -> 409 Conflict
    const s2 = new Date(tomorrow);
    s2.setHours(10, 0, 0, 0);
    const e2 = new Date(tomorrow);
    e2.setHours(12, 0, 0, 0);

    const overlapRes = await rawHttpsRequest({
      port: securePort,
      ca: tlsMaterial.cert,
      method: 'POST',
      reqPath: '/api/bookings',
      headers: { Origin: browserOrigin, Authorization: `Bearer ${token}` },
      body: {
        roomId: 'room_conference_a',
        startTime: s2.toISOString(),
        endTime: e2.toISOString(),
        purpose: 'Overlapping Sprint Planning'
      }
    });
    console.log(`  ✔ POST /api/bookings (10:00-12:00 Overlap) -> HTTP ${overlapRes.status} Conflict | ACAO=${overlapRes.headers['access-control-allow-origin']}`);
    assert.strictEqual(overlapRes.status, 409);

    console.log(`\n${C.bold}${C.green}★ ALL NETWORKING, TLS, CORS & HTTP DIAGNOSTICS VERIFIED SUCCESSFULLY!${C.reset}\n`);
  } finally {
    if (brokenServer) brokenServer.close();
    if (secureServer) secureServer.close();
    if (mongoose.connection.readyState !== 0) {
      await mongoose.connection.close();
    }
    fs.rmSync(tlsMaterial.tmpDir, { recursive: true, force: true });
  }
}

runNetworkDebuggingLab().catch((err) => {
  console.error(`${C.red}Network diagnostic suite failed:${C.reset}`, err);
  process.exit(1);
});
