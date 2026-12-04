import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { GatewayError } from './gateway.mjs';
import { currentShanghaiMonth } from './purchase.mjs';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

const SESSION_COOKIE = 'zhiborl_purchase_sid';
const OAUTH_STATE_COOKIE = 'zhiborl_oauth_state';
const ORDER_PATH_RE = /^\/api\/purchase\/orders\/(NG\d{6}-\d{3,6})$/;
const MANAGER_ORDER_PATH_RE = /^\/api\/purchase\/manager\/orders\/(NG\d{6}-\d{3,6})$/;

function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key && !(key in out)) {
      try { out[key] = decodeURIComponent(val); } catch { out[key] = val; }
    }
  }
  return out;
}

function isHttps(req) {
  return String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase() === 'https';
}

function formatCookie(name, value, { maxAge = 0, secure = false } = {}) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function requestOrigin(req, fallback) {
  const proto = isHttps(req) ? 'https' : 'http';
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0].trim();
  if (!host || /[^a-zA-Z0-9.:\-]/.test(host)) return fallback;
  return `${proto}://${host}`;
}

function clientIp(req) {
  const forwarded = String(req.headers['x-real-ip'] ?? req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
  return forwarded || req.socket?.remoteAddress || 'unknown';
}

export function createRequestHandler({ config, store, oidc, syncer, dataAi, purchase }) {
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };

  const redirect = (res, location, cookies = []) => {
    const headers = { location, 'cache-control': 'private, no-store' };
    if (cookies.length) headers['set-cookie'] = cookies;
    res.writeHead(302, headers);
    res.end();
  };

  async function readJson(req, limit = 64 * 1024) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw Object.assign(new Error('请求体过大'), { status: 413 });
      chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
    catch { throw Object.assign(new Error('请求体不是 JSON'), { status: 400 }); }
  }

  function isAdmin(req) {
    const given = Buffer.from(String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
    const expected = Buffer.from(config.adminToken);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  function requireCsrfHeader(req) {
    if (req.headers['x-requested-with'] !== 'zhiborl') {
      throw Object.assign(new Error('缺少安全请求标识，请刷新页面重试'), { status: 403 });
    }
  }

  async function publicSyncState() {
    const state = await store.state.findOne({ _id: 'wps' }, { projection: { envelope: 0, oidcGrant: 0 } });
    return {
      status: state?.status ?? 'pending',
      authorized: Boolean(state?.authorizedAt && state?.status !== 'auth_required'),
      lastRunAt: state?.lastRunAt ?? null,
      lastSuccessAt: state?.lastSuccessAt ?? null,
      lastErrorCode: state?.lastError?.code ?? null,
      issues: (state?.lastIssues ?? []).map(({ sheetName, code }) => ({ sheetName, code })),
      intervalMinutes: config.syncIntervalMinutes,
    };
  }

  async function serveStatic(req, res, pathname) {
    const root = normalize(config.staticDir);
    let file = normalize(join(root, decodeURIComponent(pathname)));
    if (!file.startsWith(root)) return send(res, 404, { error: 'not_found' });
    try {
      if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
    } catch {
      if (extname(pathname)) return send(res, 404, { error: 'not_found' });
      file = join(root, 'index.html');
    }
    try {
      const body = await readFile(file);
      const cache = file.includes(`${root}assets/`) ? 'public, max-age=31536000, immutable' : 'no-cache';
      res.writeHead(200, {
        'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
        'cache-control': cache,
        'x-content-type-options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      send(res, 404, { error: 'not_found' });
    }
  }

  return async function handleRequest(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const { pathname, searchParams } = url;
    const secure = isHttps(req);
    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        await store.db.command({ ping: 1 });
        return send(res, 200, { ok: true });
      }
      if (req.method === 'GET' && pathname === '/api/schedule') {
        const months = await store.months.find({}, { projection: { days: 1, syncedAt: 1 } }).sort({ _id: 1 }).toArray();
        const days = months.flatMap(month => month.days.map(({ recordId, ...day }) => day));
        return send(res, 200, { months: months.map(m => m._id), days, sync: await publicSyncState(), version: config.appVersion }, { 'cache-control': 'no-store' });
      }
      if (req.method === 'GET' && pathname === '/api/sync/status') return send(res, 200, await publicSyncState(), { 'cache-control': 'no-store' });
      if (req.method === 'GET' && pathname === '/api/deploy/status') {
        const status = await readFile(join(config.statusDir, 'deploy-status.json'), 'utf8').then(JSON.parse).catch(() => ({}));
        return send(res, 200, { runningVersion: config.appVersion, ...status }, { 'cache-control': 'no-store' });
      }

      if (pathname.startsWith('/api/admin/')) {
        if (!isAdmin(req)) return send(res, 401, { error: 'unauthorized' });
        if (req.method === 'POST' && pathname === '/api/admin/wps-authorization') {
          const { code, verifier, nonce, redirectUri } = await readJson(req);
          if (![code, verifier, nonce].every(v => typeof v === 'string' && v.length >= 16 && v.length <= 2048) ||
              redirectUri !== 'http://127.0.0.1:4931/wps/callback') return send(res, 400, { error: 'invalid_oidc_callback' });
          const result = await syncer.authorize(await oidc.exchange({ code, verifier, nonce, redirectUri }));
          const run = await syncer.run('authorization');
          return send(res, 200, { authorizedUser: result.userName, sync: { status: run.status, months: run.months, issues: run.issues, error: run.error ?? null } });
        }
        if (req.method === 'POST' && pathname === '/api/admin/sync') {
          const run = await syncer.run('manual');
          return send(res, 200, { status: run.status, months: run.months, issues: run.issues, error: run.error ?? null });
        }
        if (req.method === 'POST' && pathname === '/api/admin/purchase/bootstrap') {
          const body = await readJson(req);
          const members = await purchase.bootstrap(body);
          const catalog = body.syncCatalog === false ? await dataAi.status() : await dataAi.sync('bootstrap');
          return send(res, 200, { ok: true, members, catalog });
        }
        if (req.method === 'POST' && pathname === '/api/admin/purchase/sync-products') {
          return send(res, 200, await dataAi.sync('admin'));
        }
        return send(res, 404, { error: 'not_found' });
      }

      if (req.method === 'GET' && pathname === '/api/purchase/manager/login') {
        const started = await purchase.startManagerOidc({ origin: requestOrigin(req, config.publicBaseUrl) });
        return redirect(res, started.url, [
          formatCookie(OAUTH_STATE_COOKIE, started.stateCookieToken, { maxAge: started.maxAgeSeconds, secure }),
        ]);
      }

      if (req.method === 'GET' && pathname === '/api/oauth/callback') {
        const cookies = parseCookies(req.headers.cookie);
        const clearState = formatCookie(OAUTH_STATE_COOKIE, '', { maxAge: 0, secure });
        if (searchParams.get('error')) {
          return redirect(res, '/#purchase/auth-error', [clearState]);
        }
        try {
          const finished = await purchase.finishManagerOidc({
            code: searchParams.get('code'),
            state: searchParams.get('state'),
            iss: searchParams.get('iss'),
            stateCookieToken: cookies[OAUTH_STATE_COOKIE],
          });
          return redirect(res, '/#purchase', [
            clearState,
            formatCookie(SESSION_COOKIE, finished.sessionId, { maxAge: finished.maxAgeSeconds, secure }),
          ]);
        } catch (error) {
          const hash = error.code === 'DEPARTMENT_FORBIDDEN' ? '/#purchase/denied' : '/#purchase/auth-error';
          return redirect(res, hash, [clearState]);
        }
      }

      if (pathname.startsWith('/api/purchase/')) {
        const cookies = parseCookies(req.headers.cookie);
        const sessionId = cookies[SESSION_COOKIE] ?? null;
        const actor = await purchase.resolveActor(sessionId);

        if (req.method === 'GET' && pathname === '/api/purchase/session') {
          return send(res, 200, {
            authenticated: Boolean(actor),
            actor: actor ? {
              role: actor.role,
              ...(actor.role === 'member'
                ? { nickname: actor.nickname, maskedPhone: actor.maskedPhone, mustChangePassword: actor.mustChangePassword }
                : { userName: actor.userName, departments: actor.departments }),
            } : null,
            currentMonth: currentShanghaiMonth(),
          }, { vary: 'Cookie' });
        }

        if (req.method === 'POST' && pathname === '/api/purchase/auth/login') {
          requireCsrfHeader(req);
          const body = await readJson(req);
          const result = await purchase.loginMember({
            phone: body.phone,
            password: body.password,
            clientIp: clientIp(req),
          });
          return send(res, 200, {
            actor: {
              role: 'member',
              nickname: result.actor.nickname,
              maskedPhone: result.actor.maskedPhone,
              mustChangePassword: result.actor.mustChangePassword,
            },
            currentMonth: currentShanghaiMonth(),
          }, {
            'set-cookie': formatCookie(SESSION_COOKIE, result.sessionId, { maxAge: result.maxAgeSeconds, secure }),
          });
        }

        if (req.method === 'POST' && pathname === '/api/purchase/auth/change-password') {
          requireCsrfHeader(req);
          const body = await readJson(req);
          const result = await purchase.changeMemberPassword({
            actor,
            currentPassword: body.currentPassword,
            newPassword: body.newPassword,
          });
          return send(res, 200, {
            actor: {
              role: 'member',
              nickname: result.actor.nickname,
              maskedPhone: result.actor.maskedPhone,
              mustChangePassword: false,
            },
          }, {
            'set-cookie': formatCookie(SESSION_COOKIE, result.sessionId, { maxAge: result.maxAgeSeconds, secure }),
          });
        }

        if (req.method === 'POST' && pathname === '/api/purchase/auth/logout') {
          requireCsrfHeader(req);
          await purchase.logout(sessionId);
          return send(res, 200, { ok: true }, {
            'set-cookie': formatCookie(SESSION_COOKIE, '', { maxAge: 0, secure }),
          });
        }

        if (req.method === 'GET' && pathname === '/api/purchase/products') {
          const items = await purchase.searchProducts({ actor, query: searchParams.get('q') ?? '' });
          return send(res, 200, { items }, { vary: 'Cookie' });
        }

        if (req.method === 'GET' && pathname === '/api/purchase/orders') {
          return send(res, 200, await purchase.listMemberOrders({ actor }), { vary: 'Cookie' });
        }

        const memberOrderMatch = pathname.match(ORDER_PATH_RE);
        if (req.method === 'GET' && memberOrderMatch) {
          return send(res, 200, await purchase.getMemberOrder({ actor, orderNo: memberOrderMatch[1] }), { vary: 'Cookie' });
        }

        if (req.method === 'POST' && pathname === '/api/purchase/orders') {
          requireCsrfHeader(req);
          const body = await readJson(req);
          const created = await purchase.submitOrder({
            actor,
            items: body.items,
            recipientName: body.recipientName,
            recipientPhone: body.recipientPhone,
            recipientAddress: body.recipientAddress,
          });
          return send(res, 201, created);
        }

        if (req.method === 'GET' && pathname === '/api/purchase/manager/dashboard') {
          const data = await purchase.listManagerDashboard({ actor, month: searchParams.get('month') });
          return send(res, 200, data, { vary: 'Cookie' });
        }

        const managerOrderMatch = pathname.match(MANAGER_ORDER_PATH_RE);
        if (req.method === 'GET' && managerOrderMatch) {
          return send(res, 200, await purchase.getManagerOrder({ actor, orderNo: managerOrderMatch[1] }), { vary: 'Cookie' });
        }

        if (req.method === 'GET' && pathname === '/api/purchase/manager/orders.csv') {
          const csv = await purchase.exportManagerCsv({ actor, month: searchParams.get('month') });
          res.writeHead(200, {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': `attachment; filename="${csv.filename}"`,
            'cache-control': 'private, no-store',
            'x-content-type-options': 'nosniff',
          });
          res.end(csv.content);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/purchase/manager/orders/update') {
          requireCsrfHeader(req);
          const body = await readJson(req);
          return send(res, 200, await purchase.updateOrder({ actor, orderNo: body.orderNo, status: body.status, note: body.note }));
        }

        if (req.method === 'GET' && pathname === '/api/purchase/manager/members') {
          return send(res, 200, { items: await purchase.listMembers({ actor }) }, { vary: 'Cookie' });
        }

        if (req.method === 'POST' && pathname === '/api/purchase/manager/members') {
          requireCsrfHeader(req);
          const body = await readJson(req);
          return send(res, 201, await purchase.addMember({
            actor,
            nickname: body.nickname,
            wechat: body.wechat,
            phone: body.phone,
          }));
        }

        if (req.method === 'POST' && pathname === '/api/purchase/manager/members/reset-password') {
          requireCsrfHeader(req);
          const body = await readJson(req);
          return send(res, 200, await purchase.resetMemberPassword({ actor, memberId: body.memberId }));
        }

        if (req.method === 'POST' && pathname === '/api/purchase/manager/members/status') {
          requireCsrfHeader(req);
          const body = await readJson(req);
          return send(res, 200, await purchase.setMemberEnabled({ actor, memberId: body.memberId, enabled: body.enabled }));
        }

        if (req.method === 'POST' && pathname === '/api/purchase/manager/sync-products') {
          requireCsrfHeader(req);
          if (!actor || actor.role !== 'manager') throw Object.assign(new Error('需要品牌部或 IT 小组管理员登录'), { status: 403 });
          return send(res, 200, await dataAi.sync('manager'));
        }

        return send(res, 404, { error: 'not_found' });
      }

      if (pathname.startsWith('/api/')) return send(res, 404, { error: 'not_found' });
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method_not_allowed' });
      return serveStatic(req, res, pathname);
    } catch (error) {
      if (error instanceof GatewayError) return send(res, 502, { error: error.code, message: error.message });
      if (error.status) return send(res, error.status, { error: error.code ?? error.message, message: error.message, ...(error.orderNo ? { orderNo: error.orderNo } : {}) });
      console.error('[http] unhandled error', error?.message ?? 'unknown');
      return send(res, 500, { error: 'internal_error', message: '服务器繁忙，请稍后再试' });
    }
  };
}
