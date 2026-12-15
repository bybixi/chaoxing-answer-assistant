import type { Question } from '../../../shared/types/question';

function source(img: HTMLImageElement): string {
  const attrs = ['data-original','data-src','data-lazy-src','data-actualsrc','_src'];
  const candidates = [...attrs.map(a => img.getAttribute(a)),img.currentSrc,img.getAttribute('src')];
  for (const candidate of candidates) {
    const value = candidate?.trim();
    if (!value || value.startsWith('#')) continue;
    if (/^data:image\//i.test(value)) return value;
    try {
      const base = img.baseURI || document.baseURI;
      const url = new URL(value.startsWith('//') ? 'https:' + value : value,
        /^https?:/i.test(base) ? base : undefined);
      if (url.protocol === 'blob:' && url.origin === location.origin) return url.href;
      if (!/^https?:$/.test(url.protocol) || url.username || url.password) continue;
      if (/(^|\.)(chaoxing\.com(\.cn)?|chaoxing\.cn|cldisk\.com)$/i.test(url.hostname))
        url.protocol = 'https:';
      return url.href;
    } catch { /* try the next DOM source */ }
  }
  return '';
}

export function extractImages(el: HTMLElement): string[] {
  return [...new Set(Array.from(el.querySelectorAll('img'), source).filter(Boolean))];
}

// Only read already rendered question images. Cross-origin canvases may be
// protected by the browser; leave their URLs for the extension worker.
function visualText(node: HTMLElement | null): string | undefined {
  if (!node || node.querySelector('img') || !node.innerText?.trim()) return;
  const style = getComputedStyle(node);
  if (!style.fontFamily.includes('font-cxsecret') || !document.fonts?.check('24px font-cxsecret')) return;
  const text = node.innerText.trim();
  if (text.length > 600) return;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const font = '32px ' + style.fontFamily;
  ctx.font = font;
  const lines = [''];
  for (const ch of text) {
    if (ch === '\n' || ctx.measureText(lines[lines.length-1]+ch).width > 1400) lines.push('');
    if (ch !== '\n') lines[lines.length-1] += ch;
  }
  canvas.width = Math.ceil(Math.max(...lines.map(line=>ctx.measureText(line).width))) + 32;
  canvas.height = lines.length * 48 + 16;
  ctx.fillStyle = 'white';
  ctx.fillRect(0,0,canvas.width,canvas.height);
  ctx.font = font;
  ctx.fillStyle = 'black';
  lines.forEach((line,i)=>ctx.fillText(line,16,42+i*48));
  return canvas.toDataURL('image/png');
}

export function withRenderedImages(q: Question, el: HTMLElement): Question {
  if (el.matches('.TiMu') && el.closest('.singleQuesId') && el.querySelector('.font-cxsecret')) {
    const stem = visualText(el.querySelector('.Zy_TItle .fontLabel'));
    const rows = [...el.querySelectorAll<HTMLElement>('.Zy_ulTop > li')];
    const options = q.options.map(o=>{
      const row = rows.find(r=>r.querySelector('.num_option')?.getAttribute('data')===o.key);
      const image = row?.classList.contains('font-cxsecret') && visualText(row.querySelector('a.after'));
      return image ? {...o,text:'',imgUrls:[image]} : o;
    });
    q = {...q,options,...(stem ? {stem:'题干见附图',imgUrls:[stem]} : {})};
  }
  const wanted = new Set([...q.imgUrls,...q.options.flatMap(o => o.imgUrls)]);
  if (!wanted.size || wanted.size > 6) return q;
  const cache = new Map<string,string>();
  for (const img of el.querySelectorAll('img')) {
    const url = source(img);
    if (!wanted.has(url) || cache.has(url) || url.startsWith('data:') ||
        !img.complete || img.naturalWidth < 2 || img.naturalHeight < 2) continue;
    try {
      const current = new URL(img.currentSrc || img.src, img.baseURI);
      if (current.protocol === 'http:' && url.startsWith('https:')) current.protocol = 'https:';
      if (current.href !== url) continue;
      const canvas = document.createElement('canvas');
      const scale = Math.min(1,2048 / Math.max(img.naturalWidth,img.naturalHeight));
      canvas.width = Math.ceil(img.naturalWidth * scale);
      canvas.height = Math.ceil(img.naturalHeight * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;
      ctx.drawImage(img,0,0,canvas.width,canvas.height);
      const data = canvas.toDataURL('image/png');
      if (data.startsWith('data:image/png;base64,') && data.length < 5_500_000) cache.set(url,data);
    } catch { /* security policy or incomplete decode: use SW */ }
  }
  const replace = (url:string) => cache.get(url) ?? url;
  return {...q,imgUrls:q.imgUrls.map(replace),
    options:q.options.map(o=>({...o,imgUrls:o.imgUrls.map(replace)}))};
}
