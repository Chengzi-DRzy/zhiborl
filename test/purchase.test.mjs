import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { assertNoCostFields, createDataAiCatalog, extractSafeProduct } from '../server/data-ai.mjs';
import { createPurchaseService, extractAllowedDepartments } from '../server/purchase.mjs';
import { createRequestHandler } from '../server/http-app.mjs';

function matchFilter(doc, filter = {}) {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === '$or') {
      if (!cond.some(sub => matchFilter(doc, sub))) return false;
      continue;
    }
    const val = doc[key];
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      if ('$in' in cond && !cond.$in.includes(val)) return false;
      if ('$nin' in cond && cond.$nin.includes(val)) return false;
      if ('$regex' in cond && !new RegExp(cond.$regex).test(String(val ?? ''))) return false;
      continue;
    }
    if (val !== cond) return false;
  }
  return true;
}

function memCollection() {
  const docs = new Map();
  const makeCursor = list => ({
    sort(spec) {
      const entries = Object.entries(spec);
      list.sort((a, b) => {
        for (const [k, dir] of entries) {
          if (a[k] < b[k]) return -1 * dir;
          if (a[k] > b[k]) return 1 * dir;
        }
        return 0;
      });
      return makeCursor(list);
    },
    limit(n) { return makeCursor(list.slice(0, n)); },
    skip(n) { return makeCursor(list.slice(n)); },
    next: async () => list[0] ?? null,
    toArray: async () => list.map(d => structuredClone(d)),
  });
  return {
    docs,
    async findOne(filter) {
      for (const doc of docs.values()) if (matchFilter(doc, filter)) return structuredClone(doc);
      return null;
    },
    async findOneAndDelete(filter) {
      for (const [k, doc] of docs.entries()) {
        if (matchFilter(doc, filter)) {
          docs.delete(k);
          return structuredClone(doc);
        }
      }
      return null;
    },
    async findOneAndUpdate(filter, update, { upsert = false } = {}) {
      let found = null;
      for (const [k, doc] of docs.entries()) if (matchFilter(doc, filter)) found = [k, doc];
      if (!found && !upsert) return null;
      const [key, doc] = found ?? [filter._id, { _id: filter._id }];
      const next = { ...doc };
      for (const [f, v] of Object.entries(update.$inc ?? {})) next[f] = (next[f] ?? 0) + v;
      Object.assign(next, update.$set ?? {});
      docs.set(key, next);
      return structuredClone(next);
    },
    find(filter = {}) {
      return makeCursor([...docs.values()].filter(d => matchFilter(d, filter)));
    },
    async insertOne(doc) {
      const id = doc._id ?? String(docs.size + 1);
      docs.set(id, structuredClone({ ...doc, _id: id }));
      return { insertedId: id };
    },
    async updateOne(filter, update, { upsert = false } = {}) {
      for (const [k, doc] of docs.entries()) {
        if (matchFilter(doc, filter)) {
          docs.set(k, structuredClone({ ...doc, ...(update.$set ?? {}) }));
          return { modifiedCount: 1, upsertedCount: 0 };
        }
      }
      if (upsert) {
        const id = filter._id ?? String(docs.size + 1);
        docs.set(id, structuredClone({ ...filter, ...(update.$set ?? {}), _id: id }));
        return { modifiedCount: 0, upsertedCount: 1 };
      }
      return { modifiedCount: 0, upsertedCount: 0 };
    },
    async replaceOne(filter, replacement, { upsert = false } = {}) {
      const id = filter._id ?? replacement._id;
      const had = docs.has(id);
      if (had || upsert) docs.set(id, structuredClone({ ...replacement, _id: id }));
      return { modifiedCount: had ? 1 : 0, upsertedCount: had ? 0 : 1 };
    },
    async bulkWrite(ops) {
      for (const op of ops) {
        if (op.replaceOne) await this.replaceOne(op.replaceOne.filter, op.replaceOne.replacement, { upsert: op.replaceOne.upsert });
      }
    },
    async deleteOne(filter) {
      for (const [k, doc] of docs.entries()) {
        if (matchFilter(doc, filter)) { docs.delete(k); return { deletedCount: 1 }; }
      }
      return { deletedCount: 0 };
    },
    async deleteMany(filter = {}) {
      let deletedCount = 0;
      for (const [k, doc] of docs.entries()) {
        if (matchFilter(doc, filter)) { docs.delete(k); deletedCount += 1; }
      }
      return { deletedCount };
    },
    async countDocuments(filter = {}) {
      return [...docs.values()].filter(d => matchFilter(d, filter)).length;
    },
    async distinct(field) {
      return [...new Set([...docs.values()].map(d => d[field]).filter(v => v !== undefined))];
    },
  };
}

function createHarness() {
  const config = {
    port: 0,
    encryptionKey: randomBytes(32),
    adminToken: 'admin-secret-token-0123456789abcdef012345',
    gatewayBaseUrl: 'https://sso.shueho.com:8443',
    gatewayClientService: 'shueho-zhiborl',
    gatewayClientSecret: 'secret',
    scheduleFileId: 'sched-1',
    publicBaseUrl: 'https://zhibo.shueho.com:8443',
    dataAiBaseUrl: 'https://data.shueho.com:8443',
    dataAiApiToken: 'tok-test',
    syncIntervalMinutes: 5,
    appVersion: 'test',
    statusDir: '/nonexistent',
    staticDir: new URL('../', import.meta.url).pathname,
  };

  const store = {
    db: { command: async () => ({ ok: 1 }) },
    months: memCollection(),
    state: memCollection(),
    runs: memCollection(),
    purchaseMembers: memCollection(),
    purchaseOrders: memCollection(),
    purchaseCounters: memCollection(),
    purchaseProducts: memCollection(),
    purchaseSessions: memCollection(),
    purchaseOauthStates: memCollection(),
    purchaseSettings: memCollection(),
  };

  const catalogPrices = new Map([
    ['SSD1057113', { productCode: 'SSD1057113', productName: '液态硅胶保鲜盖 米灰色 11cm', platformPrice: '19.8000', salesStatus: '在售', costPrice: '5.50', procurementInfo: { cost: '5.50' } }],
    ['ABL61814', { productCode: 'ABL61814', productName: '可小熊搪瓷奶锅-含蒸屉2.1L', platformPrice: '159.0000', salesStatus: '在售' }],
    ['ABL61881', { productCode: 'ABL61881', productName: '大口君20cm搪瓷蒸屉', platformPrice: '59.2000', salesStatus: '在售' }],
    ['SHX100631', { productCode: 'SHX100631', productName: '春叶硅胶保鲜盖-2件套', platformPrice: '29.9000', salesStatus: '不补' }],
  ]);

  const dataAiFetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === '/api/v1/products/spus') {
      return new Response(JSON.stringify({
        items: [{
          entryType: 'spu',
          spuCode: 'SPU-1',
          skus: [...catalogPrices.values()].map(p => ({ productCode: p.productCode, productName: p.productName, salesStatus: p.salesStatus })),
        }],
        page: 1, pageSize: 100, total: 1, totalPages: 1, hasMore: false,
      }), { status: 200 });
    }
    if (u.pathname === '/api/v1/products/import-lookup') {
      const body = JSON.parse(init.body);
      const items = body.codes.map(c => catalogPrices.get(c) ?? { productCode: c, error: 'not found' });
      return new Response(JSON.stringify({ items }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  let nextOrgUser = {
    id: 'wps-u1',
    displayName: '品牌橙子',
    status: 'active',
    primaryDepartment: { id: '8AMgxdrMOn73', name: '品牌部', path: '广州树可家居用品有限公司/品牌部' },
    departments: [],
  };

  const gateway = {
    me: async () => ({ user: nextOrgUser }),
  };
  const oidc = {
    authorizeUrl: ({ redirectUri, state }) => `https://sso.shueho.com:8443/oauth/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`,
    exchangeWebLogin: async ({ nonce }) => ({
      access_token: 'gw-access',
      refresh_token: 'gw-refresh',
      claims: { sub: 'user:wps-u1', wps_user_id: 'wps-u1', name: nextOrgUser.displayName, nonce },
    }),
    revoke: async () => {},
  };

  const dataAi = createDataAiCatalog({
    baseUrl: config.dataAiBaseUrl,
    apiToken: config.dataAiApiToken,
    store,
    fetchImpl: dataAiFetch,
    log: { info() {}, warn() {} },
  });
  const purchase = createPurchaseService({ store, config, dataAi, gateway, oidc });
  const handler = createRequestHandler({ config, store, oidc, syncer: { run: async () => ({ status: 'ok' }) }, dataAi, purchase });

  return { config, store, catalogPrices, dataAi, purchase, handler, setNextOrgUser: u => { nextOrgUser = u; } };
}

function cookieHeader(setCookieHeader) {
  const arr = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  return arr.map(line => line.split(';')[0]).filter(Boolean).join('; ');
}

test('Data AI 商品清洗绝不保留任何成本、进价、内购价或供应商字段', () => {
  const cleaned = extractSafeProduct({
    productCode: 'ssd1057113',
    productName: '液态硅胶保鲜盖',
    platformPrice: '19.8000',
    costPrice: '4.20',
    salesCost: '4.20',
    internalPrice: '12.00',
    defaultSupplier: { name: '某工厂' },
  }, '在售');
  assert.equal(extractSafeProduct({ productCode: 'X1', productName: '停售品', platformPrice: '10.00' }, '不补'), null);
  assert.deepEqual(cleaned, {
    _id: 'SSD1057113',
    code: 'SSD1057113',
    name: '液态硅胶保鲜盖',
    cents: 1980,
    salesStatus: '在售',
    codeLower: 'ssd1057113',
    nameLower: '液态硅胶保鲜盖',
  });
  assert.throws(() => assertNoCostFields({ code: 'A1', costPrice: '3.00' }), /禁止包含/);
  assert.throws(() => assertNoCostFields({ items: [{ 销售品成本: 10 }] }), /禁止包含/);
  assert.throws(() => assertNoCostFields({ internalPrice: 10 }), /禁止包含/);
});

test('部门权限仅允许在职的品牌部与 IT 小组人员', () => {
  assert.deepEqual(extractAllowedDepartments({
    status: 'active',
    primaryDepartment: { name: '品牌部', path: '广州树可家居用品有限公司/品牌部' },
  }), ['品牌部']);
  assert.deepEqual(extractAllowedDepartments({
    status: 'active',
    departments: [{ name: '开发子组', path: '广州树可家居用品有限公司/IT小组/开发子组' }],
  }), ['IT小组']);
  assert.deepEqual(extractAllowedDepartments({
    status: 'active',
    primaryDepartment: { name: '直播部', path: '广州树可家居用品有限公司/直播部' },
  }), []);
  assert.deepEqual(extractAllowedDepartments({
    status: 'disabled',
    primaryDepartment: { name: '品牌部', path: '广州树可家居用品有限公司/品牌部' },
  }), []);
});

function client(base) {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async req(path, { method = 'GET', body, redirect } = {}) {
      const headers = {};
      if (cookie) headers.cookie = cookie;
      if (method !== 'GET') headers['x-requested-with'] = 'zhiborl';
      if (body !== undefined) headers['content-type'] = 'application/json';
      const res = await fetch(base + path, { method, headers, redirect, body: body === undefined ? undefined : JSON.stringify(body) });
      const set = cookieHeader(res.headers.getSetCookie());
      if (set) cookie = [cookie, set].filter(Boolean).join('; ').split('; ').reverse()
        .filter((part, i, all) => all.findIndex(p => p.split('=')[0] === part.split('=')[0]) === i).reverse().join('; ');
      return res;
    },
  };
}

test('在售商品、每月一单、申请单号、本人隔离与管理员处理全流程', async () => {
  const h = createHarness();
  const server = createServer(h.handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const address = { recipientName: '王小甲', recipientPhone: '13800000001', recipientAddress: '广东省广州市天河区测试路1号' };

  try {
    const bootRes = await fetch(`${base}/api/admin/purchase/bootstrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${h.config.adminToken}` },
      body: JSON.stringify({
        initialPassword: 'init-pass-value',
        members: [
          { nickname: '小甲', wechat: 'wx_jia', phone: '13800000001' },
          { nickname: '小乙', wechat: 'wx_yi', phone: '13800000002' },
        ],
      }),
    });
    assert.equal(bootRes.status, 200);
    const bootJson = await bootRes.json();
    assert.equal(bootJson.members.created, 2);
    assert.equal(bootJson.catalog.count, 3, '非在售商品不会同步');
    assert.equal(JSON.stringify([...h.store.purchaseMembers.docs.values()]).includes('13800000001'), false);

    const anon = client(base);
    assert.equal((await anon.req('/api/purchase/products?q=保鲜盖')).status, 401);

    // 小甲：初始密码登录 → 必须先改密
    const jia = client(base);
    const login = await jia.req('/api/purchase/auth/login', { method: 'POST', body: { phone: '13800000001', password: 'init-pass-value' } });
    assert.equal((await login.json()).actor.mustChangePassword, true);
    const blocked = await jia.req('/api/purchase/products?q=保鲜盖');
    assert.equal(blocked.status, 403);
    assert.equal((await jia.req('/api/purchase/auth/change-password', { method: 'POST', body: { newPassword: 'init-pass-value' } })).status, 400);
    assert.equal((await jia.req('/api/purchase/auth/change-password', { method: 'POST', body: { newPassword: 'my-personal-888' } })).status, 200);

    // 只搜得到在售商品，且不含成本字段
    const search = await (await jia.req('/api/purchase/products?q=保鲜盖')).json();
    assert.deepEqual(search.items.map(i => i.code), ['SSD1057113']);
    assert.deepEqual(Object.keys(search.items[0]).sort(), ['cents', 'code', 'name']);

    // 非在售编码直接提交也会被拒
    const offSale = await jia.req('/api/purchase/orders', { method: 'POST', body: { items: [{ code: 'SHX100631', quantity: 1 }], ...address } });
    assert.equal(offSale.status, 409);

    // 并发提交两单：只有一单成功，另一单因每月一单被拒；价格以服务端为准
    const [r1, r2] = await Promise.all([
      jia.req('/api/purchase/orders', { method: 'POST', body: { items: [{ code: 'ABL61814', quantity: 1, cents: 1 }, { code: 'SSD1057113', quantity: 1 }, { code: 'ABL61881', quantity: 1 }], ...address } }),
      jia.req('/api/purchase/orders', { method: 'POST', body: { items: [{ code: 'SSD1057113', quantity: 2 }], ...address } }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [201, 409]);
    const created = await (r1.status === 201 ? r1 : r2).json();
    assert.match(created.orderNo, /^NG\d{6}-001$/);

    const firstWins = r1.status === 201;
    const mine = await (await jia.req('/api/purchase/orders')).json();
    assert.equal(mine.orders.length, 1);
    assert.equal(mine.current.orderNo, created.orderNo);
    if (firstWins) {
      assert.equal(mine.current.orderTotalCents, 23800);
      assert.equal(mine.current.dueCents, 2240);
    }

    // 订单详情：本人可看，收货信息密文存储
    const detail = await (await jia.req(`/api/purchase/orders/${created.orderNo}`)).json();
    assert.equal(detail.recipientAddress, address.recipientAddress);
    assert.equal(detail.status, 'submitted');
    assert.equal(JSON.stringify([...h.store.purchaseOrders.docs.values()]).includes('测试路1号'), false);

    // 小乙：看不到小甲的申请列表与详情
    const yi = client(base);
    await yi.req('/api/purchase/auth/login', { method: 'POST', body: { phone: '13800000002', password: 'init-pass-value' } });
    await yi.req('/api/purchase/auth/change-password', { method: 'POST', body: { newPassword: 'yi-secret-999' } });
    const yiList = await (await yi.req('/api/purchase/orders')).json();
    assert.equal(yiList.orders.length, 0);
    assert.equal((await yi.req(`/api/purchase/orders/${created.orderNo}`)).status, 404);
    const yiOrder = await (await yi.req('/api/purchase/orders', { method: 'POST', body: { items: [{ code: 'SSD1057113', quantity: 1 }], ...address, recipientName: '李小乙' } })).json();
    assert.match(yiOrder.orderNo, /-002$/);

    // 非品牌部/IT 员工进不了管理后台
    h.setNextOrgUser({ id: 'x', displayName: '路人', status: 'active', primaryDepartment: { name: '直播部', path: '广州树可家居用品有限公司/直播部' }, departments: [] });
    const deny = client(base);
    const startDeny = await deny.req('/api/purchase/manager/login', { redirect: 'manual' });
    const stateDeny = new URL(startDeny.headers.get('location')).searchParams.get('state');
    const cbDeny = await deny.req(`/api/oauth/callback?code=c&state=${encodeURIComponent(stateDeny)}&iss=${encodeURIComponent(h.config.gatewayBaseUrl)}`, { redirect: 'manual' });
    assert.equal(cbDeny.headers.get('location'), '/#purchase/denied');

    // 品牌部员工：查看全部、处理、作废释放名额
    h.setNextOrgUser({ id: 'b', displayName: '品牌橙子', status: 'active', primaryDepartment: { name: '品牌部', path: '广州树可家居用品有限公司/品牌部' }, departments: [] });
    const mgr = client(base);
    const start = await mgr.req('/api/purchase/manager/login', { redirect: 'manual' });
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const cb = await mgr.req(`/api/oauth/callback?code=c&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(h.config.gatewayBaseUrl)}`, { redirect: 'manual' });
    assert.equal(cb.headers.get('location'), '/#purchase');

    // 小班长不能访问管理接口
    assert.equal((await jia.req('/api/purchase/manager/dashboard')).status, 403);

    const dash = await (await mgr.req('/api/purchase/manager/dashboard')).json();
    assert.equal(dash.orders.length, 2);
    assert.equal(dash.pendingMembers.length, 0);

    const mgrDetail = await (await mgr.req(`/api/purchase/manager/orders/${created.orderNo}`)).json();
    assert.equal(mgrDetail.member.phone, '13800000001');

    assert.equal((await mgr.req('/api/purchase/manager/orders/update', { method: 'POST', body: { orderNo: created.orderNo, status: 'shipped', note: 'SF123' } })).status, 200);
    const shipped = await (await jia.req(`/api/purchase/orders/${created.orderNo}`)).json();
    assert.equal(shipped.status, 'shipped');
    assert.equal(shipped.note, 'SF123');

    // 作废后小甲本月可以重新申请，且原单不能再恢复
    await mgr.req('/api/purchase/manager/orders/update', { method: 'POST', body: { orderNo: created.orderNo, status: 'voided' } });
    const again = await jia.req('/api/purchase/orders', { method: 'POST', body: { items: [{ code: 'ABL61881', quantity: 1 }], ...address } });
    assert.equal(again.status, 201);
    const restore = await mgr.req('/api/purchase/manager/orders/update', { method: 'POST', body: { orderNo: created.orderNo, status: 'submitted' } });
    assert.equal(restore.status, 409);

    const csv = Buffer.from(await (await mgr.req('/api/purchase/manager/orders.csv')).arrayBuffer());
    assert.deepEqual([...csv.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    assert.equal(csv.toString('utf8').slice(1).startsWith('申请单号,'), true);

    // 重置密码后原会话失效
    const members = (await (await mgr.req('/api/purchase/manager/members')).json()).items;
    await mgr.req('/api/purchase/manager/members/reset-password', { method: 'POST', body: { memberId: members.find(m => m.phone === '13800000001').id } });
    assert.equal((await jia.req('/api/purchase/orders')).status, 401);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
