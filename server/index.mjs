import { createServer } from 'node:http';
import { loadConfig } from './config.mjs';
import { connectDb } from './db.mjs';
import { createGateway } from './gateway.mjs';
import { createOidc } from './oidc.mjs';
import { createSyncer } from './sync.mjs';
import { createDataAiCatalog } from './data-ai.mjs';
import { createPricingCatalog } from './pricing.mjs';
import { createPurchaseService } from './purchase.mjs';
import { createRequestHandler } from './http-app.mjs';

const config = loadConfig();
const store = await connectDb(config);
const gateway = createGateway({ baseUrl: config.gatewayBaseUrl });
const oidc = createOidc({ baseUrl: config.gatewayBaseUrl, clientService: config.gatewayClientService, clientSecret: config.gatewayClientSecret });
const syncer = createSyncer({ store, gateway, oidc, config });
// 配了 WPS_PRICE_FILE_ID 就直接读定价表（不限销售状态）；否则沿用 Data AI 在售目录。
const dataAi = config.priceFileId
  ? createPricingCatalog({ store, gateway, syncer, fileId: config.priceFileId })
  : createDataAiCatalog({ baseUrl: config.dataAiBaseUrl, apiToken: config.dataAiApiToken, store });
const purchase = createPurchaseService({ store, config, dataAi, gateway, oidc });
const server = createServer(createRequestHandler({ config, store, oidc, syncer, dataAi, purchase }));

server.listen(config.port, () => console.log(`[server] listening on ${config.port}`));

const tick = () => {
  syncer.run('schedule')
    .catch(error => console.error('[sync] crashed', error?.message ?? error))
    .then(() => dataAi.sync('schedule'))
    .catch(error => console.error('[catalog] crashed', error?.message ?? error));
};
setTimeout(tick, 5_000);
const timer = setInterval(tick, config.syncIntervalMinutes * 60_000);

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    clearInterval(timer);
    server.close(() => store.client.close().finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
