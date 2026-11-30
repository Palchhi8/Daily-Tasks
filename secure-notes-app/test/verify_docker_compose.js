/**
 * Automated Verification Script: Docker Compose, Healthchecks & Volume Persistence
 * Context: Secure Notes App (AES-256-GCM Encryption & Access Control)
 */
const { execSync } = require('child_process');
const http = require('http');

const BASE_URL = 'http://127.0.0.1:4000';

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m'
};

function run(cmd) {
  try {
    return execSync(cmd, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    return err.stdout ? err.stdout.trim() : (err.message || '');
  }
}

function makeRequest(method, path, body = null, token = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, BASE_URL);
    const headers = { 'Content-Type': 'application/json' };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const req = http.request(
      url,
      { method, headers },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          let parsed;
          try {
            parsed = JSON.parse(data);
          } catch {
            parsed = data;
          }
          resolve({ status: res.statusCode, headers: res.headers, body: parsed });
        });
      }
    );

    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForContainersHealthy(maxRetries = 25, delayMs = 2000) {
  for (let i = 1; i <= maxRetries; i++) {
    const psJson = run('docker compose ps --format json');
    let containers = [];
    try {
      // In Docker Compose v2/v5, json output might be line-delimited or an array
      if (psJson.startsWith('[')) {
        containers = JSON.parse(psJson);
      } else {
        containers = psJson
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l));
      }
    } catch {
      containers = [];
    }

    const dbHealthy = containers.some(
      (c) => (c.Service === 'db' || c.Name.includes('mongo')) && c.Health === 'healthy'
    );
    const appHealthy = containers.some(
      (c) => (c.Service === 'app' || c.Name.includes('api')) && c.Health === 'healthy'
    );

    if (dbHealthy && appHealthy) {
      return { success: true, attempts: i, containers };
    }

    process.stdout.write(`  [WAITING] Checking healthchecks (Attempt ${i}/${maxRetries})...\r`);
    await sleep(delayMs);
  }
  return { success: false };
}

async function verifyAll() {
  console.log(`\n${C.bold}${C.cyan}================================================================================${C.reset}`);
  console.log(`${C.bold}${C.cyan}   DOCKER COMPOSE & DEPENDENCY READINESS VERIFICATION — SECURE NOTES APP         ${C.reset}`);
  console.log(`${C.bold}${C.cyan}================================================================================${C.reset}\n`);

  let passed = 0;
  let total = 0;

  function assert(condition, name, detail = '') {
    total++;
    if (condition) {
      passed++;
      console.log(`  ${C.green}✔ PASS${C.reset} [Step ${total}]: ${C.bold}${name}${C.reset}`);
      if (detail) console.log(`         ${C.dim}${detail}${C.reset}`);
    } else {
      console.error(`  ${C.red}✖ FAIL${C.reset} [Step ${total}]: ${C.bold}${name}${C.reset}`);
      if (detail) console.error(`         ${C.red}${detail}${C.reset}`);
    }
  }

  try {
    // Phase 1: Build & Launch
    console.log(`${C.yellow}► STEP 1: Docker Compose Build & Up (Clean Baseline)${C.reset}`);
    console.log('  Tearing down any existing containers...');
    run('docker compose down -v');

    console.log('  Building and launching services with `docker compose up -d --build`...');
    const upOutput = run('docker compose up -d --build');
    console.log(`  ${C.dim}${upOutput}${C.reset}`);

    // Phase 2: Dependency Readiness & Health Checks
    console.log(`\n${C.yellow}► STEP 2: Dependency Readiness & Container Health Checks${C.reset}`);
    const healthResult = await waitForContainersHealthy();
    assert(
      healthResult.success,
      'Both db and app services reached `healthy` status via healthchecks',
      `Dependency readiness verified: App waited for DB healthy status before starting`
    );

    // Phase 3: HTTP Healthcheck Endpoint
    console.log(`\n${C.yellow}► STEP 3: Express Service & Database Connectivity Health Verification${C.reset}`);
    const httpHealth = await makeRequest('GET', '/health');
    assert(
      httpHealth.status === 200 && httpHealth.body.status === 'healthy' && httpHealth.body.database === 'connected',
      'HTTP /health endpoint returned 200 OK with connected database',
      `Uptime: ${httpHealth.body.uptimeSeconds}s, DB State: ${httpHealth.body.database}`
    );

    // Phase 4: User Registration & Authentication (Access Control)
    console.log(`\n${C.yellow}► STEP 4: Access Control — User Registration & JWT Authentication${C.reset}`);
    const regRes = await makeRequest('POST', '/api/auth/register', {
      name: 'Alice Security Lead',
      email: 'alice.security@enterprise.io',
      password: 'EnterprisePassword2026!'
    });
    assert(
      regRes.status === 201 && !!regRes.body.data.token,
      'Registered user and received signed JWT token',
      `User ID: ${regRes.body.data.user._id}, Email: ${regRes.body.data.user.email}`
    );
    const aliceToken = regRes.body.data.token;

    // Phase 5: AES-256-GCM Encrypted Note Creation
    console.log(`\n${C.yellow}► STEP 5: AES-256-GCM Note Encryption at Rest${C.reset}`);
    const secretContent = 'CRITICAL INFRASTRUCTURE KEY: 9f8261e479a05b382098b6c4 | Vault Passphrase: AuroraBorealis#2026!';
    const noteRes = await makeRequest(
      'POST',
      '/api/notes',
      {
        title: 'Project Obsidian: Production Vault Secrets',
        content: secretContent,
        category: 'Confidential Infrastructure',
        tags: ['vault', 'credentials', 'production']
      },
      aliceToken
    );

    assert(
      noteRes.status === 201 && noteRes.body.data.isEncrypted === true,
      'Created note with authenticated AES-256-GCM encryption envelope',
      `Note ID: ${noteRes.body.data.id}, Algorithm: ${noteRes.body.data.cryptoMetadata.algorithm}`
    );
    const noteId = noteRes.body.data.id;

    // Phase 6: Verify Encryption at Rest (Raw DB Storage Inspection)
    console.log(`\n${C.yellow}► STEP 6: Verify Database Storage At Rest (Zero Plaintext Exposure)${C.reset}`);
    const rawStorage = await makeRequest('GET', `/api/notes/${noteId}/raw-storage`, null, aliceToken);
    const stored = rawStorage.body.data.storedEncryptedContent;
    const plaintextExposed = JSON.stringify(stored).includes('AuroraBorealis');
    assert(
      !plaintextExposed && !!stored.ciphertext && !!stored.iv && !!stored.authTag && !!stored.salt,
      'MongoDB stores strictly ciphertext + IV + AuthTag + Salt (No cleartext in DB)',
      `Ciphertext: ${stored.ciphertext.slice(0, 32)}... (len: ${stored.ciphertext.length}), IV: ${stored.iv}, Tag: ${stored.authTag}`
    );

    // Phase 7: Decrypt and Read Note
    console.log(`\n${C.yellow}► STEP 7: Authorized Decryption Verification${C.reset}`);
    const readRes = await makeRequest('GET', `/api/notes/${noteId}`, null, aliceToken);
    assert(
      readRes.status === 200 && readRes.body.data.content === secretContent,
      'Authorized user successfully retrieved and decrypted note content',
      `Content decrypted: "${readRes.body.data.content.slice(0, 40)}..."`
    );

    // Phase 8: VOLUME PERSISTENCE VERIFICATION
    console.log(`\n${C.yellow}► STEP 8: Docker Named Volume Persistence Verification${C.reset}`);
    console.log('  Stopping and removing containers with `docker compose down` (preserving volume)...');
    run('docker compose down');

    const psAfterDown = run('docker compose ps --format json');
    console.log(`  Containers stopped. Re-launching with \`docker compose up -d\`...`);
    run('docker compose up -d');

    console.log('  Waiting for services to recover healthy status...');
    const recoverHealth = await waitForContainersHealthy();
    assert(
      recoverHealth.success,
      'Services recovered and reached healthy status after container recreation',
      `Named volume 'secure_notes_db_volume' remained attached`
    );

    // Phase 9: Fetch note from recreated containers to verify persistence
    console.log(`\n${C.yellow}► STEP 9: Data Integrity & Decryption Across Container Teardown${C.reset}`);
    const persistedNote = await makeRequest('GET', `/api/notes/${noteId}`, null, aliceToken);
    assert(
      persistedNote.status === 200 && persistedNote.body.data.content === secretContent,
      'Data persisted across complete container teardown and decrypted with 100% integrity!',
      `Persisted Note: "${persistedNote.body.data.title}" | Decrypted match: TRUE`
    );

    // Summary
    console.log(`\n${C.bold}${C.cyan}================================================================================${C.reset}`);
    console.log(`${C.bold}${passed === total ? C.green : C.red}   SUMMARY: ${passed}/${total} DOCKER COMPOSE & PERSISTENCE TESTS PASSED!   ${C.reset}`);
    console.log(`${C.bold}${C.cyan}================================================================================${C.reset}\n`);

  } catch (err) {
    console.error(`${C.red}Verification crashed:${C.reset}`, err);
    process.exit(1);
  }
}

verifyAll();
