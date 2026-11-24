'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function port() { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p=s.address().port; await new Promise(r=>s.close(r)); return p; }
const delay = ms => new Promise(r => setTimeout(r, ms));
function cookieParts(response) { const values = response.headers.getSetCookie ? response.headers.getSetCookie() : [response.headers.get('set-cookie') || '']; return values.map(x => x.split(';')[0]).filter(Boolean); }

test('proxy streaming, client cancellation and per-provider concurrency guard', async () => {
  let active = 0, peak = 0, cancelled = false;
  const upstream = http.createServer((req, res) => {
    let raw=''; req.on('data', x => raw += x); req.on('end', () => {
      let body={}; try { body=JSON.parse(raw); } catch {}
      if (body.messages?.[0]?.content === 'large-response') { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({choices:[{message:{content:'x'.repeat(1100*1024)}}]})); return; }
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const timer=setInterval(() => { if (res.destroyed) { clearInterval(timer); return; } res.write('data: {"id":"s","choices":[{"delta":{"content":"token"},"index":0}]}\n\n'); }, 25);
        res.on('close', () => { clearInterval(timer); cancelled=true; });
        return;
      }
      active++; peak=Math.max(peak,active);
      setTimeout(() => { active--; if (res.destroyed) return; res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({ id:'c', choices:[{message:{role:'assistant',content:'ok'},finish_reason:'stop'}], usage:{prompt_tokens:1,completion_tokens:1} })); }, 300);
    });
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const gatewayPort=await port(); const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'velox-proxy-'));
  const base=`http://127.0.0.1:${gatewayPort}`; const password='proxy-test-password-2026';
  const child=spawn(process.execPath,['server.js'],{cwd:path.resolve(__dirname,'..'),stdio:['ignore','ignore','pipe'],env:{...process.env,HOST:'127.0.0.1',PORT:String(gatewayPort),DATA_DIR:dataDir,ADMIN_PASSWORD:password,GATEWAY_SECRET:'b'.repeat(64),ALLOW_PRIVATE_PROVIDER_URLS:'true',MAX_INFLIGHT_REQUESTS:'4',MAX_PROVIDER_INFLIGHT:'2',MAX_BODY_BYTES:'1024',MAX_UPSTREAM_RESPONSE_BYTES:String(1024*1024)}});
  let stderr=''; child.stderr.on('data',x=>stderr+=x.toString());
  const call=async (url,opts={})=>fetch(base+url,opts);
  try {
    let ready=false; for(let i=0;i<70;i++){if(child.exitCode!==null)throw new Error(stderr);try{const r=await call('/health');if(r.ok){ready=true;break;}}catch{}await delay(70);} assert.ok(ready,'gateway startup');
    const login=await call('/api/admin/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password})});
    const cookies=cookieParts(login); const cookie=cookies.join('; '); const csrf=cookies.find(x=>x.startsWith('cg_csrf=')).split('=')[1];
    const provider=await call('/api/admin/providers',{method:'POST',headers:{'content-type':'application/json',cookie,'x-csrf-token':csrf},body:JSON.stringify({name:'Local Mock',type:'openai',baseUrl:`http://127.0.0.1:${upstream.address().port}`,apiKey:'test-key',models:['mock-model']})});
    assert.equal(provider.status,201); const pid=(await provider.json()).provider.id;
    const clientResponse=await call('/api/admin/clients',{method:'POST',headers:{'content-type':'application/json',cookie,'x-csrf-token':csrf},body:JSON.stringify({name:'proxy test'})});
    const client=(await clientResponse.json()).client.apiKey;
    const auth={ 'content-type':'application/json', authorization:`Bearer ${client}` };
    const payload={model:`${pid}/mock-model`,messages:[{role:'user',content:'hello'}]};

    const concurrent=await Promise.all([1,2,3].map(()=>call('/v1/chat/completions',{method:'POST',headers:auth,body:JSON.stringify(payload)})));
    assert.equal(concurrent.filter(r=>r.status===503).length,1,'third concurrent request should be rejected at provider limit');
    assert.equal(concurrent.filter(r=>r.status===200).length,2,'two requests should complete');
    assert.ok(peak<=2,'provider concurrency must remain bounded');

    const stream=await call('/v1/chat/completions',{method:'POST',headers:auth,body:JSON.stringify({...payload,stream:true})});
    assert.equal(stream.status,200); assert.match(stream.headers.get('content-type'),/text\/event-stream/);
    const reader=stream.body.getReader(); const first=await reader.read(); assert.equal(first.done,false); assert.match(new TextDecoder().decode(first.value),/token/);
    await reader.cancel();
    for(let i=0;i<30 && !cancelled;i++) await delay(25);
    assert.equal(cancelled,true,'client cancellation should close upstream stream');

    const oversized=await call('/v1/chat/completions',{method:'POST',headers:auth,body:JSON.stringify({...payload,messages:[{role:'user',content:'x'.repeat(3000)}]})});
    assert.equal(oversized.status,413,'oversized inbound request should be rejected');

    const tooLargeUpstream=await call('/v1/chat/completions',{method:'POST',headers:auth,body:JSON.stringify({...payload,messages:[{role:'user',content:'large-response'}]})});
    assert.equal(tooLargeUpstream.status,502,'oversized upstream JSON should be rejected before buffering without bound');
  } finally {
    child.kill('SIGTERM'); await new Promise(resolve=>{ if(child.exitCode!==null)return resolve(); child.once('exit',resolve); setTimeout(resolve,3500).unref(); });
    await new Promise(r=>upstream.close(r)); fs.rmSync(dataDir,{recursive:true,force:true});
  }
});
