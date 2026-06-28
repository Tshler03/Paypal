// api/index.js
// Single Express app, deployed as one Vercel serverless function.
// All requests to /api/* are routed here by vercel.json.
require('dotenv').config();
require('express-async-errors'); // patches Express so async handler rejections reach the error middleware below
const express = require('express');
const cors = require('cors');

const { ready } = require('./_lib/db');
const authRoutes = require('./_lib/routes/auth');
const userRoutes = require('./_lib/routes/user');
const adminAuthRoutes = require('./_lib/routes/adminAuth');
const adminRoutes = require('./_lib/routes/admin');

const app = express();

app.use(cors());
app.use(express.json());

// Make sure tables exist before handling any request. ensureSchema() uses
// CREATE TABLE IF NOT EXISTS, so this is safe and cheap to call repeatedly —
// it only actually does work the first time a given function instance runs it.
app.use(async (req, res, next) => {
  try {
    await ready();
    next();
  } catch (err) {
    console.error('DB SCHEMA INIT ERROR:', err);
    res.status(500).json({ error: 'Database is not reachable. Check DATABASE_URL.' });
  }
});

app.use('/api/auth', authRoutes);
app.use('/api/user', userRoutes);
app.use('/api/admin/auth', adminAuthRoutes);
app.use('/api/admin', adminRoutes);

app.get('/api/health', (req, res) => res.json({ status: 'ok', time: new Date().toISOString() }));

app.get('/api', (req, res) => {
  res.json({ message: 'PayClone API is running.' });
});

// Express error handler — important on Vercel so a thrown error doesn't leave
// the function instance in an undefined state (see Vercel's Express guidance).
app.use((err, req, res, next) => {
  console.error('UNHANDLED ERROR:', err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Internal server error' });
});

module.exports = app;
