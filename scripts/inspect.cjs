// Connect to the running Chromium over CDP and dump session/state METADATA ONLY (no secret values).
const { chromium } = require('/home/sijiu49/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core');

(async () => {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
  for (const ctx of browser.contexts()) {
    const cookies = await ctx.cookies();
    console.log('=== COOKIES (names only) ===');
    for (const c of cookies) {
      console.log(`${c.domain} | ${c.name} | len=${c.value.length} | path=${c.path} | httpOnly=${c.httpOnly} | secure=${c.secure} | sameSite=${c.sameSite}`);
    }
    for (const page of ctx.pages()) {
      console.log('\n=== PAGE:', page.url());
      const info = await page.evaluate(() => {
        const out = { localStorage: [], sessionStorage: [] };
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          const v = localStorage.getItem(k) || '';
          out.localStorage.push({ key: k, len: v.length, looksJson: /^[\[{]/.test(v) });
        }
        for (let i = 0; i < sessionStorage.length; i++) {
          const k = sessionStorage.key(i);
          const v = sessionStorage.getItem(k) || '';
          out.sessionStorage.push({ key: k, len: v.length });
        }
        return out;
      });
      console.log('localStorage:', JSON.stringify(info.localStorage));
      console.log('sessionStorage:', JSON.stringify(info.sessionStorage));
    }
  }
  await browser.close();
})().catch(e => { console.error(e.message); process.exit(1); });
