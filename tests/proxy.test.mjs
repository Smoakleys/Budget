// Unit test for the Claude proxy (supabase/functions/claude/handler.js) with every outside call mocked.
// Run: node tests/proxy.test.mjs
import { handle } from '../supabase/functions/claude/handler.js';
const env = {ANTHROPIC_API_KEY:'sk-ant-OWNER', SUPABASE_URL:'https://p.supabase.co', SUPABASE_ANON_KEY:'anon', SUPABASE_SERVICE_ROLE_KEY:'service', AI_DAILY_LIMIT:'3', AI_MONTHLY_BUDGET_USD:'1'};
let used = 0, upstream = null, spent = 0;
const fetchImpl = async (url, init={}) => {
  const h = new Headers(init.headers);
  if (url.endsWith('/auth/v1/user')) return h.get('Authorization')==='Bearer good' ? Response.json({id:'u1'}) : new Response('{}', {status:401});
  if (url.endsWith('/rpc/ai_bump')) return h.get('apikey')==='service' ? Response.json(++used) : new Response('{}', {status:401});
  if (url.endsWith('/rpc/ai_spend_get')) return Response.json(spent);
  if (url.endsWith('/rpc/ai_spend_add')){ spent += JSON.parse(init.body).micro; return Response.json(spent); }
  if (url.startsWith('https://api.anthropic.com/v1/messages')){ upstream = {url, headers:h, body:JSON.parse(init.body)}; return new Response(JSON.stringify({id:'msg_1', type:'message', role:'assistant', content:[{type:'text', text:'hi'}], stop_reason:'end_turn', usage:{input_tokens:2000, output_tokens:500, cache_read_input_tokens:1000}}), {headers:{'content-type':'application/json','request-id':'req_1'}}); }
  throw new Error('unexpected fetch '+url);
};
const req = (o={}) => new Request('https://p.supabase.co/functions/v1/claude/v1/messages?beta=true', {method:o.method||'POST',
  headers:{'Content-Type':'application/json', 'anthropic-version':'2023-06-01', 'anthropic-beta':'server-side-fallback-2026-07-01', ...(o.auth!==null?{Authorization:'Bearer '+(o.auth||'good')}:{}), ...(o.headers||{})},
  body: o.method==='OPTIONS' ? undefined : JSON.stringify({model:'claude-opus-5-5', max_tokens:999999, messages:[{role:'user', content:'hi'}], ...(o.body||{})})});
let fail = 0; const check = (name, ok) => { console.log(ok?'PASS':'FAIL', name); if (!ok) fail++; };
let r = await handle(new Request('https://p.supabase.co/functions/v1/claude/v1/messages', {method:'OPTIONS', headers:{'Access-Control-Request-Headers':'authorization,x-stainless-os,anthropic-beta'}}), env, fetchImpl);
check('preflight echoes requested headers', r.status===204 && r.headers.get('Access-Control-Allow-Headers')==='authorization,x-stainless-os,anthropic-beta');
check('no session -> 401', (await handle(req({auth:null}), env, fetchImpl)).status===401);
check('bad session -> 401', (await handle(req({auth:'bad'}), env, fetchImpl)).status===401);
check('streaming refused', (await handle(req({body:{stream:true}}), env, fetchImpl)).status===400);
used = 0; r = await handle(req(), env, fetchImpl); const j = await r.json();
check('forwards and returns the message', r.status===200 && j.content[0].text==='hi' && r.headers.get('Access-Control-Allow-Origin')==='*');
check('uses owner key upstream, never the user token', upstream.headers.get('x-api-key')==='sk-ant-OWNER' && !upstream.headers.get('authorization'));
check('model forced to Haiku 5.5, fallbacks stripped', upstream.body.model==='claude-haiku-5-5' && upstream.body.fallbacks===undefined && !upstream.headers.get('anthropic-beta') && upstream.url.endsWith('?beta=true'));
check('records actual spend (3000 in, 500 out at Haiku rates = $0.00055)', spent===550);
r = await handle(req({body:{model:'claude-opus-5-5'}}), {...env, AI_MODEL:'claude-opus-5-5', AI_DAILY_LIMIT:'99'}, fetchImpl);
check('AI_MODEL=opus keeps fallbacks + beta', upstream.body.model==='claude-opus-5-5' && upstream.headers.get('anthropic-beta')==='server-side-fallback-2026-07-01');
used = 1;
check('caps max_tokens', upstream.body.max_tokens===8000);
await handle(req(), env, fetchImpl); await handle(req(), env, fetchImpl); r = await handle(req(), env, fetchImpl);
spent = 0; check('daily limit -> 429 after 3 calls', r.status===429 && (await r.json()).error.message.startsWith('Daily'));
used = 0; spent = 999_000; r = await handle(req(), env, fetchImpl);
check('monthly budget: refuses when worst case would pass the cap', r.status===429 && (await r.json()).error.message.startsWith('Monthly') && spent===999_000);
used = 0; spent = 0; r = await handle(req(), {...env, AI_MONTHLY_BUDGET_USD:'0'}, fetchImpl);
check('budget 0 turns Claude off', r.status===429);
check('wrong path -> 404', (await handle(new Request('https://p.supabase.co/functions/v1/claude/v1/models', {method:'POST'}), env, fetchImpl)).status===404);
console.log(fail ? fail+' FAILED' : 'ALL PASS'); process.exit(fail?1:0);
