'use strict';
const build=JSON.parse(document.getElementById('release').textContent);
const byId=id=>document.getElementById(id);
const canvas=byId('park'), start=byId('start'), state=byId('state');
const bar=byId('progress'), stage=byId('stage'), full=byId('full');
const hint=byId('hint'), title=byId('start-label');
let player=null, active=false, failed=false;
const parts=build.files, totals=parts.map(()=>0);
const niceSize=amount=>Math.round(amount/1e6)+' MB';
const total=parts.reduce((sum,x)=>sum+x.bytes,0);
state.textContent=niceSize(total)+' first download';
function progress(value,message,sub){
  bar.value=Math.min(100,Math.max(bar.value,value));
  title.textContent=message;
  state.textContent=sub;
}
function fail(message) {
  if(failed)return;
  failed=true;
  console.error(message);
  document.body.classList.remove('running','busy');
  document.body.classList.add('failed');
  hint.hidden=true;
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
      const resp=await fetch(item.file,{cache:attempt?'reload':'default',signal:control.signal});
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
      return new Blob([bytes]);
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
  }
  progress(79,'Unpacking','Preparing the world');
  // GitHub Pages cannot set a custom Content-Encoding for Unity files. Use the
  // browser's streaming decoder, or let Unity decompress the original marked bytes.
  const values={};
  for(const [name,items] of Object.entries(groups)){
    let blob=new Blob(items,{type:'application/octet-stream'});
    if(typeof DecompressionStream==='function'){
      blob=await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).blob();
      if(blob.size!==build.expanded[name])throw Error('Incomplete game data. Please reload.');
    }
    values[name]=blob;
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
  const urls=[];
  try{
    checkBrowser();
    const [game]=await Promise.all([fetchGame(),attachLoader()]);
    if(failed)return;
    const config={
      ...build.unity,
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
      const url=URL.createObjectURL(value);
      config[key]=url;urls.push(url);delete game[key];
    }
    progress(82,'Starting','Starting Unity');
    player=await createUnityInstance(canvas,config,n=>{
      if(!failed)progress(82+17*n,'Starting',n<.9?'Starting Unity':'Loading Juniper Court');
    });
    if(failed)return;
    progress(100,'Ready','');
    document.body.classList.remove('busy');
    document.body.classList.add('running');
    canvas.focus({preventScroll:true});
    mouseUI();
  }catch(e){fail(e.message || 'Please try again.');}
  finally{for(const url of urls)URL.revokeObjectURL(url);}
}
// Keep gameplay capture separate from free-cursor windows such as Mail.
// The Web player polls this each frame. A different lock ID discards only
// the first mouse delta after a genuine release or focus change.
let mouseWanted=false, lockId=1, lastLock=false, pendingUntil=0, captureDenied=false;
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
    if(ownsMouse() || performance.now()<pendingUntil)return;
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
  if(document.activeElement!==canvas)canvas.focus({preventScroll:true});
  if(event.button===0 && mouseWanted && !ownsMouse()){
    if(canvas.requestPointerLock)canvas.requestPointerLock();
    else lockFailed();
  }
  const audio=player.Module?.WEBAudio?.audioContext;
  if(audio && audio.state==='suspended')audio.resume().catch(()=>{});
}
start.addEventListener('click',play);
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
