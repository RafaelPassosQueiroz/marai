// Chrome parses the real Server-Timing header. Backend/voice events are simulated.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { createServer } from 'vite';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.MARAI_PLAYWRIGHT_MODULE || join(process.env.USERPROFILE,
  '.cache','codex-runtimes','codex-primary-runtime','dependencies','node','node_modules','playwright'));
const token='local-browser-diagnostic-token-'+'a'.repeat(32);
const server=await createServer({root:resolve('frontend'),configFile:false,logLevel:'error',
  server:{host:'127.0.0.1',port:0},plugins:[{name:'diagnostic-test',configureServer(vite){
    vite.middlewares.use((req,res,next)=>{
      if(!req.url.startsWith('/__diagnostic-test')) return next();
      res.setHeader('Content-Type','text/html');res.end('<html><body>Local diagnostic test</body></html>');
    });
  }}]});
await server.listen();
const origin='http://127.0.0.1:'+server.httpServer.address().port;
let browser,requests=0;
try {
  browser=await chromium.launch({channel:'chrome',headless:true});
  const context=await browser.newContext();
  await context.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin) return route.abort();
    if(!url.pathname.startsWith('/api/')) return route.continue();
    requests++;
    const enabled=route.request().headers().authorization==='Marai-Diagnostics '+token;
    return route.fulfill({status:200,contentType:'application/json',
      headers:enabled?{'Server-Timing':'backend.total;dur=80, auth;dur=5, ai.1.gemini.turn;dur=70',
        'X-Marai-Diagnostic-Id':'a'.repeat(32)}:{},body:JSON.stringify({version:1,messages:[{content:'private reply'}]})});
  });
  const page=await context.newPage();await page.goto(origin+'/__diagnostic-test');
  const result=await page.evaluate(async token=>{
    const {api}=await import('/src/services/api.ts');
    const d=await import('/src/services/diagnostics.ts');
    d.maraiDiagnostics.enable(token);
    const id=crypto.randomUUID();
    await api.audioTurn('private-id',new Blob(['private audio']),0,id,{interaction:id});
    await new Promise(resolve=>setTimeout(resolve,75));
    d.diagnosticSpeechStarted(id);d.diagnosticSpeechStarted(id);
    await api.conversation('private-id',{diagnosticReason:'focus'});
    const resource=performance.getEntriesByType('resource').find(e=>e.name.includes('/audio-turn'));
    const report=d.maraiDiagnostics.report();
    d.maraiDiagnostics.disable();
    return {report,resourceMetrics:resource.serverTiming.map(e=>({name:e.name,duration:e.duration})),
      measures:performance.getEntriesByName('marai.diagnostic.response-to-speech').map(e=>e.duration)};
  },token);
  assert.equal(requests,2);
  assert.ok(result.resourceMetrics.some(e=>e.name==='ai.1.gemini.turn' && e.duration===70));
  assert.equal(result.report.filter(e=>e.event==='response-to-speech').length,1);
  assert.ok(result.measures[0]>=60);
  assert.ok(result.report.some(e=>e.event==='request.start' && e.reason==='focus'));
  for(const privateValue of [token,'private-id','private audio','private reply']) assert.ok(!JSON.stringify(result).includes(privateValue));
  console.log(JSON.stringify({browser:'Chrome',server_timing_parsed:true,requests,additional_requests:0,
    response_to_speech_ms:Math.round(result.measures[0]),voice_start:'simulated event',private_data_excluded:true}));
} finally {if(browser) await browser.close();await server.close();}
