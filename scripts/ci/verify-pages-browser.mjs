// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of PPSSPW and is licensed under GNU AGPLv3 with Additional Terms (see LICENSE and LICENSE-ADDITIONAL_TERMS-zh-CN.md; ref: LICENSE-ADDITIONAL_TERMS-en.md).
// Real Chromium verification without a COOP/COEP-capable server, using its DevTools protocol.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep, extname } from 'node:path';

const target=process.argv[2];
assert.ok(target,'usage: node scripts/ci/verify-pages-browser.mjs <site-directory | https-origin>');
const live=target.startsWith('https://');
const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.json':'application/json','.css':'text/css; charset=utf-8','.wasm':'application/wasm','.webmanifest':'application/manifest+json','.woff2':'font/woff2','.png':'image/png','.svg':'image/svg+xml','.webp':'image/webp','.txt':'text/plain; charset=utf-8'};
let server,chrome,socket,profile,origin,session;
const pending=new Map(), errors=[], requests=[], documents=[];
let next=0;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function waitFor(fn,label,timeout=40000){
  const end=Date.now()+timeout;
  while(Date.now()<end){
    try {const value=await fn();if(value)return value;}
    catch(error){if(!/context|navigat|destroyed|session|detached|Cannot find/i.test(String(error)))throw error;}
    await sleep(200);
  }
  throw new Error('Timed out: '+label);
}
function command(method,params={},sid){
  return new Promise((res,rej)=>{
    const id=++next,timer=setTimeout(()=>{pending.delete(id);rej(new Error('CDP timeout: '+method));},30000);
    pending.set(id,{res,rej,timer});socket.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));
  });
}
async function evaluate(expression){
  const r=await command('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},session);
  if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description||JSON.stringify(r.exceptionDetails));
  return r.result.value;
}
try {
  if(live){
    origin=new URL(target).origin;
    assert.equal(origin,'https://ppsspw.cbnv.me');
  }else{
    const root=resolve(target);
    server=createServer(async(req,res)=>{
      try {
        let path=decodeURIComponent(new URL(req.url,'http://localhost').pathname);
        if(path.endsWith('/'))path+='index.html';
        const file=resolve(root,'.'+path);
        assert.ok(file.startsWith(root+sep));
        const st=await stat(file);assert.ok(st.isFile());
        // Deliberately no COOP/COEP/CORP response headers.
        res.writeHead(200,{'Content-Type':mime[extname(file)]||'application/octet-stream','Content-Length':st.size,'Cache-Control':'no-cache'});
        if(req.method==='HEAD')res.end();else createReadStream(file).pipe(res);
      }catch{if(!res.headersSent)res.writeHead(404);res.end();}
    });
    await new Promise((res,rej)=>server.once('error',rej).listen(0,'127.0.0.1',res));
    origin='http://127.0.0.1:'+server.address().port;
  }
  const raw=await fetch(origin+'/',{redirect:'error',cache:'no-store'});
  assert.equal(raw.status,200);
  if(!live)assert.equal(raw.headers.get('cross-origin-opener-policy'),null);
  if(!live)assert.equal(raw.headers.get('cross-origin-embedder-policy'),null);
  await raw.body?.cancel();
  const expected=JSON.parse(live?await (await fetch(origin+'/demo-info.json',{cache:'no-store',redirect:'error'})).text():await readFile(join(target,'demo-info.json'),'utf8'));
  if(process.env.EXPECTED_SOURCE_SHA)assert.equal(expected.sourceCommit,process.env.EXPECTED_SOURCE_SHA);
  const info=await (await fetch(origin+'/build-info.json',{cache:'no-store',redirect:'error'})).json();
  assert.equal(expected.revision,info.revision);
  assert.equal(expected.deploymentRevision,info.deploymentRevision);
  profile=await mkdtemp(join(tmpdir(),'ppsspw-pages-'));
  chrome=spawn(process.env.CHROME||'/usr/bin/google-chrome',[
    '--headless=new','--use-angle=swiftshader','--enable-unsafe-swiftshader','--no-sandbox','--disable-dev-shm-usage',
    '--disable-background-networking','--autoplay-policy=no-user-gesture-required','--remote-debugging-port=0',
    '--window-size=1280,900','--user-data-dir='+profile,'about:blank'
  ],{stdio:['ignore','ignore','pipe']});
  const ws=await new Promise((res,rej)=>{
    let log='';const timer=setTimeout(()=>rej(new Error('Chromium startup timeout')),25000);
    chrome.stderr.on('data',b=>{log=(log+b).slice(-8000);const m=log.match(/DevTools listening on (ws:\/\/\S+)/);if(m){clearTimeout(timer);res(m[1]);}});
    chrome.once('error',err=>{clearTimeout(timer);rej(err);});
    chrome.once('exit',code=>{clearTimeout(timer);rej(new Error('Chromium exited: '+code));});
  });
  socket=new WebSocket(ws);
  await new Promise((res,rej)=>{socket.onopen=res;socket.onerror=rej;});
  socket.onmessage=e=>{
    const r=JSON.parse(e.data);
    if(r.id){const p=pending.get(r.id);if(p){pending.delete(r.id);clearTimeout(p.timer);r.error?p.rej(new Error(JSON.stringify(r.error))):p.res(r.result);}return;}
    if(r.method==='Runtime.exceptionThrown'&&r.sessionId===session)errors.push(r.params.exceptionDetails.exception?.description||r.params.exceptionDetails.text);
    if(r.method==='Network.requestWillBeSent'&&r.sessionId===session)requests.push(r.params.request.url);
    if(r.method==='Network.responseReceived'&&r.sessionId===session&&r.params.type==='Document')documents.push({url:r.params.response.url,fromServiceWorker:r.params.response.fromServiceWorker,headers:r.params.response.headers});
  };
  const {browserContextId}=await command('Target.createBrowserContext');
  const {targetId}=await command('Target.createTarget',{url:'about:blank',browserContextId});
  ({sessionId:session}=await command('Target.attachToTarget',{targetId,flatten:true}));
  await command('Page.enable',{},session);await command('Runtime.enable',{},session);await command('Network.enable',{},session);
  await command('Page.navigate',{url:origin+'/'},session);
  const caps=await waitFor(async()=>await evaluate(`location.origin===${JSON.stringify(origin)} && !!document.getElementById('startBtn') && crossOriginIsolated && typeof SharedArrayBuffer==='function' && navigator.serviceWorker.controller && {isolated:crossOriginIsolated,sab:typeof SharedArrayBuffer,controller:navigator.serviceWorker.controller.scriptURL,attempts:sessionStorage.getItem('ppsspp-coi-reload-count')}`),'fresh Service Worker isolated navigation',60000);
  assert.equal(caps.isolated,true);assert.equal(caps.sab,'function');assert.equal(caps.controller,origin+'/sw.js');
  assert.ok(documents.some(d=>d.fromServiceWorker&&Object.entries(d.headers).some(([k,v])=>k.toLowerCase()==='cross-origin-opener-policy'&&v==='same-origin')&&Object.entries(d.headers).some(([k,v])=>k.toLowerCase()==='cross-origin-embedder-policy'&&v==='require-corp')),'no isolated Service Worker navigation observed');
  console.log('Fresh isolated document:',JSON.stringify(caps));
  assert.ok(documents.length<=4,'too many isolation reloads');
  await waitFor(async()=>await evaluate("typeof start === 'function' && !!document.getElementById('startBtn') && !document.getElementById('startBtn').disabled"),'player runtime bound',30000);
  // The existing player supports starting its empty library; no game or firmware is loaded.
  await evaluate("document.getElementById('startBtn').click(); true");
  const state=await waitFor(async()=>await evaluate("typeof runtimeReady !== 'undefined' && runtimeReady && typeof HEAPU8 !== 'undefined' && {status:document.getElementById('statusText')?.textContent,heapBytes:HEAPU8.byteLength,sharedMemory:HEAPU8.buffer instanceof SharedArrayBuffer,isolated:crossOriginIsolated}"),'WASM empty game-library initialization',150000);
  assert.equal(state.isolated,true);assert.equal(state.sharedMemory,true);assert.ok(state.heapBytes>0);
  assert.ok(requests.some(u=>u.startsWith(origin+'/build-wasm/PPSSPPSDL.wasm')),'WASM was not fetched');
  const unexpected=requests.filter(u=>/^https?:/.test(u)&&!u.startsWith(origin+'/'));
  assert.deepEqual([...new Set(unexpected)],[],'default launch made external HTTP requests');
  assert.deepEqual(errors,[],'browser uncaught exceptions');
  console.log(JSON.stringify({origin,sourceCommit:expected.sourceCommit,revision:info.revision,rawCOOP:raw.headers.get('cross-origin-opener-policy'),rawCOEP:raw.headers.get('cross-origin-embedder-policy'),caps,state,wasmStarted:true,documents:documents.map(d=>({fromServiceWorker:d.fromServiceWorker,url:d.url})),externalRequests:0}));
} finally {
  socket?.close();
  for(const p of pending.values()){clearTimeout(p.timer);p.rej(new Error('Browser closed'));}
  if(chrome){chrome.kill();await Promise.race([new Promise(r=>chrome.once('exit',r)),sleep(3000)]);if(chrome.exitCode===null)chrome.kill('SIGKILL');}
  if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}
  if(profile)await rm(profile,{recursive:true,force:true,maxRetries:3,retryDelay:200});
}
