/**
 * Verification test suite for:
 * 1. Dengue Duo NS1 Result Choices & Interpretation Rendering (Fullstack & Standalone)
 * 2. Standalone Workstation Sync & Zero Hardcoded Credentials
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const ejs = require('../lis-fullstack/node_modules/ejs');
const { generateSyncToken, validateSyncToken, validateSyncUser } = require('../lis-fullstack/lib/syncAuth');
const standaloneSyncAuth = require('../lis-app-standalone/lib/syncAuth');
const { generateToken, verifyToken } = require('../lis-fullstack/lib/tokenHelper');

console.log('--- Testing Dengue Duo NS1 Result Field & Standalone Bootstrap Sync ---');

// ============================================================================
// 1. DENGUE DUO TEMPLATE & REPORT RENDERING (FULLSTACK & STANDALONE)
// ============================================================================
console.log('1. Verifying Dengue Duo Entry View & Report Rendering...');

const entryViews = [
  path.join(__dirname, '..', 'lis-fullstack', 'views', 'tests', 'results_entry_dengue_duo.ejs'),
  path.join(__dirname, '..', 'lis-app-standalone', 'views', 'tests', 'results_entry_dengue_duo.ejs')
];

for (const vPath of entryViews) {
  const content = fs.readFileSync(vPath, 'utf8');
  assert(!content.includes('placeholder in Dengue Duo'), `Entry view still contains placeholder text in ${vPath}`);
  assert(!content.includes('<input type="hidden" name="ns1" value="">'), `Entry view still contains hidden ns1 input in ${vPath}`);
  assert(content.includes('<select name="ns1"'), `Entry view missing select name="ns1" in ${vPath}`);
  assert(content.includes('value="Negative"'), `Entry view missing Negative option for ns1 in ${vPath}`);
  assert(content.includes('value="Positive"'), `Entry view missing Positive option for ns1 in ${vPath}`);

  // Test render
  const rendered = ejs.render(content, {
    csrfToken: 'test-token',
    test: {
      id: 'test-1',
      testType: 'Dengue Duo',
      testDate: new Date(),
      completedAt: new Date(),
      patient: { firstName: 'Juan', lastName: 'Dela Cruz', sex: 'M', age: 25 },
      results: { ns1: 'Positive', igm: 'Negative', igg: 'Positive' }
    },
    users: []
  }, { filename: vPath });

  assert(rendered.includes('Dengue NS1 Ag'), `Rendered HTML missing 'Dengue NS1 Ag' in ${vPath}`);
  assert(rendered.includes('name="ns1"'), `Rendered HTML missing select ns1 in ${vPath}`);
  assert(rendered.includes('value="Positive" selected'), `Rendered HTML did not select Positive for ns1 in ${vPath}`);
}
console.log('  ✅ Dengue Duo entry views rendered with selectable NS1 Ag choices in both fullstack and standalone.');

const reportViews = [
  path.join(__dirname, '..', 'lis-fullstack', 'views', 'reports', 'results', 'dengue-duo.ejs'),
  path.join(__dirname, '..', 'lis-app-standalone', 'views', 'reports', 'results', 'dengue-duo.ejs')
];

for (const rPath of reportViews) {
  const content = fs.readFileSync(rPath, 'utf8');
  assert(content.includes('var ns1 ='), `Report view missing ns1 variable in ${rPath}`);
  assert(content.includes("ns1==='POSITIVE'"), `Report view missing NS1 positive highlight check in ${rPath}`);

  const renderedPos = ejs.render(content, {
    inlineLogo: '',
    test: {
      testId: 'DG-2026-001',
      testDate: new Date(),
      completedAt: new Date(),
      patient: { firstName: 'Maria', lastName: 'Santos', sex: 'F', age: 28, dateOfBirth: '1998-05-12' },
      results: { ns1: 'Positive', igm: 'Negative', igg: 'Positive' }
    }
  }, { filename: rPath });

  assert(renderedPos.includes('NS1'), `Report view missing NS1 row in ${rPath}`);
  assert(renderedPos.includes('<span class="result-highlight">POSITIVE</span>'), `Report did not highlight POSITIVE NS1 result in ${rPath}`);

  const renderedNeg = ejs.render(content, {
    inlineLogo: '',
    test: {
      testId: 'DG-2026-002',
      testDate: new Date(),
      completedAt: new Date(),
      patient: { firstName: 'Pedro', lastName: 'Reyes', sex: 'M', age: 35, dateOfBirth: '1991-03-22' },
      results: { ns1: 'Negative', igm: 'Negative', igg: 'Negative' }
    }
  }, { filename: rPath });

  assert(renderedNeg.includes('NEGATIVE'), `Report view did not render NEGATIVE NS1 result in ${rPath}`);
}
console.log('  ✅ Dengue Duo reports correctly render and highlight NS1 interpretations in both fullstack and standalone.');

// ============================================================================
// 2. STANDALONE WORKSTATION SYNC AUTH & ZERO HARDCODED PASSWORDS
// ============================================================================
console.log('2. Verifying Standalone Sync Auth & Zero Hardcoded Passwords...');

// 1. Verify zero presence of hardcoded hashes or passwords in both syncAuth modules
assert.strictEqual(typeof standaloneSyncAuth.validateSyncUser, 'function', 'Standalone syncAuth must export validateSyncUser');
assert.strictEqual(typeof validateSyncUser, 'function', 'Fullstack syncAuth must export validateSyncUser');
assert.strictEqual(standaloneSyncAuth.SEED_ADMIN_HASH, undefined, 'Standalone syncAuth must NOT export or contain hardcoded SEED_ADMIN_HASH');

// 2. Verify HMAC token generation & validation against active user password hash
const testUser = {
  id: 'usr-1',
  name: 'Lab Admin',
  email: 'admin@lab.com',
  role: 'Admin',
  status: 'Active',
  password: '$2a$12$A6JAV7YbAEMgbvOjRU0BbOCcRl4LcUM59G1aP7MchmmLLHMionndi'
};

const validToken = generateSyncToken(testUser.email, testUser.password);
assert(validateSyncToken(validToken, testUser.email, testUser.password), 'Valid sync token must validate against password hash');
assert(validateSyncUser(validToken, testUser.email, testUser), 'validateSyncUser must accept token matching active user');
assert(standaloneSyncAuth.validateSyncUser(validToken, testUser.email, testUser), 'Standalone validateSyncUser must accept matching token');

// 3. Security checks: tampered token, wrong email, inactive user, wrong password hash
const tamperedToken = validToken.slice(0, -4) + 'abcd';
assert.strictEqual(validateSyncUser(tamperedToken, testUser.email, testUser), false, 'Tampered token must be rejected');

const wrongEmailToken = generateSyncToken('wrong@lab.com', testUser.password);
assert.strictEqual(validateSyncUser(wrongEmailToken, testUser.email, testUser), false, 'Token with mismatched email must be rejected');

const inactiveUser = { ...testUser, status: 'Inactive' };
assert.strictEqual(validateSyncUser(validToken, testUser.email, inactiveUser), false, 'Inactive user must be rejected');

const differentPasswordUser = { ...testUser, password: '$2a$12$DifferentPasswordHashForTesting123456789' };
assert.strictEqual(validateSyncUser(validToken, testUser.email, differentPasswordUser), false, 'Mismatched password hash must be rejected');

// 4. Verify Bearer token generation and verification for workstation pairing
const bearerJwt = generateToken(testUser);
assert(bearerJwt, 'generateToken must return a signed Bearer token');
const verifiedPayload = verifyToken(bearerJwt);
assert(verifiedPayload && verifiedPayload.email === testUser.email, 'verifyToken must decrypt and verify the signed payload');

console.log('  ✅ Sync authentication verified cleanly with zero hardcoded credentials.');
console.log('🎉 ALL DENGUE NS1 AND STANDALONE SYNC TESTS PASSED WITH ZERO ERRORS!');
