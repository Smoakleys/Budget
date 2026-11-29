// Unit test for the free AI worker (worker/worker.js) with Google mocked. Run: node tests/worker.test.mjs
import { handle } from '../worker/worker.js';
const ORIGIN = 'https://smoakleys.github.io';
let quota = {}, calls = [];
const MODELS = ['gemini-3.8-flash','gemini-3.6-flash','gemini-3.8-flash-lite','gemini-3.8-flash-preview-09','gemma-4-27b-it','gemini-3.8-flash-image','text-embedding-9','gemini-4-argon'];
const fetchImpl = async (url, init={}) => {
  if (new Headers(init.headers).get('x-goog-api-key')!=='AIza-free') return new Response('{}', {status:403});
  if (url.includes('/models?')) return Response.json({models: MODELS.map(n=>({name:'models/'+n, supportedGenerationMethods: n.includes('embed')?['embedContent']:['generateContent']}))});
  const m = url.match(/models\/([^:]+):generateContent/)[1], body = JSON.parse(init.body); calls.push({m, body});
  if (quota[m]===0) return new Response('{"error":{"code":429}}', {status:429});
  return Response.json({candidates:[{finishReason:'STOP', content:{parts:[{text:'thinking...', thought:true}, {text:`From ${m}: you can spend **$42**.`}]}}]});
};
const env = {GEMINI_API_KEY:'AIza-free', PER_DEVICE_PER_HOUR:'3'};
const req = (o={}) => new Request('https://w.dev/ask', {method:o.method||'POST', headers:{'Content-Type':'application/json', Origin:o.origin??ORIGIN, 'CF-Connecting-IP':o.ip||'1.1.1.1'},
  body: o.method==='OPTIONS' ? undefined : JSON.stringify({question:'Can I afford it?', facts:{pay:{monthly:4333}}, engine:'Yes', device:o.device||'abcdef1234567890', ...(o.body||{})})});
let fail = 0; const check = (n, ok) => { console.log(ok?'PASS':'FAIL', n); if (!ok) fail++; };
check('preflight from app origin', (await handle(req({method:'OPTIONS'}), env, fetchImpl)).status===204);
check('other origin refused', (await handle(req({origin:'https://evil.example'}), env, fetchImpl)).status===403);
check('bad device id refused', (await handle(req({device:'x'}), env, fetchImpl)).status===400);
let r = await handle(req(), env, fetchImpl), j = await r.json();
check('answers with newest stable Flash, thought parts dropped', r.status===200 && j.model==='gemini-3.8-flash' && j.text==='From gemini-3.8-flash: you can spend **$42**.');
check('system prompt sent as systemInstruction', !!calls[0].body.systemInstruction && calls[0].body.contents[0].parts[0].text.startsWith('FACTS:'));
quota['gemini-3.8-flash'] = 0; calls = [];
r = await handle(req({device:'devicetwo123456'}), env, fetchImpl); j = await r.json();
check('free quota used up on one model -> next model', j.model==='gemini-3.6-flash' && calls.length===2);
quota['gemini-3.6-flash'] = 0; quota['gemini-3.8-flash-lite'] = 0; calls = [];
r = await handle(req({device:'devicethree12345'}), env, fetchImpl); j = await r.json();
check('then Flash-Lite, then Gemma (system folded into the prompt)', j.model==='gemma-4-27b-it' && !calls.at(-1).body.systemInstruction && calls.at(-1).body.contents[0].parts[0].text.startsWith('You are Copilot'));
check('skips preview, image, embedding and paid-only names', !calls.some(c=>/preview|image|embed|argon/.test(c.m)));
quota['gemma-4-27b-it'] = 0;
r = await handle(req({device:'devicefour123456'}), env, fetchImpl); j = await r.json();
check('everything out of quota -> 429 with fallback', r.status===429 && j.fallback===true);
quota = {};
for (let i=0;i<3;i++) await handle(req({device:'limitme12345678', ip:'2.2.2.2'}), env, fetchImpl);
r = await handle(req({device:'limitme12345678', ip:'2.2.2.2'}), env, fetchImpl);
check('per-device hourly limit', r.status===429 && (await r.json()).fallback===true);
check('pinned GEMINI_MODEL is used', (await (await handle(req({device:'pinned123456789', ip:'3.3.3.3'}), {...env, GEMINI_MODEL:'gemini-3.8-flash-lite'}, fetchImpl)).json()).model==='gemini-3.8-flash-lite');
check('oversized body refused', (await handle(req({body:{facts:{x:'a'.repeat(30000)}}, ip:'4.4.4.4', device:'bigbody12345678'}), env, fetchImpl)).status===413);
console.log(fail ? fail+' FAILED' : 'ALL PASS'); process.exit(fail?1:0);
