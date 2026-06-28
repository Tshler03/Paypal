// api/_lib/routes/user.js
const express = require('express');
const crypto = require('crypto');
const { body, validationResult } = require('express-validator');
const { query, withTransaction } = require('../db');
const { authUser } = require('../auth');

const router = express.Router();
router.use(authUser);

function generateReference() {
  return 'TXN-' + crypto.randomBytes(6).toString('hex').toUpperCase();
}

// ---------- GET MY PROFILE ----------
router.get('/me', async (req, res) => {
  const result = await query(
    'SELECT id, full_name, email, phone, balance_cents, currency, status, created_at FROM users WHERE id = $1',
    [req.user.id]
  );
  const user = result.rows[0];
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json({ user });
});

// ---------- SEND MONEY ----------
router.post(
  '/send',
  [
    body('receiver_email').isEmail().withMessage('Valid receiver email is required'),
    body('amount').isFloat({ gt: 0 }).withMessage('Amount must be greater than 0')
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ error: errors.array()[0].msg });

    const { receiver_email, amount, note } = req.body;
    const amountCents = Math.round(parseFloat(amount) * 100);

    const senderResult = await query('SELECT * FROM users WHERE id = $1', [req.user.id]);
    const sender = senderResult.rows[0];
    const receiverResult = await query('SELECT * FROM users WHERE email = $1', [receiver_email.toLowerCase()]);
    const receiver = receiverResult.rows[0];

    if (!receiver) return res.status(404).json({ error: 'Receiver not found' });
    if (receiver.id === sender.id) return res.status(400).json({ error: 'Cannot send money to yourself' });
    if (sender.status !== 'active') return res.status(403).json({ error: 'Your account cannot send money right now' });
    if (receiver.status !== 'active') return res.status(403).json({ error: 'Receiver account cannot accept money right now' });
    if (Number(sender.balance_cents) < amountCents) return res.status(400).json({ error: 'Insufficient balance' });

    const reference = generateReference();

    try {
      await withTransaction(async (tx) => {
        await tx.query('UPDATE users SET balance_cents = balance_cents + $1, updated_at = NOW() WHERE id = $2', [-amountCents, sender.id]);
        await tx.query('UPDATE users SET balance_cents = balance_cents + $1, updated_at = NOW() WHERE id = $2', [amountCents, receiver.id]);
        await tx.query(
          `INSERT INTO transactions (reference, sender_id, receiver_id, amount_cents, currency, type, status, note)
           VALUES ($1, $2, $3, $4, 'USD', 'transfer', 'completed', $5)`,
          [reference, sender.id, receiver.id, amountCents, note || null]
        );
      });
    } catch (err) {
      console.error('SEND MONEY ERROR:', err);
      return res.status(500).json({ error: 'Transaction failed, please try again' });
    }

    const updated = await query('SELECT balance_cents FROM users WHERE id = $1', [sender.id]);
    res.status(201).json({
      message: 'Money sent successfully',
      reference,
      new_balance_cents: Number(updated.rows[0].balance_cents)
    });
  }
);

// ---------- MOCK DEPOSIT (add funds — this is the "put in their balance" feature) ----------
router.post(
  '/deposit',
  [body('amount').isFloat({ gt: 0 })],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ error: 'Valid amount is required' });

    const amountCents = Math.round(parseFloat(req.body.amount) * 100);
    const reference = generateReference();

    try {
      await withTransaction(async (tx) => {
        await tx.query('UPDATE users SET balance_cents = balance_cents + $1, updated_at = NOW() WHERE id = $2', [amountCents, req.user.id]);
        await tx.query(
          `INSERT INTO transactions (reference, sender_id, receiver_id, amount_cents, currency, type, status, note)
           VALUES ($1, NULL, $2, $3, 'USD', 'deposit', 'completed', 'Mock deposit')`,
          [reference, req.user.id, amountCents]
        );
      });
    } catch (err) {
      console.error('DEPOSIT ERROR:', err);
      return res.status(500).json({ error: 'Deposit failed, please try again' });
    }

    const updated = await query('SELECT balance_cents FROM users WHERE id = $1', [req.user.id]);
    res.status(201).json({ message: 'Deposit successful', reference, new_balance_cents: Number(updated.rows[0].balance_cents) });
  }
);

// ---------- WITHDRAW ----------
router.post(
  '/withdraw',
  [body('amount').isFloat({ gt: 0 })],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ error: 'Valid amount is required' });

    const amountCents = Math.round(parseFloat(req.body.amount) * 100);
    const userResult = await query('SELECT * FROM users WHERE id = $1', [req.user.id]);
    const user = userResult.rows[0];
    if (Number(user.balance_cents) < amountCents) return res.status(400).json({ error: 'Insufficient balance' });

    const reference = generateReference();
    try {
      await withTransaction(async (tx) => {
        await tx.query('UPDATE users SET balance_cents = balance_cents + $1, updated_at = NOW() WHERE id = $2', [-amountCents, req.user.id]);
        await tx.query(
          `INSERT INTO transactions (reference, sender_id, receiver_id, amount_cents, currency, type, status, note)
           VALUES ($1, $2, NULL, $3, 'USD', 'withdrawal', 'completed', 'Mock withdrawal')`,
          [reference, req.user.id, amountCents]
        );
      });
    } catch (err) {
      console.error('WITHDRAW ERROR:', err);
      return res.status(500).json({ error: 'Withdrawal failed, please try again' });
    }

    const updated = await query('SELECT balance_cents FROM users WHERE id = $1', [req.user.id]);
    res.status(201).json({ message: 'Withdrawal successful', reference, new_balance_cents: Number(updated.rows[0].balance_cents) });
  }
);

// ---------- TRANSACTION HISTORY ----------
router.get('/transactions', async (req, res) => {
  const result = await query(
    `SELECT t.*, 
       su.full_name AS sender_name, su.email AS sender_email,
       ru.full_name AS receiver_name, ru.email AS receiver_email
     FROM transactions t
     LEFT JOIN users su ON su.id = t.sender_id
     LEFT JOIN users ru ON ru.id = t.receiver_id
     WHERE t.sender_id = $1 OR t.receiver_id = $1
     ORDER BY t.created_at DESC
     LIMIT 200`,
    [req.user.id]
  );

  const transactions = result.rows.map(t => ({
    ...t,
    amount_cents: Number(t.amount_cents),
    direction: t.sender_id === req.user.id ? 'debit' : 'credit'
  }));

  res.json({ transactions });
});

// ---------- PAYMENT METHODS ----------
router.get('/payment-methods', async (req, res) => {
  const result = await query(
    'SELECT * FROM payment_methods WHERE user_id = $1 ORDER BY is_default DESC, created_at DESC',
    [req.user.id]
  );
  res.json({ payment_methods: result.rows });
});

router.post(
  '/payment-methods',
  [body('type').isIn(['card', 'bank']), body('label').notEmpty(), body('last4').isLength({ min: 4, max: 4 })],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ error: errors.array()[0].msg });

    const { type, label, last4, is_default } = req.body;
    if (is_default) {
      await query('UPDATE payment_methods SET is_default = FALSE WHERE user_id = $1', [req.user.id]);
    }
    const result = await query(
      'INSERT INTO payment_methods (user_id, type, label, last4, is_default) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [req.user.id, type, label, last4, !!is_default]
    );
    res.status(201).json({ payment_method: result.rows[0] });
  }
);

router.delete('/payment-methods/:id', async (req, res) => {
  const result = await query('SELECT * FROM payment_methods WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
  if (!result.rows.length) return res.status(404).json({ error: 'Payment method not found' });
  await query('DELETE FROM payment_methods WHERE id = $1', [req.params.id]);
  res.json({ message: 'Removed' });
});

// ---------- SUPPORT TICKETS (user side) ----------
router.get('/tickets', async (req, res) => {
  const result = await query('SELECT * FROM support_tickets WHERE user_id = $1 ORDER BY created_at DESC', [req.user.id]);
  res.json({ tickets: result.rows });
});

router.post(
  '/tickets',
  [body('subject').notEmpty(), body('message').notEmpty()],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ error: 'Subject and message are required' });

    const result = await query(
      'INSERT INTO support_tickets (user_id, subject, message) VALUES ($1, $2, $3) RETURNING *',
      [req.user.id, req.body.subject, req.body.message]
    );
    res.status(201).json({ ticket: result.rows[0] });
  }
);

module.exports = router;
