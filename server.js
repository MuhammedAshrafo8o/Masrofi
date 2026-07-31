'use strict';

const express = require('express');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Keep API credentials out of source control while preserving `node server.js` startup.
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (!process.env[key]) process.env[key] = value;
  }
}

const app = express();
const requestedPort = Number(process.env.PORT);
const PORT = Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort <= 65535 ? requestedPort : 3100;
// Hostinger requires listen() to be called immediately when this entry module loads.
const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`My Money Tracker is running on port ${server.address().port}`);
});
const DB_PATH = process.env.FINANCE_DB_PATH || path.join(__dirname, 'finance.db');
const db = new Database(DB_PATH);

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

db.exec(`
  CREATE TABLE IF NOT EXISTS months (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    month_key TEXT NOT NULL UNIQUE CHECK(month_key GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
    income REAL NOT NULL DEFAULT 0 CHECK(income >= 0),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS budget_categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    month_key TEXT NOT NULL,
    name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 60),
    allocated_amount REAL NOT NULL DEFAULT 0 CHECK(allocated_amount >= 0),
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY(month_key) REFERENCES months(month_key) ON UPDATE CASCADE ON DELETE RESTRICT,
    UNIQUE(month_key, name COLLATE NOCASE)
  );

  CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    month_key TEXT NOT NULL,
    category_id INTEGER NOT NULL,
    amount REAL NOT NULL CHECK(amount > 0),
    note TEXT NOT NULL DEFAULT '' CHECK(length(note) <= 300),
    transaction_date TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY(month_key) REFERENCES months(month_key) ON UPDATE CASCADE ON DELETE RESTRICT,
    FOREIGN KEY(category_id) REFERENCES budget_categories(id) ON UPDATE CASCADE ON DELETE RESTRICT
  );

  CREATE INDEX IF NOT EXISTS idx_categories_month ON budget_categories(month_key);
  CREATE INDEX IF NOT EXISTS idx_transactions_month_date ON transactions(month_key, transaction_date DESC);
  CREATE INDEX IF NOT EXISTS idx_transactions_category ON transactions(category_id);

  CREATE TABLE IF NOT EXISTS wealth_assets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 100),
    asset_type TEXT NOT NULL CHECK(asset_type IN ('cash','bank','foreign_currency','gold','investment','other')),
    amount REAL,
    currency TEXT,
    gold_karat INTEGER,
    gold_grams REAL,
    manual_value_egp REAL,
    notes TEXT NOT NULL DEFAULT '' CHECK(length(notes) <= 500),
    active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS rates_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rate_key TEXT NOT NULL UNIQUE,
    rate_value REAL NOT NULL CHECK(rate_value > 0),
    source TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

const defaultSettings = {
  theme: 'system',
  currency: 'EGP',
  daily_allowance_mode: 'remaining_days',
  rates_refresh_hours: '1',
  last_active_month: '',
  manual_rates_enabled: 'false',
  manual_usd_egp: '',
  manual_gold24_egp: ''
};

const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
for (const [key, value] of Object.entries(defaultSettings)) insertSetting.run(key, value);

app.disable('x-powered-by');
app.use(express.json({ limit: '10mb' }));

const nowIso = () => new Date().toISOString();
const currentMonthKey = () => {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
};
const localDateKey = () => {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};
const previousMonthKey = monthKey => {
  const [year, month] = monthKey.split('-').map(Number);
  const date = new Date(year, month - 2, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
};

function apiError(status, message, details) {
  const error = new Error(message);
  error.status = status;
  error.details = details;
  return error;
}

function assertMonthKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) {
    throw apiError(400, 'صيغة الشهر غير صحيحة. استخدم YYYY-MM.');
  }
  return value;
}

function assertDateKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])-([0-2]\d|3[01])$/.test(value)) {
    throw apiError(400, 'صيغة التاريخ غير صحيحة. استخدم YYYY-MM-DD.');
  }
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    throw apiError(400, 'التاريخ غير موجود.');
  }
  return value;
}

function cleanText(value, field, min, max) {
  const text = String(value ?? '').trim();
  if (text.length < min || text.length > max) {
    throw apiError(400, `${field} يجب أن يكون بين ${min} و${max} حرف.`);
  }
  return text;
}

function finiteNumber(value, field, min, max) {
  if (value === '' || value === null || value === undefined) throw apiError(400, `${field} مطلوب.`);
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) {
    throw apiError(400, `${field} يجب أن يكون رقمًا بين ${min} و${max}.`);
  }
  return number;
}

function integerId(value, field = 'المعرّف') {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw apiError(400, `${field} غير صحيح.`);
  return number;
}

function ensureMonth(monthKey) {
  assertMonthKey(monthKey);
  db.prepare('INSERT OR IGNORE INTO months (month_key, income) VALUES (?, 0)').run(monthKey);
  return db.prepare('SELECT * FROM months WHERE month_key = ?').get(monthKey);
}

function getSetting(key) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
}

function setSetting(key, value) {
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`).run(key, String(value));
}

function categoryRows(monthKey) {
  return db.prepare(`
    SELECT c.id, c.month_key AS monthKey, c.name, c.allocated_amount AS allocatedAmount,
      c.sort_order AS sortOrder, COALESCE(SUM(t.amount), 0) AS spent
    FROM budget_categories c
    LEFT JOIN transactions t ON t.category_id = c.id
    WHERE c.month_key = ?
    GROUP BY c.id
    ORDER BY c.sort_order, c.id
  `).all(monthKey).map(row => {
    const remaining = row.allocatedAmount - row.spent;
    const usagePercentage = row.allocatedAmount > 0
      ? (row.spent / row.allocatedAmount) * 100
      : (row.spent > 0 ? null : 0);
    return { ...row, remaining, usagePercentage, exceeded: remaining < 0 };
  });
}

function transactionRows(filters = {}) {
  const where = [];
  const params = {};
  if (filters.month) { assertMonthKey(filters.month); where.push('t.month_key = @month'); params.month = filters.month; }
  if (filters.categoryId) { params.categoryId = integerId(filters.categoryId, 'البند'); where.push('t.category_id = @categoryId'); }
  if (filters.dateFrom) { params.dateFrom = assertDateKey(filters.dateFrom); where.push('t.transaction_date >= @dateFrom'); }
  if (filters.dateTo) { params.dateTo = assertDateKey(filters.dateTo); where.push('t.transaction_date <= @dateTo'); }
  if (filters.search) {
    params.search = `%${String(filters.search).trim().slice(0, 100)}%`;
    where.push("t.note LIKE @search ESCAPE '\\'");
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return db.prepare(`
    SELECT t.id, t.month_key AS monthKey, t.category_id AS categoryId, c.name AS categoryName,
      t.amount, t.note, t.transaction_date AS transactionDate, t.created_at AS createdAt,
      t.updated_at AS updatedAt
    FROM transactions t JOIN budget_categories c ON c.id = t.category_id
    ${clause}
    ORDER BY t.transaction_date DESC, t.id DESC
  `).all(params);
}

function daysRemainingIncludingToday(monthKey) {
  const today = new Date();
  const todayMonth = currentMonthKey();
  const [year, month] = monthKey.split('-').map(Number);
  const daysInMonth = new Date(year, month, 0).getDate();
  if (monthKey === todayMonth) return daysInMonth - today.getDate() + 1;
  if (monthKey > todayMonth) return daysInMonth;
  return 0;
}

function dashboardData(monthKey) {
  assertMonthKey(monthKey);
  const month = db.prepare('SELECT * FROM months WHERE month_key = ?').get(monthKey);
  const income = month?.income || 0;
  const categories = categoryRows(monthKey);
  const totalAllocated = categories.reduce((sum, item) => sum + item.allocatedAmount, 0);
  const totalSpent = categories.reduce((sum, item) => sum + item.spent, 0);
  const remainingIncome = income - totalSpent;
  const remainingDays = daysRemainingIncludingToday(monthKey);
  const spendingByCategory = categories.filter(item => item.spent > 0).map(item => ({
    categoryId: item.id, name: item.name, amount: item.spent
  }));
  const topCategories = [...categories]
    .filter(item => item.spent > 0)
    .sort((a, b) => {
      const aRatio = a.allocatedAmount > 0 ? a.spent / a.allocatedAmount : Infinity;
      const bRatio = b.allocatedAmount > 0 ? b.spent / b.allocatedAmount : Infinity;
      return bRatio - aRatio || b.spent - a.spent;
    }).slice(0, 3);
  return {
    month: monthKey,
    exists: Boolean(month),
    income,
    totalAllocated,
    unallocated: income - totalAllocated,
    totalSpent,
    remainingIncome,
    availableToday: remainingDays ? Math.max(0, remainingIncome / remainingDays) : 0,
    remainingDays,
    savings: remainingIncome,
    savingsRate: income > 0 ? (remainingIncome / income) * 100 : 0,
    transactionCount: db.prepare('SELECT COUNT(*) AS count FROM transactions WHERE month_key = ?').get(monthKey).count,
    categories,
    topCategories,
    recentTransactions: transactionRows({ month: monthKey }).slice(0, 5),
    spendingByCategory
  };
}

function monthArchiveRows() {
  const months = db.prepare('SELECT month_key AS monthKey FROM months ORDER BY month_key DESC').all();
  return months.map(({ monthKey }) => {
    const current = dashboardData(monthKey);
    const previousKey = previousMonthKey(monthKey);
    const previousExists = db.prepare('SELECT 1 FROM months WHERE month_key = ?').get(previousKey);
    const previous = previousExists ? dashboardData(previousKey) : null;
    return {
      monthKey,
      income: current.income,
      spent: current.totalSpent,
      remaining: current.remainingIncome,
      savingsRate: current.savingsRate,
      transactionCount: current.transactionCount,
      topCategory: [...current.categories].sort((a, b) => b.spent - a.spent)[0]?.name || null,
      previousMonth: previous ? {
        monthKey: previousKey,
        spentDifference: current.totalSpent - previous.totalSpent,
        savingsDifference: current.remainingIncome - previous.remainingIncome
      } : null
    };
  });
}

app.get('/api/months', (req, res) => res.json(monthArchiveRows()));

app.get('/api/months/:monthKey', (req, res) => {
  const monthKey = assertMonthKey(req.params.monthKey);
  res.json({ ...dashboardData(monthKey), transactions: transactionRows({ month: monthKey }) });
});

app.put('/api/months/:monthKey/income', (req, res) => {
  const monthKey = assertMonthKey(req.params.monthKey);
  const income = finiteNumber(req.body.income, 'الدخل', 0, 1_000_000_000);
  ensureMonth(monthKey);
  db.prepare("UPDATE months SET income = ?, updated_at = datetime('now') WHERE month_key = ?").run(income, monthKey);
  res.json(dashboardData(monthKey));
});

app.post('/api/months/:targetMonth/copy-budget', (req, res) => {
  const targetMonth = assertMonthKey(req.params.targetMonth);
  const sourceMonth = assertMonthKey(req.body.sourceMonth || previousMonthKey(targetMonth));
  if (sourceMonth === targetMonth) throw apiError(400, 'لا يمكن نسخ الميزانية إلى نفس الشهر.');
  const mode = req.body.mode;
  if (!['replace', 'merge'].includes(mode)) throw apiError(400, 'اختر الاستبدال أو الدمج.');
  const sourceCategories = db.prepare('SELECT name, allocated_amount, sort_order FROM budget_categories WHERE month_key = ? ORDER BY sort_order, id').all(sourceMonth);
  if (!sourceCategories.length) throw apiError(404, 'الشهر المصدر لا يحتوي على بنود ميزانية.');
  const sourceIncome = db.prepare('SELECT income FROM months WHERE month_key = ?').get(sourceMonth)?.income || 0;

  const copy = db.transaction(() => {
    ensureMonth(targetMonth);
    if (mode === 'replace') {
      const linked = db.prepare(`SELECT COUNT(*) AS count FROM transactions t
        JOIN budget_categories c ON c.id = t.category_id WHERE c.month_key = ?`).get(targetMonth).count;
      if (linked) throw apiError(409, 'لا يمكن استبدال البنود لأن الشهر يحتوي على مصروفات. احذف أو انقل المصروفات أولًا.');
      db.prepare('DELETE FROM budget_categories WHERE month_key = ?').run(targetMonth);
    }
    const insert = db.prepare(`INSERT OR IGNORE INTO budget_categories
      (month_key, name, allocated_amount, sort_order) VALUES (?, ?, ?, ?)`);
    let inserted = 0;
    for (const category of sourceCategories) {
      inserted += insert.run(targetMonth, category.name, category.allocated_amount, category.sort_order).changes;
    }
    if (req.body.copyIncome === true) {
      db.prepare("UPDATE months SET income = ?, updated_at = datetime('now') WHERE month_key = ?").run(sourceIncome, targetMonth);
    }
    return inserted;
  });
  const inserted = copy();
  res.json({ message: 'تم نسخ الميزانية.', inserted, dashboard: dashboardData(targetMonth) });
});

app.get('/api/months/:monthKey/categories', (req, res) => {
  res.json(categoryRows(assertMonthKey(req.params.monthKey)));
});

app.post('/api/months/:monthKey/categories', (req, res) => {
  const monthKey = assertMonthKey(req.params.monthKey);
  const name = cleanText(req.body.name, 'اسم البند', 1, 60);
  const allocated = finiteNumber(req.body.allocatedAmount, 'المبلغ المخصص', 0, 1_000_000_000);
  ensureMonth(monthKey);
  const sortOrder = db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS value FROM budget_categories WHERE month_key = ?').get(monthKey).value;
  try {
    const result = db.prepare('INSERT INTO budget_categories (month_key, name, allocated_amount, sort_order) VALUES (?, ?, ?, ?)')
      .run(monthKey, name, allocated, sortOrder);
    res.status(201).json(categoryRows(monthKey).find(item => item.id === Number(result.lastInsertRowid)));
  } catch (error) {
    if (String(error.code).includes('SQLITE_CONSTRAINT_UNIQUE')) throw apiError(409, 'يوجد بند بنفس الاسم في هذا الشهر.');
    throw error;
  }
});

app.put('/api/categories/:id', (req, res) => {
  const id = integerId(req.params.id);
  const existing = db.prepare('SELECT * FROM budget_categories WHERE id = ?').get(id);
  if (!existing) throw apiError(404, 'البند غير موجود.');
  const name = cleanText(req.body.name, 'اسم البند', 1, 60);
  const allocated = finiteNumber(req.body.allocatedAmount, 'المبلغ المخصص', 0, 1_000_000_000);
  try {
    db.prepare("UPDATE budget_categories SET name = ?, allocated_amount = ?, updated_at = datetime('now') WHERE id = ?")
      .run(name, allocated, id);
  } catch (error) {
    if (String(error.code).includes('SQLITE_CONSTRAINT_UNIQUE')) throw apiError(409, 'يوجد بند بنفس الاسم في هذا الشهر.');
    throw error;
  }
  res.json(categoryRows(existing.month_key).find(item => item.id === id));
});

app.delete('/api/categories/:id', (req, res) => {
  const id = integerId(req.params.id);
  const category = db.prepare('SELECT * FROM budget_categories WHERE id = ?').get(id);
  if (!category) throw apiError(404, 'البند غير موجود.');
  const count = db.prepare('SELECT COUNT(*) AS count FROM transactions WHERE category_id = ?').get(id).count;
  const mode = req.body?.mode || 'block';
  if (count && mode === 'block') {
    return res.status(409).json({ error: 'البند مرتبط بمصروفات.', code: 'CATEGORY_HAS_TRANSACTIONS', transactionCount: count });
  }
  const remove = db.transaction(() => {
    if (count && mode === 'transfer') {
      const targetId = integerId(req.body.targetCategoryId, 'البند البديل');
      const target = db.prepare('SELECT * FROM budget_categories WHERE id = ?').get(targetId);
      if (!target || target.month_key !== category.month_key || target.id === id) {
        throw apiError(400, 'البند البديل يجب أن يكون بندًا آخر من نفس الشهر.');
      }
      db.prepare("UPDATE transactions SET category_id = ?, updated_at = datetime('now') WHERE category_id = ?").run(targetId, id);
    } else if (count && mode === 'delete-transactions') {
      if (req.body.confirm !== 'حذف') throw apiError(400, 'اكتب حذف للتأكيد الصريح.');
      db.prepare('DELETE FROM transactions WHERE category_id = ?').run(id);
    } else if (count) {
      throw apiError(400, 'اختر نقل المصروفات أو حذفها صراحة.');
    }
    db.prepare('DELETE FROM budget_categories WHERE id = ?').run(id);
  });
  remove();
  res.json({ message: 'تم حذف البند.', deletedTransactions: mode === 'delete-transactions' ? count : 0 });
});

app.get('/api/transactions', (req, res) => res.json(transactionRows(req.query)));

function normalizeTransaction(body) {
  const amount = finiteNumber(body.amount, 'المبلغ', 0.01, 1_000_000_000);
  const categoryId = integerId(body.categoryId, 'البند');
  const transactionDate = assertDateKey(body.transactionDate || localDateKey());
  const monthKey = transactionDate.slice(0, 7);
  const category = db.prepare('SELECT * FROM budget_categories WHERE id = ?').get(categoryId);
  if (!category) throw apiError(404, 'البند غير موجود.');
  if (category.month_key !== monthKey) {
    throw apiError(400, `البند المختار لا ينتمي إلى شهر الحركة ${monthKey}.`);
  }
  const note = cleanText(body.note ?? '', 'الوصف', 0, 300);
  return { amount, categoryId, transactionDate, monthKey, note };
}

app.post('/api/transactions', (req, res) => {
  const item = normalizeTransaction(req.body);
  ensureMonth(item.monthKey);
  const result = db.prepare(`INSERT INTO transactions (month_key, category_id, amount, note, transaction_date)
    VALUES (@monthKey, @categoryId, @amount, @note, @transactionDate)`).run(item);
  res.status(201).json(transactionRows({ month: item.monthKey }).find(row => row.id === Number(result.lastInsertRowid)));
});

app.put('/api/transactions/:id', (req, res) => {
  const id = integerId(req.params.id);
  if (!db.prepare('SELECT 1 FROM transactions WHERE id = ?').get(id)) throw apiError(404, 'المصروف غير موجود.');
  const item = normalizeTransaction(req.body);
  ensureMonth(item.monthKey);
  db.prepare(`UPDATE transactions SET month_key = @monthKey, category_id = @categoryId,
    amount = @amount, note = @note, transaction_date = @transactionDate, updated_at = datetime('now')
    WHERE id = @id`).run({ ...item, id });
  res.json(transactionRows({ month: item.monthKey }).find(row => row.id === id));
});

app.delete('/api/transactions/:id', (req, res) => {
  const result = db.prepare('DELETE FROM transactions WHERE id = ?').run(integerId(req.params.id));
  if (!result.changes) throw apiError(404, 'المصروف غير موجود.');
  res.json({ message: 'تم حذف المصروف.' });
});

app.get('/api/dashboard/:monthKey', (req, res) => res.json(dashboardData(assertMonthKey(req.params.monthKey))));

function getCachedRate(rateKey) {
  return db.prepare(`SELECT rate_key AS rateKey, rate_value AS rateValue, source, fetched_at AS fetchedAt
    FROM rates_cache WHERE rate_key = ?`).get(rateKey) || null;
}

function saveRate(rateKey, rateValue, source, fetchedAt = nowIso()) {
  const value = finiteNumber(rateValue, 'السعر', 0.000001, 1_000_000_000);
  db.prepare(`INSERT INTO rates_cache (rate_key, rate_value, source, fetched_at, updated_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(rate_key) DO UPDATE SET rate_value = excluded.rate_value, source = excluded.source,
      fetched_at = excluded.fetched_at, updated_at = datetime('now')`).run(rateKey, value, source, fetchedAt);
}

async function fetchJson(url, timeoutMs = 7000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchUsdEgpRate() {
  const apiKey = process.env.EXCHANGE_RATE_API_KEY;
  const defaultUrl = apiKey
    ? `https://v6.exchangerate-api.com/v6/${encodeURIComponent(apiKey)}/latest/USD`
    : 'https://open.er-api.com/v6/latest/USD';
  const data = await fetchJson(process.env.USD_RATE_URL || defaultUrl);
  if (data?.result === 'error') throw new Error(`ExchangeRate-API: ${data['error-type'] || 'unknown error'}`);
  const value = Number(data?.conversion_rates?.EGP ?? data?.rates?.EGP);
  if (!Number.isFinite(value) || value <= 0) throw new Error('Invalid USD/EGP response');
  return { value, source: apiKey ? 'ExchangeRate-API authenticated endpoint' : 'ExchangeRate-API open endpoint' };
}

async function fetchGold24PriceEgp(usdEgp) {
  const data = await fetchJson(process.env.GOLD_RATE_URL || 'https://api.gold-api.com/price/XAU');
  const ounceUsd = Number(data?.price);
  if (!Number.isFinite(ounceUsd) || ounceUsd <= 0) throw new Error('Invalid gold response');
  return { value: (ounceUsd / 31.1034768) * usdEgp, source: 'Gold-API XAU spot + USD/EGP' };
}

function rateState() {
  const manualEnabled = getSetting('manual_rates_enabled') === 'true';
  const cached = db.prepare(`SELECT rate_key AS rateKey, rate_value AS rateValue, source, fetched_at AS fetchedAt
    FROM rates_cache ORDER BY rate_key`).all();
  const byKey = Object.fromEntries(cached.map(item => [item.rateKey, item]));
  const manualUsd = Number(getSetting('manual_usd_egp'));
  const manualGold = Number(getSetting('manual_gold24_egp'));
  const effective = {};
  if (manualEnabled && manualUsd > 0) effective.USD_EGP = manualUsd;
  else if (byKey.USD_EGP) effective.USD_EGP = byKey.USD_EGP.rateValue;
  if (manualEnabled && manualGold > 0) effective.GOLD_24_EGP_GRAM = manualGold;
  else if (byKey.GOLD_24_EGP_GRAM) effective.GOLD_24_EGP_GRAM = byKey.GOLD_24_EGP_GRAM.rateValue;
  if (effective.GOLD_24_EGP_GRAM) {
    effective.GOLD_21_EGP_GRAM = effective.GOLD_24_EGP_GRAM * 21 / 24;
    effective.GOLD_18_EGP_GRAM = effective.GOLD_24_EGP_GRAM * 18 / 24;
  }
  const latestMs = cached.reduce((max, item) => Math.max(max, Date.parse(item.fetchedAt) || 0), 0);
  const refreshHours = Math.max(0.25, Number(getSetting('rates_refresh_hours')) || 1);
  return {
    rates: effective,
    cached,
    manualEnabled,
    manual: { USD_EGP: manualUsd > 0 ? manualUsd : null, GOLD_24_EGP_GRAM: manualGold > 0 ? manualGold : null },
    lastUpdated: latestMs ? new Date(latestMs).toISOString() : null,
    stale: !latestMs || Date.now() - latestMs > refreshHours * 3600000,
    refreshHours,
    hasEstimatedValues: !effective.USD_EGP || !effective.GOLD_24_EGP_GRAM
  };
}

let refreshPromise = null;
async function refreshRates(force = false) {
  const state = rateState();
  if (state.manualEnabled) return { ...state, message: 'الأسعار اليدوية مفعّلة.', usedCache: false };
  if (!force && !state.stale && state.rates.USD_EGP && state.rates.GOLD_24_EGP_GRAM) {
    return { ...state, message: 'الأسعار المحفوظة ما زالت حديثة.', usedCache: true };
  }
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    const errors = [];
    let usd = state.rates.USD_EGP;
    try {
      const result = await fetchUsdEgpRate();
      usd = result.value;
      saveRate('USD_EGP', result.value, result.source);
    } catch (error) {
      errors.push(`الدولار: ${error.message}`);
    }
    try {
      if (!usd) throw new Error('USD/EGP is unavailable');
      const result = await fetchGold24PriceEgp(usd);
      const timestamp = nowIso();
      saveRate('GOLD_24_EGP_GRAM', result.value, result.source, timestamp);
      // تحويل نظري حسب النقاء؛ سعر البيع المحلي قد يختلف بسبب المصنعية والسبريد.
      saveRate('GOLD_21_EGP_GRAM', result.value * 21 / 24, `${result.source} (purity conversion)`, timestamp);
      saveRate('GOLD_18_EGP_GRAM', result.value * 18 / 24, `${result.source} (purity conversion)`, timestamp);
    } catch (error) {
      errors.push(`الذهب: ${error.message}`);
    }
    const updated = rateState();
    return {
      ...updated,
      usedCache: errors.length > 0,
      message: errors.length ? 'تعذر تحديث بعض الأسعار؛ يتم استخدام آخر سعر محفوظ إن وجد.' : 'تم تحديث الأسعار.',
      errors
    };
  })();
  try { return await refreshPromise; } finally { refreshPromise = null; }
}

function normalizeAsset(body) {
  const name = cleanText(body.name, 'اسم الأصل', 1, 100);
  const type = String(body.assetType || '').trim();
  const supported = ['cash', 'bank', 'foreign_currency', 'gold', 'investment', 'other'];
  if (!supported.includes(type)) throw apiError(400, 'نوع الأصل غير مدعوم.');
  const notes = cleanText(body.notes ?? '', 'الملاحظات', 0, 500);
  const active = body.active === false || body.active === 0 ? 0 : 1;
  const item = { name, assetType: type, amount: null, currency: null, goldKarat: null, goldGrams: null, manualValueEgp: null, notes, active };
  if (['cash', 'bank', 'foreign_currency'].includes(type)) {
    item.amount = finiteNumber(body.amount, 'القيمة', 0, 1_000_000_000);
    item.currency = String(body.currency || 'EGP').toUpperCase();
    if (!['EGP', 'USD', 'EUR', 'SAR', 'AED'].includes(item.currency)) throw apiError(400, 'العملة غير مدعومة.');
  } else if (type === 'gold') {
    item.goldGrams = finiteNumber(body.goldGrams, 'عدد الجرامات', 0, 1_000_000);
    item.goldKarat = Number(body.goldKarat);
    if (![24, 21, 18].includes(item.goldKarat)) throw apiError(400, 'عيار الذهب يجب أن يكون 24 أو 21 أو 18.');
  } else {
    item.manualValueEgp = finiteNumber(body.manualValueEgp, 'القيمة الحالية', 0, 1_000_000_000);
  }
  return item;
}

function wealthData() {
  const state = rateState();
  const rows = db.prepare(`SELECT id, name, asset_type AS assetType, amount, currency,
    gold_karat AS goldKarat, gold_grams AS goldGrams, manual_value_egp AS manualValueEgp,
    notes, active, created_at AS createdAt, updated_at AS updatedAt FROM wealth_assets ORDER BY active DESC, id DESC`).all();
  const assets = rows.map(item => {
    let valueEgp = 0;
    let rateUsed = null;
    if (['cash', 'bank', 'foreign_currency'].includes(item.assetType)) {
      if (item.currency === 'EGP') valueEgp = item.amount || 0;
      else {
        rateUsed = state.rates[`${item.currency}_EGP`] || null;
        valueEgp = rateUsed ? (item.amount || 0) * rateUsed : 0;
      }
    } else if (item.assetType === 'gold') {
      rateUsed = state.rates[`GOLD_${item.goldKarat}_EGP_GRAM`] || null;
      valueEgp = rateUsed ? (item.goldGrams || 0) * rateUsed : 0;
    } else valueEgp = item.manualValueEgp || 0;
    return { ...item, active: Boolean(item.active), valueEgp, rateUsed, missingRate: item.active && valueEgp === 0 && ((item.amount || item.goldGrams) > 0) };
  });
  const activeAssets = assets.filter(item => item.active);
  const groups = { cash_bank: 0, foreign_currency: 0, gold: 0, investment: 0, other: 0 };
  for (const item of activeAssets) {
    const group = ['cash', 'bank'].includes(item.assetType) ? 'cash_bank' : item.assetType;
    groups[group] = (groups[group] || 0) + item.valueEgp;
  }
  return { totalWealthEgp: activeAssets.reduce((sum, item) => sum + item.valueEgp, 0), assets, groups, rates: state };
}

const wealthPinAttempts = new Map();

app.post('/api/wealth/unlock', (req, res) => {
  const expectedPin = String(process.env.WEALTH_PIN || '');
  if (!expectedPin) throw apiError(503, 'الرقم السري للثروة غير مُعدّ على السيرفر.');
  const submittedPin = String(req.body?.pin || '').trim();
  if (!/^\d{4,12}$/.test(submittedPin)) throw apiError(400, 'أدخل رقمًا سريًا صحيحًا.');

  const attemptKey = req.ip || 'local';
  const now = Date.now();
  let record = wealthPinAttempts.get(attemptKey) || { count: 0, resetAt: now + 5 * 60_000 };
  if (now > record.resetAt) record = { count: 0, resetAt: now + 5 * 60_000 };
  if (record.count >= 5) throw apiError(429, 'محاولات كثيرة. جرّب مرة أخرى بعد 5 دقائق.');

  const submittedBuffer = Buffer.from(submittedPin);
  const expectedBuffer = Buffer.from(expectedPin);
  const matches = submittedBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(submittedBuffer, expectedBuffer);
  if (!matches) {
    record.count += 1;
    wealthPinAttempts.set(attemptKey, record);
    throw apiError(401, 'الرقم السري غير صحيح.');
  }
  wealthPinAttempts.delete(attemptKey);
  res.json({ unlocked: true });
});

app.get('/api/wealth', (req, res) => res.json(wealthData()));

app.post('/api/wealth/assets', (req, res) => {
  const item = normalizeAsset(req.body);
  const result = db.prepare(`INSERT INTO wealth_assets
    (name, asset_type, amount, currency, gold_karat, gold_grams, manual_value_egp, notes, active)
    VALUES (@name, @assetType, @amount, @currency, @goldKarat, @goldGrams, @manualValueEgp, @notes, @active)`).run(item);
  res.status(201).json(wealthData().assets.find(asset => asset.id === Number(result.lastInsertRowid)));
});

app.put('/api/wealth/assets/:id', (req, res) => {
  const id = integerId(req.params.id);
  if (!db.prepare('SELECT 1 FROM wealth_assets WHERE id = ?').get(id)) throw apiError(404, 'الأصل غير موجود.');
  const item = normalizeAsset(req.body);
  db.prepare(`UPDATE wealth_assets SET name=@name, asset_type=@assetType, amount=@amount,
    currency=@currency, gold_karat=@goldKarat, gold_grams=@goldGrams,
    manual_value_egp=@manualValueEgp, notes=@notes, active=@active, updated_at=datetime('now')
    WHERE id=@id`).run({ ...item, id });
  res.json(wealthData().assets.find(asset => asset.id === id));
});

app.delete('/api/wealth/assets/:id', (req, res) => {
  const result = db.prepare('DELETE FROM wealth_assets WHERE id = ?').run(integerId(req.params.id));
  if (!result.changes) throw apiError(404, 'الأصل غير موجود.');
  res.json({ message: 'تم حذف الأصل.' });
});

app.get('/api/rates', async (req, res) => {
  const state = rateState();
  if (state.stale && !state.manualEnabled) {
    const refreshed = await refreshRates(false);
    return res.json(refreshed);
  }
  res.json(state);
});

app.post('/api/rates/refresh', async (req, res) => res.json(await refreshRates(req.body?.force === true)));

app.put('/api/rates/manual', (req, res) => {
  const enabled = req.body.enabled === true;
  const usd = req.body.usdEgp === '' || req.body.usdEgp == null ? '' : finiteNumber(req.body.usdEgp, 'سعر الدولار', 0.000001, 1_000_000);
  const gold = req.body.gold24Egp === '' || req.body.gold24Egp == null ? '' : finiteNumber(req.body.gold24Egp, 'سعر الذهب', 0.000001, 10_000_000);
  if (enabled && (!usd || !gold)) throw apiError(400, 'أدخل سعر الدولار وسعر الذهب عيار 24 لتفعيل الوضع اليدوي.');
  setSetting('manual_rates_enabled', enabled ? 'true' : 'false');
  setSetting('manual_usd_egp', usd);
  setSetting('manual_gold24_egp', gold);
  res.json({ message: 'تم حفظ إعدادات الأسعار.', ...rateState() });
});

app.get('/api/settings', (req, res) => {
  const rows = db.prepare('SELECT key, value, updated_at AS updatedAt FROM settings ORDER BY key').all();
  res.json(Object.fromEntries(rows.map(row => [row.key, row.value])));
});

app.put('/api/settings', (req, res) => {
  if (req.body.theme !== undefined) {
    if (!['light', 'dark', 'system'].includes(req.body.theme)) throw apiError(400, 'اختيار المظهر غير صحيح.');
    setSetting('theme', req.body.theme);
  }
  if (req.body.ratesRefreshHours !== undefined) {
    setSetting('rates_refresh_hours', finiteNumber(req.body.ratesRefreshHours, 'ساعات التحديث', 0.25, 168));
  }
  if (req.body.lastActiveMonth !== undefined) {
    setSetting('last_active_month', assertMonthKey(req.body.lastActiveMonth));
  }
  const rows = db.prepare('SELECT key, value FROM settings').all();
  res.json(Object.fromEntries(rows.map(row => [row.key, row.value])));
});

function exportSnapshot() {
  return {
    schemaVersion: 1,
    exportedAt: nowIso(),
    app: 'My Money Tracker',
    months: db.prepare('SELECT * FROM months ORDER BY month_key').all(),
    budgetCategories: db.prepare('SELECT * FROM budget_categories ORDER BY month_key, sort_order, id').all(),
    transactions: db.prepare('SELECT * FROM transactions ORDER BY transaction_date, id').all(),
    wealthAssets: db.prepare('SELECT * FROM wealth_assets ORDER BY id').all(),
    ratesCache: db.prepare('SELECT * FROM rates_cache ORDER BY rate_key').all(),
    settings: db.prepare('SELECT * FROM settings ORDER BY key').all()
  };
}

app.get('/api/export/json', (req, res) => {
  const filename = `personal-finance-backup-${localDateKey()}.json`;
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.type('application/json').send(JSON.stringify(exportSnapshot(), null, 2));
});

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

app.get('/api/export/transactions.csv', (req, res) => {
  const rows = transactionRows(req.query);
  const lines = ['Date,Category,Amount,Note,Month', ...rows.map(row =>
    [row.transactionDate, row.categoryName, row.amount, row.note, row.monthKey].map(csvCell).join(','))];
  res.setHeader('Content-Disposition', `attachment; filename="transactions-${localDateKey()}.csv"`);
  res.type('text/csv; charset=utf-8').send(`\uFEFF${lines.join('\r\n')}`);
});

function validateImport(data) {
  if (!data || typeof data !== 'object' || data.schemaVersion !== 1) throw apiError(400, 'إصدار النسخة الاحتياطية غير مدعوم.');
  const names = ['months', 'budgetCategories', 'transactions', 'wealthAssets', 'ratesCache', 'settings'];
  for (const name of names) if (!Array.isArray(data[name])) throw apiError(400, `القسم ${name} مفقود أو غير صالح.`);
  const monthSet = new Set();
  for (const month of data.months) {
    const key = assertMonthKey(month.month_key);
    if (monthSet.has(key)) throw apiError(400, `الشهر ${key} مكرر.`);
    monthSet.add(key);
    finiteNumber(month.income, 'الدخل', 0, 1_000_000_000);
  }
  const categoryMap = new Map();
  const categoryNames = new Set();
  for (const category of data.budgetCategories) {
    const id = integerId(category.id, 'معرّف البند');
    if (!monthSet.has(category.month_key)) throw apiError(400, 'يوجد بند مرتبط بشهر غير موجود.');
    cleanText(category.name, 'اسم البند', 1, 60);
    finiteNumber(category.allocated_amount, 'المبلغ المخصص', 0, 1_000_000_000);
    const uniqueKey = `${category.month_key}\0${category.name.toLowerCase()}`;
    if (categoryNames.has(uniqueKey) || categoryMap.has(id)) throw apiError(400, 'يوجد بند مكرر في النسخة.');
    categoryNames.add(uniqueKey); categoryMap.set(id, category);
  }
  const transactionIds = new Set();
  for (const transaction of data.transactions) {
    const id = integerId(transaction.id, 'معرّف المصروف');
    const category = categoryMap.get(integerId(transaction.category_id, 'معرّف البند'));
    if (!category || category.month_key !== transaction.month_key) throw apiError(400, 'يوجد مصروف مرتبط ببند أو شهر غير صالح.');
    assertDateKey(transaction.transaction_date);
    if (transaction.transaction_date.slice(0, 7) !== transaction.month_key) throw apiError(400, 'شهر المصروف لا يطابق تاريخه.');
    finiteNumber(transaction.amount, 'المبلغ', 0.01, 1_000_000_000);
    cleanText(transaction.note ?? '', 'الوصف', 0, 300);
    if (transactionIds.has(id)) throw apiError(400, 'يوجد مصروف مكرر.');
    transactionIds.add(id);
  }
  for (const asset of data.wealthAssets) {
    integerId(asset.id, 'معرّف الأصل');
    normalizeAsset({
      name: asset.name, assetType: asset.asset_type, amount: asset.amount, currency: asset.currency,
      goldKarat: asset.gold_karat, goldGrams: asset.gold_grams,
      manualValueEgp: asset.manual_value_egp, notes: asset.notes, active: Boolean(asset.active)
    });
  }
  for (const rate of data.ratesCache) {
    cleanText(rate.rate_key, 'مفتاح السعر', 1, 60);
    finiteNumber(rate.rate_value, 'السعر', 0.000001, 1_000_000_000);
  }
  return {
    months: data.months.length,
    categories: data.budgetCategories.length,
    transactions: data.transactions.length,
    assets: data.wealthAssets.length,
    rates: data.ratesCache.length,
    settings: data.settings.length
  };
}

app.post('/api/import/json', (req, res) => {
  const data = req.body;
  const summary = validateImport(data);
  if (req.query.preview === 'true') return res.json({ valid: true, summary });
  if (req.headers['x-import-confirm'] !== 'replace') throw apiError(400, 'يلزم تأكيد الاستبدال قبل الاستيراد.');

  const backupDir = process.env.BACKUP_DIR || path.join(__dirname, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const safeTimestamp = nowIso().replace(/[:.]/g, '-');
  const backupPath = path.join(backupDir, `before-import-${safeTimestamp}.json`);
  fs.writeFileSync(backupPath, JSON.stringify(exportSnapshot(), null, 2), 'utf8');

  const importAll = db.transaction(() => {
    db.prepare('DELETE FROM transactions').run();
    db.prepare('DELETE FROM budget_categories').run();
    db.prepare('DELETE FROM months').run();
    db.prepare('DELETE FROM wealth_assets').run();
    db.prepare('DELETE FROM rates_cache').run();
    db.prepare('DELETE FROM settings').run();
    const insertMonth = db.prepare('INSERT INTO months (id, month_key, income, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
    const insertCategory = db.prepare('INSERT INTO budget_categories (id, month_key, name, allocated_amount, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const insertTransaction = db.prepare('INSERT INTO transactions (id, month_key, category_id, amount, note, transaction_date, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const insertAsset = db.prepare('INSERT INTO wealth_assets (id, name, asset_type, amount, currency, gold_karat, gold_grams, manual_value_egp, notes, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const insertRate = db.prepare('INSERT INTO rates_cache (id, rate_key, rate_value, source, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const insertImportedSetting = db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)');
    const stamp = nowIso();
    for (const row of data.months) insertMonth.run(row.id, row.month_key, row.income, row.created_at || stamp, row.updated_at || stamp);
    for (const row of data.budgetCategories) insertCategory.run(row.id, row.month_key, row.name, row.allocated_amount, row.sort_order || 0, row.created_at || stamp, row.updated_at || stamp);
    for (const row of data.transactions) insertTransaction.run(row.id, row.month_key, row.category_id, row.amount, row.note || '', row.transaction_date, row.created_at || stamp, row.updated_at || stamp);
    for (const row of data.wealthAssets) insertAsset.run(row.id, row.name, row.asset_type, row.amount, row.currency, row.gold_karat, row.gold_grams, row.manual_value_egp, row.notes || '', row.active === 0 ? 0 : 1, row.created_at || stamp, row.updated_at || stamp);
    for (const row of data.ratesCache) insertRate.run(row.id, row.rate_key, row.rate_value, row.source || 'import', row.fetched_at || stamp, row.created_at || stamp, row.updated_at || stamp);
    for (const row of data.settings) insertImportedSetting.run(cleanText(row.key, 'مفتاح الإعداد', 1, 80), String(row.value ?? ''), row.updated_at || stamp);
    for (const [key, value] of Object.entries(defaultSettings)) insertSetting.run(key, value);
  });
  importAll();
  res.json({ message: 'تم استيراد النسخة الاحتياطية بالكامل.', summary, safetyBackup: path.basename(backupPath) });
});

app.delete('/api/data', (req, res) => {
  if (req.body?.confirm !== 'حذف') throw apiError(400, 'اكتب حذف للتأكيد.');
  const clear = db.transaction(() => {
    db.prepare('DELETE FROM transactions').run();
    db.prepare('DELETE FROM budget_categories').run();
    db.prepare('DELETE FROM months').run();
    db.prepare('DELETE FROM wealth_assets').run();
    db.prepare('DELETE FROM rates_cache').run();
    db.prepare('DELETE FROM settings').run();
    for (const [key, value] of Object.entries(defaultSettings)) insertSetting.run(key, value);
  });
  clear();
  res.json({ message: 'تم حذف كل البيانات.' });
});

app.get('/manifest.json', (req, res) => res.sendFile(path.join(__dirname, 'manifest.json')));
app.get('/service-worker.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'service-worker.js'));
});
app.use('/icons', express.static(path.join(__dirname, 'icons'), { maxAge: '1d' }));

const INDEX_HTML = String.raw`<!doctype html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <meta name="theme-color" content="#176b5b">
  <meta name="description" content="متابعة الميزانية والمصاريف والثروة الشخصية">
  <link rel="manifest" href="/manifest.json">
  <link rel="icon" href="/icons/icon-192.svg">
  <title>My Money Tracker</title>
  <style>
    :root {
      --bg:#f4f6f2; --surface:#fff; --surface-2:#edf2ee; --text:#17231f; --muted:#68756f;
      --brand:#176b5b; --brand-2:#d8eee8; --green:#16845f; --orange:#d88416; --red:#c84242;
      --border:#dce4df; --shadow:0 8px 28px rgba(20,55,43,.08); --nav:rgba(255,255,255,.94);
      --radius:20px; color-scheme:light;
    }
    :root[data-theme="dark"] {
      --bg:#101815; --surface:#17211d; --surface-2:#202d28; --text:#eef6f1; --muted:#9eaea7;
      --brand:#54c7ab; --brand-2:#173c33; --green:#55c49d; --orange:#e7a344; --red:#ed7777;
      --border:#2c3b35; --shadow:0 10px 30px rgba(0,0,0,.25); --nav:rgba(23,33,29,.94); color-scheme:dark;
    }
    * { box-sizing:border-box; }
    html { background:var(--bg); scroll-behavior:smooth; }
    body { margin:0; min-width:0; background:var(--bg); color:var(--text); font-family:Tajawal,Cairo,"Segoe UI",Tahoma,Arial,sans-serif; line-height:1.5; }
    button,input,select,textarea { font:inherit; color:inherit; }
    button { cursor:pointer; }
    button:disabled { opacity:.55; cursor:not-allowed; }
    .shell { width:min(100%,1050px); margin:auto; padding:0 14px calc(104px + env(safe-area-inset-bottom)); }
    .topbar { position:sticky; top:0; z-index:20; background:color-mix(in srgb,var(--bg) 88%,transparent); backdrop-filter:blur(14px); padding:14px 2px 10px; display:flex; align-items:center; justify-content:space-between; gap:12px; }
    .brand { display:flex; align-items:center; gap:10px; min-width:0; }
    .brand img { width:42px; height:42px; border-radius:12px; }
    .brand h1 { font-size:18px; margin:0; line-height:1.2; }
    .brand small { color:var(--muted); display:block; font-size:11px; }
    .icon-btn,.ghost-btn,.primary-btn,.danger-btn,.soft-btn { border:0; min-height:44px; border-radius:13px; padding:9px 14px; font-weight:700; transition:.18s ease; }
    .icon-btn { min-width:44px; padding:8px; background:var(--surface); border:1px solid var(--border); }
    .primary-btn { color:#fff; background:var(--brand); }
    [data-theme="dark"] .primary-btn { color:#08251e; }
    .soft-btn { background:var(--brand-2); color:var(--brand); }
    .ghost-btn { background:transparent; border:1px solid var(--border); }
    .danger-btn { background:var(--red); color:#fff; }
    .small-btn { min-height:36px; padding:5px 10px; font-size:13px; border-radius:10px; }
    button:hover { transform:translateY(-1px); }
    .page { display:none; animation:fade .2s ease; }
    .page.active { display:block; }
    @keyframes fade { from{opacity:.4;transform:translateY(3px)} to{opacity:1;transform:none} }
    .page-title { display:flex; justify-content:space-between; align-items:end; gap:12px; margin:12px 2px 14px; }
    .page-title h2 { margin:0; font-size:24px; }
    .page-title p { margin:2px 0 0; color:var(--muted); font-size:13px; }
    .month-switcher { display:grid; grid-template-columns:44px 1fr 44px; gap:8px; align-items:center; margin:6px 0 14px; }
    .month-main { min-height:52px; background:var(--surface); border:1px solid var(--border); border-radius:16px; display:flex; align-items:center; justify-content:center; gap:8px; font-weight:800; box-shadow:var(--shadow); }
    .month-main button { border:0; background:transparent; color:var(--muted); padding:4px; }
    .grid { display:grid; gap:11px; }
    .summary-grid { grid-template-columns:repeat(2,minmax(0,1fr)); }
    .card { background:var(--surface); border:1px solid var(--border); border-radius:var(--radius); padding:16px; box-shadow:var(--shadow); min-width:0; }
    .summary-card { min-height:111px; display:flex; flex-direction:column; justify-content:space-between; }
    .summary-card span { color:var(--muted); font-size:13px; }
    .summary-card strong { font-size:20px; overflow-wrap:anywhere; direction:rtl; }
    .summary-card i { width:9px; height:9px; border-radius:50%; background:var(--brand); display:block; }
    .positive { color:var(--green)!important; }
    .warning { color:var(--orange)!important; }
    .negative { color:var(--red)!important; }
    .available-card { margin-top:11px; color:#fff; border:0; background:linear-gradient(135deg,#176b5b,#238d74); position:relative; overflow:hidden; }
    .available-card:after { content:""; position:absolute; width:150px; height:150px; border-radius:50%; background:rgba(255,255,255,.08); inset:auto -45px -65px auto; }
    .available-card .label { opacity:.84; }
    .available-card strong { display:block; font-size:34px; margin:5px 0; }
    .available-card small { opacity:.76; }
    .notice { margin:11px 0; padding:12px 14px; border-radius:14px; background:var(--surface-2); color:var(--muted); font-size:13px; border-inline-start:4px solid var(--brand); }
    .notice.warn { background:color-mix(in srgb,var(--orange) 13%,var(--surface)); border-color:var(--orange); color:var(--text); }
    .notice.error { background:color-mix(in srgb,var(--red) 12%,var(--surface)); border-color:var(--red); color:var(--text); }
    .section { margin-top:22px; }
    .section-head { display:flex; align-items:center; justify-content:space-between; gap:10px; margin:0 2px 10px; }
    .section-head h3 { margin:0; font-size:17px; }
    .section-head p { margin:0; color:var(--muted); font-size:12px; }
    .category-list,.transaction-list,.asset-list,.archive-list { display:grid; gap:9px; }
    .category-row { padding:14px; background:var(--surface); border:1px solid var(--border); border-radius:16px; }
    .row-top { display:flex; justify-content:space-between; align-items:center; gap:10px; min-width:0; }
    .row-top strong,.transaction-info strong { overflow-wrap:anywhere; }
    .row-sub { color:var(--muted); font-size:12px; margin-top:3px; }
    .progress { height:7px; border-radius:999px; background:var(--surface-2); overflow:hidden; margin-top:10px; }
    .progress > span { display:block; height:100%; background:var(--brand); border-radius:inherit; transition:width .35s ease; }
    .category-row.is-warning .progress > span { background:var(--orange); }
    .category-row.is-danger .progress > span { background:var(--red); }
    .chart-card { display:grid; grid-template-columns:125px 1fr; gap:15px; align-items:center; }
    .donut { width:125px; aspect-ratio:1; border-radius:50%; position:relative; background:var(--surface-2); }
    .donut:after { content:""; position:absolute; inset:27%; border-radius:50%; background:var(--surface); }
    .legend { display:grid; gap:7px; min-width:0; }
    .legend-item { display:grid; grid-template-columns:9px minmax(0,1fr) auto; gap:7px; align-items:center; font-size:12px; }
    .legend-item i { width:9px; height:9px; border-radius:3px; }
    .empty { text-align:center; padding:28px 16px; background:var(--surface); border:1px dashed var(--border); border-radius:18px; color:var(--muted); }
    .empty .emoji { font-size:32px; display:block; margin-bottom:6px; }
    .transaction-card,.asset-card,.archive-card { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:10px; align-items:center; padding:14px; background:var(--surface); border:1px solid var(--border); border-radius:16px; }
    .transaction-info p,.asset-info p { color:var(--muted); font-size:12px; margin:3px 0 0; overflow-wrap:anywhere; }
    .amount { direction:rtl; white-space:nowrap; font-weight:800; }
    .actions { display:flex; gap:5px; margin-top:7px; justify-content:flex-end; }
    .mini-action { border:0; background:var(--surface-2); color:var(--muted); min-height:34px; border-radius:9px; padding:5px 9px; font-size:12px; }
    .filters { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:9px; margin-bottom:13px; }
    .filters .wide { grid-column:1/-1; }
    label.field { display:grid; gap:5px; font-size:12px; color:var(--muted); min-width:0; }
    input,select,textarea { width:100%; min-width:0; min-height:46px; border:1px solid var(--border); background:var(--surface); border-radius:12px; padding:9px 11px; outline:none; }
    textarea { min-height:80px; resize:vertical; }
    input:focus,select:focus,textarea:focus { border-color:var(--brand); box-shadow:0 0 0 3px color-mix(in srgb,var(--brand) 15%,transparent); }
    .wealth-hero { text-align:center; padding:24px 15px; background:linear-gradient(145deg,var(--brand-2),var(--surface)); position:relative; }
    .wealth-hero span { color:var(--muted); }
    .wealth-hero strong { display:block; font-size:32px; margin:5px 0; }
    .wealth-privacy-btn { position:absolute; top:12px; left:12px; font-size:20px; background:color-mix(in srgb,var(--surface) 76%,transparent); }
    .wealth-sensitive,#wealth-root .legend-item b,#wealth-root .asset-info p { transition:filter .2s ease,opacity .2s ease; }
    #wealth-root.wealth-locked .wealth-sensitive,
    #wealth-root.wealth-locked .legend-item b,
    #wealth-root.wealth-locked .asset-info p { filter:blur(8px); user-select:none; pointer-events:none; opacity:.72; }
    .rates-line { display:flex; justify-content:center; flex-wrap:wrap; gap:7px 14px; font-size:12px; color:var(--muted); }
    .badge { display:inline-flex; align-items:center; gap:5px; border-radius:999px; padding:4px 9px; background:var(--surface-2); color:var(--muted); font-size:11px; }
    .badge.on { color:var(--green); background:color-mix(in srgb,var(--green) 13%,var(--surface)); }
    .settings-list { display:grid; gap:10px; }
    .setting-card h3 { margin:0 0 10px; font-size:16px; }
    .setting-card p { color:var(--muted); font-size:12px; margin:4px 0 12px; }
    .setting-actions { display:flex; flex-wrap:wrap; gap:8px; }
    .check-row { display:flex; align-items:center; gap:9px; min-height:44px; }
    .check-row input { width:20px; min-height:20px; accent-color:var(--brand); }
    .danger-zone { border-color:color-mix(in srgb,var(--red) 40%,var(--border)); }
    .bottom-nav { position:fixed; z-index:30; bottom:0; left:50%; transform:translateX(-50%); width:min(100%,1050px); background:var(--nav); backdrop-filter:blur(18px); border-top:1px solid var(--border); padding:7px 8px calc(7px + env(safe-area-inset-bottom)); display:grid; grid-template-columns:repeat(4,1fr); }
    .nav-btn { min-height:54px; border:0; background:transparent; color:var(--muted); border-radius:14px; display:grid; place-content:center; gap:1px; font-size:11px; }
    .nav-btn b { font-size:19px; line-height:1; font-weight:400; }
    .nav-btn.active { color:var(--brand); background:var(--brand-2); }
    .fab { position:fixed; z-index:25; left:max(17px,calc((100vw - 1050px)/2 + 17px)); bottom:calc(80px + env(safe-area-inset-bottom)); border:0; border-radius:18px; background:var(--brand); color:#fff; min-height:52px; padding:11px 17px; box-shadow:0 10px 25px rgba(23,107,91,.3); font-weight:800; }
    [data-theme="dark"] .fab { color:#08251e; }
    .modal-backdrop { position:fixed; z-index:60; inset:0; background:rgba(5,15,11,.58); display:none; align-items:flex-end; justify-content:center; padding-top:30px; }
    .modal-backdrop.open { display:flex; }
    .sheet { width:min(100%,650px); max-height:92dvh; overflow:auto; background:var(--surface); border-radius:24px 24px 0 0; padding:16px 16px calc(22px + env(safe-area-inset-bottom)); box-shadow:0 -12px 50px rgba(0,0,0,.25); }
    .sheet-handle { width:42px; height:4px; background:var(--border); border-radius:99px; margin:0 auto 12px; }
    .sheet-head { display:flex; justify-content:space-between; align-items:center; gap:10px; margin-bottom:14px; }
    .sheet-head h2 { font-size:20px; margin:0; }
    .form-grid { display:grid; gap:11px; }
    .form-grid.two { grid-template-columns:repeat(2,minmax(0,1fr)); }
    .form-grid .full { grid-column:1/-1; }
    .form-actions { display:flex; gap:8px; margin-top:14px; }
    .form-actions > * { flex:1; }
    .budget-summary { display:grid; grid-template-columns:repeat(3,1fr); gap:7px; margin:12px 0; }
    .budget-summary div { background:var(--surface-2); border-radius:12px; padding:9px; text-align:center; }
    .budget-summary span { display:block; color:var(--muted); font-size:10px; }
    .budget-summary strong { font-size:13px; }
    .budget-edit-row { display:grid; grid-template-columns:minmax(0,1.3fr) minmax(0,1fr) auto; gap:7px; margin-bottom:8px; align-items:end; }
    .budget-edit-row button { min-width:40px; }
    .confirm-box { text-align:center; }
    .confirm-box .confirm-icon { font-size:38px; }
    .confirm-box h2 { margin:6px 0; }
    .confirm-box p { color:var(--muted); margin:4px 0 14px; }
    .toast-stack { position:fixed; z-index:100; top:15px; left:50%; transform:translateX(-50%); width:min(calc(100% - 24px),420px); display:grid; gap:7px; pointer-events:none; }
    .toast { background:var(--text); color:var(--surface); border-radius:13px; padding:12px 14px; box-shadow:var(--shadow); animation:toastIn .22s ease; font-size:13px; }
    .toast.error { background:#9f2f2f; color:#fff; }
    @keyframes toastIn { from{opacity:0;transform:translateY(-8px)} }
    .loader { position:fixed; z-index:90; inset:0; display:none; place-items:center; pointer-events:none; }
    .loader.show { display:grid; }
    .spinner { width:35px; height:35px; border:4px solid var(--border); border-top-color:var(--brand); border-radius:50%; animation:spin .7s linear infinite; background:var(--surface); }
    @keyframes spin { to{transform:rotate(360deg)} }
    .hide { display:none!important; }
    @media (min-width:760px) {
      .shell { padding-inline:22px; }
      .summary-grid { grid-template-columns:repeat(4,minmax(0,1fr)); }
      .dashboard-columns { display:grid; grid-template-columns:minmax(0,1.3fr) minmax(300px,.7fr); gap:15px; align-items:start; }
      .filters { grid-template-columns:repeat(5,minmax(0,1fr)); }
      .filters .wide { grid-column:auto; }
      .modal-backdrop { align-items:center; padding:30px; }
      .sheet { border-radius:24px; max-height:88dvh; }
      .asset-list,.archive-list { grid-template-columns:repeat(2,minmax(0,1fr)); }
    }
    @media (max-width:380px) {
      .summary-card { padding:13px; min-height:104px; }
      .summary-card strong { font-size:17px; }
      .chart-card { grid-template-columns:100px 1fr; }
      .donut { width:100px; }
      .budget-edit-row { grid-template-columns:1fr 1fr; }
      .budget-edit-row .row-actions { grid-column:1/-1; }
    }
  </style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div class="brand"><img src="/icons/icon-192.svg" alt=""><div><h1>مصروفاتي</h1><small>My Money Tracker</small></div></div>
      <button class="icon-btn" id="theme-quick" aria-label="تبديل المظهر">☾</button>
    </header>

    <main>
      <section class="page active" id="page-dashboard">
        <div class="month-switcher">
          <button class="icon-btn" id="next-month" aria-label="الشهر التالي">‹</button>
          <div class="month-main"><span id="active-month-label">—</span><button id="open-archive" aria-label="الأرشيف">▾</button></div>
          <button class="icon-btn" id="prev-month" aria-label="الشهر السابق">›</button>
        </div>
        <div id="dashboard-root"></div>
      </section>

      <section class="page" id="page-expenses">
        <div class="page-title"><div><h2>المصاريف</h2><p>راجع وعدّل كل حركاتك</p></div><button class="primary-btn small-btn" id="add-expense-top">+ جديد</button></div>
        <div class="card filters">
          <label class="field">الشهر<input type="month" id="filter-month"></label>
          <label class="field">البند<select id="filter-category"><option value="">كل البنود</option></select></label>
          <label class="field">من تاريخ<input type="date" id="filter-from"></label>
          <label class="field">إلى تاريخ<input type="date" id="filter-to"></label>
          <label class="field wide">بحث<input type="search" id="filter-search" placeholder="ابحث في الوصف"></label>
        </div>
        <div class="transaction-list" id="transactions-root"></div>
      </section>

      <section class="page" id="page-wealth">
        <div class="page-title"><div><h2>الثروة</h2><p>كل أصولك بقيمة موحّدة بالجنيه</p></div><button class="primary-btn small-btn" id="add-asset-top">+ أصل</button></div>
        <div id="wealth-root"></div>
      </section>

      <section class="page" id="page-settings">
        <div class="page-title"><div><h2>الإعدادات</h2><p>المظهر والأسعار والنسخ الاحتياطي</p></div></div>
        <div class="settings-list">
          <section class="card setting-card">
            <h3>المظهر</h3>
            <label class="field">اختيار المظهر<select id="theme-select"><option value="system">حسب الجهاز</option><option value="light">فاتح</option><option value="dark">داكن</option></select></label>
          </section>
          <section class="card setting-card">
            <h3>الأسعار</h3>
            <label class="field">التحديث كل كام ساعة؟<input type="number" id="refresh-hours" min="0.25" max="168" step="0.25"></label>
            <label class="check-row"><input type="checkbox" id="manual-enabled"><span>استخدام الأسعار اليدوية بدل الإنترنت</span></label>
            <div class="form-grid two" id="manual-rate-fields">
              <label class="field">دولار / جنيه<input type="number" id="manual-usd" min="0.000001" step="0.01" placeholder="مثال: 50"></label>
              <label class="field">جرام ذهب 24<input type="number" id="manual-gold" min="0.000001" step="0.01" placeholder="مثال: 5000"></label>
            </div>
            <div class="setting-actions" style="margin-top:12px"><button class="primary-btn" id="save-rates-settings">حفظ الأسعار</button><button class="ghost-btn" id="refresh-rates-settings">تحديث الآن</button></div>
            <p id="settings-rate-status">لم يتم تحميل حالة الأسعار بعد.</p>
            <p><a href="https://www.exchangerate-api.com" target="_blank" rel="noopener">Rates By Exchange Rate API</a> · <a href="https://gold-api.com" target="_blank" rel="noopener">Gold-API</a></p>
          </section>
          <section class="card setting-card">
            <h3>نسخة من بياناتك</h3><p>JSON يشمل كل البيانات، وCSV يشمل سجل المصروفات.</p>
            <div class="setting-actions"><a class="soft-btn" href="/api/export/json" download>تصدير JSON</a><a class="ghost-btn" href="/api/export/transactions.csv" download>تصدير CSV</a><button class="ghost-btn" id="import-button">استيراد JSON</button></div>
            <input type="file" id="import-file" accept="application/json,.json" class="hide">
          </section>
          <section class="card setting-card danger-zone">
            <h3 class="negative">حذف كل البيانات</h3><p>العملية نهائية. ستحتاج لكتابة كلمة «حذف» ثم التأكيد مرة ثانية.</p>
            <button class="danger-btn" id="delete-all">بدء الحذف</button>
          </section>
          <section class="card setting-card">
            <h3>عن التطبيق</h3><p>My Money Tracker v1.0 — تطبيق شخصي محلي. البيانات محفوظة في SQLite على جهازك ولا توجد حسابات أو خدمات سحابية إلزامية.</p>
            <span class="badge" id="connection-badge">● جاري التحقق</span>
          </section>
        </div>
      </section>
    </main>
  </div>

  <button class="fab" id="fab">+ إضافة مصروف</button>
  <nav class="bottom-nav" aria-label="التنقل الرئيسي">
    <button class="nav-btn active" data-page="dashboard"><b>⌂</b><span>الرئيسية</span></button>
    <button class="nav-btn" data-page="expenses"><b>₤</b><span>المصاريف</span></button>
    <button class="nav-btn" data-page="wealth"><b>◆</b><span>الثروة</span></button>
    <button class="nav-btn" data-page="settings"><b>⚙</b><span>الإعدادات</span></button>
  </nav>

  <div class="modal-backdrop" id="budget-modal"><div class="sheet">
    <div class="sheet-handle"></div><div class="sheet-head"><h2>ميزانية <span id="budget-month-label"></span></h2><button class="icon-btn close-modal">×</button></div>
    <div class="form-grid two"><label class="field full">الدخل الشهري<input type="number" id="budget-income" min="0" max="1000000000" step="0.01"></label></div>
    <div class="budget-summary" id="budget-summary"></div>
    <div class="form-actions"><button class="primary-btn" id="save-income">حفظ الدخل</button><button class="soft-btn" id="open-copy">نسخ شهر سابق</button></div>
    <div class="section"><div class="section-head"><h3>بنود الميزانية</h3></div><div id="budget-categories"></div></div>
    <form id="category-form" class="card" style="margin-top:10px">
      <div class="form-grid two"><label class="field">اسم البند<input id="new-category-name" maxlength="60" required placeholder="مثال: مواصلات"></label><label class="field">المخصص<input id="new-category-amount" type="number" min="0" max="1000000000" step="0.01" required></label></div>
      <button class="soft-btn" style="width:100%;margin-top:10px">+ إضافة بند</button>
    </form>
  </div></div>

  <div class="modal-backdrop" id="expense-modal"><div class="sheet">
    <div class="sheet-handle"></div><div class="sheet-head"><h2 id="expense-modal-title">إضافة مصروف</h2><button class="icon-btn close-modal">×</button></div>
    <form id="expense-form"><input type="hidden" id="expense-id">
      <div class="form-grid two">
        <label class="field">المبلغ<input type="number" id="expense-amount" min="0.01" max="1000000000" step="0.01" required inputmode="decimal"></label>
        <label class="field">التاريخ<input type="date" id="expense-date" required></label>
        <label class="field full">البند<select id="expense-category" required></select></label>
        <div id="expense-month-note" class="notice full"></div>
        <label class="field full">الوصف (اختياري)<textarea id="expense-note" maxlength="300" placeholder="كتبت الفلوس في إيه؟"></textarea></label>
      </div>
      <div class="form-actions"><button class="primary-btn" id="save-expense">حفظ المصروف</button><button type="button" class="ghost-btn close-modal">إلغاء</button></div>
    </form>
  </div></div>

  <div class="modal-backdrop" id="asset-modal"><div class="sheet">
    <div class="sheet-handle"></div><div class="sheet-head"><h2 id="asset-modal-title">إضافة أصل</h2><button class="icon-btn close-modal">×</button></div>
    <form id="asset-form"><input type="hidden" id="asset-id">
      <div class="form-grid two">
        <label class="field full">الاسم<input id="asset-name" maxlength="100" required placeholder="مثال: حساب CIB"></label>
        <label class="field full">النوع<select id="asset-type"><option value="cash">كاش</option><option value="bank">حساب بنكي</option><option value="foreign_currency">عملة أجنبية</option><option value="gold">ذهب</option><option value="investment">استثمار</option><option value="other">أصل آخر</option></select></label>
        <label class="field asset-money">المبلغ<input type="number" id="asset-amount" min="0" max="1000000000" step="0.01"></label>
        <label class="field asset-money">العملة<select id="asset-currency"><option>EGP</option><option>USD</option><option>EUR</option><option>SAR</option><option>AED</option></select></label>
        <label class="field asset-gold hide">عدد الجرامات<input type="number" id="asset-grams" min="0" max="1000000" step="0.001"></label>
        <label class="field asset-gold hide">العيار<select id="asset-karat"><option value="24">24</option><option value="21">21</option><option value="18">18</option></select></label>
        <label class="field asset-manual hide full">القيمة الحالية بالجنيه<input type="number" id="asset-manual-value" min="0" max="1000000000" step="0.01"></label>
        <label class="field full">ملاحظات<textarea id="asset-notes" maxlength="500"></textarea></label>
        <label class="check-row full"><input type="checkbox" id="asset-active" checked><span>احتساب الأصل ضمن إجمالي الثروة</span></label>
      </div>
      <div class="form-actions"><button class="primary-btn">حفظ الأصل</button><button type="button" class="ghost-btn close-modal">إلغاء</button></div>
    </form>
  </div></div>

  <div class="modal-backdrop" id="archive-modal"><div class="sheet">
    <div class="sheet-handle"></div><div class="sheet-head"><h2>أرشيف الشهور</h2><button class="icon-btn close-modal">×</button></div>
    <label class="field" style="margin-bottom:12px">فتح أو إنشاء شهر<input type="month" id="archive-month-picker"></label>
    <button class="primary-btn" style="width:100%;margin-bottom:14px" id="open-picked-month">فتح الشهر</button>
    <div class="archive-list" id="archive-root"></div>
  </div></div>

  <div class="modal-backdrop" id="copy-modal"><div class="sheet">
    <div class="sheet-handle"></div><div class="sheet-head"><h2>نسخ ميزانية</h2><button class="icon-btn close-modal">×</button></div>
    <div class="form-grid">
      <label class="field">الشهر المصدر<input type="month" id="copy-source-month"></label>
      <label class="field">طريقة النسخ<select id="copy-mode"><option value="merge">دمج (الاحتفاظ بالبنود الحالية)</option><option value="replace">استبدال كل البنود الحالية</option></select></label>
      <label class="check-row"><input type="checkbox" id="copy-income"><span>نسخ دخل الشهر أيضًا</span></label>
      <div class="notice warn">المصروفات لا يتم نسخها. الاستبدال غير ممكن إذا كانت البنود الحالية مرتبطة بمصروفات.</div>
    </div>
    <div class="form-actions"><button class="primary-btn" id="confirm-copy">تنفيذ النسخ</button><button class="ghost-btn close-modal">إلغاء</button></div>
  </div></div>

  <div class="modal-backdrop" id="category-delete-modal"><div class="sheet">
    <div class="sheet-handle"></div><div class="sheet-head"><h2>البند مرتبط بمصروفات</h2><button class="icon-btn close-modal">×</button></div>
    <p class="row-sub" id="category-delete-message"></p>
    <label class="field">نقل المصروفات إلى بند آخر<select id="category-transfer-target"></select></label>
    <button class="soft-btn" style="width:100%;margin-top:10px" id="transfer-category-transactions">نقل المصروفات وحذف البند</button>
    <div class="notice error" style="margin-top:18px">لحذف البند وكل مصروفاته، اكتب «حذف».</div>
    <label class="field">تأكيد الحذف<input id="category-delete-word" autocomplete="off"></label>
    <button class="danger-btn" style="width:100%;margin-top:10px" id="delete-category-transactions">حذف البند والمصروفات</button>
  </div></div>

  <div class="modal-backdrop" id="wealth-pin-modal"><div class="sheet confirm-box">
    <div class="sheet-handle"></div><div class="confirm-icon">👁</div><h2>إظهار أرقام الثروة</h2><p>اكتب الرقم السري علشان تكشف الأرقام.</p>
    <form id="wealth-pin-form">
      <label class="field">الرقم السري<input type="password" id="wealth-pin-input" inputmode="numeric" pattern="[0-9]*" minlength="4" maxlength="12" autocomplete="off" required style="text-align:center;font-size:22px;letter-spacing:5px"></label>
      <div class="form-actions"><button class="primary-btn">إظهار الأرقام</button><button type="button" class="ghost-btn close-modal">إلغاء</button></div>
    </form>
  </div></div>

  <div class="modal-backdrop" id="confirm-modal"><div class="sheet confirm-box">
    <div class="sheet-handle"></div><div class="confirm-icon">⚠</div><h2 id="confirm-title">تأكيد</h2><p id="confirm-message"></p>
    <div id="confirm-extra"></div>
    <div class="form-actions"><button class="danger-btn" id="confirm-yes">تأكيد</button><button class="ghost-btn close-modal">إلغاء</button></div>
  </div></div>

  <div class="toast-stack" id="toast-stack"></div><div class="loader" id="loader"><div class="spinner"></div></div>

  <script>
  (function () {
    'use strict';
    var state = {
      activeMonth: localStorage.getItem('money-active-month') || monthKey(new Date()),
      page: 'dashboard', dashboard: null, transactions: [], wealth: null, settings: {},
      categoryToDelete: null, confirmCallback: null, loadingCount: 0, wealthUnlocked: false
    };
    var colors = ['#176b5b','#e2ad43','#4a82c2','#a960b4','#d8664c','#55a6a1','#7a8b55','#df86a4'];

    function $(selector, root) { return (root || document).querySelector(selector); }
    function $$(selector, root) { return Array.from((root || document).querySelectorAll(selector)); }
    function monthKey(date) { return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0'); }
    function todayKey() { var d = new Date(); return monthKey(d) + '-' + String(d.getDate()).padStart(2, '0'); }
    function shiftMonth(key, delta) { var p = key.split('-').map(Number); return monthKey(new Date(p[0], p[1] - 1 + delta, 1)); }
    function monthName(key) { var p = key.split('-').map(Number); return new Intl.DateTimeFormat('ar-EG',{month:'long',year:'numeric'}).format(new Date(p[0],p[1]-1,1)); }
    function dateLabel(value) { var p = value.split('-').map(Number); return new Intl.DateTimeFormat('ar-EG',{day:'numeric',month:'short',year:'numeric'}).format(new Date(p[0],p[1]-1,p[2])); }
    function number(value, maximumFractionDigits) { return new Intl.NumberFormat('en-US',{maximumFractionDigits:maximumFractionDigits == null ? 2 : maximumFractionDigits}).format(Number(value) || 0); }
    function money(value) { return number(value, 2) + ' ج.م'; }
    function percent(value) { return value == null ? '∞' : number(value, 1) + '%'; }
    function esc(value) { return String(value == null ? '' : value).replace(/[&<>"']/g,function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
    function classForValue(value) { return value < 0 ? 'negative' : value > 0 ? 'positive' : ''; }
    function loading(on) { state.loadingCount += on ? 1 : -1; state.loadingCount = Math.max(0,state.loadingCount); $('#loader').classList.toggle('show',state.loadingCount > 0); }
    function toast(message,type) { var node=document.createElement('div'); node.className='toast '+(type||''); node.textContent=message; $('#toast-stack').appendChild(node); setTimeout(function(){node.remove();},3300); }

    async function api(url, options) {
      options = options || {};
      var headers = Object.assign({}, options.headers || {});
      if (options.body && typeof options.body !== 'string') { headers['Content-Type']='application/json'; options.body=JSON.stringify(options.body); }
      options.headers=headers;
      var response;
      try { response=await fetch(url,options); } catch (error) { throw Object.assign(new Error('لا يوجد اتصال بالسيرفر. تأكد إن التطبيق شغال.'),{data:{}}); }
      var data={};
      try { data=await response.json(); } catch (ignore) {}
      if (!response.ok) throw Object.assign(new Error(data.error || 'تعذر تنفيذ الطلب.'),{status:response.status,data:data});
      return data;
    }

    function openModal(id) { $('#'+id).classList.add('open'); document.body.style.overflow='hidden'; }
    function closeModal(node) { (typeof node==='string'?$('#'+node):node.closest('.modal-backdrop')).classList.remove('open'); if (!$('.modal-backdrop.open')) document.body.style.overflow=''; }
    function confirmAction(title,message,callback,options) {
      options=options||{}; $('#confirm-title').textContent=title; $('#confirm-message').textContent=message;
      $('#confirm-yes').textContent=options.buttonText||'تأكيد'; $('#confirm-yes').className=options.safe?'primary-btn':'danger-btn';
      $('#confirm-extra').innerHTML=options.requireWord?'<label class="field">اكتب «'+esc(options.requireWord)+'» للمتابعة<input id="confirm-word" autocomplete="off"></label>':'';
      state.confirmCallback=async function(){ if(options.requireWord&&$('#confirm-word').value!==options.requireWord){toast('اكتب '+options.requireWord+' بالضبط.','error');return;} await callback(); closeModal('confirm-modal'); };
      openModal('confirm-modal');
    }

    function effectiveTheme(choice) { return choice==='system'?(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'):choice; }
    function applyTheme(choice) { localStorage.setItem('money-theme',choice); document.documentElement.dataset.theme=effectiveTheme(choice); $('#theme-quick').textContent=effectiveTheme(choice)==='dark'?'☀':'☾'; if($('#theme-select')) $('#theme-select').value=choice; }
    applyTheme(localStorage.getItem('money-theme')||'system');
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change',function(){ if((localStorage.getItem('money-theme')||'system')==='system') applyTheme('system'); });

    function setActiveMonth(key) {
      if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(key)) return;
      state.activeMonth=key; localStorage.setItem('money-active-month',key); $('#filter-month').value=key; $('#active-month-label').textContent=monthName(key);
      api('/api/settings',{method:'PUT',body:{lastActiveMonth:key}}).catch(function(){});
    }

    async function loadDashboard(showLoader) {
      if(showLoader!==false) loading(true);
      try { state.dashboard=await api('/api/dashboard/'+state.activeMonth); renderDashboard(); }
      catch(error){ toast(error.message,'error'); }
      finally { if(showLoader!==false) loading(false); }
    }

    function summaryCard(label,value,tone) { return '<div class="card summary-card"><i></i><span>'+esc(label)+'</span><strong class="'+(tone||'')+'">'+money(value)+'</strong></div>'; }
    function emptyBlock(icon,text,button,id) { return '<div class="empty"><span class="emoji">'+icon+'</span><div>'+esc(text)+'</div>'+(button?'<button class="soft-btn small-btn" id="'+id+'" style="margin-top:10px">'+esc(button)+'</button>':'')+'</div>'; }
    function usageClass(category) { if(category.allocatedAmount===0&&category.spent>0)return'is-danger'; if(category.usagePercentage>=100)return'is-danger'; if(category.usagePercentage>=80)return'is-warning'; return''; }

    function categoryMarkup(category) {
      var remainingText=category.remaining<0?'متجاوز بـ '+money(Math.abs(category.remaining)):'متبقي '+money(category.remaining);
      var percentage=category.usagePercentage==null?'متجاوز':percent(category.usagePercentage);
      return '<div class="category-row '+usageClass(category)+'"><div class="row-top"><strong>'+esc(category.name)+'</strong><span class="amount '+(category.remaining<0?'negative':'')+'">'+esc(percentage)+'</span></div><div class="row-top row-sub"><span>المصروف '+money(category.spent)+' من '+money(category.allocatedAmount)+'</span><span class="'+(category.remaining<0?'negative':'')+'">'+remainingText+'</span></div><div class="progress"><span style="width:'+Math.min(100,category.usagePercentage==null?100:category.usagePercentage)+'%"></span></div></div>';
    }

    function donutData(items,valueKey,nameKey) {
      var total=items.reduce(function(s,x){return s+(Number(x[valueKey])||0);},0);
      if(!total) return {background:'var(--surface-2)',legend:'<span class="row-sub">لا توجد قيم لعرضها.</span>'};
      var cursor=0,segments=[],legend=[];
      items.filter(function(x){return Number(x[valueKey])>0;}).forEach(function(item,index){ var start=cursor; cursor+=(Number(item[valueKey])/total)*100; var color=colors[index%colors.length]; segments.push(color+' '+start+'% '+cursor+'%'); legend.push('<div class="legend-item"><i style="background:'+color+'"></i><span>'+esc(item[nameKey])+'</span><b>'+money(item[valueKey])+'</b></div>'); });
      return {background:'conic-gradient('+segments.join(',')+')',legend:legend.join('')};
    }

    function renderDashboard() {
      var d=state.dashboard; $('#active-month-label').textContent=monthName(state.activeMonth);
      var chart=donutData(d.spendingByCategory,'amount','name');
      var setup=!d.exists?'<div class="notice warn">الشهر ده لسه من غير ميزانية. أضف الدخل والبنود علشان تبدأ المتابعة. <button class="soft-btn small-btn" id="setup-month">إعداد الميزانية</button></div>':'';
      var allocationWarning=d.unallocated<0?'<div class="notice warn">إجمالي البنود أكبر من الدخل بـ <strong>'+money(Math.abs(d.unallocated))+'</strong>. الحفظ مسموح لأن ده ممكن يكون تخطيط مقصود.</div>':'<div class="notice">غير المخصص من الدخل: <strong class="'+classForValue(d.unallocated)+'">'+money(d.unallocated)+'</strong></div>';
      var categories=d.categories.length?d.categories.map(categoryMarkup).join(''):emptyBlock('▦','مفيش بنود ميزانية في الشهر ده.','إنشاء أول بند','empty-budget');
      var top=d.topCategories.length?d.topCategories.map(function(c,i){return '<div class="transaction-card"><div class="transaction-info"><strong>'+(i+1)+'. '+esc(c.name)+'</strong><p>استهلاك '+percent(c.usagePercentage)+' من المخصص</p></div><span class="amount">'+money(c.spent)+'</span></div>';}).join(''):emptyBlock('↗','لسه مفيش مصروفات علشان نرتب البنود.');
      var recent=d.recentTransactions.length?d.recentTransactions.map(transactionMarkup).join(''):emptyBlock('✓','لسه مفيش مصروفات مسجلة.','إضافة أول مصروف','empty-expense');
      $('#dashboard-root').innerHTML=setup+'<div class="grid summary-grid">'+summaryCard('الدخل الشهري',d.income)+summaryCard('إجمالي المخصص',d.totalAllocated)+summaryCard('إجمالي المصروف',d.totalSpent)+summaryCard('المتبقي من الدخل',d.remainingIncome,classForValue(d.remainingIncome))+'</div><div class="card available-card"><span class="label">المتاح اليوم</span><strong>'+money(d.availableToday)+'</strong><small>رقم استرشادي: المتبقي ÷ '+number(d.remainingDays,0)+' يوم شاملة النهارده، ومش قيد على مصروفك.</small></div>'+allocationWarning+'<div class="dashboard-columns"><div><section class="section"><div class="section-head"><div><h3>متابعة البنود</h3><p>'+d.categories.length+' بند في الميزانية</p></div><button class="soft-btn small-btn" id="edit-budget">إدارة الميزانية</button></div><div class="category-list">'+categories+'</div></section><section class="section"><div class="section-head"><h3>أحدث المصروفات</h3><button class="ghost-btn small-btn" data-go-expenses>عرض الكل</button></div><div class="transaction-list">'+recent+'</div></section></div><div><section class="section"><div class="section-head"><h3>المصروف حسب البند</h3></div><div class="card chart-card"><div class="donut" style="background:'+chart.background+'"></div><div class="legend">'+chart.legend+'</div></div></section><section class="section"><div class="section-head"><h3>الأكثر استهلاكًا</h3></div><div class="transaction-list">'+top+'</div></section></div></div>';
      ['#setup-month','#empty-budget','#edit-budget'].forEach(function(sel){var el=$(sel);if(el)el.onclick=openBudget;});
      var add=$('#empty-expense');if(add)add.onclick=function(){openExpense();};
      $$('[data-go-expenses]').forEach(function(el){el.onclick=function(){showPage('expenses');};});
      bindTransactionActions();
    }

    function transactionMarkup(item) {
      return '<div class="transaction-card"><div class="transaction-info"><strong>'+esc(item.categoryName)+'</strong><p>'+dateLabel(item.transactionDate)+(item.note?' · '+esc(item.note):'')+'</p></div><div><div class="amount negative">− '+money(item.amount)+'</div><div class="actions"><button class="mini-action" data-edit-transaction="'+item.id+'">تعديل</button><button class="mini-action negative" data-delete-transaction="'+item.id+'">حذف</button></div></div></div>';
    }

    async function loadTransactions() {
      loading(true);
      try {
        var params=new URLSearchParams(); var map={month:$('#filter-month').value,categoryId:$('#filter-category').value,dateFrom:$('#filter-from').value,dateTo:$('#filter-to').value,search:$('#filter-search').value};
        Object.keys(map).forEach(function(k){if(map[k])params.set(k,map[k]);});
        state.transactions=await api('/api/transactions?'+params.toString());
        $('#transactions-root').innerHTML=state.transactions.length?state.transactions.map(transactionMarkup).join(''):emptyBlock('⌁','لا توجد مصروفات تطابق الفلاتر.','إضافة مصروف','empty-filter-expense');
        bindTransactionActions();
        var add=$('#empty-filter-expense');if(add)add.onclick=function(){openExpense();};
      } catch(error){toast(error.message,'error');} finally{loading(false);}
    }

    function bindTransactionActions() {
      $$('[data-edit-transaction]').forEach(function(el){el.onclick=function(){var id=Number(el.dataset.editTransaction);var item=state.transactions.find(function(x){return x.id===id;})||(state.dashboard&&state.dashboard.recentTransactions.find(function(x){return x.id===id;}));openExpense(item);};});
      $$('[data-delete-transaction]').forEach(function(el){el.onclick=function(){var id=Number(el.dataset.deleteTransaction);confirmAction('حذف المصروف','متأكد إنك عايز تحذف الحركة دي؟',async function(){loading(true);try{await api('/api/transactions/'+id,{method:'DELETE'});toast('تم حذف المصروف.');await Promise.all([loadDashboard(false),loadTransactions()]);}catch(error){toast(error.message,'error');}finally{loading(false);}});};});
    }

    async function fillCategorySelect(select,month,selected,allowAll) {
      var categories=await api('/api/months/'+month+'/categories');
      select.innerHTML=(allowAll?'<option value="">كل البنود</option>':'')+categories.map(function(c){return '<option value="'+c.id+'" '+(Number(selected)===c.id?'selected':'')+'>'+esc(c.name)+'</option>';}).join('');
      return categories;
    }

    async function openExpense(item) {
      $('#expense-id').value=item?item.id:''; $('#expense-modal-title').textContent=item?'تعديل المصروف':'إضافة مصروف'; $('#expense-amount').value=item?item.amount:''; $('#expense-date').value=item?item.transactionDate:todayKey(); $('#expense-note').value=item?item.note:'';
      openModal('expense-modal'); await expenseDateChanged(item?item.categoryId:null);
    }

    async function expenseDateChanged(selected) {
      var date=$('#expense-date').value||todayKey(), month=date.slice(0,7); $('#expense-month-note').textContent='الحركة هتتحفظ في '+monthName(month)+' حسب التاريخ المختار.';
      try { var categories=await fillCategorySelect($('#expense-category'),month,selected,false); if(!categories.length){$('#expense-category').innerHTML='<option value="">لا توجد بنود في هذا الشهر</option>'; $('#save-expense').disabled=true; $('#expense-month-note').innerHTML='لا توجد بنود في '+esc(monthName(month))+'. <button type="button" class="soft-btn small-btn" id="expense-create-budget">أنشئ بند الأول</button>'; $('#expense-create-budget').onclick=function(){setActiveMonth(month);closeModal('expense-modal');openBudget();};} else $('#save-expense').disabled=false; }
      catch(error){toast(error.message,'error');}
    }

    async function openBudget() {
      if(!state.dashboard||state.dashboard.month!==state.activeMonth) await loadDashboard();
      $('#budget-month-label').textContent=monthName(state.activeMonth); $('#budget-income').value=state.dashboard.income; renderBudgetEditor(); openModal('budget-modal');
    }
    function renderBudgetSummary() { var income=Number($('#budget-income').value)||0,allocated=(state.dashboard?state.dashboard.categories:[]).reduce(function(s,c){return s+c.allocatedAmount;},0),unallocated=income-allocated; $('#budget-summary').innerHTML='<div><span>الدخل</span><strong>'+money(income)+'</strong></div><div><span>المخصص</span><strong>'+money(allocated)+'</strong></div><div><span>غير المخصص</span><strong class="'+classForValue(unallocated)+'">'+money(unallocated)+'</strong></div>'+(unallocated<0?'<div class="notice warn" style="grid-column:1/-1">البنود أكبر من الدخل بـ '+money(Math.abs(unallocated))+'</div>':''); }
    function renderBudgetEditor() { var list=$('#budget-categories'); var cats=state.dashboard.categories; list.innerHTML=cats.length?cats.map(function(c){return '<div class="budget-edit-row" data-budget-id="'+c.id+'"><label class="field">الاسم<input class="edit-category-name" maxlength="60" value="'+esc(c.name)+'"></label><label class="field">المخصص<input class="edit-category-amount" type="number" min="0" max="1000000000" step="0.01" value="'+c.allocatedAmount+'"></label><div class="row-actions"><button class="soft-btn small-btn save-category">حفظ</button> <button class="ghost-btn small-btn negative delete-category">حذف</button></div></div>';}).join(''):emptyBlock('▦','أضف أول بند من النموذج الموجود تحت.'); renderBudgetSummary(); bindBudgetActions(); }
    function bindBudgetActions() {
      $$('.save-category').forEach(function(button){button.onclick=async function(){var row=button.closest('[data-budget-id]'),id=Number(row.dataset.budgetId);loading(true);try{await api('/api/categories/'+id,{method:'PUT',body:{name:$('.edit-category-name',row).value,allocatedAmount:$('.edit-category-amount',row).value}});toast('تم تحديث البند.');await loadDashboard(false);renderBudgetEditor();}catch(error){toast(error.message,'error');}finally{loading(false);}};});
      $$('.delete-category').forEach(function(button){button.onclick=function(){var row=button.closest('[data-budget-id]');attemptDeleteCategory(Number(row.dataset.budgetId));};});
    }
    async function attemptDeleteCategory(id) { loading(true);try{await api('/api/categories/'+id,{method:'DELETE',body:{mode:'block'}});toast('تم حذف البند.');await loadDashboard(false);renderBudgetEditor();}catch(error){if(error.status===409&&error.data.code==='CATEGORY_HAS_TRANSACTIONS'){state.categoryToDelete=id;var category=state.dashboard.categories.find(function(c){return c.id===id;});$('#category-delete-message').textContent='بند '+category.name+' فيه '+error.data.transactionCount+' حركة. انقلهم لبند تاني أو احذفهم بتأكيد صريح.';var targets=state.dashboard.categories.filter(function(c){return c.id!==id;});$('#category-transfer-target').innerHTML=targets.map(function(c){return '<option value="'+c.id+'">'+esc(c.name)+'</option>';}).join('');$('#transfer-category-transactions').disabled=!targets.length;$('#category-delete-word').value='';openModal('category-delete-modal');}else toast(error.message,'error');}finally{loading(false);} }

    async function loadWealth() {
      loading(true);try{state.wealth=await api('/api/wealth');renderWealth();}catch(error){toast(error.message,'error');}finally{loading(false);}
    }
    function assetTypeName(type){return {cash:'كاش',bank:'حساب بنكي',foreign_currency:'عملة أجنبية',gold:'ذهب',investment:'استثمار',other:'أصل آخر'}[type]||type;}
    function renderWealth() {
      var w=state.wealth,groupItems=[{name:'الكاش والحسابات',value:w.groups.cash_bank},{name:'الذهب',value:w.groups.gold},{name:'العملات الأجنبية',value:w.groups.foreign_currency},{name:'الاستثمارات',value:w.groups.investment},{name:'أصول أخرى',value:w.groups.other}],chart=donutData(groupItems,'value','name');
      var r=w.rates,last=r.lastUpdated?new Date(r.lastUpdated).toLocaleString('ar-EG'):'لا يوجد'; var rateWarning=w.assets.some(function(a){return a.missingRate;})?'<div class="notice warn">بعض الأصول غير محسوبة لأن سعر التحويل غير متوفر. أدخل سعرًا يدويًا من الإعدادات.</div>':'';
      var assets=w.assets.length?w.assets.map(function(a){var detail=a.assetType==='gold'?number(a.goldGrams)+' جم · عيار '+a.goldKarat:['cash','bank','foreign_currency'].includes(a.assetType)?number(a.amount)+' '+esc(a.currency):money(a.manualValueEgp);return '<div class="asset-card" style="opacity:'+(a.active?1:.55)+'"><div class="asset-info"><div><span class="badge '+(a.active?'on':'')+'">'+assetTypeName(a.assetType)+'</span></div><strong>'+esc(a.name)+'</strong><p>'+detail+(a.rateUsed?' · السعر '+number(a.rateUsed):'')+(a.notes?' · '+esc(a.notes):'')+'</p></div><div><div class="amount wealth-sensitive">'+money(a.valueEgp)+'</div><div class="actions"><button class="mini-action" data-toggle-asset="'+a.id+'">'+(a.active?'إيقاف':'تفعيل')+'</button><button class="mini-action" data-edit-asset="'+a.id+'">تعديل</button><button class="mini-action negative" data-delete-asset="'+a.id+'">حذف</button></div></div></div>';}).join(''):emptyBlock('◇','أضف أول أصل علشان تحسب إجمالي ثروتك.','إضافة أصل','empty-asset');
      $('#wealth-root').innerHTML='<div class="card wealth-hero"><button class="icon-btn wealth-privacy-btn" id="wealth-privacy-toggle" aria-label="'+(state.wealthUnlocked?'إخفاء أرقام الثروة':'إظهار أرقام الثروة')+'" title="'+(state.wealthUnlocked?'إخفاء الأرقام':'إظهار الأرقام')+'">'+(state.wealthUnlocked?'🙈':'👁')+'</button><span>إجمالي ثروتي</span><strong class="wealth-sensitive">'+money(w.totalWealthEgp)+'</strong><div class="rates-line"><span class="wealth-sensitive">الدولار: '+(r.rates.USD_EGP?money(r.rates.USD_EGP):'غير متاح')+'</span><span class="wealth-sensitive">ذهب 24: '+(r.rates.GOLD_24_EGP_GRAM?money(r.rates.GOLD_24_EGP_GRAM):'غير متاح')+'/جم</span></div><div class="rates-line"><span class="wealth-sensitive">آخر تحديث: '+esc(last)+'</span><button class="ghost-btn small-btn" id="wealth-refresh-rates">تحديث</button></div></div>'+rateWarning+'<section class="section"><div class="section-head"><h3>توزيع الثروة</h3></div><div class="card chart-card"><div class="donut" style="background:'+chart.background+'"></div><div class="legend">'+chart.legend+'</div></div></section><section class="section"><div class="section-head"><h3>الأصول</h3><span class="badge">'+w.assets.length+' أصل</span></div><div class="asset-list">'+assets+'</div></section>';
      $('#wealth-root').classList.toggle('wealth-locked',!state.wealthUnlocked);
      $('#wealth-privacy-toggle').onclick=function(){if(state.wealthUnlocked){state.wealthUnlocked=false;renderWealth();toast('تم إخفاء أرقام الثروة.');}else{openWealthPin();}};
      $('#wealth-refresh-rates').onclick=function(){refreshRates(true);}; var empty=$('#empty-asset');if(empty)empty.onclick=function(){openAsset();}; bindAssetActions();
    }
    function openWealthPin(){ $('#wealth-pin-input').value=''; openModal('wealth-pin-modal'); setTimeout(function(){$('#wealth-pin-input').focus();},100); }
    function assetPayload(asset) { return {name:asset.name,assetType:asset.assetType,amount:asset.amount,currency:asset.currency,goldKarat:asset.goldKarat,goldGrams:asset.goldGrams,manualValueEgp:asset.manualValueEgp,notes:asset.notes,active:asset.active}; }
    function bindAssetActions() {
      $$('[data-edit-asset]').forEach(function(el){el.onclick=function(){openAsset(state.wealth.assets.find(function(a){return a.id===Number(el.dataset.editAsset);}));};});
      $$('[data-toggle-asset]').forEach(function(el){el.onclick=async function(){var asset=state.wealth.assets.find(function(a){return a.id===Number(el.dataset.toggleAsset);});loading(true);try{var body=assetPayload(asset);body.active=!asset.active;await api('/api/wealth/assets/'+asset.id,{method:'PUT',body:body});toast(body.active?'تم تفعيل الأصل.':'تم إيقاف الأصل مؤقتًا.');await loadWealth();}catch(error){toast(error.message,'error');}finally{loading(false);}};});
      $$('[data-delete-asset]').forEach(function(el){el.onclick=function(){var id=Number(el.dataset.deleteAsset);confirmAction('حذف الأصل','متأكد إنك عايز تحذف الأصل ده؟',async function(){loading(true);try{await api('/api/wealth/assets/'+id,{method:'DELETE'});toast('تم حذف الأصل.');await loadWealth();}catch(error){toast(error.message,'error');}finally{loading(false);}});};});
    }
    function updateAssetFields(){var type=$('#asset-type').value,moneyType=['cash','bank','foreign_currency'].includes(type);$$('.asset-money').forEach(function(x){x.classList.toggle('hide',!moneyType);});$$('.asset-gold').forEach(function(x){x.classList.toggle('hide',type!=='gold');});$$('.asset-manual').forEach(function(x){x.classList.toggle('hide',!['investment','other'].includes(type));});if(type==='foreign_currency'&&$('#asset-currency').value==='EGP')$('#asset-currency').value='USD';if(['cash','bank'].includes(type)&&!$('#asset-currency').value)$('#asset-currency').value='EGP';}
    function openAsset(asset){$('#asset-id').value=asset?asset.id:'';$('#asset-modal-title').textContent=asset?'تعديل الأصل':'إضافة أصل';$('#asset-name').value=asset?asset.name:'';$('#asset-type').value=asset?asset.assetType:'cash';$('#asset-amount').value=asset&&asset.amount!=null?asset.amount:'';$('#asset-currency').value=asset&&asset.currency?asset.currency:'EGP';$('#asset-grams').value=asset&&asset.goldGrams!=null?asset.goldGrams:'';$('#asset-karat').value=asset&&asset.goldKarat?asset.goldKarat:21;$('#asset-manual-value').value=asset&&asset.manualValueEgp!=null?asset.manualValueEgp:'';$('#asset-notes').value=asset?asset.notes:'';$('#asset-active').checked=asset?asset.active:true;updateAssetFields();openModal('asset-modal');}

    async function refreshRates(force){loading(true);try{var result=await api('/api/rates/refresh',{method:'POST',body:{force:force}});toast(result.message,result.errors&&result.errors.length?'error':'');await loadWealth();await loadSettings(false);}catch(error){toast(error.message,'error');}finally{loading(false);}}
    async function loadSettings(showLoader){if(showLoader!==false)loading(true);try{var results=await Promise.all([api('/api/settings'),api('/api/rates')]);state.settings=results[0];var r=results[1];$('#theme-select').value=state.settings.theme||localStorage.getItem('money-theme')||'system';$('#refresh-hours').value=state.settings.rates_refresh_hours||1;$('#manual-enabled').checked=r.manualEnabled;$('#manual-usd').value=r.manual.USD_EGP||'';$('#manual-gold').value=r.manual.GOLD_24_EGP_GRAM||'';$('#settings-rate-status').textContent=(r.message?r.message+' · ':'')+'آخر تحديث: '+(r.lastUpdated?new Date(r.lastUpdated).toLocaleString('ar-EG'):'لا يوجد')+(r.stale?' · السعر قديم':'');$('#connection-badge').textContent=navigator.onLine?'● متصل بالإنترنت':'● بدون إنترنت';$('#connection-badge').classList.toggle('on',navigator.onLine);}catch(error){toast(error.message,'error');}finally{if(showLoader!==false)loading(false);}}
    async function loadArchive(){loading(true);try{var rows=await api('/api/months');$('#archive-root').innerHTML=rows.length?rows.map(function(m){var diff=m.previousMonth?'<p>مقارنة بالسابق: المصروف '+(m.previousMonth.spentDifference>0?'+':'')+money(m.previousMonth.spentDifference)+'</p>':'<p>لا توجد مقارنة بشهر سابق.</p>';var detail='<p>'+number(m.transactionCount,0)+' حركة'+(m.topCategory?' · الأعلى: '+esc(m.topCategory):'')+'</p>';return '<button class="archive-card" data-archive-month="'+m.monthKey+'" style="text-align:initial"><div class="asset-info"><strong>'+monthName(m.monthKey)+'</strong><p>الدخل '+money(m.income)+' · المصروف '+money(m.spent)+'</p>'+detail+diff+'</div><div><div class="amount '+classForValue(m.remaining)+'">'+money(m.remaining)+'</div><span class="badge">ادخار '+percent(m.savingsRate)+'</span></div></button>';}).join(''):emptyBlock('□','الأرشيف فاضي. افتح شهر جديد من فوق.');$$('[data-archive-month]').forEach(function(el){el.onclick=function(){setActiveMonth(el.dataset.archiveMonth);closeModal('archive-modal');showPage('dashboard');loadDashboard();};});}catch(error){toast(error.message,'error');}finally{loading(false);}}

    async function showPage(page){state.page=page;$$('.page').forEach(function(el){el.classList.toggle('active',el.id==='page-'+page);});$$('.nav-btn').forEach(function(el){el.classList.toggle('active',el.dataset.page===page);});$('#fab').classList.toggle('hide',page==='settings');$('#fab').textContent=page==='wealth'?'+ إضافة أصل':'+ إضافة مصروف';scrollTo({top:0,behavior:'smooth'});if(page==='dashboard')await loadDashboard();if(page==='expenses'){setActiveMonth(state.activeMonth);await fillCategorySelect($('#filter-category'),state.activeMonth,null,true);await loadTransactions();}if(page==='wealth')await loadWealth();if(page==='settings')await loadSettings();}

    $$('.nav-btn').forEach(function(button){button.onclick=function(){showPage(button.dataset.page);};});
    $$('.close-modal').forEach(function(button){button.onclick=function(){closeModal(button);};});
    $$('.modal-backdrop').forEach(function(backdrop){backdrop.addEventListener('click',function(event){if(event.target===backdrop)closeModal(backdrop);});});
    $('#confirm-yes').onclick=function(){if(state.confirmCallback)state.confirmCallback();};
    $('#prev-month').onclick=function(){setActiveMonth(shiftMonth(state.activeMonth,-1));loadDashboard();};
    $('#next-month').onclick=function(){setActiveMonth(shiftMonth(state.activeMonth,1));loadDashboard();};
    $('#open-archive').onclick=function(){$('#archive-month-picker').value=state.activeMonth;openModal('archive-modal');loadArchive();};
    $('#open-picked-month').onclick=function(){var value=$('#archive-month-picker').value;if(!value){toast('اختر شهرًا.','error');return;}setActiveMonth(value);closeModal('archive-modal');showPage('dashboard');};
    $('#fab').onclick=function(){state.page==='wealth'?openAsset():openExpense();};
    $('#add-expense-top').onclick=function(){openExpense();}; $('#add-asset-top').onclick=function(){openAsset();};
    $('#expense-date').onchange=function(){expenseDateChanged(null);};
    $('#filter-month').onchange=async function(){var value=this.value;if(!value)return;setActiveMonth(value);await fillCategorySelect($('#filter-category'),value,null,true);loadTransactions();};
    ['#filter-category','#filter-from','#filter-to'].forEach(function(id){$(id).onchange=loadTransactions;}); var searchTimer;$('#filter-search').oninput=function(){clearTimeout(searchTimer);searchTimer=setTimeout(loadTransactions,250);};

    $('#expense-form').onsubmit=async function(event){event.preventDefault();var id=$('#expense-id').value,body={amount:$('#expense-amount').value,transactionDate:$('#expense-date').value,categoryId:$('#expense-category').value,note:$('#expense-note').value};loading(true);try{await api('/api/transactions'+(id?'/'+id:''),{method:id?'PUT':'POST',body:body});toast(id?'تم تعديل المصروف.':'تم إضافة المصروف.');closeModal('expense-modal');setActiveMonth(body.transactionDate.slice(0,7));await loadDashboard(false);if(state.page==='expenses'){await fillCategorySelect($('#filter-category'),state.activeMonth,null,true);await loadTransactions();}}catch(error){toast(error.message,'error');}finally{loading(false);}};
    $('#save-income').onclick=async function(){loading(true);try{await api('/api/months/'+state.activeMonth+'/income',{method:'PUT',body:{income:$('#budget-income').value}});toast('تم حفظ الدخل.');await loadDashboard(false);renderBudgetEditor();}catch(error){toast(error.message,'error');}finally{loading(false);}};
    $('#budget-income').oninput=renderBudgetSummary;
    $('#category-form').onsubmit=async function(event){event.preventDefault();loading(true);try{await api('/api/months/'+state.activeMonth+'/categories',{method:'POST',body:{name:$('#new-category-name').value,allocatedAmount:$('#new-category-amount').value}});$('#new-category-name').value='';$('#new-category-amount').value='';toast('تم إضافة البند.');await loadDashboard(false);renderBudgetEditor();}catch(error){toast(error.message,'error');}finally{loading(false);}};
    $('#open-copy').onclick=function(){$('#copy-source-month').value=shiftMonth(state.activeMonth,-1);$('#copy-income').checked=false;openModal('copy-modal');};
    $('#confirm-copy').onclick=function(){var source=$('#copy-source-month').value,mode=$('#copy-mode').value;if(!source){toast('اختر الشهر المصدر.','error');return;}confirmAction(mode==='replace'?'استبدال البنود':'دمج البنود',mode==='replace'?'سيتم حذف البنود الحالية ووضع بنود الشهر المصدر.':'ستتم إضافة البنود غير الموجودة فقط، والبنود الحالية ستظل كما هي.',async function(){loading(true);try{var result=await api('/api/months/'+state.activeMonth+'/copy-budget',{method:'POST',body:{sourceMonth:source,mode:mode,copyIncome:$('#copy-income').checked}});toast(result.message);closeModal('copy-modal');await loadDashboard(false);renderBudgetEditor();}catch(error){toast(error.message,'error');}finally{loading(false);}},{safe:mode==='merge',buttonText:'تنفيذ'});};
    $('#transfer-category-transactions').onclick=async function(){loading(true);try{await api('/api/categories/'+state.categoryToDelete,{method:'DELETE',body:{mode:'transfer',targetCategoryId:$('#category-transfer-target').value}});toast('تم نقل المصروفات وحذف البند.');closeModal('category-delete-modal');await loadDashboard(false);renderBudgetEditor();}catch(error){toast(error.message,'error');}finally{loading(false);}};
    $('#delete-category-transactions').onclick=async function(){if($('#category-delete-word').value!=='حذف'){toast('اكتب حذف للتأكيد.','error');return;}loading(true);try{await api('/api/categories/'+state.categoryToDelete,{method:'DELETE',body:{mode:'delete-transactions',confirm:'حذف'}});toast('تم حذف البند ومصروفاته.');closeModal('category-delete-modal');await loadDashboard(false);renderBudgetEditor();}catch(error){toast(error.message,'error');}finally{loading(false);}};

    $('#asset-type').onchange=updateAssetFields;
    $('#wealth-pin-form').onsubmit=async function(event){event.preventDefault();loading(true);try{var result=await api('/api/wealth/unlock',{method:'POST',body:{pin:$('#wealth-pin-input').value}});if(result.unlocked){state.wealthUnlocked=true;closeModal('wealth-pin-modal');renderWealth();toast('تم إظهار أرقام الثروة.');}}catch(error){toast(error.message,'error');$('#wealth-pin-input').select();}finally{loading(false);}};
    $('#asset-form').onsubmit=async function(event){event.preventDefault();var id=$('#asset-id').value,type=$('#asset-type').value,body={name:$('#asset-name').value,assetType:type,amount:$('#asset-amount').value,currency:$('#asset-currency').value,goldGrams:$('#asset-grams').value,goldKarat:$('#asset-karat').value,manualValueEgp:$('#asset-manual-value').value,notes:$('#asset-notes').value,active:$('#asset-active').checked};loading(true);try{await api('/api/wealth/assets'+(id?'/'+id:''),{method:id?'PUT':'POST',body:body});toast(id?'تم تعديل الأصل.':'تم إضافة الأصل.');closeModal('asset-modal');await loadWealth();}catch(error){toast(error.message,'error');}finally{loading(false);}};

    $('#theme-select').onchange=async function(){var choice=this.value;applyTheme(choice);try{await api('/api/settings',{method:'PUT',body:{theme:choice}});}catch(error){toast(error.message,'error');}};
    $('#theme-quick').onclick=function(){var next=effectiveTheme(localStorage.getItem('money-theme')||'system')==='dark'?'light':'dark';applyTheme(next);api('/api/settings',{method:'PUT',body:{theme:next}}).catch(function(error){toast(error.message,'error');});};
    $('#save-rates-settings').onclick=async function(){loading(true);try{await api('/api/settings',{method:'PUT',body:{ratesRefreshHours:$('#refresh-hours').value}});var result=await api('/api/rates/manual',{method:'PUT',body:{enabled:$('#manual-enabled').checked,usdEgp:$('#manual-usd').value,gold24Egp:$('#manual-gold').value}});toast(result.message);await loadSettings(false);}catch(error){toast(error.message,'error');}finally{loading(false);}};
    $('#refresh-rates-settings').onclick=function(){refreshRates(true);};
    $('#import-button').onclick=function(){$('#import-file').click();};
    $('#import-file').onchange=async function(){var file=this.files[0];if(!file)return;loading(true);try{var data=JSON.parse(await file.text());var preview=await api('/api/import/json?preview=true',{method:'POST',body:data});var s=preview.summary;confirmAction('استبدال كل البيانات','النسخة صالحة: '+s.months+' شهر، '+s.categories+' بند، '+s.transactions+' مصروف، '+s.assets+' أصل. سيتم حفظ نسخة أمان من بياناتك الحالية ثم استبدالها بالكامل.',async function(){loading(true);try{var result=await api('/api/import/json',{method:'POST',headers:{'X-Import-Confirm':'replace'},body:data});toast(result.message);setActiveMonth(monthKey(new Date()));await showPage('dashboard');}catch(error){toast(error.message,'error');}finally{loading(false);}},{requireWord:'استبدال',buttonText:'استيراد'});}catch(error){toast(error instanceof SyntaxError?'ملف JSON غير صالح.':error.message,'error');}finally{loading(false);this.value='';}};
    $('#delete-all').onclick=function(){confirmAction('حذف كل البيانات','هتتحذف الشهور والبنود والمصروفات والأصول والأسعار. لا يمكن التراجع إلا بنسخة احتياطية.',async function(){confirmAction('التأكيد النهائي','دي آخر خطوة. هل أنت متأكد تمامًا؟',async function(){loading(true);try{await api('/api/data',{method:'DELETE',body:{confirm:'حذف'}});toast('تم حذف كل البيانات.');setActiveMonth(monthKey(new Date()));await showPage('dashboard');}catch(error){toast(error.message,'error');}finally{loading(false);}});},{requireWord:'حذف',buttonText:'الخطوة التالية'});};
    window.addEventListener('online',function(){var b=$('#connection-badge');b.textContent='● متصل بالإنترنت';b.classList.add('on');});window.addEventListener('offline',function(){var b=$('#connection-badge');b.textContent='● بدون إنترنت';b.classList.remove('on');});

    if('serviceWorker' in navigator) window.addEventListener('load',function(){navigator.serviceWorker.register('/service-worker.js').catch(function(error){console.warn('Service worker registration failed',error);});});
    setActiveMonth(state.activeMonth); loadDashboard();
  })();
  </script>
</body>
</html>`;
app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.type('html').send(INDEX_HTML);
});

app.use((req, res) => res.status(404).json({ error: 'المسار غير موجود.' }));
app.use((error, req, res, next) => {
  if (!error.status || error.status >= 500) console.error(`[${nowIso()}]`, error.stack || error);
  res.status(error.status || 500).json({ error: error.status ? error.message : 'حدث خطأ غير متوقع.', details: error.details });
});

module.exports = { app, db, server, dashboardData, wealthData, refreshRates };
