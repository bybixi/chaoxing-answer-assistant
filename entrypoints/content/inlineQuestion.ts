import type { Question } from '../../shared/types/question';
import { extractImages } from './parse/images';

interface InlineQuestion {
  root: HTMLElement;
  question: Question;
  choices: {key: string; input: HTMLInputElement}[];
  submit: HTMLElement;
}

const overlay = '.ans-videoquiz,.vjs-overlay,.vjs-quiz,.video-quiz,.vjs-modal-dialog,[role="dialog"]';
const controls = 'input[type="checkbox"],input[type="radio"]';
const actions = 'button,a,input[type="submit"],input[type="button"],[role="button"]';
const clean = (s: string) => s.replace(/[\s\u200b]+/g,' ').trim();

function hidden(el: HTMLElement) {
  if (el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
  const style = el.ownerDocument.defaultView?.getComputedStyle(el) ?? el.style;
  return style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0';
}

function visible(el: HTMLElement) {
  for (let node: HTMLElement|null = el; node; node = node.parentElement) {
    if (hidden(node)) return false;
  }
  return true;
}

// Read only the prompt preceding the first option. Do not clone media or mutate the page.
function promptText(root: HTMLElement, first: HTMLElement, input: HTMLInputElement) {
  const parts: string[] = [];
  function visit(node: HTMLElement): boolean {
    if (node === first || node === input) return true;
    if (node.matches('script,style,video,button,.vjs-control-bar,.vjs-big-play-button,.vjs-loading-spinner') || hidden(node)) return false;
    for (const child of node.childNodes) {
      if (child.nodeType === 3) parts.push(child.textContent ?? '');
      if (child.nodeType === 1 && visit(child as HTMLElement)) return true;
    }
    return false;
  }
  visit(root);
  return clean(parts.join(' '));
}

function optionRow(input: HTMLInputElement, root: HTMLElement) {
  const row = input.closest<HTMLElement>('li') ?? input.closest('label') ??
    (input.id ? [...root.querySelectorAll('label')].find(label=>label.htmlFor === input.id) : undefined) ??
    input.parentElement;
  return row && row !== root && root.contains(row) && row.querySelectorAll(controls).length <= 1 ? row : null;
}

function judgement(text: string) {
  if (/^(?:对|正确|是|√|✓|true)$/i.test(text)) return '对';
  if (/^(?:错|错误|否|×|✗|false)$/i.test(text)) return '错';
}

function questionId(data: Omit<Question,'id'>) {
  const content = JSON.stringify([data.type,data.stem,data.imgUrls,data.options]);
  let hash = 2166136261;
  for (let i=0; i<content.length; i++) hash = Math.imul(hash ^ content.charCodeAt(i),16777619);
  return 'inline-' + (hash >>> 0).toString(16);
}

function parse(root: HTMLElement): InlineQuestion|null {
  const buttons = [...root.querySelectorAll<HTMLElement>(actions+',[class*="submit"],[onclick]')].filter(el=>{
    if (!el.matches(actions) && (el.closest(actions) || el.querySelector(actions))) return false;
    const label = el.textContent?.trim() || el.getAttribute('value') || el.getAttribute('aria-label') || '';
    return /^提交(?:答案)?$/.test(label.replace(/\s/g,'')) && visible(el);
  });
  if (buttons.length !== 1) return null;
  const rows: {input: HTMLInputElement; row: HTMLElement; key?: string; text: string; imgUrls: string[]}[] = [];
  for (const input of root.querySelectorAll<HTMLInputElement>(controls)) {
    const row = optionRow(input,root);
    if (!row) {
      if (visible(input)) return null;
      continue;
    }
    // Styled checkboxes often hide the native input but keep its label visible.
    if (!visible(row)) continue;
    const raw = clean(row.textContent ?? '');
    const prefix = raw.match(/^([a-z])\s*[.．、:：)）]\s*/i);
    const text = raw.slice(prefix?.[0].length ?? 0);
    const imgUrls = extractImages(row);
    if (!text && !imgUrls.length) return null;
    rows.push({input,row,key:prefix?.[1].toUpperCase(),text,imgUrls});
  }
  if (rows.length < 2 || rows.length > 26 || rows.some(r=>r.input.type !== rows[0].input.type)) return null;
  const header = promptText(root,rows[0].row,rows[0].input);
  const match = header.match(/^(?:(\d+)\s*[.、．]\s*)?[【[(（]?\s*(单选|多选|判断)\s*题\s*[】\])）:：]?\s*/);
  if (!match && !root.matches('.ans-videoquiz,.vjs-quiz,.video-quiz')) return null;
  const stem = header.slice(match?.[0].length ?? 0).trim();
  if (!stem) return null;
  const checkbox = rows[0].input.type === 'checkbox';
  const judge = match?.[2] === '判断' || (!match && !checkbox && rows.length === 2 && rows.every(r=>judgement(r.text)));
  if (match && (match[2] === '多选') !== checkbox) return null;
  if (judge && rows.length !== 2) return null;
  const choices: InlineQuestion['choices'] = [];
  const options: Question['options'] = [];
  for (const [i,row] of rows.entries()) {
    const key = judge ? judgement(row.text) : row.key ?? String.fromCharCode(65+i);
    if (!key || choices.some(c=>c.key === key)) return null;
    choices.push({key,input:row.input});
    options.push({key,text:row.text,imgUrls:row.imgUrls});
  }
  const data: Omit<Question,'id'> = {
    index:Number(match?.[1]) || 1, type:judge ? 'judge' : checkbox ? 'multiple' : 'single',
    stem, imgUrls:[], options, blankCount:0,
  };
  return {root,question:{...data,id:questionId(data)},choices,submit:buttons[0]};
}

export function readInlineQuestion(video: HTMLVideoElement): InlineQuestion | null {
  const doc = video.ownerDocument;
  if (!video.isConnected) return null;
  const player = video.closest<HTMLElement>('.video-js');
  // An overlay may be mounted beside the player. Only attribute it to a sole video.
  const onlyVideo = doc.querySelectorAll('video').length === 1;
  if (!onlyVideo && (!player || player.querySelectorAll('video').length !== 1)) return null;
  const roots = [...doc.querySelectorAll<HTMLElement>(overlay)].filter(root=>{
    const owner = root.closest('.video-js');
    return owner ? owner === player : onlyVideo;
  });
  if (player) roots.unshift(player);
  let result: InlineQuestion|null = null;
  for (const root of roots.reverse()) {
    if (result && root.contains(result.root)) continue;
    if (!root.querySelector(controls) || !visible(root)) continue;
    const parsed = parse(root);
    if (!parsed) continue;
    if (result) return null;
    result = parsed;
  }
  return result;
}
