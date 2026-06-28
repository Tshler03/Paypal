// api/_lib/routes/admin.js
const express = require('express');
const bcrypt = require('bcryptjs');
const { body, validationResult } = require('express-validator');
const { query, withTransaction } = require('../db');
const { authAdmin, requireSuperAdmin } = require('../auth');

const router = express.Router();
router.use(authAdmin);

async function logAction(adminId, action, targetType, targetId, details) {
  await query(
    'INSERT INTO audit_logs (admin_id, action, target_type, target_id, details) VALUES ($1, $2, $3, $4, $5)',
    [adminId, action, targetType || null, targetId || null, details ? JSON.stringify(details) : null]
  );
}

// ============ DASHBOARD ============
router.get('/dashboard/stats', async (req, res) => {
  const totalUsers = (await query('SELECT COUNT(*) AS c FROM users')).rows[0].c;
  const activeUsers = (await query(`SELECT COUNT(*) AS c FROM users WHERE status = 'active'`)).rows[0].c;
  const suspendedUsers = (await query(`SELECT COUNT(*) AS c FROM users WHERE status = 'suspended'`)).rows[0].c;
  const bannedUsers = (await query(`SELECT COUNT(*) AS c FROM users WHERE status = 'banned'`)).rows[0].c;

  const totalBalance = (await query('SELECT COALESCE(SUM(balance_cents),0) AS s FROM users')).rows[0].s;
  const totalTransactions = (await query('SELECT COUNT(*) AS c FROM transactions')).rows[0].c;
  const volume24h = (await query(
    `SELECT COALESCE(SUM(amount_cents),0) AS s FROM transactions WHERE created_at >= NOW() - INTERVAL '1 day'`
  )).rows[0].s;
  const volume7d = (await query(
    `SELECT COALESCE(SUM(amount_cents),0) AS s FROM transactions WHERE created_at >= NOW() - INTERVAL '7 day'`
  )).rows[0].s;

  const openTickets = (await query(`SELECT COUNT(*) AS c FROM support_tickets WHERE status IN ('open','in_progress')`)).rows[0].c;

  const recentTransactions = (await query(`
    SELECT t.*, su.email AS sender_email, ru.email AS receiver_email
    FROM transactions t
    LEFT JOIN users su ON su.id = t.sender_id
    LEFT JOIN users ru ON ru.id = t.receiver_id
    ORDER BY t.created_at DESC LIMIT 10
  `)).rows;

  const dailyVolume = (await query(`
    SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day,
           COALESCE(SUM(amount_cents),0) AS total_cents, COUNT(*) AS count
    FROM transactions
    WHERE created_at >= NOW() - INTERVAL '14 day'
    GROUP BY date_trunc('day', created_at)
    ORDER BY date_trunc('day', created_at) ASC
  `)).rows;

  res.json({
    users: { total: Number(totalUsers), active: Number(activeUsers), suspended: Number(suspendedUsers), banned: Number(bannedUsers) },
    total_balance_cents: Number(totalBalance),
    total_transactions: Number(totalTransactions),
    volume_24h_cents: Number(volume24h),
    volume_7d_cents: Number(volume7d),
    open_tickets: Number(openTickets),
    recent_transactions: recentTransactions.map(t => ({ ...t, amount_cents: Number(t.amount_cents) })),
    daily_volume: dailyVolume.map(d => ({ ...d, total_cents: Number(d.total_cents), count: Number(d.count) }))
  });
});

// ============ USER MANAGEMENT ============
router.get('/users', async (req, res) => {
  const { search, status, page = 1, limit = 25 } = req.query;
  const offset = (Number(page) - 1) * Number(limit);

  let where = [];
  let params = [];
  if (search) {
    params.push(`%${search}%`);
    where.push(`(full_name ILIKE $${params.length} OR email ILIKE $${params.length})`);
  }
  if (status) {
    params.push(status);
    where.push(`status = $${params.length}`);
  }
  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const total = (await query(`SELECT COUNT(*) AS c FROM users ${whereClause}`, params)).rows[0].c;

  const limitParam = params.length + 1;
  const offsetParam = params.length + 2;
  const usersResult = await query(
    `SELECT id, full_name, email, phone, balance_cents, currency, status, created_at FROM users ${whereClause}
     ORDER BY created_at DESC LIMIT $${limitParam} OFFSET $${offsetParam}`,
    [...params, Number(limit), offset]
  );

  res.json({
    users: usersResult.rows.map(u => ({ ...u, balance_cents: Number(u.balance_cents) })),
    total: Number(total),
    page: Number(page),
    limit: Number(limit)
  });
});

router.get('/users/:id', async (req, res) => {
  const userResult = await query(
    'SELECT id, full_name, email, phone, balance_cents, currency, status, created_at FROM users WHERE id = $1',
    [req.params.id]
  );
  const user = userResult.rows[0];
  if (!user) return res.status(404).json({ error: 'User not found' });
  user.balance_cents = Number(user.balance_cents);

  const transactions = (await query(`
    SELECT t.*, su.email AS sender_email, ru.email AS receiver_email
    FROM transactions t
    LEFT JOIN users su ON su.id = t.sender_id
    LEFT JOIN users ru ON ru.id = t.receiver_id
    WHERE t.sender_id = $1 OR t.receiver_id = $1
    ORDER BY t.created_at DESC LIMIT 50
  `, [req.params.id])).rows.map(t => ({ ...t, amount_cents: Number(t.amount_cents) }));

  const tickets = (await query('SELECT * FROM support_tickets WHERE user_id = $1 ORDER BY created_at DESC', [req.params.id])).rows;
  const paymentMethods = (await query('SELECT * FROM payment_methods WHERE user_id = $1', [req.params.id])).rows;

  res.json({ user, transactions, tickets, payment_methods: paymentMethods });
});

// Update user status (suspend / ban / reactivate)
router.patch(
  '/users/:id/status',
  [body('status').isIn(['active', 'suspended', 'banned'])],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ error: 'Valid status is required' });

    const userResult = await query('SELECT * FROM users WHERE id = $1', [req.params.id]);
    const user = userResult.rows[0];
    if (!user) return res.status(404).json({ error: 'User not found' });

    await query('UPDATE users SET status = $1, updated_at = NOW() WHERE id = $2', [req.body.status, req.params.id]);
    await logAction(req.admin.id, 'update_user_status', 'user', user.id, { from: user.status, to: req.body.status });

    res.json({ message: `User status updated to ${req.body.status}` });
  }
);

// Manually adjust balance (credit/debit) — fully audited
router.post(
  '/users/:id/adjust-balance',
  [body('amount').isFloat({ ne: 0 }).withMessage('Amount must be non-zero'), body('reason').notEmpty()],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ error: errors.array()[0].msg });

    const userResult = await query('SELECT * FROM users WHERE id = $1', [req.params.id]);
    const user = userResult.rows[0];
    if (!user) return res.status(404).json({ error: 'User not found' });

    const amountCents = Math.round(parseFloat(req.body.amount) * 100);
    if (amountCents < 0 && Number(user.balance_cents) + amountCents < 0) {
      return res.status(400).json({ error: 'Adjustment would result in negative balance' });
    }

    const reference = 'ADJ-' + Date.now();
    try {
      await withTransaction(async (tx) => {
        await tx.query('UPDATE users SET balance_cents = balance_cents + $1, updated_at = NOW() WHERE id = $2', [amountCents, user.id]);
        await tx.query(
          `INSERT INTO transactions (reference, sender_id, receiver_id, amount_cents, currency, type, status, note)
           VALUES ($1, $2, $3, $4, 'USD', 'refund', 'completed', $5)`,
          [
            reference,
            amountCents < 0 ? user.id : null,
            amountCents > 0 ? user.id : null,
            Math.abs(amountCents),
            `Admin adjustment: ${req.body.reason}`
          ]
        );
      });
    } catch (err) {
      console.error('ADJUST BALANCE ERROR:', err);
      return res.status(500).json({ error: 'Adjustment failed, please try again' });
    }

    await logAction(req.admin.id, 'adjust_balance', 'user', user.id, { amount_cents: amountCents, reason: req.body.reason });

    const updated = await query('SELECT balance_cents FROM users WHERE id = $1', [user.id]);
    res.json({ message: 'Balance adjusted', new_balance_cents: Number(updated.rows[0].balance_cents), reference });
  }
);

// ============ TRANSACTION OVERSIGHT ============
router.get('/transactions', async (req, res) => {
  const { status, type, search, page = 1, limit = 25 } = req.query;
  const offset = (Number(page) - 1) * Number(limit);

  let where = [];
  let params = [];
  if (status) { params.push(status); where.push(`t.status = $${params.length}`); }
  if (type) { params.push(type); where.push(`t.type = $${params.length}`); }
  if (search) {
    params.push(`%${search}%`);
    const p = params.length;
    where.push(`(t.reference ILIKE $${p} OR su.email ILIKE $${p} OR ru.email ILIKE $${p})`);
  }
  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const baseQuery = `
    FROM transactions t
    LEFT JOIN users su ON su.id = t.sender_id
    LEFT JOIN users ru ON ru.id = t.receiver_id
    ${whereClause}
  `;

  const total = (await query(`SELECT COUNT(*) AS c ${baseQuery}`, params)).rows[0].c;

  const limitParam = params.length + 1;
  const offsetParam = params.length + 2;
  const txResult = await query(
    `SELECT t.*, su.email AS sender_email, ru.email AS receiver_email ${baseQuery}
     ORDER BY t.created_at DESC LIMIT $${limitParam} OFFSET $${offsetParam}`,
    [...params, Number(limit), offset]
  );

  res.json({
    transactions: txResult.rows.map(t => ({ ...t, amount_cents: Number(t.amount_cents) })),
    total: Number(total),
    page: Number(page),
    limit: Number(limit)
  });
});

// Reverse a transaction
router.post('/transactions/:id/reverse', async (req, res) => {
  const txResult = await query('SELECT * FROM transactions WHERE id = $1', [req.params.id]);
  const tx = txResult.rows[0];
  if (!tx) return res.status(404).json({ error: 'Transaction not found' });
  if (tx.status === 'reversed') return res.status(400).json({ error: 'Transaction already reversed' });
  if (tx.type !== 'transfer') return res.status(400).json({ error: 'Only transfers can be reversed' });

  try {
    await withTransaction(async (txClient) => {
      if (tx.sender_id) await txClient.query('UPDATE users SET balance_cents = balance_cents + $1 WHERE id = $2', [tx.amount_cents, tx.sender_id]);
      if (tx.receiver_id) await txClient.query('UPDATE users SET balance_cents = balance_cents + $1 WHERE id = $2', [-tx.amount_cents, tx.receiver_id]);
      await txClient.query(`UPDATE transactions SET status = 'reversed' WHERE id = $1`, [tx.id]);
    });
  } catch (err) {
    console.error('REVERSE TX ERROR:', err);
    return res.status(500).json({ error: 'Reversal failed, please try again' });
  }

  await logAction(req.admin.id, 'reverse_transaction', 'transaction', tx.id, { reference: tx.reference });
  res.json({ message: 'Transaction reversed' });
});

// ============ SUPPORT TICKETS ============
router.get('/tickets', async (req, res) => {
  const { status, priority, page = 1, limit = 25 } = req.query;
  const offset = (Number(page) - 1) * Number(limit);

  let where = [];
  let params = [];
  if (status) { params.push(status); where.push(`st.status = $${params.length}`); }
  if (priority) { params.push(priority); where.push(`st.priority = $${params.length}`); }
  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const baseQuery = `
    FROM support_tickets st
    LEFT JOIN users u ON u.id = st.user_id
    LEFT JOIN admins a ON a.id = st.assigned_admin_id
    ${whereClause}
  `;
  const total = (await query(`SELECT COUNT(*) AS c ${baseQuery}`, params)).rows[0].c;

  const limitParam = params.length + 1;
  const offsetParam = params.length + 2;
  const ticketsResult = await query(
    `SELECT st.*, u.full_name AS user_name, u.email AS user_email, a.name AS assigned_admin_name
     ${baseQuery} ORDER BY st.created_at DESC LIMIT $${limitParam} OFFSET $${offsetParam}`,
    [...params, Number(limit), offset]
  );

  res.json({ tickets: ticketsResult.rows, total: Number(total), page: Number(page), limit: Number(limit) });
});

router.get('/tickets/:id', async (req, res) => {
  const ticketResult = await query(`
    SELECT st.*, u.full_name AS user_name, u.email AS user_email
    FROM support_tickets st LEFT JOIN users u ON u.id = st.user_id
    WHERE st.id = $1
  `, [req.params.id]);
  const ticket = ticketResult.rows[0];
  if (!ticket) return res.status(404).json({ error: 'Ticket not found' });

  const replies = (await query('SELECT * FROM ticket_replies WHERE ticket_id = $1 ORDER BY created_at ASC', [req.params.id])).rows;
  res.json({ ticket, replies });
});

router.post(
  '/tickets/:id/reply',
  [body('message').notEmpty()],
  async (req, res) => {
    const ticketResult = await query('SELECT * FROM support_tickets WHERE id = $1', [req.params.id]);
    const ticket = ticketResult.rows[0];
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });

    await query(
      'INSERT INTO ticket_replies (ticket_id, author_type, author_id, message) VALUES ($1, $2, $3, $4)',
      [req.params.id, 'admin', req.admin.id, req.body.message]
    );
    await query(`UPDATE support_tickets SET status = 'in_progress', updated_at = NOW() WHERE id = $1`, [req.params.id]);

    await logAction(req.admin.id, 'reply_ticket', 'ticket', ticket.id, null);
    res.status(201).json({ message: 'Reply sent' });
  }
);

router.patch(
  '/tickets/:id',
  [body('status').optional().isIn(['open', 'in_progress', 'resolved', 'closed']), body('priority').optional().isIn(['low', 'normal', 'high', 'urgent'])],
  async (req, res) => {
    const ticketResult = await query('SELECT * FROM support_tickets WHERE id = $1', [req.params.id]);
    const ticket = ticketResult.rows[0];
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });

    const status = req.body.status || ticket.status;
    const priority = req.body.priority || ticket.priority;
    const assignedAdminId = req.body.assign_to_me ? req.admin.id : ticket.assigned_admin_id;

    await query(
      'UPDATE support_tickets SET status = $1, priority = $2, assigned_admin_id = $3, updated_at = NOW() WHERE id = $4',
      [status, priority, assignedAdminId, req.params.id]
    );

    await logAction(req.admin.id, 'update_ticket', 'ticket', ticket.id, { status, priority });
    res.json({ message: 'Ticket updated' });
  }
);

// ============ AUDIT LOG ============
router.get('/audit-logs', async (req, res) => {
  const result = await query(`
    SELECT al.*, a.name AS admin_name, a.email AS admin_email
    FROM audit_logs al LEFT JOIN admins a ON a.id = al.admin_id
    ORDER BY al.created_at DESC LIMIT 200
  `);
  res.json({ logs: result.rows });
});

// ============ ADMIN MANAGEMENT (super admin only) ============
router.get('/admins', requireSuperAdmin, async (req, res) => {
  const result = await query('SELECT id, name, email, role, created_at FROM admins ORDER BY created_at DESC');
  res.json({ admins: result.rows });
});

router.post(
  '/admins',
  requireSuperAdmin,
  [body('name').notEmpty(), body('email').isEmail(), body('password').isLength({ min: 6 }), body('role').isIn(['super_admin', 'support', 'finance'])],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ error: errors.array()[0].msg });

    const existing = await query('SELECT id FROM admins WHERE email = $1', [req.body.email.toLowerCase()]);
    if (existing.rows.length) return res.status(409).json({ error: 'An admin with this email already exists' });

    const hash = bcrypt.hashSync(req.body.password, 10);
    const result = await query(
      'INSERT INTO admins (name, email, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id',
      [req.body.name, req.body.email.toLowerCase(), hash, req.body.role]
    );

    await logAction(req.admin.id, 'create_admin', 'admin', result.rows[0].id, { email: req.body.email });
    res.status(201).json({ message: 'Admin created', id: result.rows[0].id });
  }
);

module.exports = router;
