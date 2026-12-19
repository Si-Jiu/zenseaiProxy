// Verify which credentials the proxy needs (refreshToken cookie -> JWT -> Bearer).
// Secret values stay in memory; only statuses and set-cookie presence are printed.
const { chromium } = require('/home/sijiu49/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core');

(async () => {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
  const ctx = browser.contexts()[0];
  const cookies = await ctx.cookies('https://app.zenseai.io');
  const byName = Object.fromEntries(cookies.map(c => [c.name, c.value]));
  const refresh = byName.refreshToken;
  const tokCookie = byName.token;
  console.log('have refreshToken:', !!refresh, 'len:', refresh?.length, '| have token cookie:', !!tokCookie, 'len:', tokCookie?.length);
  await browser.close();

  const base = 'https://app.zenseai.io/api';
  const ua = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

  // 1) refresh with refreshToken cookie only
  let r = await fetch(base + '/auth/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `refreshToken=${refresh}`, Origin: 'https://app.zenseai.io', Referer: 'https://app.zenseai.io/', 'User-Agent': ua },
    body: '{}',
  });
  const setCookie = r.headers.getSetCookie?.() || [];
  console.log('1) refresh status:', r.status, 'set-cookie count:', setCookie.length, 'set-cookie names:', setCookie.map(s => s.split('=')[0]));
  const refreshBody = await r.json();
  const jwt = refreshBody.token;
  console.log('   refresh body keys:', Object.keys(refreshBody), 'token len:', jwt?.length);

  // 2) /users/me with Bearer only (no cookies)
  r = await fetch(base + '/users/me', { headers: { Authorization: 'Bearer ' + jwt, 'User-Agent': ua, Origin: 'https://app.zenseai.io' } });
  console.log('2) /users/me Bearer-only status:', r.status);
  const me = await r.json();
  console.log('   userId:', me.userId, 'credit-check keys:', Object.keys(me).slice(0, 5));

  // 3) /users/me with token cookie only (no Bearer)
  r = await fetch(base + '/users/me', { headers: { Cookie: `token=${jwt}`, 'User-Agent': ua } });
  console.log('3) /users/me token-cookie-only status:', r.status);

  // 4) /models with Bearer only
  r = await fetch(base + '/models', { headers: { Authorization: 'Bearer ' + jwt, 'User-Agent': ua } });
  console.log('4) /models Bearer-only status:', r.status);

  // 5) conversation history endpoint with Bearer
  r = await fetch(base + '/conversations?type=DIRECT', { headers: { Authorization: 'Bearer ' + jwt, 'User-Agent': ua } });
  const conv = await r.json();
  const first = (conv.data || conv.conversations || [])[0];
  console.log('5) /conversations status:', r.status, 'resp keys:', Object.keys(conv), 'count:', (conv.data || conv.conversations || [])?.length, 'first id:', first?.id);
  if (first?.id) {
    r = await fetch(base + `/conversations/${first.id}/messages`, { headers: { Authorization: 'Bearer ' + jwt, 'User-Agent': ua } });
    const msgs = await r.json();
    const arr = Array.isArray(msgs) ? msgs : msgs.data || [];
    console.log('6) /conversations/{id}/messages status:', r.status, 'len:', arr.length);
    if (arr[0]) console.log('   message keys:', Object.keys(arr[0]), 'sample types:', [...new Set(arr.map(m => m.message_type || m.type || m.role))]);
  }
})().catch(e => { console.error(e); process.exit(1); });
