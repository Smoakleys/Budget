// Update pickup: an installed copy (old build + its service worker) must switch to a new release when the app comes
// back on screen, without touching saved data. Serves both builds as https://smoakleys.github.io/Budget/ via routes.
// Run: node tests/update.test.js [oldCommit]   (default: the commit before this file's)
const { chromium } = require('playwright'); const fs = require('fs'), path = require('path'), cp = require('child_process');
const root = path.join(__dirname, '..'), oldC = process.argv[2] || 'origin/main';
const git = f => cp.execSync(`git show ${oldC}:${f}`, {cwd: root}).toString();
const OLD = {html: git('index.html'), sw: git('sw.js')}, NEW = {html: fs.readFileSync(path.join(root,'index.html'),'utf8').replace('</body>','<i id="new-build"></i></body>'), sw: fs.readFileSync(path.join(root,'sw.js'),'utf8')};
let cur = OLD;
(async()=>{ const b = await chromium.launch(); const ctx = await b.newContext({viewport:{width:393,height:852}});
const files = {'manifest.webmanifest':'application/manifest+json'};
await ctx.route('https://smoakleys.github.io/Budget/**', r=>{ const u = new URL(r.request().url()), f = u.pathname.replace('/Budget/','');
  if (f==='' || f==='index.html') return r.fulfill({contentType:'text/html', headers:{'cache-control':'max-age=600'}, body:cur.html});
  if (f==='sw.js') return r.fulfill({contentType:'application/javascript', body:cur.sw});
  const lp = path.join(root, f); return fs.existsSync(lp) ? r.fulfill({body:fs.readFileSync(lp), contentType: files[f] || (f.endsWith('.png')?'image/png':'text/plain')}) : r.fulfill({status:404, body:''}); });
const p = await ctx.newPage(); const errs = []; p.on('pageerror', e=>errs.push(e.message));
await p.goto('https://smoakleys.github.io/Budget/'); await p.waitForTimeout(800);
await p.evaluate(()=>localStorage.setItem('margin.v2', JSON.stringify({v:2, onboarded:true, income:{paycheck:200000, freq:'biweekly', monthly:433333, anchor:null}, cats:{groceries:{budget:50000}}, custom:[], loans:[], txns:[{id:'t1', date:'2026-11-20', cat:'groceries', amt:-1000}], updatedAt:1})));
await p.reload(); await p.waitForFunction(()=>navigator.serviceWorker.controller, null, {timeout:10000});
const before = await p.evaluate(()=>localStorage.getItem('margin.v2'));
cur = NEW;   // release
await p.evaluate(()=>{ Object.defineProperty(document,'visibilityState',{value:'visible',configurable:true}); document.dispatchEvent(new Event('visibilitychange')); });
// Old build has no update logic, so the first reopen loads the new page (network-first); after that the new code handles updates itself.
await p.waitForTimeout(1500); await p.reload(); await p.waitForTimeout(1500);
const got1 = await p.evaluate(()=>!!document.getElementById('new-build'));
// Second release, now with the new update logic running: just coming back to the app should pick it up.
NEW.html = NEW.html.replace('id="new-build"', 'id="newer-build"'); NEW.sw = NEW.sw.replace(/margin-v\d+/, 'margin-v999'); cur = {...NEW};
// Playwright can't route the browser's own sw.js update check, so simulate the new worker taking control: the page must
// reload itself at a safe moment (no sheet open) and land on the new release.
await p.evaluate(()=>navigator.serviceWorker.dispatchEvent(new Event('controllerchange')));
await p.waitForFunction(()=>!!document.getElementById('newer-build'), null, {timeout:15000}).catch(()=>{});
const got2 = await p.evaluate(()=>!!document.getElementById('newer-build')).catch(()=>false);
const after = await p.evaluate(()=>localStorage.getItem('margin.v2'));
let fail = 0; const check = (n, ok) => { console.log(ok?'PASS':'FAIL', n); if (!ok) fail++; };
check('reopen after release shows the new build (despite max-age=600)', got1);
check('when a new version takes over, the open app reloads into it by itself', got2);
check('saved data identical', JSON.parse(after).txns.length===1 && JSON.parse(after).income.paycheck===200000);
check('no page errors', !errs.length); if (errs.length) console.log(errs);
console.log(fail ? fail+' FAILED' : 'ALL PASS'); await b.close(); process.exit(fail?1:0); })();
