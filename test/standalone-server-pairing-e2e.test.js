/**
 * End-to-End Live Workstation Pairing & Server Synchronization Test
 * 
 * Tests:
 * 1. Zero hardcoded passwords: server authenticates dynamic credentials via bcrypt
 * 2. Unauthenticated sync request rejected (401)
 * 3. Workstation pairing via POST /api/auth/token generates valid JWT Bearer token
 * 4. Full sync (/export/data.json) downloads central database into standalone SQLite
 * 5. Standalone imports users, patients, and tests with full fidelity
 * 6. Offline mutations queued and replayed to central server using Bearer token
 * 7. Verification that wrong credentials fail cleanly without crash
 */

const assert = require('assert');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const express = require('../lis-fullstack/node_modules/express');
const bcrypt = require('../lis-fullstack/node_modules/bcryptjs');

const { generateToken, verifyToken, extractBearerToken } = require('../lis-fullstack/lib/tokenHelper');
const { validateSyncToken, validateSyncUser } = require('../lis-fullstack/lib/syncAuth');
const { DataStore } = require('../lis-app-standalone/lib/dataStore');
const { OperationQueue } = require('../lis-app-standalone/lib/operationQueue');
const { SyncEngine } = require('../lis-app-standalone/lib/syncEngine');

(async () => {
  console.log('=== Running Live Workstation Pairing & Server Sync E2E Test ===');

  const tmpServerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lis-central-server-'));
  const tmpClientDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lis-client-workstation-'));

  let server = null;
  const centralUsers = [
    {
      id: 'usr-admin-1',
      name: 'Central Admin',
      email: 'admin@lab.com',
      role: 'Admin',
      status: 'Active',
      permissions: { dashboard: true, patients: true, tests: true, users: true },
      password: bcrypt.hashSync('password123', 10)
    },
    {
      id: 'usr-medtech-1',
      name: 'MedTech Maria',
      email: 'maria@lab.com',
      role: 'Medical Technologist',
      status: 'Active',
      permissions: { dashboard: true, patients: true, tests: true },
      password: bcrypt.hashSync('secureMedtech2026!', 10)
    }
  ];

  const centralPatients = [
    { id: 'pat-100', patientId: 'GCL-2026-0100', firstName: 'Juan', lastName: 'Dela Cruz', gender: 'Male', age: 30 }
  ];

  const centralTests = [
    { id: 'tst-100', testId: 'T-2026-0100', patient: 'pat-100', testType: 'Dengue Duo', status: 'Completed', results: { ns1: 'Positive', igm: 'Negative', igg: 'Positive' } }
  ];

  try {
    // 1. Start Mock Central Server on Ephemeral Port
    const app = express();
    app.use(express.json({ limit: '50mb' }));
    app.use(express.urlencoded({ extended: true, limit: '50mb' }));

    // Auth Middleware mimicking lis-fullstack/middleware/auth.js
    const authMiddleware = (req, res, next) => {
      const token = extractBearerToken(req);
      if (token) {
        const payload = verifyToken(token);
        if (payload) {
          req.user = payload;
          return next();
        }
      }
      const syncEmail = req.headers['x-lis-sync-email'];
      const syncHash = req.headers['x-lis-sync-hash'];
      if (syncEmail && syncHash) {
        const u = centralUsers.find(x => x.email.toLowerCase() === syncEmail.toLowerCase());
        if (u && validateSyncUser(syncHash, syncEmail, u)) {
          req.user = u;
          return next();
        }
      }
      return res.status(401).json({ success: false, error: 'Authentication required' });
    };

    // /api/auth/token endpoint
    app.post('/api/auth/token', (req, res) => {
      const { email, password } = req.body || {};
      if (!email || !password) return res.status(400).json({ success: false, error: 'Email and password required' });
      const u = centralUsers.find(x => x.email.toLowerCase() === String(email).trim().toLowerCase());
      if (!u || !bcrypt.compareSync(password, u.password)) {
        return res.status(401).json({ success: false, error: 'Invalid email or password' });
      }
      if (u.status !== 'Active') return res.status(403).json({ success: false, error: 'Account inactive' });
      const token = generateToken(u);
      return res.json({ success: true, token, tokenType: 'Bearer', user: { id: u.id, name: u.name, email: u.email, role: u.role } });
    });

    // /export/data.json and /data.json endpoints
    const exportHandler = (req, res) => {
      res.json({
        users: centralUsers,
        patients: centralPatients,
        tests: centralTests,
        templates: [],
        counters: { patient: 100, test: 100 },
        settings: { clinicName: 'Gezyne Clinical Laboratory' }
      });
    };
    app.get('/export/data.json', authMiddleware, exportHandler);
    app.get('/data.json', authMiddleware, exportHandler);

    // Mutation endpoint POST /patients
    const replayedPatients = [];
    app.post('/patients', authMiddleware, (req, res) => {
      const p = req.body;
      replayedPatients.push(p);
      res.json({ success: true, patient: p });
    });

    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const SERVER_URL = `http://127.0.0.1:${port}`;
    console.log(`1. Central server listening on ${SERVER_URL}`);

    // 2. Set up standalone client in fresh directory
    console.log('2. Setting up fresh client standalone workstation...');
    const clientDs = await new DataStore(path.join(tmpClientDir, 'data')).ready();
    const clientQueue = new OperationQueue(path.join(tmpClientDir, 'queue'));
    clientQueue.dataStore = clientDs;

    const syncEngine = new SyncEngine(clientQueue, { SERVER_URL }, clientDs);

    // Initial check: local SQLite database is completely empty
    assert.strictEqual(clientDs.getCollection('users').length, 0, 'Fresh standalone should have 0 users');
    assert.strictEqual(clientDs.getCollection('patients').length, 0, 'Fresh standalone should have 0 patients');
    assert.strictEqual(clientDs.getCollection('tests').length, 0, 'Fresh standalone should have 0 tests');
    console.log('   ✓ Fresh client workstation SQLite database verified empty.');

    // 3. Verify unauthenticated full sync fails with HTTP 401
    console.log('3. Testing unauthenticated fullSync (must fail cleanly with 401)...');
    const unauthResult = await syncEngine.fullSync();
    assert.strictEqual(unauthResult.success, false, 'Unauthenticated sync must not succeed');
    assert(String(unauthResult.reason).includes('401'), `Expected 401 error, got: ${unauthResult.reason}`);
    console.log('   ✓ Unauthenticated sync correctly rejected with HTTP 401.');

    // 4. Test wrong credentials pairing rejection
    console.log('4. Testing pairing with incorrect password (must fail)...');
    syncEngine.setCredentials('admin@lab.com', 'wrongPassword123');
    const badAuth = await syncEngine._ensureServerAuth(true);
    assert.strictEqual(badAuth, false, 'Bad credentials must not acquire Bearer token');
    console.log('   ✓ Invalid credentials correctly rejected.');

    // 5. Workstation Pairing with Real Credentials (e.g. admin@lab.com / password123)
    console.log('5. Testing Workstation Pairing with admin@lab.com / password123...');
    syncEngine.setCredentials('admin@lab.com', 'password123');
    const pairSuccess = await syncEngine._ensureServerAuth(true);
    assert.strictEqual(pairSuccess, true, 'Valid credentials must acquire signed Bearer token');
    assert(syncEngine._bearerToken, 'Bearer token must be stored on syncEngine');
    
    // Check that .sync_token file was written to disk
    const tokenFile = syncEngine._getTokenFilePath();
    assert(fs.existsSync(tokenFile), '.sync_token file should exist on disk');
    assert.strictEqual(fs.readFileSync(tokenFile, 'utf8').trim(), syncEngine._bearerToken, 'Disk token must match memory token');
    console.log('   ✓ Workstation successfully paired! Bearer token acquired & persisted to disk.');

    // 6. Full Database Synchronization
    console.log('6. Running fullSync to download central database into standalone SQLite...');
    const syncRes = await syncEngine.fullSync();
    assert.strictEqual(syncRes.success, true, 'fullSync must succeed with valid Bearer token');
    assert(syncRes.imported > 0, 'fullSync must import records');

    // Verify local SQLite now contains the central server records
    const localUsers = clientDs.getCollection('users');
    const localPatients = clientDs.getCollection('patients');
    const localTests = clientDs.getCollection('tests');

    assert.strictEqual(localUsers.length, 2, 'Local database must contain 2 synced users');
    assert.strictEqual(localPatients.length, 1, 'Local database must contain synced patient');
    assert.strictEqual(localTests.length, 1, 'Local database must contain synced test');

    const syncedAdmin = localUsers.find(u => u.email === 'admin@lab.com');
    assert(syncedAdmin, 'Admin user must exist in local database');
    assert(syncedAdmin.password, 'Admin password hash must be synced for offline login');
    assert(bcrypt.compareSync('password123', syncedAdmin.password), 'Admin password in local SQLite must verify against password123');

    const syncedMedtech = localUsers.find(u => u.email === 'maria@lab.com');
    assert(syncedMedtech, 'Medtech user must exist in local database');
    assert(bcrypt.compareSync('secureMedtech2026!', syncedMedtech.password), 'Medtech password in local SQLite must verify against secureMedtech2026!');

    const syncedDengueTest = localTests[0];
    assert.strictEqual(syncedDengueTest.testType, 'Dengue Duo');
    assert.strictEqual(syncedDengueTest.results.ns1, 'Positive');
    console.log('   ✓ Full database synchronized into standalone SQLite with complete data integrity!');

    // 7. Queue Offline Mutation and Replay to Server
    console.log('7. Creating offline patient and replaying mutation queue to central server...');
    const newOfflinePatient = {
      id: 'pat-local-001',
      patientId: 'GCL-2026-0555',
      firstName: 'Gloria',
      lastName: 'Romero',
      gender: 'Female',
      age: 28
    };
    clientDs.setCollection('patients', [...localPatients, newOfflinePatient]);
    clientQueue.add({
      method: 'POST',
      url: `${SERVER_URL}/patients`,
      body: newOfflinePatient
    });
    assert.strictEqual(clientQueue.countPending(), 1, 'Queue should have 1 pending operation');

    const replayedCount = await syncEngine.processQueue();
    assert.strictEqual(replayedCount, 1, 'processQueue should have successfully pushed 1 operation');
    assert.strictEqual(clientQueue.countPending(), 0, 'Queue should now be empty');
    assert.strictEqual(replayedPatients.length, 1, 'Central server should have received the mutation');
    assert.strictEqual(replayedPatients[0].firstName, 'Gloria');
    console.log('   ✓ Offline mutation successfully replayed and accepted by central server.');

    // 8. Test Restart Persistence (New SyncEngine instance restoring Bearer token from disk)
    console.log('8. Testing client restart: restoring Bearer token from .sync_token file on disk...');
    const restartedEngine = new SyncEngine(clientQueue, { SERVER_URL }, clientDs);
    assert.strictEqual(restartedEngine._bearerToken, syncEngine._bearerToken, 'Restarted SyncEngine must restore Bearer token');
    const restartedSync = await restartedEngine.fullSync();
    assert.strictEqual(restartedSync.success, true, 'Restarted SyncEngine must sync using restored Bearer token');
    console.log('   ✓ Standalone client persistent pairing across restarts verified.');

    console.log('\n===============================================================');
    console.log('🎉 ALL WORKSTATION PAIRING & LIVE SERVER SYNC TESTS PASSED 100%!');
    console.log('===============================================================');

  } finally {
    if (server) {
      await new Promise(resolve => server.close(resolve));
    }
    try { fs.rmSync(tmpServerDir, { recursive: true, force: true }); } catch (_) {}
    try { fs.rmSync(tmpClientDir, { recursive: true, force: true }); } catch (_) {}
  }
})();
