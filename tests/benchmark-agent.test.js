'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const delay = ms => new Promise(r => setTimeout(r, ms));
const listen = server => new Promise(r => server.listen(0, '127.0.0.1', r));
const freePort = async () => { const s=net.createServer(); await listen(s); const p=s.address().port; await new Promise(r=>s.close(r)); return p; };
const cookieParts = r => (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')||'']).map(x=>x.split(';')[0]).filter(Boolean);

test('benchmark returns per-model failures as data and repeats successful probes', async t => {
  const upstream = http.createServer((req,res)=>{ let raw=''; req.on('data',c=>raw+=c); req.on('end',()=>{ const b=JSON.parse(raw||'{}'); if(b.model==='broken'){res.writeHead(503,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'temporary upstream failure'}}));return;} res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({id:'mock',choices:[{message:{role:'assistant',content:'OK'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1}})); }); });
  await listen(upstream); const port=await freePort(), base=`http://127.0.0.1:${port}`, dir=fs.mkdtempSync(path.join(os.tmpdir(),'velox-bench-'));
  const child=spawn(process.execPath,['server.js'],{cwd:path.resolve(__dirname,'..'),stdio:['ignore','ignore','pipe'],env:{...process.env,HOST:'127.0.0.1',PORT:String(port),DATA_DIR:dir,ADMIN_PASSWORD:'benchmark-test-password-2026',GATEWAY_SECRET:'c'.repeat(64),ALLOW_PRIVATE_PROVIDER_URLS:'true'}});
  let stderr=''; child.stderr.on('data',x=>stderr+=x.toString()); const call=(u,o={})=>fetch(base+u,o);
  try {
    let ready=false; for(let i=0;i<80;i++){if(child.exitCode!==null)throw new Error(stderr);try{if((await call('/health')).ok){ready=true;break;}}catch{}await delay(60);} assert.ok(ready,'gateway starts');
    const login=await call('/api/admin/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:'benchmark-test-password-2026'})}); assert.equal(login.status,200);
    const cookies=cookieParts(login), cookie=cookies.join('; '), csrf=cookies.find(x=>x.startsWith('cg_csrf=')).split('=')[1];
    const admin={'content-type':'application/json',cookie,'x-csrf-token':csrf};
    const created=await call('/api/admin/providers',{method:'POST',headers:admin,body:JSON.stringify({name:'Mock',type:'openai',baseUrl:`http://127.0.0.1:${upstream.address().port}`,apiKey:'mock-key',models:['good','broken']})}); assert.equal(created.status,201);
    const r=await call('/api/admin/recommendations/benchmark',{method:'POST',headers:admin,body:JSON.stringify({limit:10,samples:3,concurrency:2})});
    assert.equal(r.status,200,`benchmark HTTP status: ${await r.clone().text()}`); const d=await r.json();
    assert.equal(d.tested,2); assert.equal(d.samples,3); assert.equal(d.successful,1);
    const good=d.results.find(x=>x.model==='good'), broken=d.results.find(x=>x.model==='broken');
    assert.equal(good.successfulSamples,3); assert.ok(good.medianLatencyMs>=0); assert.equal(broken.ok,false); assert.match(broken.error,/HTTP 503/); const usage=await call('/api/admin/usage',{headers:{cookie}});assert.equal(usage.status,200);const usageData=await usage.json();assert.equal(usageData.totals.requests,0,'benchmark probes must not pollute customer usage counters');
  } finally { child.kill('SIGTERM'); await new Promise(r=>{if(child.exitCode!==null)return r();child.once('exit',r);setTimeout(r,3500).unref();}); await new Promise(r=>upstream.close(r)); fs.rmSync(dir,{recursive:true,force:true}); }
});

test('Anthropic adapter converts OpenAI tools, tool results and base64 vision', async () => {
  let captured;
  const upstream=http.createServer((req,res)=>{let raw='';req.on('data',c=>raw+=c);req.on('end',()=>{captured=JSON.parse(raw);if(captured.stream){res.writeHead(200,{'content-type':'text/event-stream'});const events=[{type:'message_start',message:{usage:{input_tokens:4}}},{type:'content_block_start',index:0,content_block:{type:'tool_use',id:'toolu_stream',name:'lookup',input:{}}},{type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:JSON.stringify({q:'hello'})}},{type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:3}}];res.end(events.map(x=>'data: '+JSON.stringify(x)+'\n\n').join(''));return;}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({id:'msg_1',content:[{type:'tool_use',id:'toolu_1',name:'lookup',input:{q:'hello'}}],stop_reason:'tool_use',usage:{input_tokens:4,output_tokens:3}}));});});
  await listen(upstream); const port=await freePort(),base=`http://127.0.0.1:${port}`,dir=fs.mkdtempSync(path.join(os.tmpdir(),'velox-anth-'));
  const child=spawn(process.execPath,['server.js'],{cwd:path.resolve(__dirname,'..'),stdio:'ignore',env:{...process.env,HOST:'127.0.0.1',PORT:String(port),DATA_DIR:dir,ADMIN_PASSWORD:'anthropic-test-password-2026',GATEWAY_SECRET:'d'.repeat(64),ALLOW_PRIVATE_PROVIDER_URLS:'true'}});
  const call=(u,o={})=>fetch(base+u,o); try {
    for(let i=0;i<80;i++){try{if((await call('/health')).ok)break;}catch{}await delay(60);}
    const l=await call('/api/admin/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:'anthropic-test-password-2026'})});const cs=cookieParts(l),cookie=cs.join('; '),csrf=cs.find(x=>x.startsWith('cg_csrf=')).split('=')[1],h={'content-type':'application/json',cookie,'x-csrf-token':csrf};
    const cr=await call('/api/admin/providers',{method:'POST',headers:h,body:JSON.stringify({name:'Anthropic mock',type:'anthropic',baseUrl:`http://127.0.0.1:${upstream.address().port}`,apiKey:'key',models:['claude-mock']})});assert.equal(cr.status,201);const pid=(await cr.json()).provider.id;
    const client=await call('/api/admin/clients',{method:'POST',headers:h,body:JSON.stringify({name:'test'})});const apiKey=(await client.json()).client.apiKey;
    const payload={model:`${pid}/claude-mock`,messages:[{role:'user',content:[{type:'text',text:'read'},{type:'image_url',image_url:{url:'data:image/png;base64,aGVsbG8='}}]},{role:'assistant',tool_calls:[{id:'call_1',type:'function',function:{name:'lookup',arguments:'{"q":"hello"}'}}]},{role:'tool',tool_call_id:'call_1',content:'found'}],tools:[{type:'function',function:{name:'lookup',description:'Find',parameters:{type:'object',properties:{q:{type:'string'}}}}}],tool_choice:'auto'};
    const r=await call('/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${apiKey}`},body:JSON.stringify(payload)});if(r.status!==200) throw new Error(`Anthropic proxy HTTP ${r.status}: ${await r.text()}`);const d=await r.json();assert.equal(d.choices[0].finish_reason,'tool_calls');assert.equal(d.choices[0].message.tool_calls[0].function.name,'lookup');
    assert.equal(captured.tools[0].name,'lookup');assert.equal(captured.messages[0].content[1].source.type,'base64');assert.equal(captured.messages[1].content[0].type,'tool_use');assert.equal(captured.messages[2].content[0].type,'tool_result');
    const sr=await call('/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${apiKey}`},body:JSON.stringify({...payload,stream:true})});assert.equal(sr.status,200);const streamText=await sr.text();assert.match(streamText,/tool_calls/);assert.match(streamText,/arguments/);assert.match(streamText,/\[DONE\]/);
  } finally {child.kill('SIGTERM');await new Promise(r=>{if(child.exitCode!==null)return r();child.once('exit',r);setTimeout(r,3500).unref();});await new Promise(r=>upstream.close(r));fs.rmSync(dir,{recursive:true,force:true});}
});

test('Gemini adapter converts function calls and base64 image input', async () => {
  let captured;
  const upstream=http.createServer((req,res)=>{let raw='';req.on('data',c=>raw+=c);req.on('end',()=>{captured=JSON.parse(raw);const data={candidates:[{index:0,content:{parts:[{functionCall:{name:'lookup',args:{q:'hello'}}}]},finishReason:'STOP'}],usageMetadata:{promptTokenCount:4,candidatesTokenCount:2,totalTokenCount:6}};if(req.url.includes('streamGenerateContent')){res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify(data)+'\n\n');return;}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(data));});});
  await listen(upstream);const port=await freePort(),base=`http://127.0.0.1:${port}`,dir=fs.mkdtempSync(path.join(os.tmpdir(),'velox-gem-'));
  const child=spawn(process.execPath,['server.js'],{cwd:path.resolve(__dirname,'..'),stdio:'ignore',env:{...process.env,HOST:'127.0.0.1',PORT:String(port),DATA_DIR:dir,ADMIN_PASSWORD:'gemini-test-password-2026',GATEWAY_SECRET:'e'.repeat(64),ALLOW_PRIVATE_PROVIDER_URLS:'true'}});const call=(u,o={})=>fetch(base+u,o);
  try{for(let i=0;i<80;i++){try{if((await call('/health')).ok)break;}catch{}await delay(60);}const l=await call('/api/admin/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:'gemini-test-password-2026'})});const cs=cookieParts(l),cookie=cs.join('; '),csrf=cs.find(x=>x.startsWith('cg_csrf=')).split('=')[1],h={'content-type':'application/json',cookie,'x-csrf-token':csrf};const cr=await call('/api/admin/providers',{method:'POST',headers:h,body:JSON.stringify({name:'Gemini mock',type:'gemini',baseUrl:`http://127.0.0.1:${upstream.address().port}`,apiKey:'key',models:['gemini-mock']})});assert.equal(cr.status,201);const pid=(await cr.json()).provider.id;const c=await call('/api/admin/clients',{method:'POST',headers:h,body:JSON.stringify({name:'test'})});const key=(await c.json()).client.apiKey;
    const payload={model:`${pid}/gemini-mock`,messages:[{role:'user',content:[{type:'text',text:'inspect'},{type:'image_url',image_url:{url:'data:image/png;base64,aGVsbG8='}}]}],tools:[{type:'function',function:{name:'lookup',description:'Find',parameters:{type:'object',properties:{q:{type:'string'}}}}}],tool_choice:'required'};
    const r=await call('/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${key}`},body:JSON.stringify(payload)});if(r.status!==200) throw new Error(`Gemini proxy HTTP ${r.status}: ${await r.text()}`);const d=await r.json();assert.equal(d.choices[0].message.tool_calls[0].function.name,'lookup');assert.equal(d.choices[0].finish_reason,'stop');assert.equal(captured.contents[0].parts[1].inlineData.mimeType,'image/png');assert.equal(captured.tools[0].functionDeclarations[0].name,'lookup');assert.equal(captured.toolConfig.functionCallingConfig.mode,'ANY');const sr=await call('/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${key}`},body:JSON.stringify({...payload,stream:true})});assert.equal(sr.status,200);const streamText=await sr.text();assert.match(streamText,/tool_calls/);assert.match(streamText,/\[DONE\]/);
  }finally{child.kill('SIGTERM');await new Promise(r=>{if(child.exitCode!==null)return r();child.once('exit',r);setTimeout(r,3500).unref();});await new Promise(r=>upstream.close(r));fs.rmSync(dir,{recursive:true,force:true});}
});
