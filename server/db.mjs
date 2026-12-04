import { MongoClient } from 'mongodb';

export async function connectDb({ mongoUrl, mongoDb }) {
  const client = new MongoClient(mongoUrl, { serverSelectionTimeoutMS: 10_000, appName: 'shueho-zhiborl' });
  await client.connect();
  const db = client.db(mongoDb);
  const collections = {
    months: db.collection('schedule_months'),
    state: db.collection('sync_state'),
    runs: db.collection('sync_runs'),
    purchaseMembers: db.collection('purchase_members'),
    purchaseOrders: db.collection('purchase_orders'),
    purchaseCounters: db.collection('purchase_counters'),
    purchaseProducts: db.collection('purchase_products'),
    purchaseSessions: db.collection('purchase_sessions'),
    purchaseOauthStates: db.collection('purchase_oauth_states'),
    purchaseSettings: db.collection('purchase_settings'),
  };
  await Promise.all([
    collections.runs.createIndex({ startedAt: -1 }),
    collections.purchaseMembers.createIndex({ phoneHash: 1 }, { unique: true }),
    collections.purchaseOrders.createIndex({ orderNo: 1 }, { unique: true }),
    // 每位小班长每月只能有一张未作废的申请；作废后释放名额。
    collections.purchaseOrders.createIndex(
      { memberId: 1, orderMonth: 1 },
      { unique: true, partialFilterExpression: { slotTaken: true }, name: 'one_order_per_member_month' },
    ),
    collections.purchaseOrders.createIndex({ orderMonth: -1, createdAt: -1 }),
    collections.purchaseProducts.createIndex({ codeLower: 1 }),
    collections.purchaseProducts.createIndex({ nameLower: 1 }),
    collections.purchaseSessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    collections.purchaseSessions.createIndex({ memberId: 1 }),
    collections.purchaseOauthStates.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
  ]);
  return { client, db, ...collections };
}
