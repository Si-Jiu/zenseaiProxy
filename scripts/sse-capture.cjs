// Hook window.fetch in the page to tee SSE response bytes, then send a short message and save the raw stream.
const { chromium } = require('/home/sijiu49/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core');
const fs = require('fs');

const REDACT = (s) => (s || '')
  .replace(/(authorization\s*[:=]\s*["']?)(\S+)/gi, '$1<REDACTED>')
  .replace(/("?(?:token|refreshToken|access_token|id_token)"?\s*[:=]\s*"?)[^"&,}\s]+/gi, '$1<REDACTED>');

(async () => {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
  const ctx = browser.contexts()[0];
  const page = ctx.pages().find(p => p.url().includes('zenseai')) || ctx.pages()[0];
  console.log('Page:', page.url());

  await page.evaluate(() => {
    if (window.__fetchHooked) return;
    window.__fetchHooked = true;
    window.__sse = { events: [], done: false, status: null, url: null, postData: null };
    const origFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const isChat = /\/api\/conversations\/[^/]+(\/resume)?$/.test(url) && (!init || !init.method || init.method.toUpperCase() === 'POST' || url.endsWith('/resume'));
      if (!isChat) return origFetch(input, init);
      window.__sse = { events: [], done: false, status: null, url, postData: init && init.body ? String(init.body).slice(0, 4000) : null, reqHeaders: init && init.headers ? Object.keys(init.headers) : [] };
      const res = await origFetch(input, init);
      window.__sse.status = res.status;
      window.__sse.respHeaders = Object.fromEntries(res.headers.entries());
      const clone = res.clone();
      (async () => {
        try {
          const reader = clone.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\n\n')) !== -1) {
              const block = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              window.__sse.events.push(block.slice(0, 8000));
            }
          }
          if (buf.trim()) window.__sse.events.push(buf.slice(0, 8000));
        } catch (e) { window.__sse.err = String(e); }
        window.__sse.done = true;
      })();
      return res;
    };
  });

  const ta = page.locator('textarea').first();
  await ta.waitFor({ state: 'visible', timeout: 15000 });
  await ta.click();
  await ta.fill('Reply with the single word: ok');
  await page.waitForTimeout(200);
  await ta.press('Enter');

  const deadline = Date.now() + 90000;
  let sse;
  while (Date.now() < deadline) {
    await page.waitForTimeout(1000);
    sse = await page.evaluate(() => window.__sse);
    if (sse && sse.done) break;
  }
  console.log('collected events:', sse?.events?.length, 'done:', sse?.done, 'status:', sse?.status);
  console.log('url:', sse?.url);
  console.log('postData:', REDACT(sse?.postData));
  console.log('reqHeaders keys:', sse?.reqHeaders);
  console.log('respHeaders:', sse?.respHeaders);
  const raw = (sse?.events || []).join('\n\n');
  fs.writeFileSync('/home/sijiu49/Projects/zenseaiProxy/.capture/sse-sample.txt', REDACT(raw));
  console.log('--- first 12 events ---');
  for (const ev of (sse?.events || []).slice(0, 12)) {
    console.log(REDACT(ev).slice(0, 600));
    console.log('---');
  }
  console.log('saved -> .capture/sse-sample.txt (' + raw.length + ' chars)');
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
