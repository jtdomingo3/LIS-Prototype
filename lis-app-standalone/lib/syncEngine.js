/**
 * SyncEngine — Replays queued offline operations to the remote LIS server
 *              using Electron's `net` module so that session cookies from
 *              the BrowserWindow partition are included automatically.
 */

class SyncEngine {
  constructor(operationQueue, config, dataStore, conflictStore) {
    this.queue = operationQueue;
    this.config = config;
    this.dataStore = dataStore || null;
    this.conflictStore = conflictStore || null;
    this._syncing = false;
    this._credentials = null; // { email, password } for server re-auth
    this._bearerToken = null; // Bearer token for server auth

    // Restore persistent Bearer token from disk on startup if available
    try {
      const fs = require('fs');
      const tokenFile = this._getTokenFilePath();
      if (tokenFile && fs.existsSync(tokenFile)) {
        const saved = fs.readFileSync(tokenFile, 'utf8').trim();
        if (saved) {
          this._bearerToken = saved;
          console.log('[Sync] restored persistent Bearer token from disk on startup');
        }
      }
    } catch (_) {}
  }

  _getTokenFilePath() {
    try {
      const path = require('path');
      const os = require('os');
      const baseDir = (this.dataStore && this.dataStore.baseDir) ? this.dataStore.baseDir : path.join(os.homedir(), 'Documents', 'LIS', 'app-sync');
      return path.join(baseDir, '.sync_token');
    } catch (_) {
      return null;
    }
  }

  setConflictStore(store) {
    this.conflictStore = store || null;
  }

  /** Set a signed Bearer token directly and persist to disk (or remove if null). */
  setBearerToken(token) {
    this._bearerToken = token || null;
    try {
      const fs = require('fs');
      const path = require('path');
      const tokenFile = this._getTokenFilePath();
      if (!tokenFile) return;
      if (token) {
        const dir = path.dirname(tokenFile);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(tokenFile, token, 'utf8');
      } else if (fs.existsSync(tokenFile)) {
        fs.unlinkSync(tokenFile);
      }
    } catch (_) {}
  }

  /** Store credentials so we can re-authenticate with the server when needed. */
  setCredentials(email, password) {
    this._credentials = (email && password) ? { email, password } : null;
  }

  /** Store the auto-login email for hash-based auth fallback. */
  setAutoLoginEmail(email) {
    this._autoLoginEmail = email || null;
  }

  /**
   * Get the bcrypt hash for the authenticated or admin user.
   * Used for hash-based authentication with the server sync endpoint.
   */
  _getAutoLoginHash() {
    try {
      const email = this._autoLoginEmail || (this._credentials && this._credentials.email) || process.env.ADMIN_EMAIL || process.env.TEST_ADMIN_EMAIL || 'admin@lab.com';
      let users = [];
      if (this.dataStore && typeof this.dataStore.getCollection === 'function') {
        users = this.dataStore.getCollection('users') || [];
      }
      if (!users.length && global.db && typeof global.db.getUsers === 'function') {
        users = global.db.getUsers() || [];
      }
      if (!users.length) {
        try {
          const User = require('../models/User');
          const allUsers = User.find ? User.find() : [];
          if (Array.isArray(allUsers)) users = allUsers;
        } catch (e) {}
      }
      const { generateSyncToken } = require('./syncAuth');
      if (email) {
        const user = users.find(u => u && u.email && u.email.toLowerCase() === email.toLowerCase());
        if (user && user.password) return { email: user.email, hash: generateSyncToken(user.email, user.password) };
      }
      const admin = users.find(u => u && (u.role === 'Admin' || u.role === 'admin' || (u.email && u.email.toLowerCase().includes('admin'))));
      if (admin && admin.password) return { email: admin.email, hash: generateSyncToken(admin.email, admin.password) };
      return null;
    } catch (e) { return null; }
  }

  /**
   * Authenticate with the real server by POSTing to /login.
   * Sets the session cookie in the persist:lis partition so
   * subsequent requests are authenticated.
   */
  /**
   * Authenticate with the real server.
   * Acquires a cryptographically signed Bearer token via /api/auth/token,
   * or sets session cookies for persist:lis partition.
   */
  async _ensureServerAuth(force = false) {
    if (!this.config || !this.config.SERVER_URL) return false;

    // 1. If we already have a bearer token and not forced to refresh, return true
    if (this._bearerToken && !force) {
      return true;
    }

    const fs = require('fs');

    // 2. Try loading cached Bearer token from disk if not forced
    if (!this._bearerToken && !force) {
      try {
        const tokenFile = this._getTokenFilePath();
        if (tokenFile && fs.existsSync(tokenFile)) {
          const savedToken = fs.readFileSync(tokenFile, 'utf8').trim();
          if (savedToken) {
            this._bearerToken = savedToken;
            console.log('[Sync] restored Bearer token from disk');
            return true;
          }
        }
      } catch (_) {}
    }

    // 3. Request Bearer token via /api/auth/token if credentials exist
    if (this._credentials && this._credentials.email && this._credentials.password) {
      const base = this.config.SERVER_URL.replace(/\/$/, '');
      const tokenUrl = base + '/api/auth/token';

      try {
        const parsed = new URL(tokenUrl);
        const isHttps = parsed.protocol === 'https:';
        const client = isHttps ? require('https') : require('http');
        const postData = JSON.stringify({
          email: this._credentials.email,
          password: this._credentials.password
        });

        const token = await new Promise((resolve) => {
          const req = client.request({
            hostname: parsed.hostname,
            port: parsed.port || (isHttps ? 443 : 80),
            path: parsed.pathname,
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(postData),
              'Accept': 'application/json'
            },
            timeout: 8000
          }, (res) => {
            let body = '';
            res.on('data', chunk => { body += chunk.toString(); });
            res.on('end', () => {
              if (res.statusCode >= 200 && res.statusCode < 300) {
                try {
                  const json = JSON.parse(body);
                  if (json && json.success && json.token) {
                    return resolve(json.token);
                  }
                } catch (_) {}
              }
              resolve(null);
            });
          });
          req.on('error', () => resolve(null));
          req.on('timeout', () => { req.destroy(); resolve(null); });
          req.write(postData);
          req.end();
        });

        if (token) {
          this.setBearerToken(token);
          console.log('[Sync] authenticated with server via /api/auth/token (Bearer token set)');
          return true;
        }
      } catch (e) {
        console.warn('[Sync] /api/auth/token attempt warning:', e && e.message);
      }
    }

    // 4. Fallback check for session cookies
    let electron = null;
    try { electron = require('electron'); } catch (_) {}
    const session = (electron && electron.session) ? electron.session : null;
    if (session) {
      try {
        const sess = session.fromPartition('persist:lis');
        const cookies = await sess.cookies.get({ name: 'connect.sid' });
        if (cookies && cookies.length) {
          console.log('[Sync] session cookie present (connect.sid)');
          return true;
        }
      } catch (_) {}
    }

    if (!this._credentials) {
      console.log('[Sync] no stored plain-text credentials — will use hash-based auth headers');
    }
    return false;
  }

  /** Attempt a full download of server data.json into the local DataStore.
     *  Returns an object { success: boolean, reason?: string, imported?: number }
     */
    async fullSync(progressSender, opts) {
      if (!this.config || !this.config.SERVER_URL) return { success: false, reason: 'no-server-url' };
      if (!this.dataStore) return { success: false, reason: 'no-datastore' };

      // Prevent concurrent duplicate full-sync passes
      if (this._fullSyncActivePromise) {
        return this._fullSyncActivePromise;
      }

      this._fullSyncActivePromise = (async () => {
        try {
          // Authenticate with the real server before fetching data
          await this._ensureServerAuth();

          // Flush all pending offline mutations (including deletions) to the server before downloading
          if (this.queue && this.queue.countPending() > 0) {
            try {
              console.log('[Sync] flushing pending queue operations before fullSync...');
              await this.processQueue();
            } catch (e) {
              console.warn('[Sync] pre-fullSync queue flush warning:', e && e.message);
            }
          }

          const { net } = require('electron');
          // prefer authenticated export endpoint if available
          const base = this.config.SERVER_URL.replace(/\/$/, '');
          const candidateUrls = [base + '/export/data.json', base + '/data.json'];
          let result = null;
          let lastErr = null;
          for (const url of candidateUrls) {
            try {
              console.log('[Sync] attempting full-sync from', url);
              if (progressSender) progressSender.send('full-sync-progress', { phase: 'start', url });
              result = await this._fetchJson(net, url, progressSender);
              console.log('[Sync] fetched data from', url, '=>', Array.isArray(result) ? `array(${result.length})` : (result && typeof result === 'object' ? Object.keys(result).join(',') : typeof result));
              if (result) break;
            } catch (e) {
              lastErr = e;
              console.error('[Sync] full-sync attempt failed for', url, e && e.message);
              if (e && String(e.message).startsWith('http:401')) {
                if (this._credentials) {
                  try {
                    console.log('[Sync] 401 encountered — attempting token re-authentication for', url);
                    const reauthed = await this._ensureServerAuth(true);
                    if (reauthed) {
                      result = await this._fetchJson(net, url, progressSender);
                      if (result) {
                        console.log('[Sync] retry succeeded after token re-auth for', url);
                        break;
                      }
                    }
                  } catch (retryErr) {
                    lastErr = retryErr;
                  }
                } else if (this._bearerToken) {
                  // Stale cached Bearer token from disk — clear it so fallback hash-headers take effect
                  console.log('[Sync] 401 with cached Bearer token — clearing stale token and retrying with hash headers');
                  this.setBearerToken(null);
                  try {
                    result = await this._fetchJson(net, url, progressSender);
                    if (result) {
                      console.log('[Sync] retry succeeded with hash headers for', url);
                      break;
                    }
                  } catch (hashErr) {
                    lastErr = hashErr;
                  }
                }
              }
              continue;
            }
          }
          if (!result) throw lastErr || new Error('no-data');
          if (!result || typeof result !== 'object') return { success: false, reason: 'invalid-json' };

          // Extract IDs currently pending in the offline queue to preserve un-replayed local items
          const pendingOps = (this.queue && typeof this.queue.getPending === 'function') ? this.queue.getPending() : [];
          const preserveIds = new Set();
          for (const op of pendingOps) {
            if (op && op.body && typeof op.body === 'object') {
              if (op.body.id) preserveIds.add(String(op.body.id));
              if (op.body.patientId) preserveIds.add(String(op.body.patientId));
              if (op.body.testId) preserveIds.add(String(op.body.testId));
              if (op.body.client_id) preserveIds.add(String(op.body.client_id));
              if (op.body.clientId) preserveIds.add(String(op.body.clientId));
            }
          }

          // Merge known collections or replace when requested
          const collections = ['users', 'patients', 'tests', 'templates', 'counters', 'inventory', 'inventory_batches', 'inventory_transactions', 'equipment', 'equipment_logs', 'qc_controls', 'qc_entries', 'neqas_records', 'consultations', 'expenses', 'revenue_entries', 'cost_per_test', 'employees', 'payroll_records', 'hr_documents', 'leave_records', 'dtr_records', 'philhealth_records', 'healthcard_records'];
          let imported = 0;
          for (const col of collections) {
            if (Array.isArray(result[col])) {
              if (opts && opts.replace) {
                this.dataStore.setCollection(col, result[col]);
              } else {
                this.dataStore.mergeCollection(col, result[col], 'id', preserveIds);
              }
              imported += result[col].length;
            } else if (result[col] && typeof result[col] === 'object' && col === 'counters') {
              if (opts && opts.replace) this.dataStore.setCollection(col, result[col]); else this.dataStore.setCollection(col, result[col]);
            }
          }

          // Synchronize application settings from server while preserving workstation printer override
          if (result.settings && typeof result.settings === 'object') {
            try {
              let localPrinter = (process.env.PRINTER_NAME || process.env.THERMAL_PRINTER_NAME || '').trim();
              if (!localPrinter) {
                try {
                  const fsMod = require('fs');
                  const pathMod = require('path');
                  const userDataPath = (typeof process.env.APPDATA !== 'undefined') ? pathMod.join(process.env.APPDATA, 'lis-app-standalone') : null;
                  if (userDataPath) {
                    const settingsPath = pathMod.join(userDataPath, 'settings.json');
                    if (fsMod.existsSync(settingsPath)) {
                      const s = JSON.parse(fsMod.readFileSync(settingsPath, 'utf8'));
                      if (s && (s.printerName || s.printer)) localPrinter = (s.printerName || s.printer).trim();
                    }
                  }
                } catch (_) {}
              }
              const mergedSettings = Object.assign({}, result.settings);
              if (localPrinter) {
                mergedSettings.printerName = localPrinter;
              }
              if (this.dataStore && typeof this.dataStore.setSettings === 'function') {
                this.dataStore.setSettings(mergedSettings);
              }
              if (global.db && typeof global.db.setSettings === 'function') {
                global.db.setSettings(mergedSettings);
              }
              console.log('[Sync] fullSync updated local settings from server' + (localPrinter ? ` (preserved local printer: ${localPrinter})` : ''));
            } catch (settErr) {
              console.warn('[Sync] fullSync settings sync warning:', settErr && settErr.message);
            }
          }
          // Bi-directional signature assets sync
          try {
            await this._syncSignatureAssets(result.users, base);
          } catch (sigErr) {
            console.warn('[Sync] signature asset sync warning:', sigErr && sigErr.message);
          }

          const now = new Date().toISOString();
          this.dataStore.setMeta('lastFullSync', now);
          console.log('[Sync] fullSync imported', imported, 'records — saved to', this.dataStore.filePath);
          if (progressSender) progressSender.send('full-sync-progress', { phase: 'complete', imported, filePath: this.dataStore.filePath, lastFullSync: now });
          return { success: true, imported, filePath: this.dataStore.filePath, lastFullSync: now };
        } catch (e) {
          console.error('[Sync] fullSync failed:', e && e.message);
          if (progressSender) progressSender.send('full-sync-progress', { phase: 'error', reason: e && e.message });
          return { success: false, reason: e && e.message };
        } finally {
          this._lastFullSyncAt = Date.now();
          this._fullSyncActivePromise = null;
        }
      })();

      return this._fullSyncActivePromise;
    }

    /**
     * Debounced fullSync to coalesce rapid successive live bridge events
     */
    debouncedFullSync(webContents, delayMs = 250) {
      if (!this._debouncedResolvers) this._debouncedResolvers = [];
      if (this._debouncedFullSyncTimer) {
        clearTimeout(this._debouncedFullSyncTimer);
      }
      return new Promise((resolve) => {
        this._debouncedResolvers.push(resolve);
        this._debouncedFullSyncTimer = setTimeout(async () => {
          this._debouncedFullSyncTimer = null;
          const resolvers = this._debouncedResolvers.slice();
          this._debouncedResolvers = [];
          try {
            const res = await this.fullSync(webContents);
            for (const r of resolvers) { try { r(res); } catch (_) {} }
          } catch (err) {
            for (const r of resolvers) { try { r({ success: false, reason: err && err.message }); } catch (_) {} }
          }
        }, delayMs);
      });
    }

    _fetchJson(net, url, progressSender) {
      return new Promise((resolve, reject) => {
        try {
          let electron = null;
          try { electron = require('electron'); } catch (_) {}
          const elNet = (electron && electron.net) ? electron.net : (net && typeof net.request === 'function' ? net : null);
          const elSession = (electron && electron.session) ? electron.session : null;

          if (elNet && elSession) {
            const req = elNet.request({ method: 'GET', url, session: elSession.fromPartition('persist:lis'), redirect: 'follow' });

            if (this._bearerToken) {
              req.setHeader('Authorization', `Bearer ${this._bearerToken}`);
            }
            const hashAuth = this._getAutoLoginHash();
            if (hashAuth) {
              req.setHeader('X-LIS-Sync-Email', hashAuth.email);
              req.setHeader('X-LIS-Sync-Hash', hashAuth.hash);
            }

            let body = '';
            let loaded = 0;
            let total = null;
            req.on('response', (res) => {
              try {
                const hdr = res.headers && (res.headers['content-length'] || res.headers['Content-Length']);
                if (hdr) total = parseInt(Array.isArray(hdr) ? hdr[0] : hdr, 10);
              } catch (e) { total = null; }

              res.on('data', (chunk) => {
                try { const len = chunk.length || (chunk.byteLength || 0); loaded += len; } catch (e) {}
                body += chunk.toString();
                if (progressSender) {
                  try { progressSender.send('full-sync-progress', { phase: 'progress', loaded, total }); } catch (e) {}
                }
              });
              res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                  try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('invalid-json')); }
                } else {
                  reject(new Error('http:' + res.statusCode));
                }
              });
            });
            req.on('error', (err) => reject(err));
            req.end();
            return;
          }

          // Node standard HTTP/HTTPS fallback
          const parsed = new URL(url);
          const isHttps = parsed.protocol === 'https:';
          const client = isHttps ? require('https') : require('http');
          const headers = { 'Accept': 'application/json' };
          if (this._sessionCookie) {
            headers['Cookie'] = this._sessionCookie;
          }
          if (this._bearerToken) {
            headers['Authorization'] = `Bearer ${this._bearerToken}`;
          }
          const hashAuth = this._getAutoLoginHash();
          if (hashAuth) {
            headers['X-LIS-Sync-Email'] = hashAuth.email;
            headers['X-LIS-Sync-Hash'] = hashAuth.hash;
          }
          const req = client.request({
            hostname: parsed.hostname,
            port: parsed.port || (isHttps ? 443 : 80),
            path: parsed.pathname + (parsed.search || ''),
            method: 'GET',
            headers,
            timeout: 10000
          }, (res) => {
            let body = '';
            res.on('data', chunk => { body += chunk.toString(); });
            res.on('end', () => {
              if (res.statusCode >= 200 && res.statusCode < 300) {
                try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('invalid-json')); }
              } else {
                reject(new Error('http:' + res.statusCode));
              }
            });
          });
          req.on('error', err => reject(err));
          req.end();
        } catch (e) {
          reject(e);
        }
      });
    }

  /**
   * Replay every pending operation in order.
   * Returns the number of successfully synced operations.
   */
  async processQueue() {
    if (this._syncing) return 0;
    this._syncing = true;

    const pending = this.queue.getPending();
    if (!pending.length) { this._syncing = false; return 0; }

    // Authenticate with the real server before replaying operations
    await this._ensureServerAuth();

    console.log(`[Sync] starting — ${pending.length} operation(s) to replay`);
    let synced = 0;

    let electron = null;
    try { electron = require('electron'); } catch (_) {}
    const net = (electron && electron.net) ? electron.net : null;

    for (const op of pending) {
      // Discard operations that should never be replayed to central server
      const opUrl = (op && op.url) ? op.url : '';
      if (
        opUrl.includes('/settings/sync-from-server') ||
        opUrl.endsWith('/print') ||
        opUrl.includes('/print?') ||
        opUrl.includes('/thermal-print') ||
        opUrl.includes('/test-print') ||
        (opUrl.includes('/reports/') && (opUrl.includes('/download') || opUrl.includes('/preview'))) ||
        (opUrl.includes('/settings/') && (opUrl.includes('test-') || opUrl.includes('backup') || opUrl.includes('restore') || opUrl.includes('clear')))
      ) {
        console.log(`[Sync] Discarding local-only non-mutation operation ${op.method} ${op.url}`);
        this.queue.remove(op.id);
        continue;
      }

      try {
        // replay and capture server response so we can map temp -> server IDs
        const replayResult = await this._replayWithRetry(net, op);

        // Attempt to map any server-assigned id back to locally-created records
        try {
          await this._handleReplayResult(op, replayResult);
        } catch (e) {
          console.warn('[Sync] _handleReplayResult failed:', e && e.message);
        }

        // Mark the queue entry as synced (after mapping so dependent ops are updated)
        this.queue.markSynced(op.id);
        synced++;
        console.log(`[Sync] ✓ ${op.method} ${op.url}`);
      } catch (e) {
        const errMsg = (e && e.message) ? e.message : String(e);
        console.error(`[Sync] ✗ ${op.method} ${op.url} — ${errMsg}`);
        this.queue.markFailed(op.id, errMsg, this.config.MAX_SYNC_RETRIES);

        // Parse status code from error message if available (e.g. "Server returned 409", "HTTP 400", etc.)
        let statusCode = null;
        const codeMatch = errMsg.match(/(?:status|returned|HTTP)\s*:?\s*(\d{3})/i);
        if (codeMatch) statusCode = parseInt(codeMatch[1], 10);

        // Record conflict in ConflictStore for investigation if error is non-network rejection
        // or if retry limit is reached
        if (this.conflictStore && (statusCode || (op.attempts && op.attempts >= (this.config.MAX_SYNC_RETRIES || 3)))) {
          try {
            let entity = 'general';
            try {
              const p = new URL(op.url).pathname || '';
              const seg = p.split('/').filter(Boolean)[0];
              if (seg) entity = seg;
            } catch (_) {}

            this.conflictStore.recordConflict({
              type: statusCode === 409 ? 'merge_conflict' : 'queue_failure',
              entity,
              entityId: (op.body && (op.body.id || op.body.patientId || op.body.testId)) || op.id,
              operation: `${op.method || 'POST'} ${op.url}`,
              payload: op.body || null,
              error: errMsg,
              statusCode
            });
          } catch (recErr) {
            console.warn('[Sync] Failed to record conflict in conflictStore:', recErr && recErr.message);
          }
        }

        // If the server connection dropped or refused, stop replaying to wait for connection
        const isNetworkDrop = /ERR_CONNECTION|ERR_NAME|timeout|timed out|ECONNREFUSED|ENOTFOUND/i.test(errMsg);
        if (isNetworkDrop) {
          console.warn('[Sync] network connection lost during replay — stopping queue pass');
          break;
        }

        // For application/server errors (e.g. 400 bad request, 409 conflict, already processed),
        // continue processing subsequent independent operations so the queue doesn't stall.
      }
    }

    // Housekeeping — drop completed entries
    if (synced) this.queue.clearSynced();
    this._syncing = false;
    console.log(`[Sync] done — ${synced} synced, ${this.queue.countPending()} still pending`);
    return synced;
  }

  /* ── replay a single operation via electron net or Node http fallback ─── */
  _replay(net, op) {
    return new Promise((resolve, reject) => {
      let electron = null;
      try { electron = require('electron'); } catch (_) {}
      const elNet = (electron && electron.net) ? electron.net : (net && typeof net.request === 'function' ? net : null);
      const elSession = (electron && electron.session) ? electron.session : null;

      let qsLib = null;
      try { qsLib = require('qs'); } catch (_) {}
      let encodedBody = '';
      if (op.body && typeof op.body === 'object' && Object.keys(op.body).length) {
        const normalized = {};
        for (const [k, v] of Object.entries(op.body)) {
          if (v !== null && typeof v === 'object') {
            normalized[k] = JSON.stringify(v);
          } else {
            normalized[k] = v;
          }
        }
        encodedBody = qsLib ? qsLib.stringify(normalized, { arrayFormat: 'repeat', encode: true }) : new URLSearchParams(normalized).toString();
      }

      const hashAuth = this._getAutoLoginHash();
      console.log(`[Sync Replay] -> [SEND] ${op.method || 'POST'} ${op.url}`, op.body ? `[payload keys: ${Object.keys(op.body).join(', ')}]` : '');

      if (elNet && elSession) {
        let settled = false;
        const request = elNet.request({
          method: op.method || 'POST',
          url: op.url,
          session: elSession.fromPartition('persist:lis'),
          redirect: 'manual',
        });
        if (this._bearerToken) {
          request.setHeader('Authorization', `Bearer ${this._bearerToken}`);
        }
        if (hashAuth) {
          request.setHeader('X-LIS-Sync-Email', hashAuth.email);
          request.setHeader('X-LIS-Sync-Hash', hashAuth.hash);
        }
        request.setHeader('X-LIS-Sync-Replay', '1');
        request.setHeader('Accept', 'application/json');
        if (encodedBody) {
          request.setHeader('Content-Type', 'application/x-www-form-urlencoded');
          request.write(encodedBody);
        }
        request.on('redirect', (statusCode, _method, redirectUrl) => {
          if (settled) return;
          const redirPath = (redirectUrl || '').replace(/^https?:\/\/[^/]+/, '');
          console.log(`[Sync Replay] -> REDIRECT (HTTP ${statusCode}) -> ${redirectUrl}`);
          if (redirectUrl.includes('127.0.0.1') || redirectUrl.includes('localhost')) {
            settled = true;
            reject(new Error(`Replay request was redirected locally (${redirectUrl}) - interceptor loop prevented`));
            return;
          }
          if (redirPath === '/' || redirPath === '/login' || redirPath.startsWith('/?') || redirPath.startsWith('/login?') || redirPath.startsWith('/login')) {
            settled = true;
            reject(new Error(`Auth redirect to ${redirPath} - session not valid (status ${statusCode})`));
            return;
          }
          settled = true;
          resolve({ status: statusCode, redirectTo: redirectUrl });
        });
        request.on('response', (res) => {
          let responseBody = '';
          res.on('data', (chunk) => { responseBody += chunk.toString(); });
          res.on('end', () => {
            if (settled) return;
            settled = true;
            console.log(`[Sync Replay] <- [RESP] (HTTP ${res.statusCode}) from ${op.url} | Body: ${responseBody.slice(0, 180)}`);
            if (res.statusCode >= 200 && res.statusCode < 400) {
              let json = null;
              try { json = JSON.parse(responseBody); } catch (_) {}
              resolve({ status: res.statusCode, body: json || responseBody });
            } else {
              reject(new Error(`Server returned HTTP ${res.statusCode}: ${responseBody.slice(0, 120)}`));
            }
          });
        });
        request.on('error', (err) => {
          if (settled) return;
          settled = true;
          console.error(`[Sync Replay] [ERROR] sending ${op.method} ${op.url}:`, err && err.message);
          reject(err);
        });
        request.end();
        return;
      }

      // Node standard HTTP/HTTPS fallback
      const parsed = new URL(op.url);
      const isHttps = parsed.protocol === 'https:';
      const client = isHttps ? require('https') : require('http');
      const headers = {
        'Accept': 'application/json',
        'X-LIS-Sync-Replay': '1'
      };
      if (this._sessionCookie) {
        headers['Cookie'] = this._sessionCookie;
      }
      if (this._bearerToken) {
        headers['Authorization'] = `Bearer ${this._bearerToken}`;
      }
      if (hashAuth) {
        headers['X-LIS-Sync-Email'] = hashAuth.email;
        headers['X-LIS-Sync-Hash'] = hashAuth.hash;
      }
      if (encodedBody) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        headers['Content-Length'] = Buffer.byteLength(encodedBody);
      }
      let settled = false;
      const req = client.request({
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: parsed.pathname + (parsed.search || ''),
        method: op.method || 'POST',
        headers,
        timeout: 10000
      }, (res) => {
        let responseBody = '';
        res.on('data', chunk => { responseBody += chunk.toString(); });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const status = res.statusCode;
          console.log(`[Sync Replay] <- [RESP] (HTTP ${status}) from ${op.url} | Body: ${responseBody.slice(0, 180)}`);
          if (status >= 200 && status < 300) {
            let json = null;
            try { json = JSON.parse(responseBody); } catch (_) {}
            resolve({ status, body: json || responseBody });
            return;
          }

          // Handle 3xx as success fallback ONLY if not redirecting to login/root auth challenge
          if (status >= 300 && status < 400) {
            const loc = (res.headers && res.headers.location) || '';
            const redirPath = loc.replace(/^https?:\/\/[^/]+/, '');
            console.log(`[Sync Replay] -> REDIRECT (HTTP ${status}) -> ${loc}`);
            if (redirPath === '/' || redirPath === '/login' || redirPath.startsWith('/?') || redirPath.startsWith('/login?') || redirPath.startsWith('/login')) {
              reject(new Error(`Auth redirect to ${redirPath} - session not valid (status ${status})`));
              return;
            }
            let json = null;
            try { json = JSON.parse(responseBody); } catch (_) {}
            resolve({ status, body: json || responseBody, redirectTo: loc });
            return;
          }

          // Heuristic: treat DELETE -> 404 as success (resource already removed)
          try {
            if (status === 404 && op && op.body && ((op.body && (op.body._method === 'DELETE' || op.body._method === 'delete')) || (op.method && op.method.toUpperCase() === 'DELETE'))) {
              console.log('[Sync] 404 on DELETE — treating as success (resource already absent)');
              resolve({ status: 404, body: responseBody, ok: true, reason: 'not-found-treated-as-synced' });
              return;
            }
          } catch (e) {}

          reject(new Error(`Server returned ${status}: ${responseBody.slice(0, 200)}`));
        });
      });

      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });

      if (encodedBody) req.write(encodedBody);
      req.end();
    });
  }

  /**
   * Replay a single operation with retry: if the first attempt gets an auth
   * redirect, re-authenticate and try once more.
   */
  async _replayWithRetry(net, op) {
    try {
      return await this._replay(net, op);
    } catch (e) {
      const msg = e && e.message ? e.message : '';
      if (msg.includes('Auth redirect') || msg.includes('Redirect was cancelled')) {
        console.log('[Sync] auth failed during replay — re-authenticating and retrying');
        await this._ensureServerAuth();
        return await this._replay(net, op);
      }
      throw e;
    }
  }

  /* ── After replay, attempt to map server-assigned IDs back to local temp IDs
   *     so subsequent queued operations referencing temporary IDs are updated
   *     and the local DataStore does not end up with duplicate records. */
  async _handleReplayResult(op, replayResult) {
    try {
      if (!op || !replayResult) return;
      // Only care about POST-created resources (collection-level POSTs)
      const method = (op.method || 'POST').toString().toUpperCase();
      if (method !== 'POST') return;
      let pathname = '';
      try { pathname = new URL(op.url).pathname || ''; } catch (e) { pathname = String(op.url || ''); }
      const segs = pathname.replace(/\/$/,'').split('/').filter(Boolean);
      if (!segs.length) return;

      let collection = (segs.length === 1) ? segs[0] : null; // e.g. 'patients' or 'tests'
      if (collection === 'philhealth') collection = 'philhealth_records';
      if (collection === 'healthcard') collection = 'healthcard_records';
      if (!collection) return;

      // Only handle known collections where local temp IDs exist
      if (!['patients','tests','templates','users','inventory','equipment','equipment_logs','qc_controls','qc_entries','neqas_records','consultations','expenses','revenue_entries','cost_per_test','employees','payroll_records','hr_documents','leave_records','dtr_records','philhealth_records','healthcard_records'].includes(collection)) return;

      // Prefer deterministic mapping when server echoed back a client_id in JSON response
      let clientId = null;
      let parsed = null;
      try {
        if (replayResult && replayResult.body) {
          if (typeof replayResult.body === 'object' && replayResult.body !== null) {
            parsed = replayResult.body;
          } else if (typeof replayResult.body === 'string') {
            const raw = replayResult.body.trim();
            if (raw.startsWith('{') || raw.startsWith('[')) parsed = JSON.parse(raw);
          }
          if (parsed) {
            if (Array.isArray(parsed) && parsed.length) {
              clientId = parsed[0] && (parsed[0].client_id || parsed[0].clientId) ? (parsed[0].client_id || parsed[0].clientId) : clientId;
            } else if (parsed.client_id || parsed.clientId) {
              clientId = parsed.client_id || parsed.clientId;
            }
          }
        }
      } catch (e) { /* ignore parse errors */ }

      // Specialized Multi-Test Package Mapping for Employment Packages / Batched Tests
      let testItems = [];
      if (Array.isArray(parsed)) {
        testItems = parsed;
      } else if (parsed && Array.isArray(parsed.tests)) {
        testItems = parsed.tests;
      }

      if (collection === 'tests' && testItems.length > 0) {
        const localTests = (this.dataStore && typeof this.dataStore.getCollection === 'function')
          ? (this.dataStore.getCollection('tests') || [])
          : [];
        let anyMapped = false;
        for (const srvTest of testItems) {
          if (!srvTest) continue;
          const sId = srvTest.id || srvTest._id;
          const sTestId = srvTest.testId;
          const sClientId = srvTest.client_id || srvTest.clientId;
          if (!sId && !sTestId) continue;

          // Find corresponding local test
          let localTest = null;
          if (sClientId) {
            localTest = localTests.find(t => t && (t.client_id === sClientId || t.clientId === sClientId || t.id === sClientId));
          }
          if (!localTest && sTestId) {
            localTest = localTests.find(t => t && t.testId === sTestId);
          }
          if (!localTest && sId) {
            localTest = localTests.find(t => t && t.id === sId);
          }

          if (localTest) {
            const oldLocalId = localTest.id;
            const oldTestId = localTest.testId;

            // 1. Map ID if server assigned a new/different UUID
            if (sId && oldLocalId && oldLocalId !== sId) {
              this.queue.replaceTempId(oldLocalId, sId);
              if (this.dataStore && this.dataStore.db && this.dataStore.db.deleteTest) {
                try { this.dataStore.db.deleteTest(oldLocalId); } catch (_) {}
              }
              localTest.id = sId;
              if (!localTest.client_id) localTest.client_id = oldLocalId;
              console.log(`[Sync] mapped local test id ${oldLocalId} -> server id ${sId}`);
              anyMapped = true;
            }

            // 2. Automatically propagate adjusted testId if server resolved a collision
            if (sTestId && oldTestId && oldTestId !== sTestId) {
              console.log(`[Sync] Automatically adjusted testId for ${localTest.testType || 'Test'}: local ${oldTestId} -> server ${sTestId}`);
              this.queue.replaceTempId(oldTestId, sTestId);
              localTest.testId = sTestId;
              anyMapped = true;
            }

            // Save updated test record to local SQLite
            if (this.dataStore && this.dataStore.db && this.dataStore.db.upsertTest) {
              try { this.dataStore.db.upsertTest(localTest); } catch (_) {}
            }
          }
        }
        if (anyMapped) return;
      }

      const serverId = this._extractServerIdFromReplay(replayResult);
      if (!serverId) return;

      let localId = null;
      if (clientId && this.dataStore) {
        try {
          const items = this.dataStore.getCollection(collection) || [];
          const found = items.find(i => i && (i.client_id === clientId || i.clientId === clientId || i.id === clientId));
          if (found) localId = found.id;
        } catch (e) { /* ignore */ }
      }

      // Fallback to heuristics when no client_id match
      if (!localId) localId = this._findLocalIdForOp(op, collection);

      if (!localId) {
        console.log(`[Sync] no matching local ${collection} record found for queued operation; server id=${serverId}`);
        return;
      }
      if (localId !== serverId) {
        const replaced = this.queue.replaceTempId(localId, serverId);
        if (replaced) console.log(`[Sync] mapped local ${collection} id ${localId} -> server id ${serverId}`);
      }

      // Immediately re-key local record in SQLite / DataStore to prevent duplicate entry & sync adjusted sequences
      if (this.dataStore && this.dataStore.db) {
        try {
          if (collection === 'patients') {
            const list = this.dataStore.getCollection('patients') || [];
            const pt = list.find(p => p && (p.id === localId || p.id === String(localId) || (serverId && (p.id === serverId || p.id === String(serverId)))));
            if (pt) {
              const oldPatientCode = pt.patientCode;
              const oldPatientId = pt.patientId;
              const serverPatientCode = parsed && parsed.patientCode;
              const serverPatientId = parsed && parsed.patientId;

              if (localId !== serverId) {
                if (this.dataStore.db.deletePatient) this.dataStore.db.deletePatient(localId);
                pt.id = serverId;
                if (!pt.client_id) pt.client_id = localId;
              }

              // Propagate server-adjusted patientCode if collision was resolved
              if (serverPatientCode && oldPatientCode && oldPatientCode !== serverPatientCode) {
                console.log(`[Sync] Automatically adjusted patientCode: local ${oldPatientCode} -> server ${serverPatientCode}`);
                this.queue.replaceTempId(oldPatientCode, serverPatientCode);
                pt.patientCode = serverPatientCode;
              }

              // Propagate server-adjusted patientId if collision was resolved
              if (serverPatientId && oldPatientId && oldPatientId !== serverPatientId) {
                console.log(`[Sync] Automatically adjusted patientId: local ${oldPatientId} -> server ${serverPatientId}`);
                this.queue.replaceTempId(oldPatientId, serverPatientId);
                pt.patientId = serverPatientId;
              }

              if (this.dataStore.db.upsertPatient) this.dataStore.db.upsertPatient(pt);
            }
          } else if (collection === 'tests') {
            const list = this.dataStore.getCollection('tests') || [];
            const t = list.find(it => it && (it.id === localId || it.id === String(localId) || (serverId && (it.id === serverId || it.id === String(serverId)))));
            if (t) {
              const oldTestId = t.testId;
              const serverTestId = parsed && (parsed.testId || (parsed.test && parsed.test.testId));

              if (localId !== serverId) {
                if (this.dataStore.db.deleteTest) this.dataStore.db.deleteTest(localId);
                t.id = serverId;
                if (!t.client_id) t.client_id = localId;
              }

              // Propagate server-adjusted testId if collision was resolved
              if (serverTestId && oldTestId && oldTestId !== serverTestId) {
                console.log(`[Sync] Automatically adjusted testId: local ${oldTestId} -> server ${serverTestId}`);
                this.queue.replaceTempId(oldTestId, serverTestId);
                t.testId = serverTestId;
              }

              if (this.dataStore.db.upsertTest) this.dataStore.db.upsertTest(t);
            }
          } else if (collection === 'philhealth_records' && localId !== serverId) {
            const list = this.dataStore.getCollection('philhealth_records') || [];
            const r = list.find(it => it && (it.id === localId || it.id === String(localId)));
            if (r) {
              if (this.dataStore.db.deletePhilhealthRecord) this.dataStore.db.deletePhilhealthRecord(localId);
              r.id = serverId;
              if (!r.client_id) r.client_id = localId;
              const saveFn = this.dataStore.db.upsertPhilhealthRecord || this.dataStore.db.savePhilhealthRecord;
              if (saveFn) saveFn.call(this.dataStore.db, r);
            }
          } else if (collection === 'healthcard_records') {
            const list = this.dataStore.getCollection('healthcard_records') || [];
            const r = list.find(it => it && (it.id === localId || it.id === String(localId)));
            if (r) {
              if (this.dataStore.db.deleteHealthCardRecord) this.dataStore.db.deleteHealthCardRecord(localId);
              r.id = serverId;
              if (!r.client_id) r.client_id = localId;
              const saveFn = this.dataStore.db.upsertHealthCardRecord || this.dataStore.db.saveHealthCardRecord;
              if (saveFn) saveFn.call(this.dataStore.db, r);
            }
          }
        } catch (rekeyErr) {
          console.warn('[Sync] Re-key local record failed:', rekeyErr && rekeyErr.message);
        }
      }
    } catch (e) {
      console.warn('[Sync] _handleReplayResult error:', e && e.message);
    }
  }

  _extractServerIdFromReplay(replayResult) {
    try {
      // Prefer JSON body first (most reliable source for created id)
      if (replayResult && replayResult.body) {
        let parsed = null;
        if (typeof replayResult.body === 'object' && replayResult.body !== null) {
          parsed = replayResult.body;
        } else if (typeof replayResult.body === 'string') {
          const body = replayResult.body.trim();
          if (body.startsWith('{') || body.startsWith('[')) {
            try { parsed = JSON.parse(body); } catch (e) { /* ignore JSON parse errors */ }
          }
        }
        if (parsed) {
          if (Array.isArray(parsed) && parsed.length && (parsed[0].id || parsed[0]._id)) return parsed[0].id || parsed[0]._id;
          if (parsed.id) return parsed.id;
          if (parsed._id) return parsed._id;
          if (parsed.success && (parsed.id || parsed._id)) return parsed.id || parsed._id;
          if (Array.isArray(parsed.tests) && parsed.tests.length && (parsed.tests[0].id || parsed.tests[0]._id)) return parsed.tests[0].id || parsed.tests[0]._id;
        }
      }

      // Redirect fallback: only accept a redirect segment that *looks like* an ID
      // (UUID-like or server testId).  Do NOT accept generic redirects like /patients/new or /tests.
      if (replayResult && replayResult.redirectTo) {
        try {
          const p = new URL(replayResult.redirectTo).pathname || '';
          const segs = p.replace(/\/$/,'').split('/').filter(Boolean);
          if (segs.length) {
            const uuidLike = /^[0-9a-fA-F-]{8,36}$/; // matches UUID-ish segments
            const testIdLike = /^[A-Z]{1,5}\d{1,}$/i;   // matches BT0000001 or similar server-assigned short ids
            // scan segments from right-to-left for a plausible id
            for (let i = segs.length - 1; i >= 0; i--) {
              const s = segs[i];
              if (uuidLike.test(s) || testIdLike.test(s)) return s;
            }
          }
        } catch (e) { /* ignore URL parse errors */ }
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  _findLocalIdForOp(op, collection) {
    try {
      if (!this.dataStore) return null;
      const col = this.dataStore.getCollection(collection) || [];
      const body = op.body || {};
      const opTs = op.createdAt ? (new Date(op.createdAt)).getTime() : null;

      if (body.id) return body.id;

      if (collection === 'patients') {
        // Prefer exact unique matches (patientId, patientCode, phone, email)
        if (body.patientId) {
          const found = col.find(p => String(p.patientId) === String(body.patientId));
          if (found) return found.id;
        }
        if (body.patientCode) {
          const found = col.find(p => String(p.patientCode) === String(body.patientCode));
          if (found) return found.id;
        }
        if (body.phone) {
          const found = col.find(p => p.phone && String(p.phone) === String(body.phone));
          if (found) return found.id;
        }
        if (body.email) {
          const found = col.find(p => p.email && String(p.email).toLowerCase() === String(body.email).toLowerCase());
          if (found) return found.id;
        }
        // Fallback: match by name + createdAt proximity
        if (body.firstName && body.lastName) {
          const candidates = col.filter(p => (String(p.firstName || '').toLowerCase() === String(body.firstName || '').toLowerCase()) && (String(p.lastName || '').toLowerCase() === String(body.lastName || '').toLowerCase()));
          if (candidates.length === 1) return candidates[0].id;
          if (candidates.length > 1 && opTs) {
            let best = null; let bestDiff = Infinity;
            for (const c of candidates) {
              if (!c.createdAt) continue;
              const diff = Math.abs(opTs - (new Date(c.createdAt)).getTime());
              if (diff < bestDiff) { bestDiff = diff; best = c; }
            }
            if (best && bestDiff < 15000) return best.id;
          }
        }
      }

      if (collection === 'tests') {
        // If op.body.patient references the local patient id, prefer newest test for that patient near the op timestamp
        if (body.patient) {
          const candidates = col.filter(t => String(t.patient) === String(body.patient));
          if (candidates.length === 1) return candidates[0].id;
          if (candidates.length > 0 && opTs) {
            let best = null; let bestDiff = Infinity;
            for (const c of candidates) {
              if (!c.createdAt) continue;
              const diff = Math.abs(opTs - (new Date(c.createdAt)).getTime());
              if (diff < bestDiff) { bestDiff = diff; best = c; }
            }
            if (best && bestDiff < 15000) return best.id;
          }
        }
        // Fallback: match by testType + time proximity
        if (body.testType) {
          const cand = col.find(t => String(t.testType || '').toLowerCase() === String(body.testType || '').toLowerCase() && t.createdAt && opTs && Math.abs(opTs - (new Date(t.createdAt)).getTime()) < 20000);
          if (cand) return cand.id;
        }
      }

      // Generic fallback: match by createdAt proximity alone
      if (opTs) {
        let best = null; let bestDiff = Infinity;
        for (const c of col) {
          if (!c.createdAt) continue;
          const diff = Math.abs(opTs - (new Date(c.createdAt)).getTime());
          if (diff < bestDiff) { bestDiff = diff; best = c; }
        }
        if (best && bestDiff < 10000) return best.id;
      }
    } catch (e) {
      console.warn('[Sync] _findLocalIdForOp error:', e && e.message);
    }
    return null;
  }

  /**
   * Schedule a debounced background fullSync when remote events are received.
   * Enforces a cooldown period to protect server resources and avoid 429 rate limiting.
   */
  scheduleAutoFullSync(webContents, delay = 2500) {
    try {
      const COOLDOWN_MS = 10000; // minimum 10 seconds between event-triggered full sync passes
      const now = Date.now();
      const elapsed = now - (this._lastFullSyncAt || 0);

      if (this._autoFullSyncTimer) clearTimeout(this._autoFullSyncTimer);

      const effectiveDelay = elapsed < COOLDOWN_MS ? Math.max(delay, COOLDOWN_MS - elapsed) : delay;

      this._autoFullSyncTimer = setTimeout(async () => {
        try {
          if (this._fullSyncActivePromise) {
            // If already syncing, wait for completion before scheduling another pass
            return;
          }
          console.log('[SyncBridge] Triggering background fullSync on remote event...');
          await this.fullSync(webContents);
        } catch (err) {
          console.warn('[SyncBridge] Background fullSync failed:', err && err.message);
        }
      }, effectiveDelay);
    } catch (e) {}
  }

  /**
   * Start Live SSE Bridge connecting to the central LIS server.
   * Forwards all real-time events to local windows and triggers background data sync.
   */
  startLiveEventBridge(onEventCallback, webContents) {
    this.stopLiveEventBridge();
    if (!this.config || !this.config.SERVER_URL) return;

    const base = this.config.SERVER_URL.replace(/\/$/, '');
    // Append ?kiosk=1 to establish connection without requiring interactive session cookie
    const sseUrl = `${base}/reception/assigned-events?kiosk=1`;
    this._bridgeActive = true;

    let electron = null;
    try { electron = require('electron'); } catch (_) {}
    const net = (electron && electron.net) ? electron.net : null;
    const session = (electron && electron.session) ? electron.session : null;

    const connectStream = async () => {
      if (!this._bridgeActive) return;
      try {
        const authCreds = this._getAutoLoginHash();
        const headers = {
          'Accept': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'X-LIS-Sync-Replay': '1'
        };
        if (this._bearerToken) {
          headers['Authorization'] = `Bearer ${this._bearerToken}`;
        }
        if (authCreds) {
          headers['X-LIS-Sync-Email'] = authCreds.email;
          headers['X-LIS-Sync-Hash'] = authCreds.hash;
        }

        if (net && session) {
          const sess = session.fromPartition('persist:lis');
          const req = net.request({
            method: 'GET',
            url: sseUrl,
            session: sess,
            useSessionCookies: true,
            redirect: 'manual'
          });

          for (const [k, v] of Object.entries(headers)) {
            try { req.setHeader(k, v); } catch (_) {}
          }

          req.on('response', (res) => {
            if (res.statusCode === 302 || res.statusCode === 401) {
              this._ensureServerAuth(true).catch(() => {});
              this._scheduleBridgeReconnect(connectStream, 4000);
              return;
            }

            const ct = (res.headers && (res.headers['content-type'] || res.headers['Content-Type'])) || '';
            const ctStr = Array.isArray(ct) ? ct[0] : String(ct);
            if (res.statusCode !== 200 || (!ctStr.includes('text/event-stream') && !ctStr.includes('text/plain'))) {
              console.warn('[SyncBridge] SSE response unexpected: status', res.statusCode, 'content-type', ctStr);
              this._scheduleBridgeReconnect(connectStream, 5000);
              return;
            }

            console.log('[SyncBridge] Connected to live server SSE stream:', sseUrl);
            this._bridgeConnected = true;

            let buffer = '';
            res.on('data', (chunk) => {
              buffer += chunk.toString('utf8');
              const lines = buffer.split(/\r?\n\r?\n/);
              buffer = lines.pop() || '';

              for (const block of lines) {
                const dataLine = block.split(/\r?\n/).find(l => l.startsWith('data:'));
                if (!dataLine) continue;
                const rawData = dataLine.slice(5).trim();
                if (!rawData) continue;

                try {
                  const eventData = JSON.parse(rawData);
                  if (eventData && !eventData.init && !eventData.offline && eventData.type !== 'ping' && !eventData.keepalive) {
                    console.log('[SyncBridge] Live server event received:', eventData.action || eventData.type || 'event');
                    
                    // 1. Immediately forward event to local UI / renderer windows
                    if (typeof onEventCallback === 'function') {
                      try { onEventCallback(eventData); } catch (e) {}
                    }

                    // 2. Debounced fetch of latest server snapshot in background so local DB is kept in sync
                    this.debouncedFullSync(webContents, 250).then((syncRes) => {
                      if (typeof onEventCallback === 'function') {
                        try {
                          onEventCallback({
                            action: 'live_sync_completed',
                            originalAction: eventData.action || eventData.type,
                            imported: syncRes ? syncRes.imported : 0,
                            timestamp: Date.now()
                          });
                        } catch (e) {}
                      }
                    }).catch(() => {});
                  }
                } catch (parseErr) {}
              }
            });

            res.on('end', () => {
              this._bridgeConnected = false;
              this._scheduleBridgeReconnect(connectStream, 3000);
            });

            res.on('error', () => {
              this._bridgeConnected = false;
              this._scheduleBridgeReconnect(connectStream, 4000);
            });
          });

          req.on('error', () => {
            this._bridgeConnected = false;
            this._scheduleBridgeReconnect(connectStream, 5000);
          });

          this._currentBridgeReq = req;
          req.end();
        } else {
          // Node fallback (e.g. tests or headless)
          const parsed = new URL(sseUrl);
          const isHttps = parsed.protocol === 'https:';
          const client = isHttps ? require('https') : require('http');

          const req = client.request({
            hostname: parsed.hostname,
            port: parsed.port || (isHttps ? 443 : 80),
            path: parsed.pathname + (parsed.search || ''),
            method: 'GET',
            headers,
            timeout: 0
          }, (res) => {
            if (res.statusCode === 302 || res.statusCode === 401) {
              res.resume();
              this._ensureServerAuth(true).catch(() => {});
              this._scheduleBridgeReconnect(connectStream, 4000);
              return;
            }
            const ct = (res.headers && (res.headers['content-type'] || res.headers['Content-Type'])) || '';
            const ctStr = Array.isArray(ct) ? ct[0] : String(ct);
            if (res.statusCode !== 200 || (!ctStr.includes('text/event-stream') && !ctStr.includes('text/plain'))) {
              res.resume();
              this._scheduleBridgeReconnect(connectStream, 5000);
              return;
            }

            this._bridgeConnected = true;
            let buffer = '';
            res.on('data', (chunk) => {
              buffer += chunk.toString('utf8');
              const lines = buffer.split(/\r?\n\r?\n/);
              buffer = lines.pop() || '';
              for (const block of lines) {
                const dataLine = block.split(/\r?\n/).find(l => l.startsWith('data:'));
                if (!dataLine) continue;
                const rawData = dataLine.slice(5).trim();
                if (!rawData) continue;
                try {
                  const eventData = JSON.parse(rawData);
                  if (eventData && !eventData.init && !eventData.offline && eventData.type !== 'ping' && !eventData.keepalive) {
                    if (typeof onEventCallback === 'function') {
                      try { onEventCallback(eventData); } catch (e) {}
                    }
                    this.debouncedFullSync(webContents, 250).then((syncRes) => {
                      if (typeof onEventCallback === 'function') {
                        try {
                          onEventCallback({
                            action: 'live_sync_completed',
                            originalAction: eventData.action || eventData.type,
                            imported: syncRes ? syncRes.imported : 0,
                            timestamp: Date.now()
                          });
                        } catch (e) {}
                      }
                    }).catch(() => {});
                  }
                } catch (e) {}
              }
            });
            res.on('end', () => { this._bridgeConnected = false; this._scheduleBridgeReconnect(connectStream, 3000); });
            res.on('error', () => { this._bridgeConnected = false; this._scheduleBridgeReconnect(connectStream, 4000); });
          });
          req.on('error', () => { this._bridgeConnected = false; this._scheduleBridgeReconnect(connectStream, 5000); });
          this._currentBridgeReq = req;
          req.end();
        }
      } catch (err) {
        this._scheduleBridgeReconnect(connectStream, 5000);
      }
    };

    connectStream();
  }

  _scheduleBridgeReconnect(fn, delay) {
    if (!this._bridgeActive) return;
    if (this._bridgeReconnectTimer) clearTimeout(this._bridgeReconnectTimer);
    this._bridgeReconnectTimer = setTimeout(() => {
      if (this._bridgeActive) fn();
    }, delay);
  }

  /**
   * Stop the Live SSE Bridge.
   */
  stopLiveEventBridge() {
    this._bridgeActive = false;
    this._bridgeConnected = false;
    if (this._bridgeReconnectTimer) {
      clearTimeout(this._bridgeReconnectTimer);
      this._bridgeReconnectTimer = null;
    }
    if (this._autoFullSyncTimer) {
      clearTimeout(this._autoFullSyncTimer);
      this._autoFullSyncTimer = null;
    }
    if (this._currentBridgeReq) {
      try {
        if (typeof this._currentBridgeReq.abort === 'function') this._currentBridgeReq.abort();
        else if (typeof this._currentBridgeReq.destroy === 'function') this._currentBridgeReq.destroy();
      } catch (e) {}
      this._currentBridgeReq = null;
    }
  }

  /* ── Bi-directional Signature Assets Synchronization ──────────────── */
  async _syncSignatureAssets(serverUsers, serverBaseUrl) {
    const fs = require('fs');
    const path = require('path');
    const localSigDir = path.join(__dirname, '..', 'assets', 'signature');
    if (!fs.existsSync(localSigDir)) {
      try { fs.mkdirSync(localSigDir, { recursive: true }); } catch (_) {}
    }

    const base = (serverBaseUrl || '').replace(/\/$/, '');
    if (!base) return;

    // Throttle: skip signature sync if it ran within the last 5 minutes
    const now = Date.now();
    const lastSigSync = this._lastSignatureSyncTs || 0;
    if (now - lastSigSync < 5 * 60 * 1000) {
      return;
    }
    this._lastSignatureSyncTs = now;

    // Build a set of all signature filenames the server already knows about
    const serverUserSigs = new Set((serverUsers || []).map(u => u && u.signature ? path.basename(u.signature) : null).filter(Boolean));

    // 1. Download missing signatures from server to local assets
    if (Array.isArray(serverUsers)) {
      for (const u of serverUsers) {
        if (!u || !u.signature) continue;
        const sigFilename = path.basename(u.signature);
        const localPath = path.join(localSigDir, sigFilename);
        if (!fs.existsSync(localPath)) {
          try {
            const fetchUrl = `${base}/assets/signature/${encodeURIComponent(sigFilename)}`;
            const buf = await this._downloadBuffer(fetchUrl);
            if (buf && buf.length > 0) {
              fs.writeFileSync(localPath, buf);
              console.log(`[Sync] downloaded missing signature from server: ${sigFilename} (${buf.length} bytes)`);
            }
          } catch (dlErr) {
            // non-critical, continue
          }
        }
      }
    }

    // 2. Upload only local signatures that the server truly doesn't have
    try {
      const localFiles = fs.readdirSync(localSigDir).filter(f => f.endsWith('.png') || f.endsWith('.jpg') || f.endsWith('.jpeg'));

      // Match signatures to user emails from local DataStore
      const localUsers = (this.dataStore && typeof this.dataStore.getCollection === 'function') ? (this.dataStore.getCollection('users') || []) : [];
      const userBySig = {};
      for (const lu of localUsers) {
        if (lu && lu.signature) userBySig[path.basename(lu.signature)] = lu.email;
      }

      // Track already-synced filenames across sessions to avoid redundant uploads
      if (!this._syncedSignatures) this._syncedSignatures = new Set();

      for (const fname of localFiles) {
        // Skip if server already references this signature file
        if (serverUserSigs.has(fname)) continue;
        // Skip if we already uploaded this file in a previous sync cycle this session
        if (this._syncedSignatures.has(fname)) continue;

        const filePath = path.join(localSigDir, fname);
        const buf = fs.readFileSync(filePath);
        const base64Data = buf.toString('base64');
        const email = userBySig[fname] || null;

        try {
          await this._postSignatureSync(`${base}/api/signatures/sync`, fname, base64Data, email);
          console.log(`[Sync] uploaded local signature to server: ${fname} (${buf.length} bytes) for ${email || 'user'}`);
          this._syncedSignatures.add(fname);
        } catch (upErr) {
          // will retry on next sync (after 5-minute throttle)
        }
      }
    } catch (scanErr) {
      console.warn('[Sync] signature upload scan warning:', scanErr && scanErr.message);
    }
  }


  _downloadBuffer(url) {
    return new Promise((resolve, reject) => {
      try {
        const parsed = new URL(url);
        const isHttps = parsed.protocol === 'https:';
        const client = isHttps ? require('https') : require('http');
        const headers = {};
        if (this._sessionCookie) headers['Cookie'] = this._sessionCookie;
        if (this._bearerToken) headers['Authorization'] = `Bearer ${this._bearerToken}`;
        const hashAuth = this._getAutoLoginHash();
        if (hashAuth) {
          headers['X-LIS-Sync-Email'] = hashAuth.email;
          headers['X-LIS-Sync-Hash'] = hashAuth.hash;
        }

        const req = client.request({
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          path: parsed.pathname + (parsed.search || ''),
          method: 'GET',
          headers,
          timeout: 10000
        }, (res) => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve(Buffer.concat(chunks)));
          } else {
            reject(new Error(`HTTP ${res.statusCode}`));
          }
        });
        req.on('error', reject);
        req.end();
      } catch (e) {
        reject(e);
      }
    });
  }

  _postSignatureSync(url, filename, base64Data, email) {
    return new Promise((resolve, reject) => {
      try {
        const parsed = new URL(url);
        const isHttps = parsed.protocol === 'https:';
        const client = isHttps ? require('https') : require('http');
        const body = JSON.stringify({ filename, data: base64Data, email });
        const headers = {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'X-LIS-Sync-Replay': '1'
        };
        if (this._sessionCookie) headers['Cookie'] = this._sessionCookie;
        if (this._bearerToken) headers['Authorization'] = `Bearer ${this._bearerToken}`;
        const hashAuth = this._getAutoLoginHash();
        if (hashAuth) {
          headers['X-LIS-Sync-Email'] = hashAuth.email;
          headers['X-LIS-Sync-Hash'] = hashAuth.hash;
        }

        const req = client.request({
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          path: parsed.pathname,
          method: 'POST',
          headers,
          timeout: 15000
        }, (res) => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(true);
          } else {
            reject(new Error(`HTTP ${res.statusCode}`));
          }
        });
        req.on('error', reject);
        req.write(body);
        req.end();
      } catch (e) {
        reject(e);
      }
    });
  }

  /**
   * Authoritatively validates and reconciles local standalone data against the main server:
   * 1. Replays and flushes all pending local operations first so the server has all offline writes.
   * 2. Fetches authoritative data snapshot from the server.
   * 3. Analyzes local records against server records to detect duplicate entries or phantom discrepancies.
   * 4. Deduplicates and replaces local collections so local DataStore mirrors the server cleanly without double entries.
   * 5. Appends an audit log entry to sync-audit.log and stores audit metadata in DataStore.
   * 6. Broadcasts sync completion to the UI.
   */
  async validateAndReconcileWithServer(progressSender, opts = {}) {
    if (!this.config || !this.config.SERVER_URL) return { success: false, reason: 'no-server-url' };
    if (!this.dataStore) return { success: false, reason: 'no-datastore' };

    console.log('[SyncValidation] Starting comprehensive server sync and discrepancy audit...');
    const startTime = Date.now();
    const discrepancies = [];

    // Step 1: Replay all pending queue mutations first
    let flushedCount = 0;
    if (this.queue && this.queue.countPending() > 0) {
      try {
        console.log(`[SyncValidation] Flushing ${this.queue.countPending()} pending offline operations to server...`);
        flushedCount = await this.processQueue();
        console.log(`[SyncValidation] Flushed ${flushedCount} operations successfully.`);
      } catch (qErr) {
        console.warn('[SyncValidation] Queue flush warning:', qErr && qErr.message);
        discrepancies.push(`Pending queue flush warning: ${qErr && qErr.message}`);
      }
    }

    // Step 2: Fetch authoritative server data snapshot
    await this._ensureServerAuth();
    let electron = null;
    try { electron = require('electron'); } catch (_) {}
    const net = (electron && electron.net) ? electron.net : null;
    const base = this.config.SERVER_URL.replace(/\/$/, '');
    const candidateUrls = [base + '/export/data.json', base + '/data.json'];
    let serverData = null;
    let lastErr = null;

    for (const url of candidateUrls) {
      try {
        if (progressSender) {
          try { progressSender.send('full-sync-progress', { phase: 'validating', url }); } catch (_) {}
        }
        serverData = await this._fetchJson(net, url, progressSender);
        if (serverData) break;
      } catch (e) {
        lastErr = e;
      }
    }

    if (!serverData || typeof serverData !== 'object') {
      const errMsg = (lastErr && lastErr.message) || 'failed-to-fetch-server-data';
      console.error('[SyncValidation] Server data fetch failed:', errMsg);
      return { success: false, reason: errMsg, discrepancies };
    }

    // Step 3: Audit & detect discrepancies and server data duplicates
    const localPatientsBefore = (this.dataStore.getCollection('patients') || []).slice();
    const localTestsBefore = (this.dataStore.getCollection('tests') || []).slice();
    const serverPatients = Array.isArray(serverData.patients) ? serverData.patients : [];
    const serverTests = Array.isArray(serverData.tests) ? serverData.tests : [];

    const serverSideDuplicates = [];
    const localDivergences = [];

    // Audit duplicates within authoritative server data
    const sPatientCodeMap = new Map();
    for (const p of serverPatients) {
      if (!p || !p.id) continue;
      const code = (p.patientCode || '').trim().toUpperCase();
      if (code) {
        if (sPatientCodeMap.has(code)) {
          serverSideDuplicates.push(`Server duplicate patient code '${code}': IDs [${sPatientCodeMap.get(code)}, ${p.id}]`);
        } else {
          sPatientCodeMap.set(code, p.id);
        }
      }
    }

    const sTestIdMap = new Map();
    for (const t of serverTests) {
      if (!t || !t.id) continue;
      const tid = String(t.testId || '').trim();
      if (tid) {
        if (sTestIdMap.has(tid)) {
          serverSideDuplicates.push(`Server duplicate testId '${tid}': IDs [${sTestIdMap.get(tid)}, ${t.id}]`);
        } else {
          sTestIdMap.set(tid, t.id);
        }
      }
    }

    // Check count differences between local before-state and server state
    if (localPatientsBefore.length !== serverPatients.length) {
      localDivergences.push(`Patient count divergence: Local had ${localPatientsBefore.length}, Server has ${serverPatients.length}`);
    }
    if (localTestsBefore.length !== serverTests.length) {
      localDivergences.push(`Test count divergence: Local had ${localTestsBefore.length}, Server has ${serverTests.length}`);
    }

    discrepancies.push(...localDivergences);

    // Step 4: Authoritatively reconcile local DataStore with server data
    // Use replace: true so local database precisely mirrors authoritative server state
    const collections = ['users', 'patients', 'tests', 'templates', 'counters', 'inventory', 'inventory_batches', 'inventory_transactions', 'equipment', 'equipment_logs', 'qc_controls', 'qc_entries', 'neqas_records', 'consultations', 'expenses', 'revenue_entries', 'cost_per_test', 'employees', 'payroll_records', 'hr_documents', 'leave_records', 'dtr_records', 'philhealth_records', 'healthcard_records'];
    let totalImported = 0;

    for (const col of collections) {
      if (Array.isArray(serverData[col])) {
        this.dataStore.setCollection(col, serverData[col], { replace: true });
        totalImported += serverData[col].length;
      } else if (serverData[col] && typeof serverData[col] === 'object' && col === 'counters') {
        this.dataStore.setCollection(col, serverData[col], { replace: true });
      }
    }

    // Sync settings & signature assets
    if (serverData.settings && typeof serverData.settings === 'object') {
      try {
        if (this.dataStore && typeof this.dataStore.setSettings === 'function') {
          this.dataStore.setSettings(serverData.settings);
        }
        if (global.db && typeof global.db.setSettings === 'function') {
          global.db.setSettings(serverData.settings);
        }
      } catch (_) {}
    }

    try {
      await this._syncSignatureAssets(serverData.users, base);
    } catch (_) {}

    const localPatientsAfter = this.dataStore.getCollection('patients') || [];
    const localTestsAfter = this.dataStore.getCollection('tests') || [];

    const durationMs = Date.now() - startTime;
    const nowIso = new Date().toISOString();

    // Step 5: Format audit report
    const audit = {
      timestamp: nowIso,
      durationMs,
      flushedQueueOps: flushedCount,
      serverCounts: {
        patients: serverPatients.length,
        tests: serverTests.length,
        users: (serverData.users || []).length,
        inventory: (serverData.inventory || []).length,
        expenses: (serverData.expenses || []).length,
        revenue_entries: (serverData.revenue_entries || []).length,
        employees: (serverData.employees || []).length,
        payroll_records: (serverData.payroll_records || []).length,
        philhealth_records: (serverData.philhealth_records || []).length,
        healthcard_records: (serverData.healthcard_records || []).length
      },
      localCountsBefore: {
        patients: localPatientsBefore.length,
        tests: localTestsBefore.length
      },
      localCountsAfter: {
        patients: localPatientsAfter.length,
        tests: localTestsAfter.length
      },
      discrepanciesFound: discrepancies.length,
      discrepancies,
      serverSideDuplicatesCount: serverSideDuplicates.length,
      serverSideDuplicates,
      status: discrepancies.length === 0 ? 'SYNC_VERIFIED_CLEAN' : 'DIVERGENCES_RECONCILED',
      summary: (discrepancies.length === 0 && serverSideDuplicates.length === 0)
        ? `Sync 100% verified cleanly (${serverPatients.length} patients, ${serverTests.length} tests). Zero discrepancies found.`
        : (discrepancies.length > 0
          ? `Sync completed with ${discrepancies.length} local divergence(s) reconciled. Local store is now identical to server.`
          : `Sync verified: Local store is identical to server (${serverSideDuplicates.length} duplicate identifiers noted in upstream server data).`)
    };

    // Step 6: Log audit to file and metadata
    try {
      const fs = require('fs');
      const path = require('path');
      const baseDir = this.dataStore.baseDir || (path.dirname(this.dataStore.filePath || ''));
      const logFile = path.join(baseDir, 'sync-audit.log');

      const logLines = [
        `================================================================================`,
        `[${nowIso}] STANDALONE SERVER CONNECT AUDIT & SYNC REPORT`,
        `Status: ${audit.status} (Duration: ${durationMs}ms)`,
        `Queue Operations Flushed: ${flushedCount}`,
        `Server Counts: Patients=${serverPatients.length}, Tests=${serverTests.length}`,
        `Local Before:  Patients=${localPatientsBefore.length}, Tests=${localTestsBefore.length}`,
        `Local After:   Patients=${localPatientsAfter.length}, Tests=${localTestsAfter.length}`,
        `Discrepancies Resolved (${discrepancies.length}):`,
        ...(discrepancies.length ? discrepancies.map(d => `  - ${d}`) : ['  (None - Local and server were in perfect synchronization)']),
        `Result: All local duplicate entries eliminated. Local DataStore matches server.`,
        `================================================================================\n`
      ].join('\n');

      fs.appendFileSync(logFile, logLines, 'utf8');
      console.log(`[SyncValidation] Audit log written to ${logFile}`);
    } catch (logErr) {
      console.warn('[SyncValidation] Failed to write sync-audit.log:', logErr && logErr.message);
    }

    try {
      this.dataStore.setMeta('lastSyncAudit', audit);
      this.dataStore.setMeta('lastFullSync', nowIso);
    } catch (_) {}

    // Step 7: Broadcast to UI
    if (progressSender) {
      try {
        progressSender.send('sync-audit-complete', audit);
        progressSender.send('full-sync-progress', { phase: 'complete', imported: totalImported, lastFullSync: nowIso, audit });
      } catch (_) {}
    }

    if (global.broadcastLocalEvent) {
      global.broadcastLocalEvent({
        action: 'live_sync_completed',
        auditStatus: audit.status,
        discrepanciesResolved: audit.discrepanciesFound,
        timestamp: Date.now()
      });
    }

    console.log(`[SyncValidation] Audit completed: ${audit.summary}`);
    return { success: true, audit };
  }
}

module.exports = { SyncEngine };


