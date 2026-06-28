// api.js — shared fetch helper + utilities for the user-facing app
const API_BASE = '/api';

function getToken() {
  return localStorage.getItem('payclone_token');
}
function setToken(token) {
  localStorage.setItem('payclone_token', token);
}
function clearToken() {
  localStorage.removeItem('payclone_token');
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  const token = getToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function requireAuth() {
  if (!getToken()) {
    window.location.href = '/app/login.html';
  }
}

function logout() {
  clearToken();
  window.location.href = '/app/login.html';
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

function initials(name) {
  return name.split(' ').map(p => p[0]).slice(0, 2).join('').toUpperCase();
}
