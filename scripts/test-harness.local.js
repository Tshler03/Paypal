// test-harness.js — NOT part of the deployed app. Used only to verify logic locally
// against an in-memory Postgres-compatible engine (pg-mem) since this sandbox has no
// real Postgres server available. Run with: node test-harness.js
const { newDb } = require('pg-mem');
const memDb = newDb({ autoCreateForeignKeyIndices: true });

// pg-mem's pg-compatible Pool — intercept `require('pg')` before our db module loads it.
const { Pool: MemPool } = memDb.adapters.createPg();
const Module = require('module');
const originalRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'pg') {
    return { Pool: MemPool };
  }
  return originalRequire.apply(this, arguments);
};

process.env.DATABASE_URL = 'postgres://fake:fake@localhost/fake'; // pg-mem ignores this, just needs to be truthy
process.env.JWT_SECRET = 'test_secret_user';
process.env.JWT_ADMIN_SECRET = 'test_secret_admin';

// pg-mem doesn't implement date_trunc natively (real Postgres/Neon does) -- register a
// minimal stub so the dashboard's daily-volume query can be exercised in this test harness.
memDb.public.registerFunction({
  name: 'date_trunc',
  args: ['text', 'timestamptz'],
  returns: 'timestamptz',
  implementation: (unit, date) => date
});
memDb.public.registerFunction({
  name: 'to_char',
  args: ['timestamptz', 'text'],
  returns: 'text',
  implementation: (date, fmt) => {
    const d = new Date(date);
    return d.toISOString().slice(0, 10); // good enough for 'YYYY-MM-DD' in this test context
  }
});

const request = require('supertest');
const app = require('../api/index');
const bcrypt = require('bcryptjs');
const { query, ready } = require('../api/_lib/db');

async function main() {
  await ready();
  console.log('Schema created OK.\n');

  // Seed demo data directly (mirrors scripts/seed.js logic)
  const hash = bcrypt.hashSync('password123', 10);
  await query(`INSERT INTO users (full_name, email, password_hash, balance_cents) VALUES ($1,$2,$3,$4)`, ['Asha Rao', 'asha@example.com', hash, 50000]);
  await query(`INSERT INTO users (full_name, email, password_hash, balance_cents) VALUES ($1,$2,$3,$4)`, ['Liam Carter', 'liam@example.com', hash, 25000]);
  await query(`INSERT INTO users (full_name, email, password_hash, balance_cents) VALUES ($1,$2,$3,$4)`, ['Priya Sen', 'priya@example.com', hash, 10000]);
  const adminHash = bcrypt.hashSync('admin123', 10);
  await query(`INSERT INTO admins (name, email, password_hash, role) VALUES ($1,$2,$3,$4)`, ['Super Admin', 'admin@payclone.local', adminHash, 'super_admin']);
  console.log('Seed data inserted OK.\n');

  let pass = 0, fail = 0;
  function check(label, cond, detail) {
    if (cond) { console.log(`PASS: ${label}`); pass++; }
    else { console.log(`FAIL: ${label}` + (detail ? ` -- ${JSON.stringify(detail)}` : '')); fail++; }
  }

  // 1. Health check
  let res = await request(app).get('/api/health');
  check('health check returns ok', res.status === 200 && res.body.status === 'ok', res.body);

  // 2. Login as Asha
  res = await request(app).post('/api/auth/login').send({ email: 'asha@example.com', password: 'password123' });
  check('asha login succeeds', res.status === 200 && !!res.body.token, res.body);
  const ashaToken = res.body.token;
  check('asha starting balance is 50000', res.body.user.balance_cents === 50000, res.body.user);

  // 3. Wrong password
  res = await request(app).post('/api/auth/login').send({ email: 'asha@example.com', password: 'wrong' });
  check('wrong password rejected', res.status === 401, res.body);

  // 4. Get profile
  res = await request(app).get('/api/user/me').set('Authorization', `Bearer ${ashaToken}`);
  check('get profile works', res.status === 200 && res.body.user.email === 'asha@example.com', res.body);

  // 5. Send money Asha -> Liam
  res = await request(app).post('/api/user/send').set('Authorization', `Bearer ${ashaToken}`).send({ receiver_email: 'liam@example.com', amount: 50, note: 'Lunch split' });
  check('send money succeeds', res.status === 201 && res.body.new_balance_cents === 45000, res.body);

  // 6. Verify Liam's balance went up
  res = await request(app).post('/api/auth/login').send({ email: 'liam@example.com', password: 'password123' });
  const liamToken = res.body.token;
  res = await request(app).get('/api/user/me').set('Authorization', `Bearer ${liamToken}`);
  check('liam balance increased to 30000', res.body.user.balance_cents === 30000, res.body.user);

  // 7. Deposit
  res = await request(app).post('/api/user/deposit').set('Authorization', `Bearer ${ashaToken}`).send({ amount: 100 });
  check('deposit succeeds, balance now 55000', res.status === 201 && res.body.new_balance_cents === 55000, res.body);

  // 8. Withdraw
  res = await request(app).post('/api/user/withdraw').set('Authorization', `Bearer ${ashaToken}`).send({ amount: 30 });
  check('withdraw succeeds, balance now 52000', res.status === 201 && res.body.new_balance_cents === 52000, res.body);

  // 9. Withdraw more than balance should fail
  res = await request(app).post('/api/user/withdraw').set('Authorization', `Bearer ${ashaToken}`).send({ amount: 999999 });
  check('overdraft withdrawal rejected', res.status === 400, res.body);

  // 10. Payment methods
  res = await request(app).post('/api/user/payment-methods').set('Authorization', `Bearer ${ashaToken}`).send({ type: 'card', label: 'Visa ending 4242', last4: '4242', is_default: true });
  check('add payment method', res.status === 201, res.body);
  res = await request(app).get('/api/user/payment-methods').set('Authorization', `Bearer ${ashaToken}`);
  check('list payment methods returns 1', res.body.payment_methods.length === 1, res.body);

  // 11. Transaction history
  res = await request(app).get('/api/user/transactions').set('Authorization', `Bearer ${ashaToken}`);
  check('transaction history has 3 entries (transfer, deposit, withdrawal)', res.body.transactions.length === 3, res.body.transactions.map(t=>t.type));

  // 12. Support ticket
  res = await request(app).post('/api/user/tickets').set('Authorization', `Bearer ${ashaToken}`).send({ subject: 'Help', message: 'Something is wrong' });
  check('create ticket', res.status === 201, res.body);

  // ============ ADMIN FLOWS ============
  res = await request(app).post('/api/admin/auth/login').send({ email: 'admin@payclone.local', password: 'admin123' });
  check('admin login works', res.status === 200 && !!res.body.token, res.body);
  const adminToken = res.body.token;

  // 13. Dashboard stats
  res = await request(app).get('/api/admin/dashboard/stats').set('Authorization', `Bearer ${adminToken}`);
  check('dashboard stats returns totals', res.status === 200 && res.body.users.total === 3, res.body);
  check('dashboard total balance matches sum', res.body.total_balance_cents === (52000 + 30000 + 10000), res.body);

  // 14. User list with search
  res = await request(app).get('/api/admin/users?search=liam');
  // (intentionally no auth header to verify rejection)
  check('admin route rejects missing auth', res.status === 401, res.body);

  res = await request(app).get('/api/admin/users?search=liam').set('Authorization', `Bearer ${adminToken}`);
  check('admin user search finds liam', res.body.users.length === 1 && res.body.users[0].email === 'liam@example.com', res.body);

  // 15. Suspend Liam
  const liamId = res.body.users[0].id;
  res = await request(app).patch(`/api/admin/users/${liamId}/status`).set('Authorization', `Bearer ${adminToken}`).send({ status: 'suspended' });
  check('suspend liam', res.status === 200, res.body);

  // 16. Suspended liam cannot log in
  res = await request(app).post('/api/auth/login').send({ email: 'liam@example.com', password: 'password123' });
  check('suspended user cannot log in', res.status === 403, res.body);

  // 17. Adjust balance for Priya
  res = await request(app).get('/api/admin/users?search=priya').set('Authorization', `Bearer ${adminToken}`);
  const priyaId = res.body.users[0].id;
  res = await request(app).post(`/api/admin/users/${priyaId}/adjust-balance`).set('Authorization', `Bearer ${adminToken}`).send({ amount: 20, reason: 'Goodwill credit' });
  check('adjust priya balance to 12000', res.status === 200 && res.body.new_balance_cents === 12000, res.body);

  // 18. Reverse the Asha->Liam transaction
  res = await request(app).get('/api/admin/transactions?search=TXN').set('Authorization', `Bearer ${adminToken}`);
  const transferTx = res.body.transactions.find(t => t.type === 'transfer');
  check('found the transfer transaction', !!transferTx, res.body.transactions);
  res = await request(app).post(`/api/admin/transactions/${transferTx.id}/reverse`).set('Authorization', `Bearer ${adminToken}`);
  check('reverse transaction succeeds', res.status === 200, res.body);

  res = await request(app).get('/api/admin/users?search=asha').set('Authorization', `Bearer ${adminToken}`);
  // Asha's path: start 50000 -> send 50 (45000) -> deposit 100 (55000) -> withdraw 30 (52000) -> reverse the send-50 (back to 57000)
  check('asha balance restored to 57000 after reversal', res.body.users[0].balance_cents === 57000, res.body.users[0]);

  // 19. Ticket reply flow
  res = await request(app).get('/api/admin/tickets').set('Authorization', `Bearer ${adminToken}`);
  const ticketId = res.body.tickets[0].id;
  res = await request(app).post(`/api/admin/tickets/${ticketId}/reply`).set('Authorization', `Bearer ${adminToken}`).send({ message: 'Looking into it.' });
  check('admin ticket reply succeeds', res.status === 201, res.body);
  res = await request(app).get(`/api/admin/tickets/${ticketId}`).set('Authorization', `Bearer ${adminToken}`);
  check('ticket status auto-updated to in_progress', res.body.ticket.status === 'in_progress', res.body.ticket);
  check('ticket has 1 reply', res.body.replies.length === 1, res.body.replies);

  // 20. Audit log captured everything
  res = await request(app).get('/api/admin/audit-logs').set('Authorization', `Bearer ${adminToken}`);
  check('audit log has multiple entries', res.body.logs.length >= 4, res.body.logs.map(l=>l.action));

  // 21. Create a support-role admin, verify role restriction
  res = await request(app).post('/api/admin/admins').set('Authorization', `Bearer ${adminToken}`).send({ name: 'Jordan Lee', email: 'jordan@payclone.local', password: 'support123', role: 'support' });
  check('create support admin', res.status === 201, res.body);

  res = await request(app).post('/api/admin/auth/login').send({ email: 'jordan@payclone.local', password: 'support123' });
  const jordanToken = res.body.token;
  res = await request(app).get('/api/admin/admins').set('Authorization', `Bearer ${jordanToken}`);
  check('support admin forbidden from admin team page', res.status === 403, res.body);

  console.log(`\n${pass} passed, ${fail} failed.`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch(err => {
  console.error('TEST HARNESS CRASHED:', err);
  process.exit(1);
});
