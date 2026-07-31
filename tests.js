'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

process.env.FINANCE_DB_PATH = ':memory:';
process.env.BACKUP_DIR = path.join(__dirname, '.test-backups');
process.env.MONEY_TRACKER_DISABLE_LISTEN = 'true';

const { app, db, refreshRates } = require('./server');

async function verifyHostingerStartup() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => probe.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));

  await new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, ['-e', "require('./server')"], {
      cwd: __dirname,
      env: {
        ...process.env,
        PORT: String(port),
        FINANCE_DB_PATH: ':memory:',
        MONEY_TRACKER_DISABLE_LISTEN: 'false'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    let finished = false;
    const timer = setTimeout(() => finish(new Error('Hostinger-style startup exceeded 3 seconds.')), 3000);

    function finish(error) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.kill();
      error ? reject(error) : resolve();
    }

    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.once('error', finish);
    child.once('exit', code => {
      if (!finished) finish(new Error(`Deployment process exited early (${code}): ${stderr}`));
    });
    child.stdout.on('data', async chunk => {
      if (finished || !chunk.toString().includes('running on port')) return;
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/months`);
        assert.equal(response.status, 200);
        assert.ok(Date.now() - startedAt < 3000);
        finish();
      } catch (error) {
        finish(error);
      }
    });
  });
}

async function run() {
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function request(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && typeof options.body !== 'string') {
      headers['content-type'] = 'application/json';
      options.body = JSON.stringify(options.body);
    }
    const response = await fetch(base + url, { ...options, headers });
    const contentType = response.headers.get('content-type') || '';
    const payload = contentType.includes('json') ? await response.json() : await response.text();
    if (!response.ok) throw new Error(`${options.method || 'GET'} ${url}: ${response.status} ${JSON.stringify(payload)}`);
    return { response, payload };
  }

  try {
    const home = await request('/');
    assert.match(home.payload, /My Money Tracker/);
    const inlineScript = home.payload.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(inlineScript, 'Inline frontend script should exist');
    assert.doesNotThrow(() => new Function(inlineScript), 'Inline frontend JavaScript should parse');
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf8')), 'PWA manifest should parse');
    assert.doesNotThrow(() => new Function(fs.readFileSync(path.join(__dirname, 'service-worker.js'), 'utf8')), 'Service worker should parse');

    const wrongPin = await fetch(base + '/api/wealth/unlock', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pin: '0000' })
    });
    assert.equal(wrongPin.status, 401, 'Wrong wealth PIN should be rejected');
    const correctPin = await request('/api/wealth/unlock', { method: 'POST', body: { pin: process.env.WEALTH_PIN } });
    assert.equal(correctPin.payload.unlocked, true, 'Correct wealth PIN should unlock the view');

    await request('/api/data', { method: 'DELETE', body: { confirm: 'حذف' } });
    await request('/api/months/2026-07/income', { method: 'PUT', body: { income: 15000 } });

    const categories = {};
    for (const [name, allocatedAmount] of [['فطار', 2000], ['مواصلات', 3000], ['خروجات', 2500], ['اشتراكات', 1000]]) {
      const result = await request('/api/months/2026-07/categories', { method: 'POST', body: { name, allocatedAmount } });
      categories[name] = result.payload.id;
    }

    let dashboard = (await request('/api/dashboard/2026-07')).payload;
    assert.equal(dashboard.totalAllocated, 8500, 'Scenario 1: total allocated');
    assert.equal(dashboard.unallocated, 6500, 'Scenario 1: unallocated');

    for (const [name, amount, day] of [['فطار', 150, '01'], ['مواصلات', 300, '02'], ['خروجات', 500, '03']]) {
      await request('/api/transactions', { method: 'POST', body: {
        categoryId: categories[name], amount, note: `اختبار ${name}`, transactionDate: `2026-07-${day}`
      } });
    }
    dashboard = (await request('/api/dashboard/2026-07')).payload;
    assert.equal(dashboard.totalSpent, 950, 'Scenario 2: total spent');
    assert.equal(dashboard.remainingIncome, 14050, 'Scenario 2: remaining income');

    await request('/api/transactions', { method: 'POST', body: {
      categoryId: categories['فطار'], amount: 2000, note: 'تجاوز متعمد', transactionDate: '2026-07-04'
    } });
    dashboard = (await request('/api/dashboard/2026-07')).payload;
    const breakfast = dashboard.categories.find(item => item.name === 'فطار');
    assert.ok(breakfast.usagePercentage > 100, 'Scenario 3: usage exceeds 100%');
    assert.equal(breakfast.remaining, -150, 'Scenario 3: overrun amount');

    await request('/api/rates/manual', { method: 'PUT', body: { enabled: true, usdEgp: 50, gold24Egp: 5000 } });
    await request('/api/wealth/assets', { method: 'POST', body: {
      name: 'دولارات', assetType: 'foreign_currency', amount: 500, currency: 'USD', notes: ''
    } });
    await request('/api/wealth/assets', { method: 'POST', body: {
      name: 'ذهب شخصي', assetType: 'gold', goldGrams: 10, goldKarat: 21, notes: ''
    } });
    let wealth = (await request('/api/wealth')).payload;
    assert.equal(wealth.assets.find(item => item.name === 'دولارات').valueEgp, 25000, 'Scenario 4: USD conversion');
    assert.equal(wealth.assets.find(item => item.name === 'ذهب شخصي').rateUsed, 4375, 'Scenario 5: 21K rate');
    assert.equal(wealth.assets.find(item => item.name === 'ذهب شخصي').valueEgp, 43750, 'Scenario 5: gold value');
    assert.equal(wealth.totalWealthEgp, 68750, 'Scenario 5: total wealth');

    const fetchedAt = new Date(Date.now() - 2 * 3600000).toISOString();
    db.prepare('INSERT INTO rates_cache (rate_key, rate_value, source, fetched_at) VALUES (?, ?, ?, ?)')
      .run('USD_EGP', 49, 'test cache', fetchedAt);
    db.prepare('INSERT INTO rates_cache (rate_key, rate_value, source, fetched_at) VALUES (?, ?, ?, ?)')
      .run('GOLD_24_EGP_GRAM', 4900, 'test cache', fetchedAt);
    await request('/api/rates/manual', { method: 'PUT', body: { enabled: false, usdEgp: 50, gold24Egp: 5000 } });
    process.env.USD_RATE_URL = 'http://127.0.0.1:1/unavailable';
    process.env.GOLD_RATE_URL = 'http://127.0.0.1:1/unavailable';
    const fallback = await refreshRates(true);
    assert.equal(fallback.usedCache, true, 'Scenario 6: failed refresh should report cache fallback');
    assert.equal(fallback.rates.USD_EGP, 49, 'Scenario 6: last cached USD rate should survive');
    assert.equal(fallback.rates.GOLD_24_EGP_GRAM, 4900, 'Scenario 6: last cached gold rate should survive');
    delete process.env.USD_RATE_URL;
    delete process.env.GOLD_RATE_URL;
    await request('/api/rates/manual', { method: 'PUT', body: { enabled: true, usdEgp: 50, gold24Egp: 5000 } });

    const linkedDelete = await fetch(base + '/api/categories/' + categories['فطار'], {
      method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'block' })
    });
    assert.equal(linkedDelete.status, 409, 'Linked category deletion must be blocked');

    const exported = (await request('/api/export/json')).payload;
    assert.equal(exported.schemaVersion, 1);
    const csvResponse = await fetch(base + '/api/export/transactions.csv?month=2026-07');
    const csvBytes = new Uint8Array(await csvResponse.arrayBuffer());
    assert.deepEqual(Array.from(csvBytes.slice(0, 3)), [0xEF, 0xBB, 0xBF], 'CSV should start with UTF-8 BOM');
    assert.match(new TextDecoder('utf-8').decode(csvBytes), /اختبار فطار/);

    await request('/api/data', { method: 'DELETE', body: { confirm: 'حذف' } });
    assert.equal((await request('/api/months')).payload.length, 0);
    const preview = await request('/api/import/json?preview=true', { method: 'POST', body: exported });
    assert.equal(preview.payload.summary.months, 1);
    await request('/api/import/json', { method: 'POST', headers: { 'x-import-confirm': 'replace' }, body: exported });
    dashboard = (await request('/api/dashboard/2026-07')).payload;
    wealth = (await request('/api/wealth')).payload;
    assert.equal(dashboard.transactionCount, 4, 'Scenario 7: transactions restored');
    assert.equal(dashboard.categories.length, 4, 'Scenario 7: categories restored');
    assert.equal(wealth.assets.length, 2, 'Scenario 7: assets restored');

    for (const endpoint of ['/api/months', '/api/dashboard/2026-07', '/api/wealth', '/api/rates']) {
      const result = await request(endpoint);
      assert.ok(result.response.ok, endpoint + ' should return 200');
    }

    await verifyHostingerStartup();

    console.log('PASS: frontend parses and required GET endpoints respond');
    console.log('PASS: scenarios 1-7, linked-category guard, JSON/CSV export, PWA syntax');
    console.log('PASS: Hostinger-style module startup listens within 3 seconds');
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.close();
    if (fs.existsSync(process.env.BACKUP_DIR)) fs.rmSync(process.env.BACKUP_DIR, { recursive: true, force: true });
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
