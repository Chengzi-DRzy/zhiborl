import { priceToCents } from '../purchase-math.js';

const STATE_ID = 'data_ai_products';
export const ON_SALE_STATUS = '在售';
const MAX_SPU_PAGES = 100;
const LOOKUP_BATCH_SIZE = 500;
const FORBIDDEN_KEY_RE = /cost|成本|进价|采购价|internalprice|内购价|profit|毛利|margin|supplier|供应商/i;

export function assertNoCostFields(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (const item of value) assertNoCostFields(item);
    return value;
  }
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEY_RE.test(key)) throw new Error(`禁止包含敏感价格或成本字段：${key}`);
    assertNoCostFields(child);
  }
  return value;
}

export function extractSafeProduct(raw, salesStatus = null) {
  if (!raw || typeof raw !== 'object' || raw.error) return null;
  const code = String(raw.productCode ?? '').trim().toUpperCase();
  const name = String(raw.productName ?? '').trim();
  if (!code || code.length > 80 || !name || name === '0') return null;
  if (raw.platformPrice === null || raw.platformPrice === undefined || raw.platformPrice === '') return null;
  let cents;
  try {
    cents = priceToCents(raw.platformPrice);
  } catch {
    return null;
  }
  if (!Number.isSafeInteger(cents) || cents <= 0) return null;
  const cleanStatus = salesStatus ? String(salesStatus).trim() || null : null;
  // 只允许在售商品进入内购清单。
  if (cleanStatus !== ON_SALE_STATUS) return null;
  return assertNoCostFields({
    _id: code,
    code,
    name,
    cents,
    salesStatus: cleanStatus,
    codeLower: code.toLowerCase(),
    nameLower: name.toLowerCase(),
  });
}

const escapeRegex = text => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function createDataAiCatalog({ baseUrl, apiToken, store, fetchImpl = fetch, timeoutMs = 25_000, log = console }) {
  let syncing = null;
  const configured = Boolean(baseUrl && apiToken);

  async function requestJson(path, { method = 'GET', body } = {}) {
    if (!configured) {
      throw Object.assign(new Error('Data AI 商品服务尚未配置'), { status: 503, code: 'DATA_AI_UNCONFIGURED' });
    }
    let response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        redirect: 'error',
        headers: {
          authorization: `Bearer ${apiToken}`,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw Object.assign(new Error(`连接 Data AI 失败：${error.message}`), { status: 503, code: 'DATA_AI_UNAVAILABLE' });
    }
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload) {
      throw Object.assign(
        new Error(`Data AI 返回异常（HTTP ${response.status}）`),
        { status: 503, code: 'DATA_AI_HTTP_ERROR' },
      );
    }
    return payload;
  }

  async function syncOnce(trigger) {
    if (!configured) {
      await store.state.updateOne(
        { _id: STATE_ID },
        { $set: { status: 'unconfigured', lastRunAt: new Date() } },
        { upsert: true },
      );
      return { status: 'unconfigured', count: 0 };
    }
    const startedAt = new Date();
    try {
      const statusByCode = new Map();
      for (let page = 1; page <= MAX_SPU_PAGES; page += 1) {
        const res = await requestJson(`/api/v1/products/spus?page=${page}&pageSize=100&salesStatus=${encodeURIComponent(ON_SALE_STATUS)}`);
        if (!Array.isArray(res.items)) throw new Error('Data AI SPU 列表格式异常');
        for (const entry of res.items) {
          for (const sku of entry?.skus ?? []) {
            const code = String(sku?.productCode ?? '').trim().toUpperCase();
            if (code && sku?.salesStatus === ON_SALE_STATUS && !statusByCode.has(code)) statusByCode.set(code, ON_SALE_STATUS);
          }
        }
        if (!res.hasMore) break;
        if (page === MAX_SPU_PAGES) throw new Error('Data AI SPU 分页超过上限');
      }

      const codes = [...statusByCode.keys()];
      const products = [];
      for (let i = 0; i < codes.length; i += LOOKUP_BATCH_SIZE) {
        const batch = codes.slice(i, i + LOOKUP_BATCH_SIZE);
        const res = await requestJson('/api/v1/products/import-lookup', { method: 'POST', body: { codes: batch } });
        if (!Array.isArray(res.items)) throw new Error('Data AI 商品价格返回格式异常');
        for (const raw of res.items) {
          const code = String(raw?.productCode ?? '').trim().toUpperCase();
          const item = extractSafeProduct(raw, statusByCode.get(code) ?? null);
          if (item) products.push(item);
        }
      }

      const syncedAt = new Date();
      if (codes.length > 0 && products.length === 0) throw new Error('Data AI 未返回任何带平台价的在售商品');
      if (products.length > 0) {
        await store.purchaseProducts.bulkWrite(
          products.map(item => ({
            replaceOne: { filter: { _id: item._id }, replacement: { ...item, syncedAt }, upsert: true },
          })),
          { ordered: false },
        );
        await store.purchaseProducts.deleteMany({ _id: { $nin: products.map(p => p._id) } });
      }
      await store.state.updateOne(
        { _id: STATE_ID },
        { $set: { status: 'ok', trigger, count: products.length, lastRunAt: startedAt, lastSuccessAt: syncedAt, lastError: null } },
        { upsert: true },
      );
      log.info(`[data-ai] synced ${products.length} priced A-grade products`);
      return { status: 'ok', count: products.length, lastSuccessAt: syncedAt };
    } catch (error) {
      await store.state.updateOne(
        { _id: STATE_ID },
        { $set: { status: 'error', trigger, lastRunAt: startedAt, lastError: { code: error.code ?? 'SYNC_ERROR', message: error.message } } },
        { upsert: true },
      );
      log.warn(`[data-ai] sync failed: ${error.message}`);
      return { status: 'error', count: 0, error: error.message };
    }
  }

  return {
    configured,
    sync(trigger = 'schedule') {
      syncing ??= syncOnce(trigger).finally(() => { syncing = null; });
      return syncing;
    },
    async status() {
      const state = await store.state.findOne({ _id: STATE_ID });
      const count = await store.purchaseProducts.countDocuments();
      return {
        configured,
        status: state?.status ?? (configured ? 'pending' : 'unconfigured'),
        count,
        lastRunAt: state?.lastRunAt ?? null,
        lastSuccessAt: state?.lastSuccessAt ?? null,
        lastError: state?.lastError?.message ?? null,
      };
    },
    async searchProducts(query, limit = 25) {
      const q = String(query ?? '').trim().toLowerCase();
      if (!q || q.length > 100) return [];
      const pattern = escapeRegex(q);
      const candidates = await store.purchaseProducts
        .find({ salesStatus: ON_SALE_STATUS, $or: [{ codeLower: { $regex: pattern } }, { nameLower: { $regex: pattern } }] })
        .limit(80)
        .toArray();
      const rank = item => {
        if (item.codeLower === q) return 0;
        if (item.codeLower.startsWith(q)) return 1;
        if (item.nameLower.startsWith(q)) return 2;
        return 3;
      };
      candidates.sort((a, b) => rank(a) - rank(b) || a.code.localeCompare(b.code));
      return assertNoCostFields(candidates.slice(0, limit).map(({ code, name, cents }) => ({ code, name, cents })));
    },
    async lookupLivePrices(codes) {
      const wanted = [...new Set(codes.map(c => String(c ?? '').trim().toUpperCase()).filter(Boolean))];
      if (!wanted.length || wanted.length > 50 || wanted.some(c => c.length > 80)) {
        throw Object.assign(new Error('商品编码列表无效'), { status: 400 });
      }
      // 只有已同步的在售商品可以下单；不在清单内的编码直接视为不可选。
      const onSale = await store.purchaseProducts.find({ _id: { $in: wanted } }).toArray();
      const onSaleCodes = onSale.filter(item => item.salesStatus === ON_SALE_STATUS).map(item => item._id);
      const byCode = new Map();
      if (!onSaleCodes.length) return byCode;
      const res = await requestJson('/api/v1/products/import-lookup', { method: 'POST', body: { codes: onSaleCodes } });
      if (!Array.isArray(res.items)) {
        throw Object.assign(new Error('Data AI 商品价格返回格式异常'), { status: 503 });
      }
      const upserts = [];
      const syncedAt = new Date();
      for (const raw of res.items) {
        const code = String(raw?.productCode ?? '').trim().toUpperCase();
        if (!onSaleCodes.includes(code)) continue;
        const item = extractSafeProduct(raw, ON_SALE_STATUS);
        if (item) {
          byCode.set(item.code, { code: item.code, name: item.name, cents: item.cents });
          upserts.push({ replaceOne: { filter: { _id: item._id }, replacement: { ...item, syncedAt }, upsert: true } });
        }
      }
      if (upserts.length) await store.purchaseProducts.bulkWrite(upserts, { ordered: false });
      assertNoCostFields([...byCode.values()]);
      return byCode;
    },
  };
}
