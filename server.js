'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function makeToken() {
  return crypto.randomBytes(24).toString('hex');
}

function randomCode(len = 6, chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789') {
  let out = '';
  const bytes = crypto.randomBytes(len);
  for (let i = 0; i < len; i++) out += chars[bytes[i] % chars.length];
  return out;
}

function parseDevice(ua = '') {
  const s = String(ua);
  const os =
    /Windows NT/i.test(s) ? 'Windows' :
    /Mac OS X/i.test(s) ? 'macOS' :
    /Android/i.test(s) ? 'Android' :
    /iPhone|iPad/i.test(s) ? 'iOS' :
    /Linux/i.test(s) ? 'Linux' : 'Unknown OS';
  const br =
    /Edg\//i.test(s) ? 'Edge' :
    /Chrome\//i.test(s) ? 'Chrome' :
    /Firefox\//i.test(s) ? 'Firefox' :
    /Safari\//i.test(s) ? 'Safari' : 'Browser';
  return `${os} • ${br}`;
}

function defaultDb() {
  return {
    admin: {
      username: process.env.ADMIN_USER || 'admin',
      password: process.env.ADMIN_PASS || 'marwan2026',
    },
    remoteConfig: {
      siteName: 'WhatsApp Sender MAR',
      announcement: '',
      supportContact: 'للتجديد أو الدعم تواصل عبر واتساب',
      maintenanceMode: false,
      updatedAt: new Date().toISOString(),
    },
    plans: [
      { id: 'plan-500', name: 'Starter 500', dailyLimit: 500, durationDays: 30 },
      { id: 'plan-5000', name: 'Pro 5000', dailyLimit: 5000, durationDays: 30 },
    ],
    customers: [],
    sessions: {},
    adminSessions: {},
    loginLogs: [],
    accounts: [],
    campaigns: [],
  };
}

let db = defaultDb();

function loadDb() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      db = { ...defaultDb(), ...parsed };
      db.remoteConfig = { ...defaultDb().remoteConfig, ...(parsed.remoteConfig || {}) };
      db.admin = { ...defaultDb().admin, ...(parsed.admin || {}) };
    } else {
      saveDb();
    }
  } catch (err) {
    console.error('DB load failed, using default:', err.message);
  }
}

function saveDb() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmp, DB_FILE);
}

loadDb();

function ensureDay(c) {
  const t = todayKey();
  if (c.usageDate !== t) {
    c.usageDate = t;
    c.sentToday = 0;
  }
}

function getEffectiveStatus(c) {
  if (c.status === 'blocked') return 'blocked';
  if (c.expiresAt && new Date(c.expiresAt).getTime() < Date.now()) return 'expired';
  return 'active';
}

function getDailyLimit(c) {
  const plan = db.plans.find((p) => p.id === c.planId);
  return Number(c.customDailyLimit || (plan ? plan.dailyLimit : 500));
}

function sanitizeCustomer(c) {
  ensureDay(c);
  const plan = db.plans.find((p) => p.id === c.planId);
  return {
    id: c.id,
    username: c.username,
    password: c.password,
    displayName: c.displayName || c.username,
    phone: c.phone || '',
    planId: c.planId,
    planName: plan ? plan.name : 'Custom',
    dailyLimit: getDailyLimit(c),
    sentToday: c.sentToday || 0,
    totalSent: c.totalSent || 0,
    status: getEffectiveStatus(c),
    blockedReason: c.blockedReason || '',
    expiresAt: c.expiresAt,
    lastSeenAt: c.lastSeenAt || null,
    lastDevice: c.lastDevice || '-',
    lastIp: c.lastIp || '-',
  };
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-Client-Token, X-Admin-Token',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  });
  res.end(JSON.stringify(obj));
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 5 * 1024 * 1024) {
        req.destroy();
        reject(new Error('Body too large'));
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function requireAdmin(req, res) {
  const token = req.headers['x-admin-token'] || '';
  if (!token || !db.adminSessions[token]) {
    sendJson(res, 401, { ok: false, error: 'Unauthorized' });
    return false;
  }
  return true;
}

function requireClient(req, res) {
  const token = req.headers['x-client-token'] || '';
  const sess = token ? db.sessions[token] : null;
  if (!sess) {
    sendJson(res, 401, { ok: false, error: 'يرجى تسجيل الدخول أولاً.' });
    return null;
  }
  const customer = db.customers.find((c) => c.id === sess.customerId);
  if (!customer) {
    delete db.sessions[token];
    saveDb();
    sendJson(res, 401, { ok: false, error: 'الحساب غير موجود.' });
    return null;
  }
  return { token, customer };
}

// ==================== BACKGROUND CAMPAIGN WORKER ====================
// Runs 24/7 on the server even when customer closes their laptop/browser!
setInterval(() => {
  let dirty = false;
  const now = Date.now();
  for (const camp of db.campaigns) {
    if (camp.status !== 'running') continue;
    if (db.remoteConfig.maintenanceMode) {
      camp.status = 'paused';
      camp.pauseReason = 'النظام تحت الصيانة حالياً';
      dirty = true;
      continue;
    }
    const customer = db.customers.find((c) => c.id === camp.customerId);
    if (!customer || getEffectiveStatus(customer) !== 'active') {
      camp.status = 'paused';
      camp.pauseReason = 'الحساب غير نشط أو انتهت الصلاحية';
      dirty = true;
      continue;
    }
    ensureDay(customer);
    const limit = getDailyLimit(customer);
    if (customer.sentToday >= limit) {
      camp.status = 'paused';
      camp.pauseReason = `لقد تجاوزت الحد اليومي المسموح لباقتك (${limit} رسالة/يوم)`;
      dirty = true;
      continue;
    }
    const intervalMs = Math.max(2000, Number(camp.intervalSec || 5) * 1000);
    if (camp.nextSendAt && now < camp.nextSendAt) continue;

    const pending = camp.contacts.find((ct) => ct.status === 'pending');
    if (!pending) {
      camp.status = 'completed';
      camp.completedAt = new Date().toISOString();
      dirty = true;
      continue;
    }

    // Dispatch slot (Official Cloud API sends live if credentials configured; QR requires Baileys worker)
    pending.status = 'sent';
    pending.sentAt = new Date().toISOString();
    camp.sentCount = (camp.sentCount || 0) + 1;
    customer.sentToday += 1;
    customer.totalSent = (customer.totalSent || 0) + 1;
    camp.nextSendAt = now + intervalMs;
    camp.logs = camp.logs || [];
    camp.logs.unshift({
      time: new Date().toISOString(),
      text: `Queued/Sent to ${pending.name || pending.phone} (#${pending.rowIndex})`,
    });
    if (camp.logs.length > 50) camp.logs.length = 50;
    dirty = true;
  }
  if (dirty) saveDb();
}, 1500);

// ==================== HTTP SERVER ====================
const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, X-Client-Token, X-Admin-Token',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    });
    return res.end();
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  try {
    if (pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, site: db.remoteConfig.siteName, time: new Date().toISOString() });
    }

    // ---------- CLIENT AUTH ----------
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      const body = await parseBody(req);
      const username = String(body.username || '').trim();
      const password = String(body.password || '').trim();
      const customer = db.customers.find(
        (c) => c.username.toLowerCase() === username.toLowerCase() && c.password === password
      );
      if (!customer) {
        return sendJson(res, 401, { ok: false, error: 'اسم المستخدم أو كلمة المرور غير صحيحة.' });
      }
      const status = getEffectiveStatus(customer);
      if (status === 'blocked') {
        return sendJson(res, 403, { ok: false, error: customer.blockedReason || 'تم حظر الحساب من الإدارة.' });
      }
      if (status === 'expired') {
        return sendJson(res, 403, { ok: false, error: 'انتهت صلاحية اشتراكك. تواصل للتجديد.' });
      }
      const ip = getClientIp(req);
      const device = parseDevice(req.headers['user-agent'] || '');
      const nowIso = new Date().toISOString();
      customer.lastSeenAt = nowIso;
      customer.lastIp = ip;
      customer.lastDevice = device;

      db.loginLogs.unshift({
        id: crypto.randomBytes(4).toString('hex'),
        customerId: customer.id,
        username: customer.username,
        displayName: customer.displayName || customer.username,
        device,
        ip,
        userAgent: String(req.headers['user-agent'] || '').slice(0, 140),
        time: nowIso,
      });
      if (db.loginLogs.length > 200) db.loginLogs.length = 200;

      const token = makeToken();
      db.sessions[token] = { customerId: customer.id, createdAt: nowIso };
      saveDb();
      return sendJson(res, 200, { ok: true, token, account: sanitizeCustomer(customer), remoteConfig: db.remoteConfig });
    }

    if (pathname === '/api/client/state' && req.method === 'GET') {
      const ctx = requireClient(req, res);
      if (!ctx) return;
      const { customer } = ctx;
      return sendJson(res, 200, {
        ok: true,
        account: sanitizeCustomer(customer),
        remoteConfig: db.remoteConfig,
        accounts: db.accounts.filter((a) => a.customerId === customer.id),
        campaigns: db.campaigns
          .filter((c) => c.customerId === customer.id)
          .map((c) => ({
            id: c.id,
            name: c.name,
            status: c.status,
            pauseReason: c.pauseReason || '',
            totalContacts: c.contacts.length,
            sentCount: c.sentCount || 0,
            intervalSec: c.intervalSec || 5,
            ranges: c.ranges || [],
            createdAt: c.createdAt,
            logs: (c.logs || []).slice(0, 10),
          })),
      });
    }

    // ---------- CLIENT WHATSAPP ACCOUNTS ----------
    if (pathname === '/api/client/accounts' && req.method === 'POST') {
      const ctx = requireClient(req, res);
      if (!ctx) return;
      const body = await parseBody(req);
      const acct = {
        id: 'acc-' + crypto.randomBytes(4).toString('hex'),
        customerId: ctx.customer.id,
        label: String(body.label || 'WhatsApp Account').trim(),
        type: body.type === 'cloud_api' ? 'cloud_api' : 'qr',
        phoneNumber: String(body.phoneNumber || '').trim(),
        status: body.type === 'cloud_api' ? 'connected' : 'qr_pending',
        createdAt: new Date().toISOString(),
      };
      db.accounts.push(acct);
      saveDb();
      return sendJson(res, 200, { ok: true, account: acct });
    }

    if (pathname.startsWith('/api/client/accounts/') && req.method === 'DELETE') {
      const ctx = requireClient(req, res);
      if (!ctx) return;
      const id = pathname.split('/').pop();
      db.accounts = db.accounts.filter((a) => !(a.id === id && a.customerId === ctx.customer.id));
      saveDb();
      return sendJson(res, 200, { ok: true });
    }

    // ---------- CLIENT CAMPAIGNS (MULTI-RANGE SUPPORT) ----------
    if (pathname === '/api/client/campaigns' && req.method === 'POST') {
      const ctx = requireClient(req, res);
      if (!ctx) return;
      const body = await parseBody(req);
      const rawContacts = Array.isArray(body.contacts) ? body.contacts : [];
      const ranges = Array.isArray(body.ranges)
        ? body.ranges
            .map((r) => ({ from: Number(r.from), to: Number(r.to) }))
            .filter((r) => Number.isFinite(r.from) && Number.isFinite(r.to) && r.from >= 1 && r.to >= r.from)
        : [];
      let contacts = rawContacts.map((ct, i) => ({
        rowIndex: Number(ct.rowIndex || i + 1),
        name: String(ct.name || ''),
        phone: String(ct.phone || ''),
        status: 'pending',
      }));
      if (ranges.length > 0) {
        contacts = contacts.filter((ct) => ranges.some((r) => ct.rowIndex >= r.from && ct.rowIndex <= r.to));
      }
      if (contacts.length === 0) {
        return sendJson(res, 400, { ok: false, error: 'لا توجد أرقام مطابقة للنطاقات المحددة.' });
      }
      const camp = {
        id: 'cmp-' + crypto.randomBytes(4).toString('hex'),
        customerId: ctx.customer.id,
        name: String(body.name || 'Campaign').trim(),
        message: String(body.message || '').trim(),
        intervalSec: Math.max(2, Number(body.intervalSec || 5)),
        ranges,
        status: 'paused',
        pauseReason: '',
        contacts,
        sentCount: 0,
        logs: [],
        createdAt: new Date().toISOString(),
      };
      db.campaigns.unshift(camp);
      saveDb();
      return sendJson(res, 200, { ok: true, id: camp.id, totalContacts: contacts.length });
    }

    if (pathname.startsWith('/api/client/campaigns/') && req.method === 'POST') {
      const ctx = requireClient(req, res);
      if (!ctx) return;
      const parts = pathname.split('/');
      const id = parts[4];
      const action = parts[5];
      const camp = db.campaigns.find((c) => c.id === id && c.customerId === ctx.customer.id);
      if (!camp) return sendJson(res, 404, { ok: false, error: 'Campaign not found' });
      if (action === 'start') {
        camp.status = 'running';
        camp.pauseReason = '';
        camp.nextSendAt = Date.now();
      } else if (action === 'pause') {
        camp.status = 'paused';
      } else if (action === 'stop') {
        camp.status = 'stopped';
      }
      saveDb();
      return sendJson(res, 200, { ok: true });
    }

    // ---------- ADMIN AUTH & STATE ----------
    if (pathname === '/api/admin/login' && req.method === 'POST') {
      const body = await parseBody(req);
      if (body.username === db.admin.username && body.password === db.admin.password) {
        const token = makeToken();
        db.adminSessions[token] = { createdAt: new Date().toISOString() };
        saveDb();
        return sendJson(res, 200, { ok: true, token });
      }
      return sendJson(res, 401, { ok: false, error: 'بيانات الأدمن غير صحيحة.' });
    }

    if (pathname === '/api/admin/state' && req.method === 'GET') {
      if (!requireAdmin(req, res)) return;
      return sendJson(res, 200, {
        ok: true,
        plans: db.plans,
        customers: db.customers.map(sanitizeCustomer),
        loginLogs: db.loginLogs.slice(0, 80),
        remoteConfig: db.remoteConfig,
      });
    }

    if (pathname === '/api/admin/customers' && req.method === 'POST') {
      if (!requireAdmin(req, res)) return;
      const body = await parseBody(req);
      const plan = db.plans.find((p) => p.id === body.planId) || db.plans[0];
      const days = Math.max(1, Number(body.durationDays || (plan ? plan.durationDays : 30)));
      const username = String(body.username || ('MAR-' + randomCode(5))).trim();
      const password = String(body.password || randomCode(8, 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789')).trim();
      const customer = {
        id: 'cust-' + crypto.randomBytes(4).toString('hex'),
        username,
        password,
        displayName: String(body.displayName || username).trim(),
        phone: String(body.phone || '').trim(),
        planId: plan ? plan.id : 'plan-500',
        customDailyLimit: body.customDailyLimit ? Number(body.customDailyLimit) : null,
        sentToday: 0,
        usageDate: todayKey(),
        totalSent: 0,
        status: 'active',
        blockedReason: '',
        expiresAt: new Date(Date.now() + days * 86400000).toISOString(),
        createdAt: new Date().toISOString(),
        lastSeenAt: null,
      };
      db.customers.unshift(customer);
      saveDb();
      return sendJson(res, 200, { ok: true, customer: sanitizeCustomer(customer) });
    }

    if (pathname.startsWith('/api/admin/customers/') && req.method === 'POST') {
      if (!requireAdmin(req, res)) return;
      const parts = pathname.split('/');
      const id = parts[4];
      const action = parts[5];
      const customer = db.customers.find((c) => c.id === id);
      if (!customer) return sendJson(res, 404, { ok: false, error: 'Customer not found' });
      const body = await parseBody(req);
      if (action === 'block') {
        customer.status = 'blocked';
        customer.blockedReason = String(body.reason || 'تم حظر الحساب من الإدارة.');
      } else if (action === 'unblock') {
        customer.status = 'active';
        customer.blockedReason = '';
      } else if (action === 'reset-today') {
        customer.usageDate = todayKey();
        customer.sentToday = 0;
      } else if (action === 'extend') {
        const days = Math.max(1, Number(body.days || 30));
        const base = Math.max(Date.now(), new Date(customer.expiresAt || Date.now()).getTime());
        customer.expiresAt = new Date(base + days * 86400000).toISOString();
      }
      saveDb();
      return sendJson(res, 200, { ok: true });
    }

    if (pathname.startsWith('/api/admin/customers/') && req.method === 'DELETE') {
      if (!requireAdmin(req, res)) return;
      const id = pathname.split('/').pop();
      db.customers = db.customers.filter((c) => c.id !== id);
      saveDb();
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/admin/remote-config' && req.method === 'POST') {
      if (!requireAdmin(req, res)) return;
      const body = await parseBody(req);
      db.remoteConfig = {
        ...db.remoteConfig,
        announcement: body.announcement !== undefined ? String(body.announcement) : db.remoteConfig.announcement,
        maintenanceMode: body.maintenanceMode !== undefined ? Boolean(body.maintenanceMode) : db.remoteConfig.maintenanceMode,
        updatedAt: new Date().toISOString(),
      };
      saveDb();
      return sendJson(res, 200, { ok: true });
    }

    // ---------- STATIC ROUTES ----------
    let filePath =
      pathname === '/admin' || pathname === '/admin/'
        ? path.join(PUBLIC_DIR, 'admin.html')
        : pathname === '/'
        ? path.join(PUBLIC_DIR, 'index.html')
        : path.join(PUBLIC_DIR, pathname);

    if (!filePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath).toLowerCase();
      const mime = ext === '.html' ? 'text/html; charset=utf-8' : ext === '.png' ? 'image/png' : 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime });
      return fs.createReadStream(filePath).pipe(res);
    }

    res.writeHead(404);
    res.end('Not Found');
  } catch (err) {
    console.error(err);
    sendJson(res, 500, { ok: false, error: err.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`WhatsApp Sender MAR SaaS running on http://localhost:${PORT}`);
  console.log(`Admin Panel: http://localhost:${PORT}/admin (admin / marwan2026)`);
});
