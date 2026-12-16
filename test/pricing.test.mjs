import test from 'node:test';
import assert from 'node:assert/strict';
import { createPricingCatalog } from '../server/pricing.mjs';

const FILE = 'price-file';
const quiet = { info() {}, warn() {}, error() {} };

function makeStore() {
  const docs = new Map();
  const state = new Map();
  return {
    docs,
    purchaseProducts: {
      bulkWrite: async ops => { for (const { replaceOne: { replacement } } of ops) docs.set(replacement._id, replacement); },
      deleteMany: async ({ _id: { $nin } }) => { for (const k of [...docs.keys()]) if (!$nin.includes(k)) docs.delete(k); },
      countDocuments: async () => docs.size,
      find: query => ({
        limit: () => ({ toArray: async () => [...docs.values()].filter(d => query._id ? query._id.$in.includes(d._id) : d.codeLower.includes('钛') || d.nameLower.includes('钛')) }),
        toArray: async () => [...docs.values()].filter(d => query._id.$in.includes(d._id)),
      }),
    },
    state: {
      findOne: async ({ _id }) => state.get(_id) ?? null,
      updateOne: async ({ _id }, { $set }) => { state.set(_id, { ...state.get(_id), ...$set }); },
    },
  };
}

test('读取定价表：不限销售状态，只取编码/品名/平台价', async () => {
  const store = makeStore();
  const gateway = {
    dbsheetSchema: async () => ({ sheets: [{ id: 1, name: '定价表', fields: ['编码', '销售品名', '平台价', '销售状态', '成本价'].map(name => ({ name })) }] }),
    readRecords: async (_t, params) => {
      assert.deepEqual(params.fields, ['编码', '销售品名', '平台价', '销售状态']);
      return { fileId: FILE, sheetId: 1, records: [
        { id: 'a', fields: { 编码: 'jcd115613', 销售品名: '花砖钛杯-280ml', 平台价: '158.00', 销售状态: '不在售' } },
        { id: 'b', fields: { 编码: 'ZH26121110', 销售品名: '【2件套】花砖钛杯', 平台价: '289.00' } },
        { id: 'c', fields: { 编码: 'NOPRICE', 销售品名: '无价', 平台价: '' } },
      ] };
    },
  };
  const syncer = { withAccessToken: fn => fn('tok') };
  const catalog = createPricingCatalog({ store, gateway, syncer, fileId: FILE, log: quiet });
  const result = await catalog.sync('test');
  assert.equal(result.status, 'ok');
  assert.equal(result.count, 2);
  assert.equal(store.docs.get('JCD115613').cents, 15800);
  assert.equal(store.docs.get('ZH26121110').salesStatus, null);
  const prices = await catalog.lookupLivePrices(['jcd115613', 'NOPRICE']);
  assert.deepEqual([...prices.keys()], ['JCD115613']);
});

test('定价表读取失败时记为 error 且不清空现有商品', async () => {
  const store = makeStore();
  store.docs.set('OLD', { _id: 'OLD', code: 'OLD' });
  const catalog = createPricingCatalog({ store, gateway: { dbsheetSchema: async () => { throw new Error('boom'); } }, syncer: { withAccessToken: fn => fn('t') }, fileId: FILE, log: quiet });
  assert.equal((await catalog.sync('test')).status, 'error');
  assert.equal(store.docs.size, 1);
});
