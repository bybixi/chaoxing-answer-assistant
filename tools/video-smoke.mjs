// Real Chromium media events and packaged iframe script, with in-process extension messaging.
import {build} from 'esbuild';
import fs from 'node:fs';
import http from 'node:http';
import {spawn} from 'node:child_process';
import path from 'node:path';

const script = fs.readFileSync('.output/chrome-mv3/content-scripts/content.js');
const fixture = await build({
  stdin:{resolveDir:process.cwd(),contents:`
    import {VideoSession} from './shared/videoSession';
    import {advanceChapter,taskStatus} from './entrypoints/content/chapterNav';
    import {chapterKey} from './entrypoints/content/chapterDom';
    const out=document.querySelector('output');
    const trace=[];
    const handlers=new Map();
    let id=0;
    const session=new VideoSession('demo',{active:false,rate:1,muted:true,autoNext:true,mixed:false,completedCount:0},{
      command:(fid,cmd)=>new Promise((resolve,reject)=>{
        const listener=handlers.get(fid);
        if (!listener) return reject(Error('missing player'));
        listener({__zhida:true,type:'VIDEO_CMD',payload:cmd},{},res=>resolve(res.data));
      }),
      status:async()=>({kind:taskStatus(),key:chapterKey()}),
      navigate:async()=>{
        const nav=await advanceChapter();
        if (!nav.ok) {
          out.textContent=trace.join(',')+' count='+session.state.completedCount;
          fetch('/finish');
        }
        return nav;
      },
      emit:state=>{document.title=state.message||''}, save:()=>{}
    });
    window.register=(i,handler)=>handlers.set(i,handler);
    window.report=async(i,m)=>{
      const p=m.payload;
      if(m.type==='VIDEO_HELLO') await session.hello(i,p);
      if(m.type==='VIDEO_ENDED') await session.ended(i,p.instance);
      if(m.type==='VIDEO_STATE') session.update(i,p);
      if(m.type==='VIDEO_GONE') session.gone(i,p.instance);
      return {ok:true,data:{ok:true}};
    };
    window.started=i=>{trace.push('play'+i);out.textContent=trace.join(',')};
    function load(){
      document.querySelector('iframe').src='/ananas/modules/video/?'+(++id);
    }
    document.querySelector('#dct2').onclick=()=>{
      document.querySelector('#dct1').classList.remove('active');
      document.querySelector('#dct2').classList.add('active');
      trace.push('tab');load();
    };
    document.querySelector('#cur3').onclick=()=>{
      document.querySelector('#cur1').classList.remove('posCatalog_active');
      document.querySelector('#cur3').classList.add('posCatalog_active');
      trace.push('chapter');load();
    };
    session.command({action:'start'});load();
  `},bundle:true,write:false,plugins:[{name:'mock-runtime',setup(b){
    b.onResolve({filter:/^#imports$/},()=>({path:'runtime',namespace:'mock'}));
    b.onLoad({filter:/.*/,namespace:'mock'},()=>({contents:'export const browser={};'}));
  }}],
});
const html=`<!DOCTYPE html><meta charset="utf-8"><output></output>
<ul class="prev_ul"><li id="dct1" class="active">视频1</li><li id="dct2">视频2</li></ul>
<div id="cur1" class="posCatalog_select posCatalog_active"><a>第一章</a></div>
<div id="cur2" class="posCatalog_select"><a>无任务</a><i class="catalog_points_yi">0</i></div>
<div id="cur3" class="posCatalog_select"><a>第二章</a><i class="catalog_points_er">2</i></div>
<iframe id="iframe"></iframe><img src="/hold"><script src="/fixture.js"></script>`;
const player=`<!DOCTYPE html><body><script>
 const id=Number(location.search.slice(1));
 window.browser={runtime:{id:'test',getURL:s=>s,onMessage:{addListener:fn=>parent.register(id,fn)},sendMessage:m=>parent.report(id,m)}};
 function attach(){
   const v=document.createElement('video');
   v.muted=true;
   v.onplaying=()=>parent.started(id);
   document.body.appendChild(v);
   setTimeout(()=>{v.src='/sound.wav'},id===3?1000:0);
 }
 if(id===2)setTimeout(attach,700);else attach();
 </script><script src="/content.js"></script>`;
// 600 ms of silent mono PCM. Chrome itself generates playing and ended.
const wav=Buffer.alloc(44+9600);
wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);
wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);
wav.writeUInt32LE(8000,24);wav.writeUInt32LE(16000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);
wav.write('data',36);wav.writeUInt32LE(wav.length-44,40);
let hold;
const server=http.createServer((req,res)=>{
  const url=req.url.split('?')[0];
  if(url==='/hold'){hold=res;return;}
  if(url==='/finish'){hold?.end();res.end();return;}
  if(url==='/sound.wav'){res.setHeader('Content-Type','audio/wav');res.end(wav);return;}
  if(url.endsWith('.js')){res.setHeader('Content-Type','text/javascript');res.end(url==='/fixture.js'?fixture.outputFiles[0].contents:script);return;}
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.end(url==='/'?html:player);
});
server.listen(0,'127.0.0.1',()=>{
  const chrome=spawn(path.join(process.env.ProgramFiles,'Google/Chrome/Application/chrome.exe'),['--headless','--disable-extensions','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--disable-background-networking','--no-first-run','--user-data-dir='+path.resolve('.output/video-profile'),'--dump-dom','http://127.0.0.1:'+server.address().port+'/'],{windowsHide:true,timeout:35000});
  const timeout=setTimeout(()=>hold?.end(),24000);
  let output='';
  chrome.stdout.on('data',chunk=>output+=chunk);
  chrome.on('close',()=>{clearTimeout(timeout);server.close();console.log(output.slice(0,300));
    if(!output.includes('play1,tab,play2,chapter,play3 count=3'))process.exitCode=1;});
});
