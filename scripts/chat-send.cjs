// Send one short test message via the UI while capturing the request + SSE response.
const { chromium } = require('/home/sijiu49/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core');
const fs = require('fs');
const path = require('path');

const OUT = '/home/sijiu49/Projects/zenseaiProxy/.capture';
const REDACT = (s) => {
  if (!s) return s;
  return s
    .replace(/(authorization\s*[:=]\s*["']?)(\S+)/gi, '$1<REDACTED>')
    .replace(/("?(?:token|refreshToken|access_token|id_token|password)"?\s*[:=]\s*"?)[^"&,}\s]+/gi, '$1<REDACTED>');
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
  const ctx = browser.contexts()[0];
  const page = ctx.pages().find(p => p.url().includes('zenseai')) || ctx.pages()[0];
  console.log('Page before:', page.url());

  const records = [];
  const pending = [];
  page.on('request', (req) => {
    const type = req.resourceType();
    if (type !== 'xhr' && type !== 'fetch') return;
    const rec = {
      method: req.method(),
      url: req.url(),
      headers: req.headers(),
      postData: req.postData() || null,
      status: null,
    };
    records.push(rec);
    const p = page.waitForResponse(r => r.request() === req, { timeout: 180000 })
      .then(async (res) => {
        rec.status = res.status();
        rec.responseHeaders = res.headers();
        try {
          rec.responseBody = (await res.text()).slice(0, 60000);
        } catch (e) { rec.bodyError = e.message; }
      })
      .catch(() => { rec.status = 'pending/no-response'; });
    pending.push(p);
  });

  const ta = page.locator('textarea').first();
  await ta.waitFor({ state: 'visible', timeout: 15000 });
  await ta.click();
  await ta.fill('Say hi in exactly one word.');
  await page.waitForTimeout(300);
  await ta.press('Enter');
  console.log('Sent test message; waiting for stream...');

  // Wait until streaming finishes (send button state / stop button disappears) or timeout.
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(1000);
    const busy = await page.evaluate(() => {
      const stop = [...document.querySelectorAll('button')].find(b => /stop/i.test(b.getAttribute('aria-label') || b.getAttribute('title') || b.innerText || ''));
      return !!stop;
    });
    if (!busy) {
      // give a moment for final events
      await page.waitForTimeout(2500);
      break;
    }
  }
  await Promise.allSettled(pending);

  fs.writeFileSync(path.join(OUT, 'chat-send.har.json'), REDACT(JSON.stringify(records, null, 2)));
  console.log(`Captured ${records.length} requests -> .capture/chat-send.har.json`);
  for (const r of records) {
    const auth = Object.keys(r.headers || {}).some(k => k.toLowerCase() === 'authorization') ? ' [auth]' : '';
    console.log(`\n${r.status ?? '---'} ${r.method} ${r.url}${auth}`);
    if (r.postData) console.log('  req body:', REDACT(r.postData).slice(0, 1500));
    if (r.url.includes('/api/conversations') && r.method === 'POST') {
      const ct = (r.responseHeaders || {})['content-type'];
      console.log('  resp content-type:', ct);
      console.log('  resp body (first 2000):', REDACT(r.responseBody || '').slice(0, 2000));
    }
  }
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
