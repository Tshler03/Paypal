// scripts/seed.js
// Run with: npm run seed
// Requires DATABASE_URL to be set (e.g. via `vercel env pull .env` first, or export it manually).
// Creates the schema (if not already present) plus a default super admin and a few demo users.
require('dotenv').config();
const bcrypt = require('bcryptjs');
const { query, ready, pool } = require('../api/_lib/db');

async function userExists(email) {
  const r = await query('SELECT id FROM users WHERE email = $1', [email]);
  return r.rows.length > 0;
}
async function adminExists(email) {
  const r = await query('SELECT id FROM admins WHERE email = $1', [email]);
  return r.rows.length > 0;
}

const demoUsers = [
  { full_name: 'Asha Rao', email: 'asha@example.com', password: 'password123', balance_cents: 50000 },
  { full_name: 'Liam Carter', email: 'liam@example.com', password: 'password123', balance_cents: 25000 },
  { full_name: 'Priya Sen', email: 'priya@example.com', password: 'password123', balance_cents: 10000 }
];

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set. Run `vercel env pull .env` in this project first, or export it manually.');
    process.exit(1);
  }

  console.log('Ensuring schema exists...');
  await ready();

  for (const u of demoUsers) {
    if (await userExists(u.email)) {
      console.log(`User already exists: ${u.email}`);
      continue;
    }
    const hash = bcrypt.hashSync(u.password, 10);
    await query(
      `INSERT INTO users (full_name, email, password_hash, balance_cents, currency, status)
       VALUES ($1, $2, $3, $4, 'USD', 'active')`,
      [u.full_name, u.email, hash, u.balance_cents]
    );
    console.log(`Created user: ${u.email} / ${u.password}`);
  }

  if (await adminExists('admin@payclone.local')) {
    console.log('Admin already exists: admin@payclone.local');
  } else {
    const hash = bcrypt.hashSync('admin123', 10);
    await query(
      'INSERT INTO admins (name, email, password_hash, role) VALUES ($1, $2, $3, $4)',
      ['Super Admin', 'admin@payclone.local', hash, 'super_admin']
    );
    console.log('Created admin: admin@payclone.local / admin123');
  }

  console.log('\nSeed complete.');
  await pool.end();
}

main().catch(err => {
  console.error('Seed failed:', err);
  process.exit(1);
});
