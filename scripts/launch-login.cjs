// Launch a headed Chromium with a persistent profile for manual login + CDP access.
const { chromium } = require('/home/sijiu49/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core');

const PROFILE_DIR = '/home/sijiu49/Projects/zenseaiProxy/.pw-profile';
const CDP_PORT = 9222;

(async () => {
  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    executablePath: '/usr/sbin/chromium',
    viewport: { width: 1440, height: 900 },
    args: [
      `--remote-debugging-port=${CDP_PORT}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate',
    ],
  });
  const page = ctx.pages()[0] || await ctx.newPage();
  try {
    await page.goto('https://zenseai.io', { waitUntil: 'domcontentloaded', timeout: 60000 });
  } catch (e) {
    console.error('Initial navigation error (continuing):', e.message);
  }
  console.log('BROWSER_READY cdp=http://127.0.0.1:' + CDP_PORT);
  // Keep alive until the browser is closed by the user.
  ctx.on('close', () => process.exit(0));
})();
