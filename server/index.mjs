import { createServer } from 'node:http';
import { loadConfig } from './config.mjs';
import { connectDb } from './db.mjs';
import { createGateway } from './gateway.mjs';
import { createOidc } from './oidc.mjs';
import { createSyncer } from './sync.mjs';
import { createDataAiCatalog } from './data-ai.mjs';
import { createPurchaseService } from './purchase.mjs';
import { createRequestHandler } from './http-app.mjs';

const config = loadConfig();
const store = await connectDb(config);
const gateway = createGateway({ baseUrl: config.gatewayBaseUrl });
const oidc = createOidc({ baseUrl: config.gatewayBaseUrl, clientService: config.gatewayClientService, clientSecret: config.gatewayClientSecret });
const syncer = createSyncer({ store, gateway, oidc, config });
const dataAi = createDataAiCatalog({ baseUrl: config.dataAiBaseUrl, apiToken: config.dataAiApiToken, store });
const purchase = createPurchaseService({ store, config, dataAi, gateway, oidc });
const server = createServer(createRequestHandler({ config, store, oidc, syncer, dataAi, purchase }));

server.listen(config.port, () => console.log(`[server] listening on ${config.port}`));

const tick = () => {
  syncer.run('schedule').catch(error => console.error('[sync] crashed', error?.message ?? error));
  dataAi.sync('schedule').catch(error => console.error('[data-ai] crashed', error?.message ?? error));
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
