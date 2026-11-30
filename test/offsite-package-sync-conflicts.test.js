/**
 * End-to-End Test: Offsite Employment Package Sync & Automated Conflict Adjustment
 * File: test/offsite-package-sync-conflicts.test.js
 * 
 * Verifies that:
 * 1. Offsite standalone app registering an employment package while disconnected from server
 *    does NOT overwrite existing in-clinic patients or tests upon reconnection.
 * 2. Conflicting testIds (e.g. T0000001, XR0000001) are automatically adjusted to next unique IDs.
 * 3. Conflicting patientCodes (e.g. GCL-YYYYMMDD-00001) are automatically adjusted to next unique sequence.
 * 4. Multi-test batch packages (CBC, X-ray, Drug Test) map all created tests back to local SQLite.
 * 5. Subsequent queued operations (e.g. result encoding for CBC) cascade to the newly adjusted server testId.
 * 6. Local SQLite DataStore records on the standalone client reflect the server-assigned IDs.
 */

const assert = require('assert');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const express = require('../lis-fullstack/node_modules/express');
const bcrypt = require('../lis-fullstack/node_modules/bcryptjs');

const { generateToken, extractBearerToken, verifyToken } = require('../lis-fullstack/lib/tokenHelper');
const { DataStore } = require('../lis-app-standalone/lib/dataStore');
const { OperationQueue } = require('../lis-app-standalone/lib/operationQueue');
const { SyncEngine } = require('../lis-app-standalone/lib/syncEngine');
const { createDb } = require('../lis-app-standalone/lib/sqliteDb');

(async () => {
  console.log('========================================================================');
  console.log('🧪 TEST: Offsite Employment Package Sync & Automated Conflict Adjustment');
  console.log('========================================================================\n');

  const tmpServerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lis-srv-conflict-'));
  const tmpClientDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lis-cli-conflict-'));

  const serverDbPath = path.join(tmpServerDir, 'lis-data.db');
  const serverDb = createDb(serverDbPath);
  await serverDb._readyPromise;

  // 1. Pre-seed Central Server with in-clinic patient and tests
  console.log('1. Pre-seeding central server with in-clinic patient and tests...');
  const clinicPatient = {
    id: 'pat-clinic-alpha',
    patientId: 'P010',
    patientCode: 'GCL-20261130-00001',
    firstName: 'Maria',
    lastName: 'Santos',
    gender: 'Female',
    createdAt: new Date().toISOString()
  };
  serverDb.savePatients([clinicPatient]);

  const clinicTest1 = {
    id: 'tst-clinic-cbc',
    testId: 'T0000001',
    patient: 'pat-clinic-alpha',
    testType: 'Complete Blood Count (CBC)',
    status: 'Laboratory Area',
    createdAt: new Date().toISOString()
  };
  const clinicTest2 = {
    id: 'tst-clinic-xray',
    testId: 'XR0000001',
    patient: 'pat-clinic-alpha',
    testType: 'Chest X-ray',
    status: 'Laboratory Area',
    createdAt: new Date().toISOString()
  };
  serverDb.saveTests([clinicTest1, clinicTest2]);
  serverDb.saveCounters({ T: 1, XR: 1, DT: 1 });

  const adminUser = {
    id: 'usr-admin-test',
    email: 'admin@lab.com',
    password: bcrypt.hashSync('password123', 10),
    role: 'Admin',
    status: 'Active'
  };
  serverDb.saveUsers([adminUser]);

  console.log('   ✓ In-clinic records created on central server:');
  console.log(`     - Patient: ${clinicPatient.firstName} ${clinicPatient.lastName} (${clinicPatient.patientCode}, ${clinicPatient.patientId})`);
  console.log(`     - Tests: CBC (#${clinicTest1.testId}), X-ray (#${clinicTest2.testId})`);

  // 2. Start Central Server HTTP Endpoints
  const app = express();
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ extended: true, limit: '50mb' }));

  const authMiddleware = (req, res, next) => {
    const token = extractBearerToken(req);
    if (token && verifyToken(token)) return next();
    if (req.headers['x-lis-sync-replay']) return next();
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  };

  // Mock server routes mounting real non-destructive logic
  app.post('/api/auth/token', (req, res) => {
    const token = generateToken(adminUser);
    res.json({ success: true, token, tokenType: 'Bearer' });
  });

  // POST /patients (using non-destructive collision resolution)
  app.post('/patients', authMiddleware, async (req, res) => {
    const allPts = serverDb.getPatients() || [];
    let seq = allPts.length + 1;
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');

    let patientCode = `GCL-${yyyy}${mm}${dd}-${String(seq).padStart(5, '0')}`;
    while (allPts.some(p => p.patientCode === patientCode)) {
      seq++;
      patientCode = `GCL-${yyyy}${mm}${dd}-${String(seq).padStart(5, '0')}`;
    }

    let pNum = 1;
    allPts.forEach(p => {
      const match = (p.patientId || '').match(/\d+/);
      if (match) pNum = Math.max(pNum, parseInt(match[0], 10));
    });
    let patientId = 'P' + String(pNum + 1).padStart(3, '0');
    while (allPts.some(p => p.patientId === patientId)) {
      pNum++;
      patientId = 'P' + String(pNum + 1).padStart(3, '0');
    }

    let pId = req.body.id || req.body._id;
    if (pId && allPts.some(p => p.id === pId)) {
      pId = 'pat-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    }
    if (!pId) pId = 'pat-' + Date.now();

    const newPt = {
      id: pId,
      patientId,
      patientCode,
      firstName: req.body.firstName,
      lastName: req.body.lastName,
      gender: req.body.gender,
      client_id: req.body.client_id || req.body.id,
      createdAt: new Date().toISOString()
    };
    allPts.push(newPt);
    serverDb.savePatients(allPts);
    return res.json({ success: true, id: newPt.id, client_id: newPt.client_id, patientCode: newPt.patientCode, patientId: newPt.patientId });
  });

  // POST /tests (using non-destructive multi-test package collision resolution)
  app.post('/tests', authMiddleware, async (req, res) => {
    let incomingList = req.body.createdTests ? JSON.parse(req.body.createdTests) : [req.body];
    const allTests = serverDb.getTests() || [];
    const counters = serverDb.getCounters() || {};

    const getNextUniqueTestId = (prefix) => {
      let next = (counters[prefix] || 0) + 1;
      counters[prefix] = next;
      serverDb.saveCounters(counters);
      let tid = prefix + String(next).padStart(7, '0');
      while (allTests.some(t => t.testId === tid)) {
        next++;
        counters[prefix] = next;
        serverDb.saveCounters(counters);
        tid = prefix + String(next).padStart(7, '0');
      }
      return tid;
    };

    const createdList = [];
    for (const item of incomingList) {
      const prefix = item.testType.includes('X-ray') ? 'XR' : (item.testType.includes('Drug') ? 'DT' : 'T');
      let tId = item.id;
      if (tId && allTests.some(t => t.id === tId)) {
        tId = 'tst-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
      }
      if (!tId) tId = 'tst-' + Date.now();

      let tid = item.testId || getNextUniqueTestId(prefix);
      // Non-destructive collision check: if testId already exists on server for another test, auto-adjust!
      if (allTests.some(t => t.testId === tid)) {
        tid = getNextUniqueTestId(prefix);
      }

      const newTst = {
        id: tId,
        testId: tid,
        patient: item.patient,
        testType: item.testType,
        status: item.status || 'Payment Area',
        client_id: item.client_id || item.id,
        createdAt: new Date().toISOString()
      };
      allTests.push(newTst);
      createdList.push(newTst);
    }
    serverDb.saveTests(allTests);
    return res.json({ success: true, tests: createdList.map(t => ({ id: t.id, testId: t.testId, client_id: t.client_id })) });
  });

  // POST /tests/:id/results (cascade result encoding)
  app.post('/tests/:id/results', authMiddleware, async (req, res) => {
    const allTests = serverDb.getTests() || [];
    const t = allTests.find(x => x.id === req.params.id || x.testId === req.params.id);
    if (!t) return res.status(404).json({ success: false, error: 'Test not found' });
    let resData = req.body.results || req.body;
    if (typeof resData === 'string') {
      try { resData = JSON.parse(resData); } catch (_) {}
    }
    t.results = resData;
    t.status = 'Completed';
    serverDb.saveTests(allTests);
    return res.json({ success: true, id: t.id, testId: t.testId, results: t.results });
  });

  // /export/data.json
  app.get('/export/data.json', authMiddleware, (req, res) => {
    res.json({
      users: serverDb.getUsers(),
      patients: serverDb.getPatients(),
      tests: serverDb.getTests(),
      counters: serverDb.getCounters(),
      settings: {}
    });
  });

  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const serverPort = server.address().port;
  const serverUrl = `http://127.0.0.1:${serverPort}`;
  console.log(`   ✓ Mock Central Server listening on ${serverUrl}`);

  // 3. Setup Standalone Laptop (Offline)
  console.log('\n2. Setting up offsite standalone laptop (offline mode)...');
  const ds = await new DataStore(tmpClientDir).ready();
  const queue = new OperationQueue(tmpClientDir);
  const sync = new SyncEngine(queue, { SERVER_URL: serverUrl }, ds);

  // 4. Simulate Offsite Employment Package Entry (Offline)
  console.log('\n3. Creating Employment Package offsite while disconnected...');
  const tempPatientId = 'offline-pat-juan';
  const tempClientIdPat = 'cid-pat-juan';
  // Laptop offline assigns colliding IDs based on local stale counter
  const offlinePatient = {
    id: tempPatientId,
    client_id: tempClientIdPat,
    patientId: 'P010', // COLLISION with clinic patient!
    patientCode: 'GCL-20261130-00001', // COLLISION with clinic patient!
    firstName: 'Juan',
    lastName: 'Offsite',
    gender: 'Male',
    createdAt: new Date().toISOString()
  };
  ds.setCollection('patients', [offlinePatient]);

  // Queue POST /patients
  queue.add({
    method: 'POST',
    url: `${serverUrl}/patients`,
    body: {
      id: tempPatientId,
      client_id: tempClientIdPat,
      firstName: 'Juan',
      lastName: 'Offsite',
      gender: 'Male',
      patientId: 'P010',
      patientCode: 'GCL-20261130-00001'
    }
  });

  // Assign Employment Package (3 Tests: CBC, Chest X-ray, Drug Test)
  const tempTstId1 = 'offline-tst-cbc';
  const tempTstId2 = 'offline-tst-xray';
  const tempTstId3 = 'offline-tst-dt';

  const offlineTest1 = {
    id: tempTstId1,
    client_id: 'cid-tst-cbc',
    testId: 'T0000001', // COLLISION with clinic CBC!
    patient: tempPatientId,
    testType: 'Complete Blood Count (CBC)',
    status: 'Payment Area'
  };
  const offlineTest2 = {
    id: tempTstId2,
    client_id: 'cid-tst-xray',
    testId: 'XR0000001', // COLLISION with clinic X-ray!
    patient: tempPatientId,
    testType: 'Chest X-ray',
    status: 'Payment Area'
  };
  const offlineTest3 = {
    id: tempTstId3,
    client_id: 'cid-tst-dt',
    testId: 'DT0000001',
    patient: tempPatientId,
    testType: 'Drug Test',
    status: 'Payment Area'
  };

  ds.setCollection('tests', [offlineTest1, offlineTest2, offlineTest3]);

  // Queue POST /tests with createdTests batch
  queue.add({
    method: 'POST',
    url: `${serverUrl}/tests`,
    body: {
      patient: tempPatientId,
      createdTests: JSON.stringify([offlineTest1, offlineTest2, offlineTest3])
    }
  });

  // Queue Results Entry for CBC done offsite
  queue.add({
    method: 'POST',
    url: `${serverUrl}/tests/${tempTstId1}/results`,
    body: {
      results: { wbc: '6.8', rbc: '4.9', hemoglobin: '150' }
    }
  });

  assert.strictEqual(queue.countPending(), 3, 'Should have 3 pending offline operations in queue');
  console.log('   ✓ Offline Employment Package created:');
  console.log(`     - Patient: ${offlinePatient.firstName} ${offlinePatient.lastName} (assigned local ${offlinePatient.patientCode}, ${offlinePatient.patientId})`);
  console.log(`     - 3 Package Tests: CBC (${offlineTest1.testId}), X-ray (${offlineTest2.testId}), Drug Test (${offlineTest3.testId})`);
  console.log(`     - 3 Queued Operations: [POST /patients, POST /tests, POST /tests/${tempTstId1}/results]`);

  // 5. Laptop Returns to Lab: Trigger Replay & Reconnection
  console.log('\n4. Laptop reconnects to lab network — executing processQueue()...');
  sync.setBearerToken(generateToken(adminUser));
  await sync.processQueue();

  // 6. Assertions on Central Server (Zero Overwrites & Correct Adjustments)
  console.log('\n5. Verifying Central Server State (Zero Overwrite & Safe Adjustments)...');
  const serverPatients = serverDb.getPatients();
  const serverTests = serverDb.getTests();

  // A. In-clinic records MUST be completely intact
  const clinicPt = serverPatients.find(p => p.id === 'pat-clinic-alpha');
  assert(clinicPt, 'Clinic patient Maria Santos must exist');
  assert.strictEqual(clinicPt.patientCode, 'GCL-20261130-00001', 'Clinic patientCode must NOT be overwritten');
  assert.strictEqual(clinicPt.patientId, 'P010', 'Clinic patientId must NOT be overwritten');

  const sClinicT1 = serverTests.find(t => t.id === 'tst-clinic-cbc');
  assert.strictEqual(sClinicT1.testId, 'T0000001', 'Clinic CBC testId must NOT be overwritten');
  assert.strictEqual(sClinicT1.patient, 'pat-clinic-alpha', 'Clinic CBC patient must NOT be overwritten');

  const sClinicT2 = serverTests.find(t => t.id === 'tst-clinic-xray');
  assert.strictEqual(sClinicT2.testId, 'XR0000001', 'Clinic X-ray testId must NOT be overwritten');
  assert.strictEqual(sClinicT2.patient, 'pat-clinic-alpha', 'Clinic X-ray patient must NOT be overwritten');
  console.log('   ✓ In-clinic records were 100% protected and NEVER overwritten!');

  // B. Offsite records MUST be safely added with automatically adjusted IDs
  const offsitePt = serverPatients.find(p => p.firstName === 'Juan' && p.lastName === 'Offsite');
  assert(offsitePt, 'Offsite patient Juan Offsite must be created on server');
  assert.notStrictEqual(offsitePt.patientCode, clinicPt.patientCode, 'Offsite patientCode must be automatically adjusted away from clinic code');
  assert.strictEqual(offsitePt.patientCode, 'GCL-20261130-00002', 'Offsite patientCode should be GCL-YYYYMMDD-00002');
  console.log(`   ✓ Offsite patient created: ${offsitePt.firstName} ${offsitePt.lastName} with adjusted code ${offsitePt.patientCode} (${offsitePt.patientId})`);

  const offsiteCbc = serverTests.find(t => t.testType === 'Complete Blood Count (CBC)' && t.patient === offsitePt.id);
  assert(offsiteCbc, 'Offsite CBC test must exist for offsite patient');
  assert.notStrictEqual(offsiteCbc.testId, 'T0000001', 'Offsite CBC testId must be automatically adjusted away from T0000001');
  assert.strictEqual(offsiteCbc.testId, 'T0000002', 'Offsite CBC testId should be T0000002');

  const offsiteXray = serverTests.find(t => t.testType === 'Chest X-ray' && t.patient === offsitePt.id);
  assert(offsiteXray, 'Offsite X-ray test must exist for offsite patient');
  assert.notStrictEqual(offsiteXray.testId, 'XR0000001', 'Offsite X-ray testId must be automatically adjusted away from XR0000001');
  assert.strictEqual(offsiteXray.testId, 'XR0000002', 'Offsite X-ray testId should be XR0000002');

  const offsiteDt = serverTests.find(t => t.testType === 'Drug Test' && t.patient === offsitePt.id);
  assert(offsiteDt, 'Offsite Drug test must exist for offsite patient');
  console.log(`   ✓ Offsite package tests created with adjusted unique testIds: CBC (${offsiteCbc.testId}), X-ray (${offsiteXray.testId}), Drug Test (${offsiteDt.testId})`);

  // C. Queued result encoding MUST have cascaded to the adjusted server CBC test
  assert(offsiteCbc.results, 'Offsite CBC must have results attached');
  const parsedResults = typeof offsiteCbc.results === 'string' ? JSON.parse(offsiteCbc.results) : offsiteCbc.results;
  assert.strictEqual(parsedResults.wbc, '6.8', 'Results wbc must match offsite entry');
  assert.strictEqual(offsiteCbc.status, 'Completed', 'Status must be updated to Completed');
  console.log(`   ✓ Queued results operation cleanly cascaded to adjusted test ${offsiteCbc.testId}!`);

  // 7. Assertions on Standalone Laptop DataStore
  console.log('\n6. Verifying Standalone Laptop DataStore...');
  assert.strictEqual(queue.countPending(), 0, 'All 3 operations should be synced (0 pending)');

  const localPt = ds.getCollection('patients').find(p => p.firstName === 'Juan');
  assert.strictEqual(localPt.id, offsitePt.id, 'Local patient id should match server id');
  assert.strictEqual(localPt.patientCode, offsitePt.patientCode, 'Local patientCode should be updated to server-assigned code');

  const localCbc = ds.getCollection('tests').find(t => t.testType === 'Complete Blood Count (CBC)');
  assert.strictEqual(localCbc.id, offsiteCbc.id, 'Local CBC id should match server id');
  assert.strictEqual(localCbc.testId, offsiteCbc.testId, 'Local CBC testId should be updated to server-assigned testId');

  const localXray = ds.getCollection('tests').find(t => t.testType === 'Chest X-ray');
  assert.strictEqual(localXray.testId, offsiteXray.testId, 'Local X-ray testId should be updated to server-assigned testId');
  console.log('   ✓ Local SQLite DataStore records updated with server-assigned IDs and testIds!');

  // Cleanup
  await new Promise(resolve => server.close(resolve));
  try { fs.rmSync(tmpServerDir, { recursive: true, force: true }); } catch (_) {}
  try { fs.rmSync(tmpClientDir, { recursive: true, force: true }); } catch (_) {}

  console.log('\n========================================================================');
  console.log('🎉 ALL OFFSITE EMPLOYMENT PACKAGE CONFLICT ADJUSTMENT TESTS PASSED 100%!');
  console.log('========================================================================');
  process.exit(0);
})().catch(err => {
  console.error('\n❌ Test execution failed with error:', err);
  process.exit(1);
});
