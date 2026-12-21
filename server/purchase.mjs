import { createHash, createHmac, hkdfSync, randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { decrypt, encrypt } from './crypto.mjs';
import { assertNoCostFields } from './data-ai.mjs';
import { amountDue, formatYuan, FREE_ALLOWANCE_CENTS, MONTHLY_BUDGET_CENTS } from '../purchase-math.js';

const scrypt = promisify(scryptCb);
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1 };
const ALLOWED_DEPARTMENTS = new Set(['品牌部', 'IT小组', 'IT小組']);
const MONTH_RE = /^20\d{2}-(0[1-9]|1[0-2])$/;
const PHONE_RE = /^1\d{10}$/;
const RECIPIENT_PHONE_RE = /^[0-9+\-\s]{7,20}$/;
const MAX_LOGIN_FAILURES = 5;
const LOCK_MS = 15 * 60_000;
const MEMBER_SESSION_MS = 30 * 24 * 60 * 60_000;
const MANAGER_SESSION_MS = 12 * 60 * 60_000;
const OAUTH_STATE_MS = 10 * 60_000;
export const ORDER_STATUSES = ['submitted', 'shipped', 'voided'];
const STATUS_LABELS = { submitted: '待发货', shipped: '已发货', voided: '已作废' };

export function currentShanghaiMonth(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit' }).format(now).slice(0, 7);
}

export function normalizePhone(value) {
  const digits = String(value ?? '').replace(/[\s-]/g, '');
  if (!PHONE_RE.test(digits)) throw Object.assign(new Error('请输入有效的 11 位手机号'), { status: 400 });
  return digits;
}

export function maskPhone(phone) {
  const s = String(phone ?? '');
  return s.length === 11 ? `${s.slice(0, 3)}****${s.slice(-4)}` : s;
}

export function extractAllowedDepartments(orgUser) {
  if (!orgUser || orgUser.status !== 'active') return [];
  const rawDepts = [orgUser.primaryDepartment, ...(Array.isArray(orgUser.departments) ? orgUser.departments : [])].filter(Boolean);
  const matched = new Set();
  for (const dept of rawDepts) {
    const candidates = [
      String(dept.name ?? '').trim(),
      ...String(dept.path ?? '').split('/').map(part => part.trim()),
    ].filter(Boolean);
    for (const label of candidates) {
      if (ALLOWED_DEPARTMENTS.has(label)) matched.add(label === 'IT小組' ? 'IT小组' : label);
    }
  }
  return [...matched];
}

async function hashPassword(password, saltHex = randomBytes(16).toString('hex')) {
  const derived = await scrypt(Buffer.from(String(password), 'utf8'), Buffer.from(saltHex, 'hex'), 64, SCRYPT_OPTS);
  return { salt: saltHex, hash: Buffer.from(derived).toString('hex') };
}

async function verifyPassword(password, saltHex, hashHex) {
  if (!saltHex || !hashHex) return false;
  const derived = await scrypt(Buffer.from(String(password), 'utf8'), Buffer.from(saltHex, 'hex'), 64, SCRYPT_OPTS);
  const expected = Buffer.from(hashHex, 'hex');
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

function safeEqualText(a, b) {
  const left = Buffer.from(String(a ?? ''));
  const right = Buffer.from(String(b ?? ''));
  return left.length === right.length && timingSafeEqual(left, right);
}

function csvCell(value, { numeric = false } = {}) {
  const text = String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const safe = !numeric && /^[=+\-@\t]/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function createPurchaseService({ store, config, dataAi, gateway, oidc }) {
  const phoneKey = Buffer.from(hkdfSync('sha256', config.encryptionKey, 'shueho-zhiborl', 'purchase-phone-v1', 32));
  const dummySalt = randomBytes(16).toString('hex');
  const memberLocks = new Map();
  const ipFailures = new Map();

  const hashPhone = phone => createHmac('sha256', phoneKey).update(phone).digest('hex');
  const seal = text => encrypt(config.encryptionKey, String(text));
  const open = sealed => decrypt(config.encryptionKey, sealed);

  function withMemberLock(memberId, task) {
    const previous = memberLocks.get(memberId) ?? Promise.resolve();
    const next = previous.then(task);
    // 队列里只保存不会 reject 的 promise，避免失败时产生未处理的 rejection。
    const tracked = next.catch(() => {}).finally(() => {
      if (memberLocks.get(memberId) === tracked) memberLocks.delete(memberId);
    });
    memberLocks.set(memberId, tracked);
    return next;
  }

  async function nextOrderNo(month) {
    const res = await store.purchaseCounters.findOneAndUpdate(
      { _id: month },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: 'after' },
    );
    const doc = res && typeof res.seq === 'number' ? res : res?.value;
    if (!doc || !Number.isSafeInteger(doc.seq)) throw new Error('无法生成申请单号');
    return `NG${month.replace('-', '')}-${String(doc.seq).padStart(3, '0')}`;
  }

  function memberView(doc) {
    return {
      id: doc._id,
      nickname: open(doc.nicknameEnc),
      wechat: open(doc.wechatEnc),
      phone: open(doc.phoneEnc),
      enabled: Boolean(doc.enabled),
      mustChangePassword: Boolean(doc.mustChangePassword),
    };
  }

  function orderSummary(doc) {
    const status = ORDER_STATUSES.includes(doc.status) ? doc.status : 'submitted';
    return {
      orderNo: doc.orderNo,
      orderMonth: doc.orderMonth,
      status,
      itemCount: (doc.items ?? []).length,
      totalQuantity: doc.totalQuantity,
      orderTotalCents: doc.orderTotalCents,
      dueCents: status === 'voided' ? 0 : amountDue(doc.orderTotalCents),
      firstItemName: doc.items?.[0]?.name ?? '',
      createdAt: doc.createdAt,
    };
  }

  function orderDetail(doc) {
    return {
      ...orderSummary(doc),
      items: (doc.items ?? []).map(item => ({
        code: item.code, name: item.name, unitPriceCents: item.unitPriceCents, quantity: item.quantity, subtotalCents: item.subtotalCents,
      })),
      recipientName: open(doc.recipientNameEnc),
      recipientPhone: open(doc.recipientPhoneEnc),
      recipientAddress: open(doc.recipientAddressEnc),
      note: doc.note ?? '',
      updatedAt: doc.updatedAt ?? null,
      shippedAt: doc.shippedAt ?? null,
    };
  }

  function checkIpRateLimit(ip) {
    const now = Date.now();
    const key = String(ip || 'unknown');
    const recent = (ipFailures.get(key) ?? []).filter(ts => now - ts < 5 * 60_000);
    if (recent.length >= 15) {
      ipFailures.set(key, recent);
      throw Object.assign(new Error('登录尝试过于频繁，请 5 分钟后再试'), { status: 429 });
    }
    if (recent.length) ipFailures.set(key, recent);
    else ipFailures.delete(key);
  }

  function recordIpFailure(ip) {
    const now = Date.now();
    const key = String(ip || 'unknown');
    const recent = (ipFailures.get(key) ?? []).filter(ts => now - ts < 5 * 60_000);
    recent.push(now);
    ipFailures.set(key, recent);
  }

  async function getDefaultInitialPassword() {
    const doc = await store.purchaseSettings.findOne({ _id: 'config' });
    if (!doc?.defaultInitialPasswordEnc) {
      throw Object.assign(new Error('尚未初始化默认初始密码，请先运行管理员初始化'), { status: 503 });
    }
    return open(doc.defaultInitialPasswordEnc);
  }

  function requireActiveMember(actor) {
    if (!actor || actor.role !== 'member') throw Object.assign(new Error('请先使用小班长账号登录'), { status: 401 });
    if (actor.mustChangePassword) {
      throw Object.assign(new Error('首次登录请先修改密码'), { status: 403, code: 'PASSWORD_CHANGE_REQUIRED' });
    }
    return actor;
  }

  function requireManager(actor) {
    if (!actor || actor.role !== 'manager') throw Object.assign(new Error('需要品牌部或 IT 小组管理员登录'), { status: 403 });
    return actor;
  }

  function requireReader(actor) {
    if (!actor) throw Object.assign(new Error('请先登录'), { status: 401 });
    if (actor.role === 'member' && actor.mustChangePassword) {
      throw Object.assign(new Error('首次登录请先修改密码'), { status: 403, code: 'PASSWORD_CHANGE_REQUIRED' });
    }
    return actor;
  }

  function allowedOrigins() {
    return new Set([
      config.publicBaseUrl,
      'http://localhost:61004',
      'http://127.0.0.1:61004',
      `http://127.0.0.1:${config.port}`,
      `http://localhost:${config.port}`,
    ]);
  }

  return {
    async resolveActor(sessionId) {
      if (!sessionId || typeof sessionId !== 'string' || sessionId.length > 200) return null;
      const session = await store.purchaseSessions.findOne({ _id: sessionId });
      if (!session || new Date(session.expiresAt) <= new Date()) return null;
      if (session.kind === 'member') {
        const member = await store.purchaseMembers.findOne({ _id: session.memberId });
        if (!member || !member.enabled) return null;
        return {
          role: 'member',
          sessionId,
          memberId: member._id,
          nickname: open(member.nicknameEnc),
          maskedPhone: maskPhone(open(member.phoneEnc)),
          mustChangePassword: Boolean(member.mustChangePassword),
        };
      }
      if (session.kind === 'manager') {
        return {
          role: 'manager',
          sessionId,
          wpsUserId: session.wpsUserId,
          userName: session.userName,
          departments: session.departments ?? [],
        };
      }
      return null;
    },

    async logout(sessionId) {
      if (sessionId && typeof sessionId === 'string') {
        await store.purchaseSessions.deleteOne({ _id: sessionId });
      }
    },

    async bootstrap({ initialPassword, members = [] }) {
      const cleanInitial = String(initialPassword ?? '').trim();
      if (cleanInitial.length < 6 || cleanInitial.length > 64) {
        throw Object.assign(new Error('初始密码长度需在 6-64 位之间'), { status: 400 });
      }
      await store.purchaseSettings.updateOne(
        { _id: 'config' },
        { $set: { defaultInitialPasswordEnc: seal(cleanInitial), updatedAt: new Date() } },
        { upsert: true },
      );
      let created = 0;
      let updated = 0;
      for (const raw of members) {
        const nickname = String(raw?.nickname ?? '').trim();
        const wechat = String(raw?.wechat ?? '').trim();
        const phone = normalizePhone(raw?.phone);
        if (!nickname || nickname.length > 64 || !wechat || wechat.length > 128) {
          throw Object.assign(new Error('小班长昵称与微信号不能为空'), { status: 400 });
        }
        const pHash = hashPhone(phone);
        const existing = await store.purchaseMembers.findOne({ phoneHash: pHash });
        if (!existing) {
          const pw = await hashPassword(cleanInitial);
          const initPw = await hashPassword(cleanInitial);
          await store.purchaseMembers.insertOne({
            _id: randomUUID(),
            phoneHash: pHash,
            phoneEnc: seal(phone),
            nicknameEnc: seal(nickname),
            wechatEnc: seal(wechat),
            passwordSalt: pw.salt,
            passwordHash: pw.hash,
            initialPasswordSalt: initPw.salt,
            initialPasswordHash: initPw.hash,
            mustChangePassword: true,
            enabled: true,
            failedAttempts: 0,
            lockedUntil: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            passwordChangedAt: null,
          });
          created += 1;
        } else {
          await store.purchaseMembers.updateOne(
            { _id: existing._id },
            { $set: { nicknameEnc: seal(nickname), wechatEnc: seal(wechat), updatedAt: new Date() } },
          );
          updated += 1;
        }
      }
      return { created, updated, total: await store.purchaseMembers.countDocuments() };
    },

    async loginMember({ phone, password, clientIp }) {
      checkIpRateLimit(clientIp);
      let normalized;
      try {
        normalized = normalizePhone(phone);
      } catch {
        recordIpFailure(clientIp);
        throw Object.assign(new Error('手机号或密码不正确'), { status: 401 });
      }
      const pwd = String(password ?? '');
      if (!pwd || pwd.length > 128) {
        recordIpFailure(clientIp);
        throw Object.assign(new Error('手机号或密码不正确'), { status: 401 });
      }
      const member = await store.purchaseMembers.findOne({ phoneHash: hashPhone(normalized) });
      if (!member) {
        await hashPassword(pwd, dummySalt);
        recordIpFailure(clientIp);
        throw Object.assign(new Error('手机号或密码不正确'), { status: 401 });
      }
      if (!member.enabled) {
        await hashPassword(pwd, dummySalt);
        throw Object.assign(new Error('该小班长账号已停用，请联系管理员'), { status: 403 });
      }
      if (member.lockedUntil && new Date(member.lockedUntil) > new Date()) {
        throw Object.assign(new Error('密码连续输错次数过多，请 15 分钟后再试或联系管理员重置密码'), { status: 429 });
      }
      const matched = await verifyPassword(pwd, member.passwordSalt, member.passwordHash);
      if (!matched) {
        recordIpFailure(clientIp);
        const attempts = (member.failedAttempts ?? 0) + 1;
        const lockedUntil = attempts >= MAX_LOGIN_FAILURES ? new Date(Date.now() + LOCK_MS) : null;
        await store.purchaseMembers.updateOne(
          { _id: member._id },
          { $set: { failedAttempts: lockedUntil ? 0 : attempts, lockedUntil, updatedAt: new Date() } },
        );
        throw Object.assign(new Error('手机号或密码不正确'), { status: 401 });
      }
      if (member.failedAttempts || member.lockedUntil) {
        await store.purchaseMembers.updateOne(
          { _id: member._id },
          { $set: { failedAttempts: 0, lockedUntil: null } },
        );
      }
      const sessionId = randomBytes(32).toString('base64url');
      const now = new Date();
      await store.purchaseSessions.insertOne({
        _id: sessionId,
        kind: 'member',
        memberId: member._id,
        createdAt: now,
        expiresAt: new Date(now.getTime() + MEMBER_SESSION_MS),
      });
      return {
        sessionId,
        maxAgeSeconds: Math.floor(MEMBER_SESSION_MS / 1000),
        actor: {
          role: 'member',
          memberId: member._id,
          nickname: open(member.nicknameEnc),
          maskedPhone: maskPhone(open(member.phoneEnc)),
          mustChangePassword: Boolean(member.mustChangePassword),
        },
      };
    },

    async changeMemberPassword({ actor, currentPassword, newPassword }) {
      if (!actor || actor.role !== 'member') throw Object.assign(new Error('请先登录'), { status: 401 });
      const nextPwd = String(newPassword ?? '');
      if (nextPwd.length < 6 || nextPwd.length > 64 || nextPwd.trim().length < 6 || /[\x00-\x1f\x7f]/.test(nextPwd)) {
        throw Object.assign(new Error('新密码长度需为 6～64 位，且不能包含控制字符或全为空格'), { status: 400 });
      }
      const member = await store.purchaseMembers.findOne({ _id: actor.memberId });
      if (!member || !member.enabled) throw Object.assign(new Error('账号状态异常，请重新登录'), { status: 401 });

      if (!member.mustChangePassword) {
        const curOk = await verifyPassword(String(currentPassword ?? ''), member.passwordSalt, member.passwordHash);
        if (!curOk) throw Object.assign(new Error('当前密码不正确'), { status: 400 });
      }
      if (await verifyPassword(nextPwd, member.passwordSalt, member.passwordHash)) {
        throw Object.assign(new Error('新密码不能与旧密码相同，请设置新的个人密码'), { status: 400 });
      }
      if (member.initialPasswordSalt && member.initialPasswordHash &&
          await verifyPassword(nextPwd, member.initialPasswordSalt, member.initialPasswordHash)) {
        throw Object.assign(new Error('新密码不能使用初始密码，请设置新的个人密码'), { status: 400 });
      }
      const settings = await store.purchaseSettings.findOne({ _id: 'config' });
      if (settings?.defaultInitialPasswordEnc && safeEqualText(nextPwd, open(settings.defaultInitialPasswordEnc))) {
        throw Object.assign(new Error('新密码不能使用初始密码，请设置新的个人密码'), { status: 400 });
      }

      const nextHash = await hashPassword(nextPwd);
      const now = new Date();
      await store.purchaseMembers.updateOne(
        { _id: member._id },
        {
          $set: {
            passwordSalt: nextHash.salt,
            passwordHash: nextHash.hash,
            mustChangePassword: false,
            failedAttempts: 0,
            lockedUntil: null,
            passwordChangedAt: now,
            updatedAt: now,
          },
        },
      );
      await store.purchaseSessions.deleteMany({ memberId: member._id });
      const sessionId = randomBytes(32).toString('base64url');
      await store.purchaseSessions.insertOne({
        _id: sessionId,
        kind: 'member',
        memberId: member._id,
        createdAt: now,
        expiresAt: new Date(now.getTime() + MEMBER_SESSION_MS),
      });
      return {
        sessionId,
        maxAgeSeconds: Math.floor(MEMBER_SESSION_MS / 1000),
        actor: {
          role: 'member',
          memberId: member._id,
          nickname: open(member.nicknameEnc),
          maskedPhone: maskPhone(open(member.phoneEnc)),
          mustChangePassword: false,
        },
      };
    },

    async searchProducts({ actor, query }) {
      requireReader(actor);
      return dataAi.searchProducts(query, 25);
    },

    async submitOrder({ actor, items, recipientName, recipientPhone, recipientAddress, now = new Date() }) {
      requireActiveMember(actor);
      // 申请月份由服务端按上海时区决定，客户端不能指定。
      const month = currentShanghaiMonth(now);

      if (!Array.isArray(items) || items.length < 1 || items.length > 30) {
        throw Object.assign(new Error('请至少选择 1 件商品（最多 30 款）'), { status: 400 });
      }
      const mergedQty = new Map();
      for (const raw of items) {
        const code = String(raw?.code ?? '').trim().toUpperCase();
        const qty = Number(raw?.quantity);
        if (!code || code.length > 80 || !Number.isSafeInteger(qty) || qty < 1 || qty > 99) {
          throw Object.assign(new Error('商品或数量无效（每款 1～99 件）'), { status: 400 });
        }
        const nextQty = (mergedQty.get(code) ?? 0) + qty;
        if (nextQty > 99) throw Object.assign(new Error(`商品 ${code} 不能超过 99 件`), { status: 400 });
        mergedQty.set(code, nextQty);
      }

      const rName = String(recipientName ?? '').trim();
      const rPhone = String(recipientPhone ?? '').trim();
      const rAddress = String(recipientAddress ?? '').trim();
      if (!rName || rName.length > 64) throw Object.assign(new Error('请填写收货人'), { status: 400 });
      if (!RECIPIENT_PHONE_RE.test(rPhone)) throw Object.assign(new Error('请填写有效的联系电话'), { status: 400 });
      if (rAddress.length < 4 || rAddress.length > 500) throw Object.assign(new Error('请填写完整收货地址'), { status: 400 });

      return withMemberLock(actor.memberId, async () => {
        const member = await store.purchaseMembers.findOne({ _id: actor.memberId });
        if (!member || !member.enabled) throw Object.assign(new Error('账号已不可用'), { status: 403 });
        if (member.mustChangePassword) {
          throw Object.assign(new Error('首次登录请先修改密码'), { status: 403, code: 'PASSWORD_CHANGE_REQUIRED' });
        }
        const existing = await store.purchaseOrders.findOne({ memberId: actor.memberId, orderMonth: month, slotTaken: true });
        if (existing) {
          throw Object.assign(new Error(`本月已提交申请 ${existing.orderNo}，每月仅限一单`), { status: 409, code: 'ORDER_EXISTS', orderNo: existing.orderNo });
        }

        const codes = [...mergedQty.keys()];
        const livePrices = await dataAi.lookupLivePrices(codes);
        const lockedItems = [];
        let totalQuantity = 0;
        let orderTotalCents = 0;
        for (const code of codes) {
          const priced = livePrices.get(code);
          if (!priced) throw Object.assign(new Error(`商品 ${code} 已非在售，请移除后重试`), { status: 409, code: 'PRODUCT_UNAVAILABLE' });
          const quantity = mergedQty.get(code);
          const subtotalCents = priced.cents * quantity;
          if (!Number.isSafeInteger(orderTotalCents + subtotalCents)) throw Object.assign(new Error('金额超出范围'), { status: 400 });
          lockedItems.push({ code: priced.code, name: priced.name, unitPriceCents: priced.cents, quantity, subtotalCents });
          totalQuantity += quantity;
          orderTotalCents += subtotalCents;
        }
        if (totalQuantity > 200) throw Object.assign(new Error('单张申请不能超过 200 件'), { status: 400 });

        const orderNo = await nextOrderNo(month);
        const created = new Date();
        try {
          await store.purchaseOrders.insertOne({
            _id: randomUUID(),
            orderNo,
            memberId: actor.memberId,
            orderMonth: month,
            items: assertNoCostFields(lockedItems),
            totalQuantity,
            orderTotalCents,
            recipientNameEnc: seal(rName),
            recipientPhoneEnc: seal(rPhone),
            recipientAddressEnc: seal(rAddress),
            status: 'submitted',
            slotTaken: true,
            note: '',
            createdAt: created,
            updatedAt: created,
            updatedBy: null,
          });
        } catch (error) {
          if (error?.code === 11000) throw Object.assign(new Error('本月已提交申请，每月仅限一单'), { status: 409, code: 'ORDER_EXISTS' });
          throw error;
        }
        return assertNoCostFields({ orderNo, orderMonth: month, orderTotalCents, dueCents: amountDue(orderTotalCents), totalQuantity });
      });
    },

    async listMemberOrders({ actor, now = new Date() }) {
      requireActiveMember(actor);
      const month = currentShanghaiMonth(now);
      // 行级隔离：只按服务端会话里的 memberId 查询。
      const docs = await store.purchaseOrders.find({ memberId: actor.memberId }).sort({ createdAt: -1 }).toArray();
      const orders = docs.map(orderSummary);
      const current = orders.find(o => o.orderMonth === month && o.status !== 'voided') ?? null;
      return assertNoCostFields({ currentMonth: month, budgetCents: MONTHLY_BUDGET_CENTS, freeAllowanceCents: FREE_ALLOWANCE_CENTS, current, orders });
    },

    async getMemberOrder({ actor, orderNo }) {
      requireActiveMember(actor);
      const doc = await store.purchaseOrders.findOne({ orderNo: String(orderNo ?? ''), memberId: actor.memberId });
      if (!doc) throw Object.assign(new Error('未找到该申请'), { status: 404 });
      return assertNoCostFields(orderDetail(doc));
    },

    async startManagerOidc({ origin }) {
      const cleanOrigin = String(origin ?? '').replace(/\/+$/, '');
      const targetOrigin = allowedOrigins().has(cleanOrigin) ? cleanOrigin : config.publicBaseUrl;
      const redirectUri = `${targetOrigin}/api/oauth/callback`;
      const state = randomBytes(24).toString('base64url');
      const stateCookieToken = randomBytes(24).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      const nonce = randomBytes(24).toString('base64url');
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const now = new Date();
      await store.purchaseOauthStates.insertOne({
        _id: state,
        cookieHash: createHash('sha256').update(stateCookieToken).digest('hex'),
        verifierEnc: seal(verifier),
        nonce,
        redirectUri,
        createdAt: now,
        expiresAt: new Date(now.getTime() + OAUTH_STATE_MS),
      });
      return {
        url: oidc.authorizeUrl({ redirectUri, state, nonce, challenge, scope: 'openid profile' }),
        stateCookieToken,
        maxAgeSeconds: Math.floor(OAUTH_STATE_MS / 1000),
      };
    },

    async finishManagerOidc({ code, state, iss, stateCookieToken }) {
      if (!code || !state || !stateCookieToken || typeof code !== 'string' || typeof state !== 'string') {
        throw Object.assign(new Error('登录状态无效或已过期，请重新点击管理员登录'), { status: 400 });
      }
      if (iss !== (config.gatewayBaseUrl)) {
        throw Object.assign(new Error('身份提供方标识不匹配'), { status: 400 });
      }
      const saved = await store.purchaseOauthStates.findOneAndDelete({ _id: state });
      const stateDoc = saved?.value !== undefined ? saved.value : saved;
      if (!stateDoc || new Date(stateDoc.expiresAt) <= new Date()) {
        throw Object.assign(new Error('登录请求已过期，请重新登录'), { status: 400 });
      }
      const givenCookieHash = createHash('sha256').update(String(stateCookieToken)).digest('hex');
      if (!safeEqualText(givenCookieHash, stateDoc.cookieHash)) {
        throw Object.assign(new Error('浏览器登录状态不匹配，请在同一浏览器重试'), { status: 400 });
      }

      const verifier = open(stateDoc.verifierEnc);
      const tokenData = await oidc.exchangeWebLogin({
        code,
        verifier,
        nonce: stateDoc.nonce,
        redirectUri: stateDoc.redirectUri,
      });
      if (tokenData.refresh_token) await oidc.revoke(tokenData.refresh_token);

      const me = await gateway.me(tokenData.access_token);
      const user = me?.user;
      const departments = extractAllowedDepartments(user);
      if (!departments.length) {
        throw Object.assign(
          new Error('当前企业账号不属于品牌部或 IT 小组，无权进入小班长内购管理后台'),
          { status: 403, code: 'DEPARTMENT_FORBIDDEN' },
        );
      }

      const sessionId = randomBytes(32).toString('base64url');
      const now = new Date();
      await store.purchaseSessions.insertOne({
        _id: sessionId,
        kind: 'manager',
        wpsUserId: String(user.id ?? tokenData.claims?.wps_user_id ?? tokenData.claims?.sub ?? ''),
        userName: String(user.displayName ?? tokenData.claims?.name ?? '管理员'),
        departments,
        createdAt: now,
        expiresAt: new Date(now.getTime() + MANAGER_SESSION_MS),
      });
      return {
        sessionId,
        maxAgeSeconds: Math.floor(MANAGER_SESSION_MS / 1000),
        userName: String(user.displayName ?? '管理员'),
        departments,
      };
    },

    async listMembers({ actor }) {
      requireManager(actor);
      const docs = await store.purchaseMembers.find({}).sort({ createdAt: 1 }).toArray();
      return docs.map(doc => ({
        id: doc._id,
        nickname: open(doc.nicknameEnc),
        wechat: open(doc.wechatEnc),
        phone: open(doc.phoneEnc),
        enabled: Boolean(doc.enabled),
        mustChangePassword: Boolean(doc.mustChangePassword),
        passwordChangedAt: doc.passwordChangedAt ?? null,
        createdAt: doc.createdAt,
      }));
    },

    async addMember({ actor, nickname, wechat, phone }) {
      requireManager(actor);
      const cleanName = String(nickname ?? '').trim();
      const cleanWechat = String(wechat ?? '').trim();
      const cleanPhone = normalizePhone(phone);
      if (!cleanName || cleanName.length > 64) throw Object.assign(new Error('请填写小班长昵称（64 字以内）'), { status: 400 });
      if (!cleanWechat || cleanWechat.length > 128) throw Object.assign(new Error('请填写微信号（128 字以内）'), { status: 400 });

      const pHash = hashPhone(cleanPhone);
      if (await store.purchaseMembers.findOne({ phoneHash: pHash })) {
        throw Object.assign(new Error('该手机号已在小班长名单中'), { status: 409 });
      }
      const initialPassword = await getDefaultInitialPassword();
      const pw = await hashPassword(initialPassword);
      const initPw = await hashPassword(initialPassword);
      const id = randomUUID();
      const now = new Date();
      await store.purchaseMembers.insertOne({
        _id: id,
        phoneHash: pHash,
        phoneEnc: seal(cleanPhone),
        nicknameEnc: seal(cleanName),
        wechatEnc: seal(cleanWechat),
        passwordSalt: pw.salt,
        passwordHash: pw.hash,
        initialPasswordSalt: initPw.salt,
        initialPasswordHash: initPw.hash,
        mustChangePassword: true,
        enabled: true,
        failedAttempts: 0,
        lockedUntil: null,
        createdAt: now,
        updatedAt: now,
        passwordChangedAt: null,
      });
      return { id, nickname: cleanName, wechat: cleanWechat, phone: cleanPhone, enabled: true, mustChangePassword: true };
    },

    async resetMemberPassword({ actor, memberId }) {
      requireManager(actor);
      const member = await store.purchaseMembers.findOne({ _id: String(memberId ?? '') });
      if (!member) throw Object.assign(new Error('未找到该小班长'), { status: 404 });
      const initialPassword = await getDefaultInitialPassword();
      const pw = await hashPassword(initialPassword);
      const initPw = await hashPassword(initialPassword);
      await store.purchaseMembers.updateOne(
        { _id: member._id },
        {
          $set: {
            passwordSalt: pw.salt,
            passwordHash: pw.hash,
            initialPasswordSalt: initPw.salt,
            initialPasswordHash: initPw.hash,
            mustChangePassword: true,
            failedAttempts: 0,
            lockedUntil: null,
            updatedAt: new Date(),
          },
        },
      );
      await store.purchaseSessions.deleteMany({ memberId: member._id });
      return { ok: true };
    },

    async setMemberEnabled({ actor, memberId, enabled }) {
      requireManager(actor);
      const member = await store.purchaseMembers.findOne({ _id: String(memberId ?? '') });
      if (!member) throw Object.assign(new Error('未找到该小班长'), { status: 404 });
      const nextEnabled = Boolean(enabled);
      await store.purchaseMembers.updateOne(
        { _id: member._id },
        { $set: { enabled: nextEnabled, updatedAt: new Date() } },
      );
      if (!nextEnabled) await store.purchaseSessions.deleteMany({ memberId: member._id });
      return { ok: true, enabled: nextEnabled };
    },

    async listManagerDashboard({ actor, month }) {
      requireManager(actor);
      const targetMonth = MONTH_RE.test(String(month ?? '')) ? String(month) : currentShanghaiMonth();
      const [memberDocs, orderDocs, allOrderMonths] = await Promise.all([
        store.purchaseMembers.find({}).sort({ createdAt: 1 }).toArray(),
        store.purchaseOrders.find({ orderMonth: targetMonth }).sort({ createdAt: -1 }).toArray(),
        store.purchaseOrders.distinct('orderMonth'),
      ]);
      const members = new Map(memberDocs.map(doc => [doc._id, memberView(doc)]));
      const orders = orderDocs.map(doc => {
        const m = members.get(doc.memberId);
        return { ...orderSummary(doc), memberId: doc.memberId, memberNickname: m?.nickname ?? '已删除', memberWechat: m?.wechat ?? '' };
      });
      const live = orders.filter(o => o.status !== 'voided');
      const submittedIds = new Set(live.map(o => o.memberId));
      const pendingMembers = [...members.values()]
        .filter(m => m.enabled && !submittedIds.has(m.id))
        .map(m => ({ id: m.id, nickname: m.nickname }));
      return assertNoCostFields({
        month: targetMonth,
        availableMonths: [...new Set([currentShanghaiMonth(), targetMonth, ...allOrderMonths])].sort((a, b) => b.localeCompare(a)),
        totals: {
          orderCount: live.length,
          totalQuantity: live.reduce((n, o) => n + o.totalQuantity, 0),
          totalCents: live.reduce((n, o) => n + o.orderTotalCents, 0),
          dueCents: live.reduce((n, o) => n + o.dueCents, 0),
          shippedCount: live.filter(o => o.status === 'shipped').length,
        },
        orders,
        pendingMembers,
        catalog: await dataAi.status(),
      });
    },

    async getManagerOrder({ actor, orderNo }) {
      requireManager(actor);
      const doc = await store.purchaseOrders.findOne({ orderNo: String(orderNo ?? '') });
      if (!doc) throw Object.assign(new Error('未找到该申请'), { status: 404 });
      const memberDoc = await store.purchaseMembers.findOne({ _id: doc.memberId });
      const member = memberDoc ? memberView(memberDoc) : null;
      return assertNoCostFields({
        ...orderDetail(doc),
        member: member ? { id: member.id, nickname: member.nickname, wechat: member.wechat, phone: member.phone } : null,
        updatedBy: doc.updatedBy ?? null,
      });
    },

    async updateOrder({ actor, orderNo, status, note }) {
      requireManager(actor);
      if (!ORDER_STATUSES.includes(status)) throw Object.assign(new Error('状态无效'), { status: 400 });
      const cleanNote = String(note ?? '').trim();
      if (cleanNote.length > 200) throw Object.assign(new Error('备注最多 200 字'), { status: 400 });
      const existing = await store.purchaseOrders.findOne({ orderNo: String(orderNo ?? '') });
      if (!existing) throw Object.assign(new Error('未找到该申请'), { status: 404 });
      return withMemberLock(existing.memberId, async () => {
        const nextTaken = status !== 'voided';
        if (nextTaken && !existing.slotTaken) {
          const other = await store.purchaseOrders.findOne({ memberId: existing.memberId, orderMonth: existing.orderMonth, slotTaken: true });
          if (other) throw Object.assign(new Error(`该小班长本月已有申请 ${other.orderNo}，无法恢复`), { status: 409 });
        }
        const now = new Date();
        const set = { status, slotTaken: nextTaken, note: cleanNote, updatedAt: now, updatedBy: actor.userName };
        if (status === 'shipped' && existing.status !== 'shipped') set.shippedAt = now;
        try {
          await store.purchaseOrders.updateOne({ _id: existing._id }, { $set: set });
        } catch (error) {
          if (error?.code === 11000) throw Object.assign(new Error('该小班长本月已有申请，无法恢复'), { status: 409 });
          throw error;
        }
        return { ok: true, orderNo: existing.orderNo, status };
      });
    },

    async exportManagerCsv({ actor, month }) {
      const dashboard = await this.listManagerDashboard({ actor, month });
      const docs = await store.purchaseOrders.find({ orderMonth: dashboard.month }).sort({ createdAt: 1 }).toArray();
      const memberDocs = await store.purchaseMembers.find({}).toArray();
      const members = new Map(memberDocs.map(doc => [doc._id, memberView(doc)]));
      const headers = ['申请单号', '月份', '提交时间', '状态', '小班长', '微信号', '手机号',
        '商品编码', '品名', '单价(元)', '数量', '小计(元)', '申请总额(元)', '应补差价(元)',
        '收货人', '收货电话', '收货地址', '备注'];
      const lines = [headers.map(h => csvCell(h)).join(',')];
      const fmtTime = dt => new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      }).format(new Date(dt));
      for (const doc of docs) {
        const d = orderDetail(doc);
        const m = members.get(doc.memberId) ?? { nickname: '', wechat: '', phone: '' };
        for (const item of d.items) {
          lines.push([
            csvCell(d.orderNo), csvCell(d.orderMonth), csvCell(fmtTime(d.createdAt)), csvCell(STATUS_LABELS[d.status]),
            csvCell(m.nickname), csvCell(m.wechat), csvCell(m.phone),
            csvCell(item.code), csvCell(item.name),
            csvCell(formatYuan(item.unitPriceCents), { numeric: true }), csvCell(item.quantity, { numeric: true }),
            csvCell(formatYuan(item.subtotalCents), { numeric: true }),
            csvCell(formatYuan(d.orderTotalCents), { numeric: true }), csvCell(formatYuan(d.dueCents), { numeric: true }),
            csvCell(d.recipientName), csvCell(d.recipientPhone), csvCell(d.recipientAddress), csvCell(d.note),
          ].join(','));
        }
      }
      return { filename: `neigou-${dashboard.month}.csv`, content: '\uFEFF' + lines.join('\r\n') + '\r\n' };
    },
  };
}
