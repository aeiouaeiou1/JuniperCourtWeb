'use strict';
const build=JSON.parse(document.getElementById('release').textContent);
const byId=id=>document.getElementById(id);
const canvas=byId('park'), start=byId('start'), state=byId('state');
const bar=byId('progress'), stage=byId('stage'), full=byId('full');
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
async function play(){
  if(failed){location.reload();return;}
  if(active)return;
  active=true;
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
start.addEventListener('click',play);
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
