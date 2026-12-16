import './image-smoke.mjs';
import http from 'node:http';
import fs from 'node:fs';
import {spawn} from 'node:child_process';
import path from 'node:path';
const files=['smoke.html','smoke-quiz.html','.output/chrome-mv3/icon/96.png','.output/chrome-mv3/content-scripts/content.js'];
const server=http.createServer((req,res)=>{
  const f=req.url.slice(1);
  if(!files.includes(f)){res.writeHead(404);return res.end();}
  res.setHeader('Content-Type',f.endsWith('.js')?'text/javascript':f.endsWith('png')?'image/png':'text/html; charset=utf-8');
  res.end(fs.readFileSync(f));
});
server.listen(0,'127.0.0.1',()=>{
  const chrome=spawn(path.join(process.env.ProgramFiles,'Google/Chrome/Application/chrome.exe'),['--headless','--disable-extensions','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--disable-background-networking','--no-first-run','--user-data-dir='+path.resolve('.output/test-profile'),'--virtual-time-budget=15000','--dump-dom','http://127.0.0.1:'+server.address().port+'/smoke.html'],{windowsHide:true,timeout:40000});
  let output='';
  chrome.stdout.on('data',chunk=>output+=chunk);
  chrome.on('close',()=>{console.log(output.slice(0,400));server.close();if(!output.includes('ok,ok,ok,ok,ok 5 BCDAB'))process.exitCode=1;});
});
