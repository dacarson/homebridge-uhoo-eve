'use strict';
// Client for the server behind the uHoo phone app.
//
// The API was worked out by Christopher Sacca in the Python project pyuhoo
// (https://github.com/csacca/pyuhoo, MIT license, see NOTICE). This is a
// JavaScript version of its sign-in, updated for the current uHoo app.
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { readJson, writeJson } = require('./files');

const URLS = { auth: 'https://auth.uhooinc.com', api: 'https://api.uhooinc.com/v2' };
// uHoo rejects logins that do not look like a recent version of its app
const USER_AGENT = 'uHoo/11.14.8 (iPhone;17.1; iOS 27.3; Scale/3.00)';
const TIMEOUT = 30 * 1000;
const LOGIN_RETRY = 15 * 60 * 1000; // after a failed login
const LOGIN_FRESH = 60 * 1000; // a sign-in this new cannot have expired: uHoo's last about 10 minutes

class UhooError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function encryptPassword(password, uId, code) {
  const salted = crypto.createHash('sha256').update(`${uId}${password}@uhooinc.com`).digest('hex');
  const key = crypto.createHash('md5').update(code).digest();
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  return cipher.update(salted, 'utf8', 'hex') + cipher.final('hex');
}

function send(method, url, bearer, form) {
  return new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : null;
    const headers = {
      'Accept': '*/*',
      'User-Agent': USER_AGENT,
      'Authorization': `Bearer ${bearer || ''}`, // the app sends this empty before login
    };
    if (body !== null) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    const lib = url.startsWith('http:') ? http : https;
    const where = `${method} ${url}`;
    const req = lib.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode > 299) {
          reject(new UhooError(`${where}: ${res.statusCode} ${text.slice(0, 200)}`, res.statusCode));
          return;
        }
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new UhooError(`${where}: reply is not JSON`));
        }
      });
    });
    // An overall limit, so that a stalled connection cannot stop the updates
    const timer = setTimeout(() => req.destroy(new UhooError(`${where}: timed out`)), TIMEOUT);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end(body);
  });
}

class Uhoo {
  constructor({ username, password, file, log }) {
    this.username = username;
    this.password = password;
    this.file = file;
    this.log = log;
    const saved = readJson(file) || {};
    this.clientId = saved.clientId || crypto.randomBytes(24).toString('hex');
    this.token = saved.username === username ? saved.token : null;
    this.retryAt = 0;
    this.signedInAt = 0;
    this.loggingIn = null;
  }

  /** Sign in. Simultaneous callers share one attempt. */
  login() {
    if (!this.loggingIn) {
      this.loggingIn = this._login().finally(() => { this.loggingIn = null; });
    }
    return this.loggingIn;
  }

  async _login() {
    if (Date.now() < this.retryAt) {
      throw new UhooError('waiting before trying to sign in again');
    }
    this.token = null;
    try {
      const { uId } = await send('GET', `${URLS.auth}/user`);
      const { code } = await send('POST', `${URLS.auth}/verifyemail`, null, {
        username: this.username, clientId: this.clientId,
      });
      if (!uId || !code) {
        throw new UhooError('uHoo changed its sign-in replies');
      }
      const reply = await send('POST', `${URLS.auth}/login`, null, {
        username: this.username,
        password: encryptPassword(this.password, uId, code),
        clientId: this.clientId,
      });
      if (!reply.refreshToken) {
        throw new UhooError('uHoo sent no token after signing in');
      }
      this.token = reply.refreshToken; // despite its name, this is the one the app uses
    } catch (err) {
      // Do not hammer uHoo with a wrong password. A network problem can retry sooner.
      if (err instanceof UhooError && err.status >= 400 && err.status < 500) {
        this.retryAt = Date.now() + LOGIN_RETRY;
        throw new UhooError(
          `sign-in failed, check the email and password (next try in 15 minutes): ${err.message}`, err.status);
      }
      throw err;
    }
    const again = this.signedInAt > 0;
    this.signedInAt = Date.now();
    writeJson(this.file, { username: this.username, clientId: this.clientId, token: this.token });
    this.log[again ? 'debug' : 'info']('Signed in to uHoo'); // it happens every 10 minutes
  }

  async call(method, path, form) {
    if (!this.token) {
      await this.login();
    }
    const token = this.token;
    try {
      return await send(method, `${URLS.api}/${path}`, token, form);
    } catch (err) {
      if (![400, 401, 403].includes(err.status)) { // uHoo can answer 400 to an old token
        throw err;
      }
      if (this.token === token) {
        // A 400 is more likely to be about the request, so do not sign in for it as often
        if (Date.now() < this.signedInAt + (err.status === 400 ? LOGIN_RETRY : LOGIN_FRESH)) {
          throw err; // the sign-in is new, so that is not the problem
        }
        this.log.debug('uHoo refused the saved sign-in, signing in again');
        await this.login();
      }
      return send(method, `${URLS.api}/${path}`, this.token, form);
    }
  }

  /** The current readings of every device. */
  async latest() {
    const reply = await this.call('GET', 'allconsumerdata');
    if (!reply || !Array.isArray(reply.devices)) {
      throw new UhooError('unexpected reply to allconsumerdata');
    }
    return reply;
  }

  /** Minute readings from one unix time up to, not including, another. */
  async minutes(serialNumber, from, to) {
    let reply;
    try {
      reply = await this.call('POST', 'getminutedata', {
        serialNumber, timestampFrom: `${from}.0`, timestampTo: `${to}.0`, color: '0',
      });
    } catch (err) {
      if (/device has no data/i.test(err.message)) { // a 404, but only an empty period
        return [];
      }
      throw err;
    }
    if (!reply || !Array.isArray(reply.data)) {
      throw new UhooError('unexpected reply to getminutedata');
    }
    // uHoo puts null in the list where it has no reading
    return reply.data.filter((r) => r && Number.isFinite(r.timestamp) && r.timestamp >= from && r.timestamp < to);
  }
}

module.exports = { Uhoo, UhooError, URLS, encryptPassword };
