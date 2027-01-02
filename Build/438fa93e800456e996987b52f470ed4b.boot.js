'use strict';
const build=JSON.parse(document.getElementById('release').textContent);
const byId=id=>document.getElementById(id);
const canvas=byId('park'), start=byId('start'), state=byId('state');
const bar=byId('progress'), stage=byId('stage'), full=byId('full');
const startGpu=byId('start-gpu');
const hint=byId('hint'), title=byId('start-label');
const actions=byId('actions'), shaders=byId('shaders'), shaderBar=byId('shader-bar');
let player=null, active=false, failed=false;
let runtime=null, parkReady=false;
const parts=build.files, totals=parts.map(()=>0);
const niceSize=amount=>Math.round(amount/1e6)+' MB';
const total=parts.reduce((sum,x)=>sum+x.bytes,0);
state.textContent=niceSize(total)+' per launch';

// Read-only storage diagnostics are opt-in. Nothing is sent to the server.
async function showStorage(){
  const panel=byId('storage');
  panel.hidden=false;
  stage.hidden=true;
  byId('storage-site').textContent=location.origin;
  const output=byId('storage-total'), breakdown=byId('storage-details');
  const refresh=byId('storage-refresh');
  const size=value=>value===0?'0 B':value<1000?value+' B':
    value<1e6?(value/1e3).toFixed(1)+' KB':
    value<1e9?(value/1e6).toFixed(1)+' MB':(value/1e9).toFixed(2)+' GB';
  const update=async()=>{
    refresh.disabled=true;
    breakdown.textContent='';
    output.textContent='Measuring…';
    try{
      const result=await navigator.storage.estimate();
      if(!Number.isFinite(result.usage))throw Error();
      output.textContent=size(result.usage);
      // Some browsers supply only a total. Omit categories where there is no reading.
      const details=result.usageDetails || {};
      const labels={indexedDB:'IndexedDB',caches:'Cache Storage',fileSystem:'File system',
        serviceWorkerRegistrations:'Service workers',other:'Other'};
      breakdown.textContent=Object.entries(labels)
        .filter(([key])=>Number.isFinite(details[key]))
        .map(([key,label])=>label+' '+size(details[key])).join('  ·  ');
    }catch{
      output.textContent='Estimate unavailable';
    }finally{refresh.disabled=false;}
  };
  refresh.addEventListener('click',update);
  byId('storage-close').addEventListener('click',()=>{
    panel.hidden=true;
    stage.hidden=false;
    start.focus({preventScroll:true});
  });
  await update();
}
if(typeof location!=='undefined' && new URL(location.href).searchParams.get('storage')==='1')showStorage();
function progress(value,message,sub){
  bar.value=Math.min(100,Math.max(bar.value,value));
  title.textContent=message;
  state.textContent=sub;
}
// Unity can resolve its runtime promise before the first playable scene exists.
canvas.juniperShaders=(done,total)=>{
  if(failed || !active || parkReady || total<=0)return;
  actions.hidden=true;
  shaders.hidden=false;
  shaderBar.max=total;
  shaderBar.value=done;
  // Unity reports graphics states followed by world setup and the first frame.
  if(selectedRenderer==='webgpu' && total>=2){
    const count=total-2, loading=done<count;
    byId('shader-count').textContent=loading ? done+' / '+count : '';
    byId('shader-label').textContent=loading ? 'Preparing WebGPU shaders'
      : done===count ? 'Preparing the world' : done<total ? 'Rendering the first frame' : 'Ready';
    byId('shader-note').textContent=loading ? 'Preparing graphics for this device…' : done===count && count>0 ? 'Finishing shaders and loading the world…' : 'Starting Juniper Court with WebGPU…';
    return;
  }
  byId('shader-count').textContent=done+' / '+total;
  if(done===total){
    byId('shader-label').textContent='Shaders ready';
    byId('shader-note').textContent='Opening Juniper Court…';
  }
};
canvas.juniperReady=()=>{
  parkReady=true;
  showGame();
};
function showGame(){
  if(!runtime || !parkReady || failed || player)return;
  player=runtime;
  shaders.hidden=true;
  actions.hidden=false;
  progress(100,'Ready','');
  document.body.classList.remove('busy');
  document.body.classList.add('running');
  canvas.focus({preventScroll:true});
  mouseUI();
}
function fail(message) {
  if(failed)return;
  failed=true;
  console.error(message);
  document.body.classList.remove('running','busy');
  document.body.classList.add('failed');
  hint.hidden=true;
  shaders.hidden=true;
  actions.hidden=false;
  bar.hidden=true;
  start.disabled=false;
  title.textContent='Try again';
  state.textContent='Could not open the park. '+message;
}
function readProgress(){
  if(failed)return;
  const sum=totals.reduce((a,b)=>a+b,0);
  progress(78*sum/total,'Downloading',niceSize(sum)+' of '+niceSize(total));
}
async function getPart(item,index){
  for(let attempt=0;attempt<3;attempt++){
    const control=new AbortController(),timer=setTimeout(()=>control.abort(),120000);
    try{
      const resp=await fetch(item.file,{cache:'no-store',signal:control.signal});
      if(!resp.ok)throw Error('Download failed (HTTP '+resp.status+').');
      const bytes=new Uint8Array(item.bytes);
      if(resp.body&&resp.body.getReader){
        const reader=resp.body.getReader();
        let pos=0,next=0;
        for(;;){
          const {done,value}=await reader.read();
          if(done)break;
          if(pos+value.length>item.bytes){await reader.cancel();throw Error('Unexpected file size.');}
          bytes.set(value,pos);pos+=value.length;
          if(pos>=next){totals[index]=pos;next=pos+256*1024;readProgress();}
        }
        if(pos!==item.bytes)throw Error('Download interrupted.');
      } else {
        const all=await resp.arrayBuffer();
        if(all.byteLength!==item.bytes)throw Error('Incomplete file.');
        bytes.set(new Uint8Array(all));
      }
      const check=await crypto.subtle.digest('SHA-256',bytes);
      const hash=Array.from(new Uint8Array(check),v=>v.toString(16).padStart(2,'0')).join('');
      if(hash!==item.sha)throw Error('File changed during download.');
      totals[index]=item.bytes;readProgress();
      return bytes;
    }catch(e){
      totals[index]=0;
      if(attempt===2)throw Error('Check your connection and reload the page. '+e.message);
      await new Promise(resolve=>setTimeout(resolve,500*(attempt+1)));
    }finally{clearTimeout(timer);}
  }
}
async function fetchGame(){
  const blocks=new Array(parts.length);let next=0;
  async function worker(){
    while(next<parts.length && !failed){
      const index=next++;
      blocks[index]=await getPart(parts[index],index);
    }
  }
  await Promise.all(Array.from({length:Math.min(4,parts.length)},worker));
  const groups={};
  for(let index=0;index<blocks.length;index++){
    const name=parts[index].type;
    (groups[name]??=[]).push(blocks[index]);
    blocks[index]=null;
  }
  progress(79,'Unpacking','Preparing the world');
  // GitHub Pages cannot set a custom Content-Encoding for Unity files. Use the
  // browser's streaming decoder, or let Unity decompress the original marked bytes.
  const values={};
  for(const [name,items] of Object.entries(groups)){
    // Consume verified blocks directly. Avoid staging compressed and expanded
    // copies in the browser's blob store, which Chrome can spill to disk.
    let length=items.reduce((sum,block)=>sum+block.byteLength,0);
    let stream=new ReadableStream({
      pull(controller){
        if(items.length)controller.enqueue(items.shift());
        else controller.close();
      },
      cancel(){items.length=0;}
    });
    if(typeof DecompressionStream==='function'){
      length=build.expanded[name];
      stream=stream.pipeThrough(new DecompressionStream('gzip'));
    }
    values[name]=new Response(stream,{headers:{
      'Content-Type':name==='codeUrl'?'application/wasm':'application/octet-stream',
      'Content-Length':String(length),'Cache-Control':'no-store'
    }});
  }
  return values;
}
function attachLoader(){
  return new Promise((resolve,reject)=>{
    const script=document.createElement('script');
    script.src=build.loader;
    script.integrity=build.integrity;
    script.onload=resolve;
    script.onerror=()=>reject(Error('Could not load the Unity runtime. Refresh this page.'));
    document.head.appendChild(script);
  });
}
function checkBrowser(){
  if(!window.isSecureContext || !window.crypto?.subtle)throw Error('Open this page over HTTPS.');
  if(!window.WebAssembly || !document.createElement('canvas').getContext('webgl2'))
    throw Error('Use a desktop browser with WebGL 2 and hardware acceleration enabled.');
}
let selectedRenderer='webgl2';
async function play(renderer='webgl2'){
  if(failed){location.reload();return;}
  if(active)return;
  selectedRenderer=renderer;
  active=true;
  startGpu.hidden=true;
  startGpu.disabled=true;
  start.disabled=true;
  document.body.classList.add('busy');
  bar.hidden=false;
  progress(0,'Downloading','Connecting');
  try{
    checkBrowser();
    const [game]=await Promise.all([fetchGame(),attachLoader()]);
    if(failed)return;
    const config={
      ...build.unity,
      juniperRenderer:renderer,
      juniperFiles:new Map(),
      streamingAssetsUrl:new URL('StreamingAssets',document.baseURI).href,
      devicePixelRatio:Math.min(1,window.devicePixelRatio || 1),
      cacheControl:()=> 'no-store',
      showBanner:(msg,level)=>{
        if(level==='error'){console.error(msg); fail('Unity had a problem starting. Refresh the page to retry.');}
        else console.warn(msg);
      },
      onQuit:()=>location.reload()
    };
    for(const [key,value] of Object.entries(game)){
      const url=new URL('Build/'+key+'.stream',document.baseURI).href;
      config[key]=url;
      config.juniperFiles.set(url,value);
      delete game[key];
    }
    progress(82,'Starting','Starting Unity');
    runtime=await createUnityInstance(canvas,config,n=>{
      if(!failed && !actions.hidden)progress(82+17*n,'Starting',n<.9?'Starting Unity':'Loading Juniper Court');
    });
    showGame();
  }catch(e){fail(e.message || 'Please try again.');}
}
// Keep gameplay capture separate from free-cursor windows such as Mail.
// The Web player polls this each frame. A different lock ID discards only
// the first mouse delta after a genuine release or focus change.
let mouseWanted=false, lockId=1, lastLock=false, pendingUntil=0, captureDenied=false;
let usingTouch=false;
const ownsMouse=()=>document.pointerLockElement===canvas;
const defaultHint=hint.textContent;
function mouseUI(){
  const locked=ownsMouse();
  document.body.classList.toggle('locked',locked);
  hint.hidden=!player || failed || !mouseWanted || locked;
  hint.textContent=captureDenied ? 'Mouse capture failed. Click to retry or press Esc.' : defaultHint;
}
canvas.juniperMouse=want=>{
  if(mouseWanted!==want){
    mouseWanted=want;
    captureDenied=false;
    mouseUI();
  }
  return want && ownsMouse() ? lockId : 0;
};
function lockFailed(){
  pendingUntil=0;
  if(!ownsMouse() && mouseWanted){captureDenied=true;mouseUI();}
}
// Unity can also request capture on every mouse button. Share the same
// native request with the launcher, scoped to this canvas only.
if(typeof canvas.requestPointerLock==='function'){
  const request=canvas.requestPointerLock.bind(canvas);
  canvas.requestPointerLock=(...args)=>{
    // Unity can also request capture independently while processing a tap.
    if(usingTouch || ownsMouse() || performance.now()<pendingUntil)return;
    pendingUntil=performance.now()+1500;
    try{
      const result=request(...args);
      if(result && result.catch)result.catch(lockFailed);
      return result;
    }catch(e){lockFailed();}
  };
}
document.addEventListener('pointerlockchange',()=>{
  const locked=ownsMouse();
  if(locked && !lastLock)lockId++;
  lastLock=locked;
  pendingUntil=0;
  captureDenied=false;
  mouseUI();
});
document.addEventListener('pointerlockerror',lockFailed);
function focusPlay(event){
  if(!player || failed)return;
  usingTouch=event.pointerType==='touch';
  if(document.activeElement!==canvas)canvas.focus({preventScroll:true});
  if(!usingTouch && event.button===0 && mouseWanted && !ownsMouse()){
    if(canvas.requestPointerLock)canvas.requestPointerLock();
    else lockFailed();
  }
  const audio=player.Module?.WEBAudio?.audioContext;
  if(audio && audio.state==='suspended')audio.resume().catch(()=>{});
}
start.addEventListener('click',()=>play('webgl2'));
startGpu.addEventListener('click',()=>play('webgpu'));
canvas.addEventListener('touchstart',()=>{usingTouch=true;},{capture:true,passive:true});
canvas.addEventListener('pointerdown',focusPlay);
canvas.addEventListener('contextmenu',event=>event.preventDefault());
full.addEventListener('click',()=>{
  if(!player)return;
  if(document.fullscreenElement)document.exitFullscreen().catch(()=>{});
  else if(stage.requestFullscreen)stage.requestFullscreen().catch(()=>player.SetFullscreen(1));
  else player.SetFullscreen(1);
  canvas.focus({preventScroll:true});
});
document.addEventListener('fullscreenchange',()=>{
  full.setAttribute('aria-label',document.fullscreenElement?'Exit full screen':'Full screen');
  full.title=full.getAttribute('aria-label');
});

;
// Frame intervals come from Court.Update. A requestAnimationFrame loop can count
// frames the game never drew. Keep the timed path allocation-free between buckets.
(function (scope) {
  'use strict';
  const runMs = 20000;
  const directions = ['N','NE','E','SE','S','SW','W','NW'];
  const activities = ['Walking','Driving','Flying','Boating','Skiing'];
  const shadows = ['Off','Low','Medium','High'];
  const mirrors = ['Off','Economy','Live'];
  const round = n => Math.round(n * 100) / 100;

  // Never include the raw renderer string. It often contains vendor IDs or driver details.
  function graphicsCard(info) {
    const name = String(info || '').toUpperCase();
    if (/\b(SWIFTSHADER|LLVMPIPE|SOFTWARE)\b/.test(name)) return 'Software';
    const match = name.match(/\b(GTX|RTX)\s?(\d{3,4})\s?(TI|SUPER)?\b/);
    if (match) return 'NVIDIA ' + match[1] + ' ' + match[2] + (match[3] ? ' ' + match[3] : '');
    const amd = name.match(/\b(?:RADEON(?:\(TM\))?\s+)(RX\s*)?(\d{3,4})([MX])?(?:\s+(XT|XTX))?\b/);
    if (amd) return 'AMD ' + (amd[1] ? 'RX ' : '') + amd[2] + (amd[3] || '') + (amd[4] ? ' ' + amd[4] : '');
    if (name.includes('NVIDIA') || name.includes('GEFORCE')) return 'NVIDIA';
    if (name.includes('RADEON') || name.includes('AMD')) return 'AMD';
    if (name.includes('INTEL')) return 'Intel';
    if (name.includes('APPLE')) return 'Apple';
    return 'Other';
  }

  class Capture {
    constructor() {
      this.intervals = new Float64Array(32768);
      this.frames = this.elapsed = this.pauseCount = this.bucketMs = 0;
      this.warmup = 1200;
      this.last = null;
      this.buckets = [];
      this.complete = false;
    }
    pause() {
      if (this.last !== null && !this.complete) this.pauseCount++;
      this.last = null;
    }
    frame(ms, x, z, dir, hour, mode, first, scale, grass, shadow, mirror, limit, width, height) {
      if (this.complete || !Number.isFinite(ms) || (this.last !== null && ms <= this.last)) return;
      const last = this.last;
      this.last = ms;
      if (last === null) return;
      const dt = ms - last;
      if (this.warmup > 0) {
        this.warmup = Math.max(0, this.warmup - dt);
        return;
      }
      if (!this.current) {
        this.current = {
          frames: 0, ms: 0, maxMs: 0, direction: directions[dir], x, z, hour,
          activity: activities[mode], camera: first ? 'First' : 'Third',
          width, height, scale, grass, shadows: shadows[shadow], mirrors: mirrors[mirror],
          refresh: limit === -2 ? 'Half' : 'Display'
        };
        this.bucketEnd = (Math.floor(this.elapsed / 1000) + 1) * 1000;
        this.buckets.push(this.current);
      }
      const bucket = this.current;
      this.intervals[this.frames++] = dt;
      this.elapsed += dt;
      bucket.frames++;
      this.bucketMs += dt;
      if (dt > bucket.maxMs) bucket.maxMs = dt;
      // Whole frames only. Preserve stalls even when one frame spans several seconds.
      this.complete = this.elapsed >= runMs || this.frames === this.intervals.length;
      if (this.complete || this.elapsed >= this.bucketEnd) {
        bucket.ms = round(this.bucketMs);
        bucket.maxMs = round(bucket.maxMs);
        this.bucketMs = 0;
        this.current = null;
      }
    }
    summary(build, browser) {
      if (!this.complete) throw new Error('Sample still in progress');
      const sorted = this.intervals.slice(0, this.frames).sort();
      const percentile = p => round(sorted[Math.ceil(this.frames * p) - 1]);
      let over33 = 0, over50 = 0, over100 = 0;
      for (const ms of sorted) {
        if (ms > 100/3) over33++;
        if (ms > 50) over50++;
        if (ms > 100) over100++;
      }
      return {
        schema: 1, build, browser,
        durationMs: round(this.elapsed), frames: this.frames, fps: round(this.frames * 1000 / this.elapsed),
        p50Ms: percentile(.5), p95Ms: percentile(.95), p99Ms: percentile(.99), maxMs: percentile(1),
        over33, over50, over100, pauses: this.pauseCount, buckets: this.buckets
      };
    }
  }
  function select(summary, location, gpu) {
    const buckets = summary.buckets.map(({x, z, ...data}) => location ? {...data, x, z} : data);
    return {...summary, ...(gpu ? {gpu} : {}), buckets};
  }
  const api = Object.freeze({runMs, Capture, select, graphicsCard});
  if (typeof module === 'object' && module.exports) module.exports = api;
  else scope.JuniperFrameSample = api;
})(globalThis);

;
(() => {
  'use strict';
  const $ = id => document.getElementById('jc-' + id);
  const canvas = document.getElementById('park');
  const dialog = $('report');
  if (!dialog || !canvas || !window.JuniperFrameSample || typeof dialog.showModal !== 'function') return;
  const { Capture, runMs, select, graphicsCard } = window.JuniperFrameSample;
  const build = dialog.dataset.build;
  const meter = $('meter');
  const clock = $('clock');
  const progress = $('progress');
  const getBrowser = () => {
    const agent = navigator.userAgent;
    if (/Edg\//.test(agent)) return 'Edge';
    if (/Firefox\//.test(agent)) return 'Firefox';
    if (/Chrome\//.test(agent)) return 'Chrome';
    if (/Safari\//.test(agent)) return 'Safari';
    return 'Other';
  };
  const fmt = n => String(+n.toFixed(1));
  // States returned to the Unity bridge in WebReport.cs.txt.
  const idle = 0, showing = 1, sampling = 2, ready = 3, start = 4;
  let state = idle, active = null, result = null, preview = null, autoReview = false;
  let card, selected = 0, tick = -1;
  function readCard() {
    if (card) return card;
    try {
      const gl = canvas.getContext('webgl2');
      const extension = gl && gl.getExtension('WEBGL_debug_renderer_info');
      if (extension) card = graphicsCard(gl.getParameter(extension.UNMASKED_RENDERER_WEBGL));
    } catch { /* Some browsers intentionally hide this value. */ }
    return card || 'Other';
  }
  function message(text = '', error = false) {
    $('message').hidden = !text;
    $('message').textContent = text;
    $('message').classList.toggle('jc-warn', error);
  }
  function highlight(i) {
    selected = i;
    const bars = $('plot').children;
    for (let n=0; n<bars.length; n++) bars[n].setAttribute('aria-pressed', String(n === i));
    const bucket = preview.buckets[i];
    const parts = [
      bars[i].getAttribute('aria-label'), bucket.direction, bucket.activity, bucket.camera + ' person',
      'Peak ' + fmt(bucket.maxMs) + ' ms'
    ];
    $('readout').textContent = parts.join('  ·  ');
    const fields = [
      bucket.width + ' × ' + bucket.height, bucket.scale + '% render scale', 'Shadows ' + bucket.shadows.toLowerCase(),
      bucket.grass + ' m grass', bucket.refresh === 'Half' ? 'Half refresh' : 'Display refresh'
    ];
    if ('x' in bucket) fields.push('X ' + bucket.x + ' / Z ' + bucket.z);
    $('settings').textContent = fields.join('  ·  ');
  }
  function renderPlot() {
    const plot = $('plot');
    plot.replaceChildren();
    const rates = result.buckets.map(b => 1000*b.frames/b.ms);
    const peak = Math.max(...rates, 1);
    let time = 0;
    result.buckets.forEach((bucket, i) => {
      const begin = time;
      time += bucket.ms / 1000;
      const label = fmt(begin) + '–' + fmt(time) + ' s  ·  ' + fmt(rates[i]) + ' FPS';
      const bar = document.createElement('button');
      bar.type = 'button';
      bar.setAttribute('aria-label', label);
      bar.title = label;
      const fill = document.createElement('span');
      fill.style.height = 100*rates[i]/peak + '%';
      bar.append(fill);
      bar.addEventListener('click', () => highlight(i));
      bar.addEventListener('focus', () => highlight(i));
      bar.addEventListener('pointerenter', event => {
        if (event.pointerType === 'mouse') highlight(i);
      });
      plot.append(bar);
    });
    selected = rates.indexOf(Math.min(...rates));
    $('avg').textContent = fmt(result.fps);
    $('p95').textContent = fmt(result.p95Ms) + ' ms';
    $('max').textContent = fmt(result.maxMs) + ' ms';
  }
  function options() {
    const gpu = $('card').checked ? readCard() : null;
    $('card-label').textContent = gpu ? 'Graphics card · ' + (gpu === 'Other' ? 'Model unavailable' : gpu) :
      'Graphics card model, if available';
    if (!result) return;
    preview = select(result, $('place').checked, gpu);
    $('json').textContent = JSON.stringify(preview, null, 2);
    highlight(selected);
  }
  function open() {
    if (dialog.open) return showing;
    state = showing;
    autoReview = false;
    meter.hidden = true;
    const done = !!result;
    const paused = !!active;
    $('title').textContent = done ? 'Review FPS report' : paused ? 'Sample paused' : 'Report low FPS';
    $('description').textContent = done ?
      result.frames + ' frames over ' + fmt(result.durationMs/1000) + ' seconds  ·  ' + result.over50 + ' over 50 ms  ·  ' + result.browser :
      paused ? Math.ceil((runMs-active.elapsed)/1000) + ' seconds of play remaining. Menus and time away are skipped.' :
      'Record 20 seconds of gameplay to see where the game slows down.';
    $('guide').hidden = done || paused;
    $('source').open = false;
    for (const id of ['results', 'source', 'download']) $(id).hidden = !done;
    $('discard').hidden = !(done || paused);
    $('cancel').hidden = done || paused;
    $('start').hidden = done;
    $('start').textContent = paused ? 'Resume sample' : 'Start sample';
    $('note').textContent = done ?
      'Download the file and send it to the person helping you. Nothing is uploaded automatically.' :
      'Includes frame times, browser family, game settings and view direction. No screenshots, names or save data. Nothing is uploaded.';
    if (done) renderPlot();
    options();
    message();
    if (document.pointerLockElement === canvas) document.exitPointerLock();
    dialog.showModal();
    dialog.scrollTop = 0;
    $('title').focus({preventScroll:true});
    return showing;
  }
  function close(next = result ? ready : active ? sampling : idle) {
    state = next;
    if (dialog.open) {
      dialog.close();
      canvas.focus({preventScroll:true});
    }
  }
  function reset() {
    active = result = preview = card = null;
    autoReview = false;
    tick = -1;
    $('place').checked = $('card').checked = false;
    $('json').textContent = $('settings').textContent = $('readout').textContent = '';
    $('plot').replaceChildren();
    message();
    meter.hidden = true;
    meter.classList.remove('jc-complete');
    close(idle);
  }
  function pause() {
    active?.pause();
    meter.hidden = true;
    tick = -1;
  }
  function update(ms, flags, x, z, dir, hour, mode, first, scale, grass, shadow, mirror, limit) {
    // 0 gameplay, 1 pause menu, 2 inactive/panel, 3 returned to title.
    if (flags === 3) { reset(); return idle; }
    if (state === start) { state = sampling; return start; }
    if (state === ready && flags === 1) {
      meter.hidden = true;
      if (autoReview) return open();
    }
    if (state !== sampling) return state;
    if (flags || document.hidden || !document.hasFocus()) {
      if (active.last !== null) pause();
      return state;
    }
    active.frame(ms, x, z, dir, hour, mode, first, scale, grass, shadow, mirror, limit, canvas.width, canvas.height);
    if (active.complete) {
      result = active.summary(build, getBrowser());
      active = null;
      autoReview = true;
      state = ready;
      clock.textContent = 'Sample ready  ·  Esc to review';
      progress.hidden = true;
      meter.classList.add('jc-complete');
      meter.hidden = false;
    } else {
      const tenth = Math.floor(active.elapsed / 100);
      if (tick !== tenth || meter.hidden) {
        tick = tenth;
        const phase = active.elapsed < 10000 ? 'First view' : active.elapsed < 13000 ? 'Turn around once' : 'Second view';
        clock.textContent = active.warmup ? 'Get ready' :
          phase + '  ·  ' + Math.ceil((runMs - active.elapsed) / 1000) + 's';
        progress.hidden = false;
        progress.value = active.elapsed;
        meter.hidden = false;
      }
    }
    return state;
  }

  $('start').addEventListener('click', () => {
    if (!active) active = new Capture();
    tick = -1;
    close(start);
  });
  $('exit').addEventListener('click', () => close());
  $('cancel').addEventListener('click', reset);
  $('discard').addEventListener('click', reset);
  for (const id of ['place','card']) $(id).addEventListener('change', () => {
    message();
    options();
  });
  $('download').addEventListener('click', () => {
    if (!result || !dialog.open) return;
    const a = document.createElement('a');
    let url;
    try {
      // The file is exactly the text on screen, including any redactions.
      const timestamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';
      const file = new Blob([$('json').textContent], {type: 'application/json'});
      url = URL.createObjectURL(file);
      a.href = url;
      a.download = 'JuniperCourt-' + build + '-fps-' + timestamp + '.json';
      document.body.append(a);
      a.click();
      message('Download requested. Look in your browser’s downloads for ' + a.download);
    } catch {
      $('source').open = true;
      message('Download unavailable. Copy the report JSON above into a text file.', true);
    } finally {
      a.remove();
      if (url) setTimeout(() => URL.revokeObjectURL(url), 30000);
    }
  });
  function focusChange() {
    if (state === ready && autoReview) {
      meter.hidden = document.hidden || !document.hasFocus();
    } else pause();
  }
  window.addEventListener('blur', focusChange);
  window.addEventListener('focus', focusChange);
  document.addEventListener('visibilitychange', focusChange);
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  // Keep Unity from handling the same Escape twice or consuming dialog keyboard controls.
  for (const name of ['keydown','keyup','keypress']) window.addEventListener(name, event => {
    if (!dialog.open) return;
    event.stopImmediatePropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      if (name === 'keydown' && !event.repeat) close();
    }
  }, true);
  // A restored page must not silently re-enable optional details.
  $('place').checked = $('card').checked = false;
  canvas.juniperReport = Object.freeze({ open, update });
})();
