import { priceToCents } from '../purchase-math.js';
import { assertNoCostFields } from './data-ai.mjs';

const STATE_ID = 'data_ai_products';
const MAX_PAGES = 50;
const FIELDS = ['编码', '销售品名', '平台价', '销售状态'];
const escapeRegex = text => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 直接读取【全量-2025】定价表的 编码 / 销售品名 / 平台价，不看销售状态，表里有的都收录。
// 只取这三列（外加状态仅作展示），不读成本、内购价等其他列。
export function createPricingCatalog({ store, gateway, syncer, fileId, log = console }) {
  let syncing = null;
  const configured = Boolean(fileId);

  async function readAll(accessToken) {
    const schema = await gateway.dbsheetSchema(accessToken, fileId);
    const sheet = (schema?.sheets ?? []).find(s => s.name === '定价表')
      ?? (schema?.sheets ?? []).find(s => (s.fields ?? []).some(f => f.name === '编码'));
    if (!sheet) throw new Error('定价表里没有找到含「编码」的数据表');
    const fields = FIELDS.filter(name => (sheet.fields ?? []).some(f => f.name === name));
    for (const need of ['编码', '销售品名', '平台价']) if (!fields.includes(need)) throw new Error(`定价表缺少「${need}」字段`);
    const sheetId = Number(sheet.id);
    const records = [];
    const tokens = new Set();
    let pageToken;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const data = await gateway.readRecords(accessToken, {
        fileId, sheetId, fields, pageSize: 1000, preferId: false, textValue: 'text',
        includeAttachmentUrls: false, ...(pageToken ? { pageToken } : {}),
      });
      if (String(data?.fileId) !== fileId || Number(data?.sheetId) !== sheetId || !Array.isArray(data.records)) {
        throw new Error('WPS 返回的表与请求不一致');
      }
      records.push(...data.records);
      pageToken = data.nextPageToken;
      if (!pageToken) return records;
      if (tokens.has(pageToken) || !data.records.length) throw new Error('WPS 分页游标异常');
      tokens.add(pageToken);
    }
    throw new Error('定价表分页超过上限');
  }

  function toProduct(record) {
    let f = record?.fields;
    if (typeof f === 'string') { try { f = JSON.parse(f); } catch { return null; } }
    if (!f || typeof f !== 'object') return null;
    const text = v => (Array.isArray(v) ? v.join('') : String(v ?? '')).trim();
    const code = text(f['编码']).toUpperCase();
    const name = text(f['销售品名']);
    if (!code || code.length > 80 || /\s/.test(code) || !name || name === '0') return null;
    let cents;
    try { cents = priceToCents(text(f['平台价'])); } catch { return null; }
    if (!Number.isSafeInteger(cents) || cents <= 0) return null;
    return { _id: code, code, name, cents, salesStatus: text(f['销售状态']) || null, codeLower: code.toLowerCase(), nameLower: name.toLowerCase() };
  }

  async function syncOnce(trigger) {
    if (!configured) return { status: 'unconfigured', count: 0 };
    const startedAt = new Date();
    try {
      const records = await syncer.withAccessToken(readAll);
      const byCode = new Map();
      for (const record of records) {
        const item = toProduct(record);
        if (item && !byCode.has(item._id)) byCode.set(item._id, item);
      }
      const products = [...byCode.values()];
      if (!products.length) throw new Error('定价表没有读到任何带平台价的商品');
      const syncedAt = new Date();
      await store.purchaseProducts.bulkWrite(
        products.map(item => ({ replaceOne: { filter: { _id: item._id }, replacement: assertNoCostFields({ ...item, syncedAt }), upsert: true } })),
        { ordered: false },
      );
      await store.purchaseProducts.deleteMany({ _id: { $nin: products.map(p => p._id) } });
      await store.state.updateOne(
        { _id: STATE_ID },
        { $set: { status: 'ok', source: 'wps-price-table', trigger, count: products.length, lastRunAt: startedAt, lastSuccessAt: syncedAt, lastError: null } },
        { upsert: true },
      );
      log.info(`[pricing] synced ${products.length} products from price table`);
      return { status: 'ok', count: products.length, lastSuccessAt: syncedAt };
    } catch (error) {
      await store.state.updateOne(
        { _id: STATE_ID },
        { $set: { status: 'error', trigger, lastRunAt: startedAt, lastError: { code: error.code ?? 'SYNC_ERROR', message: error.message } } },
        { upsert: true },
      );
      log.warn(`[pricing] sync failed: ${error.message}`);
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
      return {
        configured,
        status: state?.status ?? (configured ? 'pending' : 'unconfigured'),
        count: await store.purchaseProducts.countDocuments(),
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
        .find({ $or: [{ codeLower: { $regex: pattern } }, { nameLower: { $regex: pattern } }] })
        .limit(80).toArray();
      const rank = item => (item.codeLower === q ? 0 : item.codeLower.startsWith(q) ? 1 : item.nameLower.startsWith(q) ? 2 : 3);
      candidates.sort((a, b) => rank(a) - rank(b) || a.code.localeCompare(b.code));
      return assertNoCostFields(candidates.slice(0, limit).map(({ code, name, cents }) => ({ code, name, cents })));
    },
    // 下单价格取最近一次（≤5 分钟前）从定价表同步的价格。
    async lookupLivePrices(codes) {
      const wanted = [...new Set(codes.map(c => String(c ?? '').trim().toUpperCase()).filter(Boolean))];
      if (!wanted.length || wanted.length > 50 || wanted.some(c => c.length > 80)) {
        throw Object.assign(new Error('商品编码列表无效'), { status: 400 });
      }
      const found = await store.purchaseProducts.find({ _id: { $in: wanted } }).toArray();
      return assertNoCostFields(new Map(found.map(({ code, name, cents }) => [code, { code, name, cents }])));
    },
  };
}
