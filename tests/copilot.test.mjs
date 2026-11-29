// End to end: the real app, signed in (mock Supabase auth), asks Copilot. The request goes through the SDK
// to the real proxy handler (supabase/functions/claude/handler.js) with Anthropic mocked. Checks the reply shows up,
// the owner key is used upstream, the model is forced to Haiku, and a spent budget falls back to offline answers.
// Run: python3 -m http.server 8765 (repo root), then node tests/copilot.test.mjs
import { createRequire } from 'module'; const { chromium } = createRequire(import.meta.url)('playwright'); import fs from 'fs'; import path from 'path'; import { fileURLToPath } from 'url';
import { handle } from '../supabase/functions/claude/handler.js';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root,'index.html'),'utf8').replace("const SYNC_URL = '', SYNC_KEY = '';","const SYNC_URL = 'https://x.supabase.co', SYNC_KEY = 'pk';");
const FAKE = `export function createClient(){ const u = {id:'u1', email:'a@b.co'}; const sess = {user:u, access_token:'tok-u1'};
 return { auth:{ getSession: async()=>({data:{session:sess}}), signOut: async()=>{} },
  from: ()=>({ select: ()=>({ maybeSingle: async()=>({data:null, error:null}) }), upsert: async()=>({error:null}) }) }; }`;
let spent = 0, upstream = null;
const env = {ANTHROPIC_API_KEY:'sk-ant-OWNER', SUPABASE_URL:'https://x.supabase.co', SUPABASE_ANON_KEY:'pk', SUPABASE_SERVICE_ROLE_KEY:'svc', AI_MONTHLY_BUDGET_USD:'1'};
const fetchImpl = async (url, init={}) => { const h = new Headers(init.headers);
  if (url.endsWith('/auth/v1/user')) return h.get('Authorization')==='Bearer tok-u1' ? Response.json({id:'u1'}) : new Response('{}',{status:401});
  if (url.endsWith('/rpc/ai_bump')) return Response.json(1);
  if (url.endsWith('/rpc/ai_spend_get')) return Response.json(spent);
  if (url.endsWith('/rpc/ai_spend_add')){ spent += JSON.parse(init.body).micro; return Response.json(spent); }
  upstream = {headers:h, body:JSON.parse(init.body)};
  return new Response(JSON.stringify({id:'m', type:'message', role:'assistant', model:'claude-haiku-5-5', content:[{type:'text', text:'You can safely spend **$42** before payday.'}], stop_reason:'end_turn', usage:{input_tokens:3000, output_tokens:200}}), {headers:{'content-type':'application/json'}});
};
const b = await chromium.launch(); const ctx = await b.newContext({viewport:{width:393,height:852}, serviceWorkers:'block'});
await ctx.route('**/supabase-js@*/**', r=>r.fulfill({contentType:'application/javascript', body:FAKE}));
await ctx.route('http://localhost:8765/', r=>r.fulfill({contentType:'text/html', body:html}));
await ctx.route('https://x.supabase.co/functions/v1/claude/**', async r=>{ const q = r.request();
  if (q.method()==='OPTIONS') return r.fulfill({status:204, headers:{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*'}});
  const res = await handle(new Request(q.url(), {method:q.method(), headers:q.headers(), body:q.postData()}), env, fetchImpl);
  r.fulfill({status:res.status, headers:Object.fromEntries(res.headers), body:await res.text()}); });
const p = await ctx.newPage(); const errs = []; p.on('pageerror', e=>errs.push(e.message));
await p.goto('http://localhost:8765/'); await p.waitForTimeout(600);
await p.evaluate(()=>{ localStorage.setItem('margin.v2', JSON.stringify({v:2, onboarded:true, income:{paycheck:200000, freq:'biweekly', monthly:433333, anchor:null}, cats:{groceries:{budget:50000}}, custom:[], loans:[], txns:[], updatedAt:1})); });
await p.reload(); await p.waitForTimeout(1200);
const ask = async q => { await p.click('[data-act="copilot"]'); await p.waitForTimeout(400); await p.fill('#askq', q); await p.click('[data-act="asksend"]'); await p.waitForTimeout(2500);
  const r = await p.evaluate(()=>{ const m = [...document.querySelectorAll('.msg.ai')].pop(); return m ? {text:m.textContent, src:m.querySelector('.src')?.textContent} : null; });
  await p.evaluate(()=>document.querySelector('[data-act="closesheet"], .sheet .cancel')?.click()); await p.keyboard.press('Escape'); await p.waitForTimeout(400); return r; };
let fail = 0; const check = (n, ok) => { console.log(ok?'PASS':'FAIL', n); if (!ok) fail++; };
const r1 = await ask('How much can I spend?');
check('Claude reply shown in chat', r1 && r1.text.includes('$42') && r1.src==='Claude');
check('proxy used owner key and Haiku', upstream?.headers.get('x-api-key')==='sk-ant-OWNER' && upstream.body.model==='claude-haiku-5-5' && !upstream.body.fallbacks);
check('spend recorded ($0.0004)', spent===400);
spent = 1_000_000; upstream = null;
const r2 = await ask('How much can I spend this week?');
check('over budget: offline answer with the reason', r2 && r2.src==='Offline' && /Monthly Copilot budget/.test(r2.text) && upstream===null);
check('no page errors', !errs.length); if (errs.length) console.log(errs);
console.log(fail ? fail+' FAILED' : 'ALL PASS'); await b.close(); process.exit(fail?1:0);
