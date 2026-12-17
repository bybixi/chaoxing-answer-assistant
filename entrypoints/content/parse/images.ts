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

const MAX_RENDERED_IMAGES = 24;
const STITCH_THRESHOLD = 6;
const MAX_STITCH_WIDTH = 2048;

/** 当同一题干/选项内嵌多张行内公式图且伴随文字时，在原位置注入 [图1]/[图2] 占位符，避免公式错位 */
function textWithImagePlaceholders(
  container: Element | null,
  urls: string[],
  stripSelector: string,
  trimLeadingNumber = false,
): string | undefined {
  if (!container || !urls.length) return;
  const imgNodes = container.querySelectorAll('img');
  if (imgNodes.length < 2) return;
  const clone = container.cloneNode(true) as HTMLElement;
  if (stripSelector) clone.querySelectorAll(stripSelector).forEach((n) => n.remove());
  const indexByUrl = new Map(urls.map((u, i) => [u, i + 1]));
  let replaced = 0;
  clone.querySelectorAll('img').forEach((img) => {
    const idx = indexByUrl.get(source(img as HTMLImageElement));
    if (!idx) return;
    replaced++;
    img.replaceWith(document.createTextNode(` [图${idx}] `));
  });
  if (replaced < 2) return;
  let text = (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (trimLeadingNumber) text = text.replace(/^\s*\d+\s*[.、．]?\s*/, '').trim();
  // 纯图片组（去掉占位符后没有实际文字）不改写正文，保留纯图选项语义
  if (!text.replace(/\[图\d+\]/g, '').trim()) return;
  return text;
}

/** 将同一区域（题干或单个选项）的多张已解码小公式图横向拼成一张带 [图1]/[图2] 标签的复合图 */
function stitchGroupImages(urls: string[], imgsByUrl: Map<string, HTMLImageElement>): string | null {
  if (urls.length < 2) return null;
  const items: Array<{ img: HTMLImageElement; w: number; h: number; label: string }> = [];
  for (let i = 0; i < urls.length; i++) {
    const img = imgsByUrl.get(urls[i]);
    if (!img || !img.complete || img.naturalWidth < 2 || img.naturalHeight < 2) return null;
    if (img.naturalWidth > 900 || img.naturalHeight > 450) return null;
    const scale = Math.min(1, 320 / Math.max(img.naturalHeight, 1));
    items.push({
      img,
      w: Math.max(24, Math.ceil(img.naturalWidth * scale)),
      h: Math.max(20, Math.ceil(img.naturalHeight * scale)),
      label: `[图${i + 1}]`,
    });
  }
  const pad = 12;
  const gap = 16;
  const labelH = 22;
  const rows: Array<typeof items> = [];
  let row: typeof items = [];
  let rowW = pad;
  for (const item of items) {
    const cellW = Math.max(item.w, 48);
    if (row.length > 0 && rowW + cellW + gap + pad > MAX_STITCH_WIDTH) {
      rows.push(row);
      row = [item];
      rowW = pad + cellW;
    } else {
      row.push(item);
      rowW += (row.length > 1 ? gap : 0) + cellW;
    }
  }
  if (row.length) rows.push(row);

  let totalW = 0;
  let totalH = pad;
  const rowHeights: number[] = [];
  for (const r of rows) {
    const w = pad * 2 + r.reduce((acc, it, idx) => acc + Math.max(it.w, 48) + (idx > 0 ? gap : 0), 0);
    const h = labelH + Math.max(...r.map((it) => it.h)) + pad;
    totalW = Math.max(totalW, w);
    rowHeights.push(h);
    totalH += h;
  }
  if (totalW < 2 || totalH < 2 || totalW > MAX_STITCH_WIDTH || totalH > 2048) return null;

  try {
    const canvas = document.createElement('canvas');
    canvas.width = totalW;
    canvas.height = totalH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, totalW, totalH);
    ctx.font = 'bold 13px sans-serif';
    ctx.textBaseline = 'top';

    let y = pad;
    rows.forEach((r, ri) => {
      let x = pad;
      for (let i = 0; i < r.length; i++) {
        const it = r[i];
        const cellW = Math.max(it.w, 48);
        ctx.fillStyle = '#1d4ed8';
        ctx.fillText(it.label, x, y + 2);
        ctx.drawImage(it.img, x, y + labelH, it.w, it.h);
        if (i < r.length - 1) {
          ctx.strokeStyle = '#cbd5e1';
          ctx.beginPath();
          ctx.moveTo(x + cellW + gap / 2, y);
          ctx.lineTo(x + cellW + gap / 2, y + rowHeights[ri] - pad);
          ctx.stroke();
        }
        x += cellW + gap;
      }
      y += rowHeights[ri];
    });
    const data = canvas.toDataURL('image/png');
    return data.startsWith('data:image/png;base64,') && data.length < 4_500_000 ? data : null;
  } catch {
    /* 跨域图片触发画布污染时回退为由 SW 逐张抓取 */
    return null;
  }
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

  // 为含多张行内公式图的题干和选项注入 [图1]/[图2] 位置占位符，确保视觉模型不会看错公式顺序
  const stemEl = el.querySelector('.mark_name, .Zy_TItle');
  const nextStem = textWithImagePlaceholders(stemEl, q.imgUrls, '.colorShallow', true);
  const optRows = Array.from(
    el.querySelectorAll<HTMLElement>('.Zy_ulTop > li, .Zy_ulBottom > li, .answerBg, .stem_answer li, .stem_answer .answerItem'),
  );
  const nextOptions = q.options.map((o) => {
    if (!o.imgUrls.length || !o.text) return o;
    const row = optRows.find((r) => {
      const keyNode = r.querySelector('.num_option[data], .num_option_dx[data], .num_option, .num_option_dx');
      const k = (keyNode?.getAttribute('data') || keyNode?.textContent || '').trim().toUpperCase();
      return k === o.key.toUpperCase();
    });
    const container = row?.querySelector('.answer_p') ?? row ?? null;
    const nextText = textWithImagePlaceholders(container, o.imgUrls, '.num_option, .num_option_dx', false);
    return nextText ? { ...o, text: nextText } : o;
  });
  q = { ...q, ...(nextStem ? { stem: nextStem } : {}), options: nextOptions };

  const totalCount = q.imgUrls.length + q.options.reduce((sum, o) => sum + o.imgUrls.length, 0);
  const wanted = new Set([...q.imgUrls,...q.options.flatMap(o => o.imgUrls)]);
  if (!wanted.size || totalCount > MAX_RENDERED_IMAGES) return q;

  const imgsByUrl = new Map<string, HTMLImageElement>();
  const cache = new Map<string,string>();
  for (const img of el.querySelectorAll('img')) {
    const url = source(img);
    if (!wanted.has(url) || url.startsWith('data:') ||
        !img.complete || img.naturalWidth < 2 || img.naturalHeight < 2) continue;
    try {
      const current = new URL(img.currentSrc || img.src, img.baseURI);
      if (current.protocol === 'http:' && url.startsWith('https:')) current.protocol = 'https:';
      if (current.href !== url) continue;
      if (!imgsByUrl.has(url)) imgsByUrl.set(url, img);
      if (cache.has(url)) continue;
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
  const shouldStitch = totalCount > STITCH_THRESHOLD;
  const mapGroup = (urls: string[]) => {
    if (shouldStitch && urls.length >= 2) {
      const stitched = stitchGroupImages(urls, imgsByUrl);
      if (stitched) return [stitched];
    }
    return urls.map(replace);
  };

  return {
    ...q,
    imgUrls: mapGroup(q.imgUrls),
    options: q.options.map((o) => ({ ...o, imgUrls: mapGroup(o.imgUrls) })),
  };
}
