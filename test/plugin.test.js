'use strict';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { test } = require('node:test');
const { HistoryStore, SIZE, average } = require('../lib/history');
const { airQuality, clean, usesFahrenheit } = require('../lib/readings');
const { Uhoo, URLS, encryptPassword } = require('../lib/uhoo');

const log = { info() {}, warn() {}, debug() {} };
const temp = (name) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'uhoo-')), name);

test('password encryption can be undone with the code uHoo sent', () => {
  const key = crypto.createHash('md5').update('code').digest();
  const d = crypto.createDecipheriv('aes-128-ecb', key, null);
  const plain = d.update(encryptPassword('pw', 'uid', 'code'), 'hex', 'utf8') + d.final('utf8');
  assert.strictEqual(plain, crypto.createHash('sha256').update('uidpw@uhooinc.com').digest('hex'));
});

test('temperature units and missing values', () => {
  assert.strictEqual(usesFahrenheit({ threshold: { temp: { aMax: 104 } } }, {}), true);
  assert.strictEqual(usesFahrenheit({ threshold: { temp: { aMax: 40 } } }, { temp: 'f' }), false);
  assert.deepStrictEqual(clean({ temp: { value: 68 }, co2: null, voc: 3 }, true), { temp: 20, voc: 3 });
});

test('air quality follows the worst sensor', () => {
  assert.strictEqual(airQuality({}), 0);
  assert.strictEqual(airQuality({ co2: 500, dust: 10 }), 1);
  assert.strictEqual(airQuality({ co2: 1202, dust: 26 }), 4);
  assert.strictEqual(airQuality({ co2: 1600 }), 5);
  assert.strictEqual(airQuality({ co2: 1600 }, { co2: { aMin: 400, min: 2000, max: 3000 } }), 2);
});

test('minutes are averaged into 10-minute entries', () => {
  assert.deepStrictEqual(
    average([{ timestamp: 1200, temp: 20 }, { timestamp: 1799, temp: 21, voc: 4 }, { timestamp: 1800, temp: 9 }]),
    [{ time: 1800, temp: 20.5, voc: 4 }, { time: 2400, temp: 9 }],
  );
});

test('entry numbers keep rising when the history is full, and survive a restart', () => {
  const file = temp('h.json');
  const store = new HistoryStore(file, log);
  const t = (i) => 1.7e9 + i * 600;
  store.add(Array.from({ length: SIZE + 100 }, (_, i) => ({ time: t(i), temp: i })), t(SIZE + 100));
  assert.strictEqual(store.last - store.first + 1, SIZE);
  assert.strictEqual(store.last, SIZE + 101);
  assert.strictEqual(store.get(store.last).temp, SIZE + 99);
  assert.strictEqual(store.get(store.first + 1).time, t(store.get(store.first + 1).temp));
  store.add([{ time: t(5), temp: 0 }], t(SIZE + 100)); // already have it
  const again = new HistoryStore(file, log);
  assert.deepStrictEqual([again.first, again.last, again.start, again.syncedTo], [store.first, store.last, t(0), t(SIZE + 100)]);
});

test('signing in, saved token, expired token, wrong password', async (t) => {
  const seen = [];
  let valid = 'T1';
  let good = true;
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const reply = (status, body) => { res.statusCode = status; res.end(JSON.stringify(body)); };
    assert.match(req.headers['user-agent'], /^uHoo\/11/);
    assert.ok('authorization' in req.headers);
    if (req.url === '/user') reply(200, { uId: 'u' });
    else if (req.url === '/verifyemail') reply(good ? 200 : 404, good ? { code: 'c' } : { message: 'Invalid credentials.' });
    else if (req.url === '/login') reply(200, { token: 'no', refreshToken: valid });
    else if (req.headers.authorization !== `Bearer ${valid}`) reply(401, {});
    else if (req.url === '/getminutedata') reply(404, { message: 'Device Has No Data' });
    else reply(200, { devices: [] });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => server.close());
  URLS.auth = URLS.api = `http://127.0.0.1:${server.address().port}`;
  const file = temp('login.json');
  const make = () => new Uhoo({ username: 'a@example.com', password: 'p', file, log });

  const first = make();
  await Promise.all([first.latest(), first.latest()]);
  assert.strictEqual(seen.filter((s) => s === 'POST /login').length, 1);
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('"p"'));
  assert.deepStrictEqual(await first.minutes('s', 0, 600), []);

  seen.length = 0;
  const second = make();
  assert.strictEqual(second.clientId, first.clientId);
  await second.latest();
  assert.deepStrictEqual(seen, ['GET /allconsumerdata']);

  valid = 'T2';
  await second.latest(); // signs in again by itself
  assert.strictEqual(second.token, 'T2');

  valid = 'T3';
  good = false;
  const third = make();
  await assert.rejects(third.latest(), /check the email and password/);
  seen.length = 0;
  await assert.rejects(third.latest(), /waiting/);
  assert.deepStrictEqual(seen, []);
});
