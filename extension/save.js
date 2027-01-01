import {identify,groupTabs,pinOrigins,pinTabs,allowed,inspectImage,format} from './core.js';

const $ = id=>document.getElementById(id);
const directoryMode = {mode:'readwrite'};
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
const manifest=chrome.runtime.getManifest();
const registered=[...(manifest.host_permissions||[]),...(manifest.optional_host_permissions||[])];
const pinsAvailable=pinOrigins.every(origin=>registered.includes(origin));
$('version').textContent='v'+manifest.version;
let folder, running=false, controller;
const db = await new Promise((resolve,reject)=>{
  const req=indexedDB.open('refs',1);
  req.onupgradeneeded=()=>req.result.createObjectStore('prefs');
  req.onsuccess=()=>resolve(req.result);
  req.onerror=()=>reject(req.error);
});
function pref(key,value) {
  return new Promise((resolve,reject)=>{
    const store=db.transaction('prefs',value===undefined?'readonly':'readwrite').objectStore('prefs');
    const req=value===undefined?store.get(key):store.put(value,key);
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error);
  });
}
function displayFolder() {
  $('folder').textContent=folder?folder.name:'Choose Desktop → refs';
  $('choose').textContent=folder?'Change':'Choose folder';
}
async function pick() {
  const dir=await showDirectoryPicker({id:'refs',startIn:folder||'desktop',...directoryMode});
  await pref('folder',dir);
  folder=dir;
  displayFolder();
}
function message(e) {
  if (e.name!=='AbortError') $('notice').textContent=e.message;
}
$('choose').onclick=()=>pick().catch(message);
$('includeCivitai').onchange=async()=>{
  try{
    await pref('civitai',$('includeCivitai').checked);
    await scan();
  }catch(e){message(e);}
};
$('pins').onchange=async()=>{
  try {
    if ($('pins').checked) {
      if(!pinsAvailable)throw Error('Reload RefSweep in opera://extensions, then reopen RefSweep to enable Hungarian pins.');
      const granted=await chrome.permissions.request({origins:pinOrigins});
      $('pins').checked=granted;
      $('notice').textContent=granted?'Pinterest enabled. Untick Civitai to save pins only.':'Pinterest access was not granted. Tick Pinterest to try again.';
    }else $('notice').textContent='Pinterest is off.';
    await pref('pins',$('pins').checked);
    await scan();
  } catch(e) { $('pins').checked=false; message(e); await scan(); }
};
async function scan(){
  const {windowId}=await chrome.tabs.getCurrent();
  const pins=$('pins').checked;
  const civitai=$('includeCivitai').checked;
  const url=civitai?['https://civitai.red/images/*']:[];
  if(pins)url.push(...pinTabs);
  const tabs=url.length?await chrome.tabs.query({windowId,url}):[];
  const groups=groupTabs(tabs,pins);
  const c=groups.filter(g=>g.site==='civitai').length;
  const total=groups.reduce((n,g)=>n+g.tabs.length,0);
  $('civitai').textContent=civitai?c:'Off';
  $('pinterest').textContent=pins?groups.length-c:'Off';
  const duplicates=total-groups.length;
  $('summary').textContent=!url.length?'Select at least one site below.':total+' matching tab'+(total===1?'':'s')+' · '+
    groups.length+' unique ID'+(groups.length===1?'':'s')+' · '+duplicates+' duplicate'+(duplicates===1?'':'s');
  $('go').textContent='Save '+groups.length+' reference'+(groups.length===1?'':'s');
  $('go').disabled=groups.length===0;
  $('test').disabled=running||groups.length===0;
  return {groups,windowId};
}

async function current(tab,job,windowId) {
  const t=await chrome.tabs.get(tab.id);
  const key=identify(t.pendingUrl||t.url,true);
  if(t.windowId!==windowId || key?.site!==job.site || key.id!==job.id) throw Error('Tab moved or changed');
  return t;
}
async function locate(tab,job,windowId,signal) {
  const first=await current(tab,job,windowId);
  if (first.discarded) throw Error('Sleeping tab — open it and retry');
  const expectedHost=new URL(first.url).hostname;
  const until=Date.now()+(first.status==='loading'?12000:2000);
  let reason;
  do {
    signal.throwIfAborted();
    const [frame]=await chrome.scripting.executeScript({target:{tabId:tab.id},func:inspectImage,args:[job.site,job.id,expectedHost]});
    const result=frame?.result;
    if(result?.urls) {
      const urls=result.urls.filter(s=>allowed(s,job.site));
      if(!urls.length){
        let host='';
        try{host=new URL(result.urls[0]).hostname;}catch{}
        throw Error('Unsupported image host'+(host?' · '+host:''));
      }
      return urls;
    }
    reason=result?.error||'Page unavailable';
    if(reason!=='No loaded main image')break;
    await pause(500);
  } while(Date.now()<until);
  throw Error(reason);
}

async function validateImage(blob) {
  if(blob.size>100*1024*1024)throw Error('Image over 100 MB');
  const ext=format(new Uint8Array(await blob.slice(0,32).arrayBuffer()));
  const img=await createImageBitmap(blob,{resizeWidth:1,resizeHeight:1}).catch(()=>null);
  if(!img)throw Error('Image could not be decoded');
  img.close();
  return {blob,ext};
}

// Requests from an extension and from the original page use different HTTP
// cache partitions. The page fallback uses normal CORS and only the loaded img.
async function pageCopy(src) {
  const image=[...document.images].find(img=>(img.currentSrc||img.src)===src && img.complete && img.naturalWidth);
  if(!image)return {error:'No longer displayed'};
  try{
    const r=await fetch(src,{cache:'force-cache',credentials:'same-origin',signal:AbortSignal.timeout(20000)});
    if(!r.ok)return {error:'HTTP '+r.status};
    if(Number(r.headers.get('Content-Length'))>24*1024*1024)return {error:'Over 24 MB'};
    const blob=await r.blob();
    if(blob.size>24*1024*1024)return {error:'Over 24 MB'};
    const data=await new Promise((resolve,reject)=>{
      const reader=new FileReader();
      reader.onload=()=>resolve(reader.result.split(',')[1]);
      reader.onerror=()=>reject(reader.error);
      reader.readAsDataURL(blob);
    });
    return {data,url:r.url,kind:blob.type,size:blob.size};
  }catch(e){return {error:e.message};}
}
async function download(url,signal,tab,job,windowId) {
  const host=new URL(url).hostname;
  let issue;
  try{
    const res=await fetch(url,{signal:AbortSignal.any([signal,AbortSignal.timeout(30000)]),
      credentials:'omit',referrerPolicy:'no-referrer',redirect:'follow'});
    if(!allowed(res.url,job.site,res.redirected))throw Error('Unexpected image server');
    if(!res.ok)throw Error('HTTP '+res.status);
    if(Number(res.headers.get('content-length'))>100*1024*1024)throw Error('Image over 100 MB');
    const image=await validateImage(await res.blob());
    return {...image,source:host+(res.redirected?' via redirect':'')};
  }catch(e){
    signal.throwIfAborted();
    issue=e.message;
  }
  await current(tab,job,windowId);
  const [frame]=await chrome.scripting.executeScript({target:{tabId:tab.id},func:pageCopy,args:[url]});
  signal.throwIfAborted();
  const result=frame?.result;
  if(!result?.data||!allowed(result.url,job.site,true)){
    const reason=result?.error || (result?.url ? new URL(result.url).hostname+' '+result.kind+' '+result.size : 'No image');
    throw Error(host+' · '+issue+' · tab: '+reason);
  }
  const image=await validateImage(new Blob([Uint8Array.fromBase64(result.data)]));
  return {...image,source:host+' via tab'};
}

async function writeFile(dir,name,blob,signal) {
  let handle;
  try {handle=await dir.getFileHandle(name);}
  catch(e){if(e.name!=='NotFoundError')throw e;}
  if(handle)return false;
  signal.throwIfAborted();
  handle=await dir.getFileHandle(name,{create:true});
  if((await handle.getFile()).size)return false;
  let writer;
  try {
    writer=await handle.createWritable();
    await writer.write(blob);
    await writer.close();
    if((await handle.getFile()).size!==blob.size)throw Error('Size check failed');
    return true;
  } catch(e) {
    await writer?.abort().catch(()=>{});
    if((await handle.getFile()).size===0)await dir.removeEntry(name).catch(()=>{});
    throw e;
  }
}
async function save(job,windowId,signal,testOnly=false) {
  let error;
  for(const tab of [...job.tabs].sort((a,b)=>Number(a.discarded)-Number(b.discarded))){
    let urls;
    try{urls=await locate(tab,job,windowId,signal);}
    catch(e){error=e;continue;}
    for(const url of urls.slice(0,4)){
      signal.throwIfAborted();
      let image;
      try{image=await download(url,signal,tab,job,windowId);}
      catch(e){error=e;continue;}
      await current(tab,job,windowId);
      signal.throwIfAborted();
      const name=job.stem+'.'+image.ext;
      if(testOnly)return name+' · '+Math.ceil(image.blob.size/1024)+' KB · '+image.source;
      return await writeFile(folder,name,image.blob,signal)?image.ext.toUpperCase():null;
    }
  }
  throw error||Error('No matching image');
}
function report(job,result,detail){
  const row=document.createElement('li');
  row.dataset.result=result;
  const status=document.createElement('span');
  status.textContent=detail;
  if(result==='failed'){
    const visit=document.createElement('button');
    visit.textContent=job.stem;
    visit.title='Go to this tab';
    visit.onclick=async()=>{
      const {windowId}=await chrome.tabs.getCurrent();
      for (const original of job.tabs) {
        try {
          const tab=await current(original,job,windowId);
          await chrome.tabs.update(tab.id,{active:true});
          return;
        } catch {}
      }
      status.textContent='Tab closed, moved or changed';
    };
    row.append(visit,status);
    $('report').prepend(row);
  } else {
    row.append(job.stem,status);
    $('report').append(row);
  }
}
async function batch(signal){
  const {groups,windowId}=await scan();
  if(!groups.length)return;
  $('report').replaceChildren();
  const progress=$('progress');
  progress.max=groups.length;
  progress.value=0;
  progress.hidden=false;
  const known=new Set();
  for await (const name of folder.keys()){
    signal.throwIfAborted();
    if(/^(civitai|pinterest)-\d+\.(jpe?g|png|gif|webp|avif)$/i.test(name))known.add(name.split('.')[0].toLowerCase());
  }
  let saved=0,skipped=0,failed=0;
  const update=()=>{
    progress.value=saved+skipped+failed;
    $('notice').textContent=(signal.aborted?'Stopped':progress.value===groups.length?'Finished':'Saving')+
      ' · '+saved+' saved · '+skipped+' already present · '+failed+' failed';
  };
  update();
  const queue=groups.slice();
  async function runner(){
    while(queue.length&&!signal.aborted){
      const job=queue.shift();
      try{
        const type=known.has(job.stem)?null:await save(job,windowId,signal);
        if(type){saved++;report(job,'saved','Saved · '+type);}
        else{skipped++;report(job,'skipped','Already present');}
      }catch(e){
        if(signal.aborted)break;
        failed++;report(job,'failed',e.message);
      }
      update();
    }
  }
  await Promise.all([runner(),runner(),runner()]);
  update();
}
async function run(testOnly=false){
  if(running)return;
  running=true;
  controller=new AbortController();
  $('go').hidden=true;
  $('cancel').hidden=false;
  for(const id of ['refresh','choose','includeCivitai','pins','test'])$(id).disabled=true;
  try{
    if(testOnly){
      $('notice').textContent='Checking first image…';
      const {groups,windowId}=await scan();
      if(!groups.length)throw Error('No matching tabs');
      $('notice').textContent='Test passed · '+await save(groups[0],windowId,controller.signal,true);
      return;
    }
    if(!folder)await pick();
    if(await folder.requestPermission(directoryMode)!=='granted')throw Error('Choose a folder with write access.');
    await navigator.locks.request('refs-save',{ifAvailable:true},async lock=>{
      if(!lock)throw Error('A batch is running in another window.');
      await batch(controller.signal);
    });
  }catch(e){
    if(controller.signal.aborted)$('notice').textContent=testOnly?'Test stopped':'Stopped';
    else message(e);
  }
  finally{
    running=false;
    $('go').hidden=false;
    $('cancel').hidden=true;
    for(const id of ['refresh','choose','includeCivitai','pins'])$(id).disabled=false;
    $('test').disabled=$('go').disabled;
  }
}
$('go').onclick=()=>run();
$('test').onclick=()=>run(true);
$('cancel').onclick=()=>controller?.abort();
$('refresh').onclick=()=>scan().catch(message);
folder=await pref('folder');
displayFolder();
$('includeCivitai').checked=(await pref('civitai'))!==false;
$('pins').checked=pinsAvailable&&!!(await pref('pins'))&&await chrome.permissions.contains({origins:pinOrigins});
if(!pinsAvailable)$('notice').textContent='Reload RefSweep in opera://extensions, then reopen RefSweep to enable Hungarian pins.';
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&!running)scan().catch(message);});
await scan().catch(message);

