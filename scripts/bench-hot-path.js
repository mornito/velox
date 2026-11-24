'use strict';
// Compare a local mock upstream directly with the same endpoint through Velox.
// This isolates gateway overhead; it does not measure real model inference or WAN latency.
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const delay = ms => new Promise(r => setTimeout(r, ms));
const listen = s => new Promise(r => s.listen(0, '127.0.0.1', r));
const freePort = async () => { const s=net.createServer(); await listen(s); const p=s.address().port; await new Promise(r=>s.close(r)); return p; };
const percentile = (xs,p) => { const a=xs.slice().sort((x,y)=>x-y); return a[Math.min(a.length-1,Math.max(0,Math.ceil(a.length*p)-1))] || 0; };
const stats = xs => ({p50Ms:+percentile(xs,.50).toFixed(3),p95Ms:+percentile(xs,.95).toFixed(3),p99Ms:+percentile(xs,.99).toFixed(3),meanMs:+(xs.reduce((a,b)=>a+b,0)/Math.max(1,xs.length)).toFixed(3)});
function cookies(r){const raw=r.headers.get('set-cookie')||'';return raw.split(/, (?=[^;,]+=)/).map(x=>x.split(';')[0]).filter(Boolean);}
async function main(){
  const count=Math.min(2000,Math.max(10,Number(process.env.REQUESTS)||100)); const concurrency=Math.min(128,Math.max(1,Number(process.env.CONCURRENCY)||1));
  const upstream=http.createServer((req,res)=>{let body='';req.on('data',c=>body+=c);req.on('end',()=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({id:'bench',object:'chat.completion',choices:[{index:0,message:{role:'assistant',content:'OK'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}));});});
  await listen(upstream); const gatewayPort=await freePort(), dir=fs.mkdtempSync(path.join(os.tmpdir(),'velox-hotpath-'));
  const base=`http://127.0.0.1:${gatewayPort}`, upstreamUrl=`http://127.0.0.1:${upstream.address().port}/v1/chat/completions`;
  const child=spawn(process.execPath,['server.js'],{cwd:path.resolve(__dirname,'..'),stdio:'ignore',env:{...process.env,HOST:'127.0.0.1',PORT:String(gatewayPort),DATA_DIR:dir,ADMIN_PASSWORD:'hotpath-benchmark-password-2026',GATEWAY_SECRET:'f'.repeat(64),ALLOW_PRIVATE_PROVIDER_URLS:'true',MAX_INFLIGHT_REQUESTS:'128',MAX_PROVIDER_INFLIGHT:'128'}});
  const call=(u,o={})=>fetch(base+u,o); let result;
  try{
    let ready=false; for(let i=0;i<100;i++){if(child.exitCode!==null)throw new Error('Velox exited during startup');try{if((await call('/health')).ok){ready=true;break;}}catch{}await delay(50);} if(!ready)throw new Error('Velox did not start');
    const login=await call('/api/admin/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:'hotpath-benchmark-password-2026'})}); if(!login.ok)throw new Error(`Admin login failed: ${login.status}`);
    const parts=cookies(login), cookie=parts.join('; '), csrf=parts.find(x=>x.startsWith('cg_csrf='))?.split('=')[1];
    const admin={'content-type':'application/json',cookie,'x-csrf-token':csrf};
    const created=await call('/api/admin/providers',{method:'POST',headers:admin,body:JSON.stringify({name:'Local benchmark',type:'openai',baseUrl:`http://127.0.0.1:${upstream.address().port}`,apiKey:'local-only',models:['mock-model']})}); if(!created.ok)throw new Error(`Provider setup failed: ${created.status} ${await created.text()}`);
    const provider=(await created.json()).provider;
    const clientResponse=await call('/api/admin/clients',{method:'POST',headers:admin,body:JSON.stringify({name:'Hot path benchmark'})}); if(!clientResponse.ok)throw new Error('Client key creation failed');
    const apiKey=(await clientResponse.json()).client.apiKey;
    const payload=JSON.stringify({model:`${provider.id}/mock-model`,messages:[{role:'user',content:'hello'}]});
    const directOpts={method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'mock-model',messages:[{role:'user',content:'hello'}]})};
    const gatewayOpts={method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${apiKey}`},body:payload};
    for(let i=0;i<5;i++){await fetch(upstreamUrl,directOpts);await call('/v1/chat/completions',gatewayOpts);}
    const runBatch=async(url,opts)=>{const times=new Array(count);let cursor=0;const started=performance.now();await Promise.all(Array.from({length:Math.min(concurrency,count)},async()=>{while(true){const i=cursor++;if(i>=count)return;const t=performance.now(),r=await fetch(url,opts);await r.arrayBuffer();if(!r.ok)throw new Error(`Request failed: ${r.status}`);times[i]=performance.now()-t;}}));const wall=performance.now()-started;return {...stats(times),wallMs:+wall.toFixed(3),requestsPerSecond:+(count/(wall/1000)).toFixed(2)};};
    let d,g,comparison;
    if(concurrency===1){
      const direct=[],gateway=[],delta=[];const measure=async(url,opts)=>{const t=performance.now(),r=await fetch(url,opts);await r.arrayBuffer();if(!r.ok)throw new Error(`Request failed: ${r.status}`);return performance.now()-t;};const started=performance.now();
      for(let i=0;i<count;i++){let x,y;if(i%2===0){x=await measure(upstreamUrl,directOpts);y=await measure(`${base}/v1/chat/completions`,gatewayOpts);}else{y=await measure(`${base}/v1/chat/completions`,gatewayOpts);x=await measure(upstreamUrl,directOpts);}direct.push(x);gateway.push(y);delta.push(y-x);}
      const wall=performance.now()-started;d=stats(direct);g=stats(gateway);d.wallMs=g.wallMs=+wall.toFixed(3);d.requestsPerSecond=g.requestsPerSecond=+(count*2/(wall/1000)).toFixed(2);comparison={method:'paired sequential, alternating order',additionalLatencyMs:stats(delta)};
    }else{
      d=await runBatch(upstreamUrl,directOpts);g=await runBatch(`${base}/v1/chat/completions`,gatewayOpts);comparison={method:'separate concurrent batches; percentile deltas are indicative only',p50DifferenceMs:+(g.p50Ms-d.p50Ms).toFixed(3),p95DifferenceMs:+(g.p95Ms-d.p95Ms).toFixed(3)};
    }
    result={requests:count,concurrency,environment:{node:process.version,platform:process.platform,arch:process.arch},direct:d,throughVelox:g,comparison,note:'Local mock-only measurements. This isolates gateway overhead from model inference but does not measure public-network latency. Compare on the same host and Node.js version.'};
  }finally{
    child.kill('SIGTERM');await new Promise(r=>{if(child.exitCode!==null)return r();child.once('exit',r);setTimeout(r,3500).unref();});await new Promise(r=>upstream.close(r));fs.rmSync(dir,{recursive:true,force:true});
  }
  process.stdout.write(JSON.stringify(result,null,2)+'\n');
}
main().catch(e=>{process.stderr.write(`Hot-path benchmark failed: ${e.stack||e.message}\n`);process.exitCode=1;});
