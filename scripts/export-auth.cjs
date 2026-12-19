// Export the refreshToken cookie from the logged-in Chromium (CDP 9222) to .data/auth.json.
// The token value is never printed.
const { chromium } = require('/home/sijiu49/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core');
const fs = require('node:fs');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const AUTH_FILE = process.env.AUTH_FILE || path.join(PROJECT_ROOT, '.data', 'auth.json');
const CDP_URL = process.env.CDP_URL || 'http://127.0.0.1:9222';

(async () => {
  const browser = await chromium.connectOverCDP(CDP_URL);
  let refreshToken = null;
  for (const ctx of browser.contexts()) {
    const cookies = await ctx.cookies('https://app.zenseai.io');
    const c = cookies.find((x) => x.name === 'refreshToken');
    if (c && c.value) {
      refreshToken = c.value;
      break;
    }
  }
  await browser.close();
  if (!refreshToken) {
    console.error('No refreshToken cookie found for app.zenseai.io. Is the browser logged in?');
    process.exit(1);
  }
  const dir = path.dirname(AUTH_FILE);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${AUTH_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ refreshToken, updatedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, AUTH_FILE);
  console.log(`Saved refreshToken (length ${refreshToken.length}) to ${AUTH_FILE}`);
})().catch((err) => {
  console.error('export-auth failed:', err.message);
  process.exit(1);
});
