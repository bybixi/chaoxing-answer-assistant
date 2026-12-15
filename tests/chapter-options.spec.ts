// @vitest-environment happy-dom
import {it,expect} from 'vitest';
import {isExamStylePage,parseAllExamQuestions} from '../entrypoints/content/parse/exam';
import {fillExamChoice} from '../entrypoints/content/fill/exam';
import {validateAnswer} from '../shared/ai/validate';

it('章节测验 TiMu.data 复用 0 时保留五题、20 个选项及各自的答案域', async()=>{
  document.body.innerHTML=Array.from({length:5},(_,i)=>{
    const id=900+i;
    const content=(k:string)=>i?'<img src="http://p.ananas.chaoxing.com/star3/origin/'+id+k+'">':'内容'+k;
    const rows=['A','B','C','D'].map(k=>'<li class="font-cxsecret before-after" onclick="addChoice(this);"><label class="fl before"><span class="num_option choice'+id+'" name="answer'+id+'" data="'+k+'">'+k+'</span></label><a class="fl after">'+content(k)+'</a><div class="clear"></div></li>').join('');
    return '<div class="singleQuesId" id="question'+id+'"><div class="TiMu newTiMu" data="0"><div class="Zy_TItle clearfix"><i>'+ (i+1) +'</i><div class="clearfix font-cxsecret fontLabel"><span class="newZy_TItle">【单选题】</span><p>'+content('stem')+'</p></div></div><div class="clearfix"><ul class="Zy_ulTop w-top fl">'+rows+'</ul><input type="hidden" id="answer'+id+'"><input type="hidden" id="answertype'+id+'"></div></div></div>';
  }).join('');
  expect(isExamStylePage()).toBe(true);
  const list=parseAllExamQuestions();
  expect(list.map(p=>p.data.id)).toEqual(['900','901','902','903','904']);
  for(const [i,p] of list.entries()){
    expect(p.data.type).toBe('single');
    expect(p.data.options.map(o=>o.key)).toEqual(['A','B','C','D']);
    expect(p.data.imgUrls.length).toBe(i?1:0);
    expect(p.data.options.map(o=>o.imgUrls.length)).toEqual(Array(4).fill(i?1:0));
    expect(p.answerInput?.id).toBe('answer'+(900+i));
    const target='BCDAB'[i];
    expect(validateAnswer(p.data,{questionId:p.data.id,selections:[target]}).ok).toBe(true);
    p.element.querySelectorAll('li').forEach(li=>{
      li.removeAttribute('onclick');
      li.onclick=()=>{p.answerInput!.value=li.querySelector('span')!.getAttribute('data')!};
    });
    expect((await fillExamChoice(p,[target])).ok).toBe(true);
  }
  expect(list.map(p=>p.answerInput!.value).join('')).toBe('BCDAB');
});
