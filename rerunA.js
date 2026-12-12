const puppeteer = require('puppeteer-core');
const fs = require('fs');
const BASE = 'http://localhost:3100';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = '/tmp/shots2';

async function clickIn(page, scopeSel, src) {
  return page.evaluate(
    (scopeSel, src) => {
      const rx = new RegExp(src);
      const scope = scopeSel ? document.querySelector(scopeSel) : document;
      if (!scope) return false;
      const els = Array.from(scope.querySelectorAll('button, a'));
      const el = els.find((e) => rx.test((e.innerText || '').replace(/\s+/g, ' ')));
      if (!el) return false;
      el.click();
      return true;
    },
    scopeSel,
    src,
  );
}

async function openCheckout(page) {
  for (let i = 0; i < 10; i++) {
    await clickIn(page, null, 'الدفع|Checkout');
    await sleep(900);
    if (await page.evaluate(() => !!document.querySelector('.fixed.inset-0'))) return true;
  }
  return false;
}

async function login(page) {
  await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded' });
  await sleep(1200);
  const st = await page.evaluate(async () => {
    const r = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPass12345' }),
    });
    return r.status;
  });
  if (st !== 200) throw new Error('login ' + st);
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    defaultViewport: { width: 1440, height: 1100 },
  });
  const page = await browser.newPage();
  page.setDefaultNavigationTimeout(90000);
  page.on('pageerror', () => {});

  await login(page);

  // booking 2: 25.00 session, 5.00 credit + 20.00 cash
  await page.goto(BASE + '/bookings/2', { waitUntil: 'domcontentloaded' });
  await sleep(7000);
  if (!(await openCheckout(page))) throw new Error('no modal on booking 2');
  console.log('MODAL:', await page.evaluate(() => document.querySelector('.fixed.inset-0').innerText.replace(/\s+/g, ' ').slice(0, 300)));
  await clickIn(page, '.fixed.inset-0', 'الرصيد|Balance');
  await sleep(900);
  console.log('SPLIT:', await page.evaluate(() => document.querySelector('.fixed.inset-0').innerText.replace(/\s+/g, ' ').slice(0, 420)));
  await page.screenshot({ path: OUT + '/A1-split-credit-cash.png' });
  await clickIn(page, '.fixed.inset-0', 'تأكيد|Confirm');
  for (let i = 0; i < 20; i++) {
    if (await page.evaluate(() => location.pathname.startsWith('/invoice/'))) break;
    await sleep(700);
  }
  await sleep(1500);
  await page.screenshot({ path: OUT + '/A2-invoice-split.png', fullPage: true });
  console.log('INVOICE2:', await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(200, 620)));

  // top up 10 so booking 4 can be credit + pay later
  const topup = await page.evaluate(async () => {
    const r = await fetch('/api/customers/1/balance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'deposit', amount: 10, paymentMethod: 'cash', note: 'شحن تجريبي' }),
    });
    return r.status;
  });
  console.log('topup:', topup);

  await page.goto(BASE + '/bookings/4', { waitUntil: 'domcontentloaded' });
  await sleep(6000);
  if (!(await openCheckout(page))) throw new Error('no modal on booking 4');
  await clickIn(page, '.fixed.inset-0', 'الرصيد|Balance');
  await sleep(700);
  await clickIn(page, '.fixed.inset-0', 'على الحساب|Pay later');
  await sleep(800);
  console.log('SPLIT+LATER:', await page.evaluate(() => document.querySelector('.fixed.inset-0').innerText.replace(/\s+/g, ' ').slice(0, 480)));
  await page.screenshot({ path: OUT + '/A3-credit-plus-later.png' });
  await clickIn(page, '.fixed.inset-0', 'تأكيد|Confirm');
  for (let i = 0; i < 20; i++) {
    if (await page.evaluate(() => location.pathname.startsWith('/invoice/'))) break;
    await sleep(700);
  }
  await sleep(1500);
  await page.screenshot({ path: OUT + '/A4-invoice-paylater.png', fullPage: true });
  console.log('INVOICE4:', await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(200, 660)));

  await page.goto(BASE + '/customers/1', { waitUntil: 'domcontentloaded' });
  await sleep(7000);
  await page.screenshot({ path: OUT + '/A5-customer-page.png', fullPage: true });
  console.log('WALLET:', await page.evaluate(() => document.querySelector('.v2-wallet')?.innerText.replace(/\s+/g, ' ').trim()));

  await browser.close();
})().catch((e) => {
  console.error('FAILED', e.message);
  process.exit(1);
});
