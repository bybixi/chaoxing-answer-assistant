import fs from 'node:fs';
fs.writeFileSync('smoke.html','<div id=output>waiting</div><iframe src=smoke-quiz.html></iframe>');
  const questions='<meta charset="utf-8"><style>.font-cxsecret{font-family:font-cxsecret,sans-serif}</style>'+Array.from({length:5},(_,i)=>{
    const id=100+i;
    const body=k=>i?'<img src=".output/chrome-mv3/icon/96.png">':'测试文字'+k;
    const rows=Array.from('ABCD',k=>'<li onclick="addChoice(this);" class="font-cxsecret before-after"><label class="fl before"><span class="num_option" data="'+k+'" name="answer'+id+'">'+k+'</span></label><a class="fl after">'+body(k)+'</a></li>').join('');
    return '<div class="singleQuesId" id="question'+id+'"><div class="TiMu newTiMu" data="0"><div class="Zy_TItle clearfix"><div class="font-cxsecret fontLabel"><span>【单选题】</span><p>'+body('题干')+'</p></div></div><div class="clearfix"><ul class="Zy_ulTop w-top fl">'+rows+'</ul><input type="hidden" id="answer'+id+'"></div></div></div>';
  }).join('');
  fs.writeFileSync('smoke-quiz.html',questions+`<script>
  const out=parent.document.getElementById('output');
  onerror=msg=>out.textContent=msg;
  onunhandledrejection=e=>out.textContent=String(e.reason);
  let handler;const sizes=[];
  function addChoice(row){
    const key=row.querySelector('span');
    document.getElementById(key.getAttribute('name')).value=key.getAttribute('data');
  }
  window.browser={runtime:{id:'test',getURL:s=>s,onMessage:{addListener:fn=>handler=fn},sendMessage:async m=>{
    if(m.type==='ANSWER_ONE'){
      const q=m.payload.question;
      const imgs=[...q.imgUrls,...q.options.flatMap(o=>o.imgUrls)];
      sizes.push(q.options.map(o=>o.key).join('')==='ABCD' && imgs.length===5 && imgs.every(u=>u.startsWith('data:image/png;base64,'))?'ok':'bad');
      out.textContent=sizes.join(',');
      return {ok:true,data:{answer:{questionId:q.id,selections:['BCDAB'[Number(q.id)-100]]}}};
    }
    if(m.type==='ENGINE_STATE' && !m.payload.active) out.textContent=sizes.join(',')+' '+m.payload.done+' '+[...document.querySelectorAll('input')].map(e=>e.value).join('');
    return {ok:true,data:{ok:true}};
  }},storage:{local:{get:async()=>({settings:{enabled:true,minGapMs:0,maxGapMs:0}})},onChanged:{addListener(){}}}};
  onload=()=>handler({__zhida:true,type:'CMD_START'}, {},()=>{});
  </script><script src=".output/chrome-mv3/content-scripts/content.js"></script>`);
