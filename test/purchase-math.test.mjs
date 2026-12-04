import test from 'node:test';
import assert from 'node:assert/strict';
import { amountDue, incrementalDue, priceToCents, summarizeMonthOrders } from '../purchase-math.js';

test('月度预算与十元容差', () => {
  for (const sum of [0, 19999, 20000, 20001, 21000]) assert.equal(amountDue(sum), 0);
  assert.equal(amountDue(21001), 1);
  assert.equal(amountDue(21500), 400);
  assert.equal(amountDue(23800), 2240);
});

test('跨订单增量可能跨过容差阈值', () => {
  assert.equal(incrementalDue(20500, 500), 0);
  assert.equal(incrementalDue(21000, 500), 400);
  assert.equal(incrementalDue(21500, 1000), 800);
});

test('金额精度兼容 Data AI 四位小数零尾并拒绝亚分精度', () => {
  assert.equal(priceToCents('39.80'), 3980);
  assert.equal(priceToCents('179.0000'), 17900);
  assert.equal(priceToCents('76.8000'), 7680);
  assert.equal(priceToCents('0.01'), 1);
  assert.throws(() => priceToCents('1.999'));
  assert.throws(() => priceToCents('23.0310'));
  assert.throws(() => amountDue(-1));
});

test('按月汇总排除已作废订单并重算应补差价', () => {
  const res = summarizeMonthOrders([
    { id: '1', status: 'active', orderTotalCents: 15900, items: [{ quantity: 1 }] },
    { id: '2', status: 'voided', orderTotalCents: 10000, items: [{ quantity: 2 }] },
    { id: '3', status: 'active', orderTotalCents: 7900, items: [{ quantity: 2 }] },
  ]);
  assert.equal(res.activeOrderCount, 2);
  assert.equal(res.totalQuantity, 3);
  assert.equal(res.totalCents, 23800);
  assert.equal(res.dueCents, 2240);
});
