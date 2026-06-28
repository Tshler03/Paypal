// api.js — shared fetch helper + utilities for the admin panel
const API_BASE = '/api/admin';

function getToken() { return localStorage.getItem('payclone_admin_token'); }
function setToken(t) { localStorage.setItem('payclone_admin_token', t); }
function clearToken() { localStorage.removeItem('payclone_admin_token'); }
function getAdmin() { try { return JSON.parse(localStorage.getItem('payclone_admin_user') || 'null'); } catch { return null; } }
function setAdmin(a) { localStorage.setItem('payclone_admin_user', JSON.stringify(a)); }

async function api(path, { method = 'GET', body, base = API_BASE } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  const token = getToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function requireAuth() {
  if (!getToken()) window.location.href = '/admin/login.html';
}
function logout() {
  clearToken();
  localStorage.removeItem('payclone_admin_user');
  window.location.href = '/admin/login.html';
}

function formatMoney(cents, currency = 'USD') {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  const rem = String(abs % 100).padStart(2, '0');
  const symbol = currency === 'USD' ? '$' : currency + ' ';
  return `${sign}${symbol}${dollars.toLocaleString()}.${rem}`;
}
function formatDate(isoString) {
  const d = new Date(isoString + (isoString.includes('Z') ? '' : 'Z'));
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}
function showToast(message, type = 'default') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}
function escapeHtml(s) {
  const div = document.createElement('div');
  div.textContent = s == null ? '' : s;
  return div.innerHTML;
}
function debounce(fn, ms = 350) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}
