// End to end: the real app with AI_URL set asks Copilot; requests go to the real worker handler with Gemini mocked.
// Checks: grounded answers show as Gemini; only totals are sent; an answer with a made-up number is replaced by the
// engine's answer; quota exhaustion falls back offline; stored budget data is untouched.
// Run: python3 -m http.server 8765 (repo root), then node tests/gemini-e2e.test.mjs
import { createRequire } from 'module'; const { chromium } = createRequire(import.meta.url)('playwright');
import fs from 'fs'; import path from 'path'; import { fileURLToPath } from 'url';
import { handle } from '../worker/worker.js';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root,'index.html'),'utf8').replace(/const AI_URL = '[^']*';/,"const AI_URL = 'https://ai.test';");
let reply = '', status = 200, sent = null;
const fetchImpl = async (url, init={}) => {
  if (url.includes('/models?')) return Response.json({models:[{name:'models/gemini-3.8-flash', supportedGenerationMethods:['generateContent']}]});
  sent = JSON.parse(init.body);
  if (status!==200) return new Response('{}', {status});
  return Response.json({candidates:[{finishReason:'STOP', content:{parts:[{text:reply}]}}]});
};
const env = {GEMINI_API_KEY:'k', ALLOWED_ORIGINS:'http://localhost:8765'};
const b = await chromium.launch(); const ctx = await b.newContext({viewport:{width:393,height:852}, serviceWorkers:'block'});
await ctx.route('http://localhost:8765/', r=>r.fulfill({contentType:'text/html', body:html}));
await ctx.route('https://ai.test/**', async r=>{ const q = r.request(); const h = {...q.headers(), origin:'http://localhost:8765'};
  const res = await handle(new Request(q.url(), {method:q.method(), headers:h, body:q.method()==='POST'?q.postData():undefined}), env, fetchImpl);
  r.fulfill({status:res.status, headers:Object.fromEntries(res.headers), body: res.status===204?'':await res.text()}); });
const p = await ctx.newPage(); const errs = []; p.on('pageerror', e=>errs.push(e.message));
const state = {v:2, onboarded:true, income:{paycheck:200000, freq:'biweekly', monthly:433333, anchor:null}, cats:{groceries:{budget:50000}}, custom:[],
  loans:[{id:'l1', name:'Chase Sapphire', type:'credit', balance:450000, apr:24.9, payment:15000}], cash:{amt:180000, ts:Date.now()-1000}, saved:null,
  txns:[{id:'t1', date:new Date().toISOString().slice(0,10), cat:'groceries', amt:-4210, note:'Whole Foods Market'}], updatedAt:1};
await p.goto('http://localhost:8765/'); await p.evaluate(s=>localStorage.setItem('margin.v2', JSON.stringify(s)), state); await p.reload(); await p.waitForTimeout(1000);
const before = await p.evaluate(()=>localStorage.getItem('margin.v2'));
const ask = async q => { await p.click('[data-act="copilot"]'); await p.waitForTimeout(400); await p.fill('#askq', q); await p.click('[data-act="asksend"]'); await p.waitForTimeout(1500);
  const r = await p.evaluate(()=>{ const m = [...document.querySelectorAll('.msg.ai')].pop(); return m ? {text:m.textContent, src:m.querySelector('.src')?.textContent} : null; });
  await p.keyboard.press('Escape'); await p.waitForTimeout(300); return r; };
let fail = 0; const check = (n, ok) => { console.log(ok?'PASS':'FAIL', n); if (!ok) fail++; };
// 1. Grounded reply: uses only numbers from the facts.
reply = 'Your card at **24.9%** is the one to hit first. Your checking balance is $1,800.';
let r = await ask('What should I pay off first?');
check('grounded Gemini reply shown', r?.src==='Gemini' && r.text.includes('24.9%'));
const prompt = sent?.contents?.[0]?.parts?.[0]?.text || '';
check('only totals sent: no transactions, merchants or loan names', prompt.includes('"monthly":4333.33') && !/Whole Foods|Chase Sapphire|recent_transactions/.test(prompt));
// 2. Made-up number -> engine answer instead.
reply = 'You will save **$7,777** by Tuesday.';
r = await ask('How much will I save?');
check('invented number replaced by the offline answer', r?.src==='Offline' && !r.text.includes('7,777'));
// 3. Quota gone -> offline with a reason.
status = 429; r = await ask('Can I afford a $40 dinner?');
check('free quota used up -> offline answer with reason', r?.src==='Offline' && /free AI/i.test(r.text));
check('budget data untouched by asking', await p.evaluate(()=>localStorage.getItem('margin.v2'))===before);
check('no page errors', !errs.length); if (errs.length) console.log(errs);
console.log(fail ? fail+' FAILED' : 'ALL PASS'); await b.close(); process.exit(fail?1:0);
