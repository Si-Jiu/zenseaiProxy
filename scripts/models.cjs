// Query models list via in-browser session; token is used in-request and never printed.
const { chromium } = require('/home/sijiu49/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core');
const fs = require('fs');

(async () => {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
  const page = browser.contexts()[0].pages().find(p => p.url().includes('zenseai')) || browser.contexts()[0].pages()[0];
  const result = await page.evaluate(async () => {
    const refresh = await fetch('/api/auth/refresh', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: '{}',
    });
    const rj = await refresh.json();
    const token = rj.token;
    const claims = token ? JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) : null;
    const get = async (u) => {
      const r = await fetch(u, { headers: { Authorization: 'Bearer ' + token }, credentials: 'include' });
      return { status: r.status, body: await r.json() };
    };
    const models = await get('/api/models');
    const providers = await get('/api/models/providers');
    return {
      tokenClaimsKeys: claims ? Object.keys(claims) : null,
      tokenExp: claims?.exp, tokenIat: claims?.iat, now: Math.floor(Date.now() / 1000),
      modelsStatus: models.status, models: models.body,
      providersStatus: providers.status, providers: providers.body,
    };
  });
  fs.writeFileSync('/home/sijiu49/Projects/zenseaiProxy/.capture/models.json', JSON.stringify(result, null, 2));
  console.log('token claims keys:', result.tokenClaimsKeys, 'exp-now(s):', result.tokenExp - result.now, 'iat:', result.tokenIat);
  console.log('models status:', result.modelsStatus);
  const body = result.models;
  const arr = Array.isArray(body) ? body : body?.data || body?.models || [];
  console.log('model count:', Array.isArray(arr) ? arr.length : typeof arr);
  if (Array.isArray(arr)) {
    for (const m of arr) {
      console.log(`- key=${m.key} | name=${m.displayName || m.name} | model=${m.modelName} | credit=${m.credit} | active=${m.isActive} | top=${m.topModel}`);
    }
  } else {
    console.log(JSON.stringify(body).slice(0, 1000));
  }
  console.log('providers:', JSON.stringify(result.providers).slice(0, 1500));
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
