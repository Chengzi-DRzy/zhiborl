// 金额统一使用整数分，避免浮点误差。输入仅来自服务端锁定的商品平台价。
export const MONTHLY_BUDGET_CENTS = 20000;
export const FREE_ALLOWANCE_CENTS = 21000;

export function amountDue(totalCents) {
  if (!Number.isSafeInteger(totalCents) || totalCents < 0) throw new RangeError('总额必须为非负整数分');
  const excess = Math.max(0, totalCents - MONTHLY_BUDGET_CENTS);
  return excess <= 1000 ? 0 : Math.round((excess - 1000) * 0.8);
}

export function incrementalDue(previousCents, newOrderCents) {
  if (![previousCents, newOrderCents].every(n => Number.isSafeInteger(n) && n >= 0) || !Number.isSafeInteger(previousCents + newOrderCents)) {
    throw new RangeError('订单金额无效');
  }
  return amountDue(previousCents + newOrderCents) - amountDue(previousCents);
}

export function priceToCents(value) {
  const text = String(value ?? '').trim();
  const match = text.match(/^(0|[1-9]\d*)(?:\.(\d{1,2})0*)?$/);
  if (!match) throw new RangeError('价格格式无效');
  const [, yuan, fen = ''] = match;
  const result = Number(yuan) * 100 + Number(fen.padEnd(2, '0'));
  if (!Number.isSafeInteger(result)) throw new RangeError('价格超出范围');
  return result;
}

export const formatYuan = cents => (cents / 100).toFixed(2);

// 按时间顺序累计有效订单，重算每单边际补差与当月汇总（已作废订单不计入累计）。
export function summarizeMonthOrders(orders) {
  let runningCents = 0;
  let totalQuantity = 0;
  let activeOrderCount = 0;
  const annotated = orders.map(order => {
    if (order.status === 'voided') {
      return { ...order, incrementalDueCents: 0, cumulativeCentsAfter: runningCents };
    }
    const orderTotalCents = Number(order.orderTotalCents ?? 0);
    const incDue = incrementalDue(runningCents, orderTotalCents);
    runningCents += orderTotalCents;
    activeOrderCount += 1;
    for (const item of order.items ?? []) totalQuantity += Number(item.quantity ?? 0);
    return { ...order, incrementalDueCents: incDue, cumulativeCentsAfter: runningCents };
  });
  return {
    budgetCents: MONTHLY_BUDGET_CENTS,
    freeAllowanceCents: FREE_ALLOWANCE_CENTS,
    activeOrderCount,
    totalQuantity,
    totalCents: runningCents,
    dueCents: amountDue(runningCents),
    orders: annotated,
  };
}
