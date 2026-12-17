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

it('injects [图N] placeholders for inline multi-formula math questions and stitches small groups over 6 images',()=>{
  document.body.innerHTML=`
    <div class="questionLi" data="7">
      <h3 class="mark_name">7. 设X分布律为
        <img src="https://p.example.org/t1.png">
        <img src="https://p.example.org/t2.png">
        <img src="https://p.example.org/t3.png">
      </h3>
      <div class="stem_answer">
        <div class="answerBg"><span class="num_option" data="A">A</span><div class="answer_p">P(Z=0)=<img src="https://p.example.org/half.png">, P(Z=1)=<img src="https://p.example.org/half.png"></div></div>
        <div class="answerBg"><span class="num_option" data="C">C</span><div class="answer_p">P(Z=0)=<img src="https://p.example.org/1_4.png">, P(Z=1)=<img src="https://p.example.org/3_4.png"></div></div>
        <div class="answerBg"><span class="num_option" data="D">D</span><div class="answer_p">P(Z=0)=<img src="https://p.example.org/3_4.png">, P(Z=1)=<img src="https://p.example.org/1_4.png"></div></div>
      </div>
    </div>
  `;
  const fakeCtx = {
    fillStyle: '',
    strokeStyle: '',
    font: '',
    textBaseline: '',
    fillRect: vi.fn(),
    fillText: vi.fn(),
    drawImage: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(fakeCtx as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,iVBORw0KGgo=');
  document.querySelectorAll('img').forEach((img) => {
    Object.defineProperty(img, 'complete', { value: true, configurable: true });
    Object.defineProperty(img, 'naturalWidth', { value: 40, configurable: true });
    Object.defineProperty(img, 'naturalHeight', { value: 30, configurable: true });
    Object.defineProperty(img, 'currentSrc', { value: img.getAttribute('src'), configurable: true });
  });

  const parsed = parseAllExamQuestions()[0];
  const enriched = withRenderedImages(parsed.data, parsed.element);

  // 1) 行内公式位置注入 [图1]/[图2]，同 URL 复用的选项 A 也准确标注两个 [图1]
  expect(enriched.stem).toContain('[图1]');
  expect(enriched.stem).toContain('[图3]');
  expect(enriched.options[0].text).toBe('P(Z=0)= [图1] , P(Z=1)= [图1]');
  expect(enriched.options[1].text).toBe('P(Z=0)= [图1] , P(Z=1)= [图2]');
  expect(enriched.options[2].text).toBe('P(Z=0)= [图1] , P(Z=1)= [图2]');

  // 2) 总计 8 张小公式图（>6）触发同区域自动拼图：题干 3→1，C 2→1，D 2→1，合计压缩为 4 张
  expect(enriched.imgUrls).toHaveLength(1);
  expect(enriched.imgUrls[0]).toMatch(/^data:image\/png;base64,/);
  expect(enriched.options[1].imgUrls).toHaveLength(1);
  expect(enriched.options[2].imgUrls).toHaveLength(1);
});
