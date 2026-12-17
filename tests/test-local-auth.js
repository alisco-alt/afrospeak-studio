'use strict';
const assert = require('assert');
process.env.AUTH_SECRET = 'local-auth-contract-test-secret-32-bytes';
const db = require('../lib/db');
const users = [];
db.findUserByEmail = async email => users.find(user => user.email === String(email).toLowerCase().trim()) || null;
db.findUserById = async id => users.find(user => user.id === id) || null;
db.countUsers = async () => users.length;
db.createUser = async input => {
  const user = { id: `user-${users.length + 1}`, email: String(input.email).toLowerCase().trim(),
    password_hash: input.passwordHash, name: input.name, role: input.role,
    plan: 'free', quota_daily: input.quota };
  users.push(user); return user;
};
db.touchLogin = async () => {};
db.logUsage = async () => {};
const auth = require('../lib/auth');
let ok = 0, ko = 0;
async function test(name, fn) {
  try { await fn(); ok++; console.log(`  ✓ ${name}`); }
  catch (error) { ko++; console.error(`  ✗ ${name}: ${error.stack || error}`); }
}

(async () => {
  await test('première inscription locale crée un administrateur et un hash de mot de passe', async () => {
    const user = await auth.register({ email: 'admin@example.test', password: 'StrongPassword!123', name: 'Local admin' });
    assert.equal(user.role, 'admin');
    assert.notEqual(users[0].password_hash, 'StrongPassword!123');
  });
  await test('connexion accepte le bon mot de passe et refuse le mauvais', async () => {
    const user = await auth.login({ email: 'admin@example.test', password: 'StrongPassword!123' });
    assert.equal(user.role, 'admin');
    await assert.rejects(auth.login({ email: 'admin@example.test', password: 'wrong-password' }), /Identifiants incorrects/);
  });
  await test('JWT local se signe et se vérifie avec le secret configuré', async () => {
    const token = await auth.signToken(users[0]);
    const payload = await auth.verifyToken(token);
    assert.equal(payload.uid, users[0].id);
    assert.equal(payload.role, 'admin');
  });
  await test('authentification mono-utilisateur reste opt-in et les API restent fermées sans session', async () => {
    delete process.env.SINGLE_USER;
    assert.equal(auth.singleUserEnabled(), false);
    assert.equal(await auth.ensureSingleUser(), null);
    let status = null, continued = false;
    auth.required({ user: null }, { status(code) { status = code; return this; }, json() {} }, () => { continued = true; });
    assert.equal(status, 401);
    assert.equal(continued, false);
  });
  await test('SINGLE_USER s’attache au même propriétaire existant sans recréer de compte', async () => {
    process.env.SINGLE_USER = '1'; process.env.OWNER_EMAIL = 'admin@example.test';
    const user = await auth.ensureSingleUser();
    assert.equal(user.id, users[0].id);
    assert.equal(auth.singleUserEnabled(), true);
    assert.equal(users.length, 1);
  });
  console.log(`\nRésultat : ${ok} ok, ${ko} ko`);
  process.exitCode = ko ? 1 : 0;
})().catch(error => { console.error(error); process.exitCode = 1; });
