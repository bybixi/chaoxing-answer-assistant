// @vitest-environment happy-dom
import {it,expect,vi,afterEach} from 'vitest';
import {extractImages,withRenderedImages} from '../entrypoints/content/parse/images';
import {fetchImagesAsDataUrls} from '../shared/imageFetch';
import {parseAllExamQuestions} from '../entrypoints/content/parse/exam';
afterEach(()=>{vi.unstubAllGlobals();document.body.innerHTML='';document.head.innerHTML='';});
it('uses the frame base URL, lazy sources and HTTPS for course CDN',()=>{
  document.head.innerHTML='<base href="https://mooc1.chaoxing.com/work/">';
  document.body.innerHTML='<img src="blank.gif" data-src="../a.png"><img src="" data-original="//p.example.org/b.png"><img src="http://p.cldisk.com/q.png?token=abc"><img src="javascript:void(0)">';
  expect(extractImages(document.body)).toEqual(['https://mooc1.chaoxing.com/a.png','https://p.example.org/b.png','https://p.cldisk.com/q.png?token=abc']);
});
it('keeps protected images for the worker and avoids confusing options with the stem',()=>{
  document.body.innerHTML='<div class="questionLi" data="1"><h3 class="mark_name">【单选题】<img src="https://p.example.org/1"></h3><div class="answerBg"><img src="https://p.example.org/2"></div></div>';
  const p=parseAllExamQuestions()[0];
  const q=withRenderedImages(p.data,p.element);
  expect(q.imgUrls).toEqual(['https://p.example.org/1']);
  expect(q.options[0].imgUrls).toEqual(['https://p.example.org/2']);
});
it('reports denied downloads without exposing signed paths',async()=>{
  vi.stubGlobal('fetch',async()=>new Response(null,{status:403}));
  const report=vi.fn();
  expect(await fetchImagesAsDataUrls(['https://p.example.org/a?secret=x'],report)).toEqual([]);
  expect(report).toHaveBeenCalledWith('p.example.org HTTP 403');
});
it('rejects a login page even with misleading image headers',async()=>{
  vi.stubGlobal('fetch',async()=>new Response('<html>login</html>',{headers:{'Content-Type':'image/jpeg'}}));
  expect(await fetchImagesAsDataUrls(['https://p.example.org/a'])).toEqual([]);
});
