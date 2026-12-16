export interface NextChapterTarget {
  kind: 'tab' | 'chapter';
  el: HTMLElement;
  label: string;
}

const tabs = '.prev_ul li, .tabtags span[id^="dct"], [id^="dct"]';
const active = '.active,.currents,[aria-selected="true"],[aria-current="true"],[aria-current="page"]';
const disabled = '[disabled],[aria-disabled="true"],.locked,.lock,.disabled,.posCatalog_locked,.icon_Completed,.icon_lock,.posCatalog_lock';
const rows = '.posCatalog_select,.cells,[id^="cur"]';
const name = '.posCatalog_name,h4 a,h5 a,a';
const clean = (value?: string|null) => (value ?? '').replace(/\s+/g,' ').trim();
const label = (el?: HTMLElement|null) => clean(el?.title || el?.textContent);

export function isStudyPage(): boolean {
  return /\/mycourse\/studentstudy/i.test(location.href);
}

export function taskTabs(doc: Document) {
  return [...doc.querySelectorAll<HTMLElement>(tabs)].filter(el =>
    (el.matches('.prev_ul li') || /^dct\d+$/.test(el.id)) &&
    !el.parentElement?.closest('.prev_ul li') &&
    !el.closest('[hidden],[aria-hidden="true"]') &&
    el.style.display !== 'none' &&
    el.style.visibility !== 'hidden');
}

function selected(el: HTMLElement) {
  return el.matches(active) || !!el.querySelector(active);
}

export function currentTask(doc: Document = document, all = taskTabs(doc)) {
  const marked = all.filter(selected);
  if (marked.length > 1) return;
  // Card numbers are zero-based. Never infer a position from a repeated title.
  const num = cardState(doc).num;
  if (num !== undefined && all.length > 1) {
    if (marked.length && marked[0] !== all[num]) return;
    return all[num];
  }
  return marked[0] ?? (all.length === 1 ? all[0] : undefined);
}

function catalog(doc: Document) {
  // A curN marker inside a title belongs to its row, including sibling counters.
  const candidates = [...doc.querySelectorAll<HTMLElement>(rows)].filter(el =>
    el.matches('.posCatalog_select,.cells') ? !!el.querySelector(name) || /^cur\d+$/.test(el.id)
      : /^cur\d+$/.test(el.id) && (!el.parentElement?.closest('.posCatalog_select,.cells') || !!el.querySelector(name)));
  const parents = new Set<HTMLElement>();
  const known = new Set(candidates);
  for (const el of candidates) {
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
      if (known.has(parent)) parents.add(parent);
    }
  }
  return candidates.filter(el=>!parents.has(el));
}

function rowId(el: HTMLElement) {
  const own = el.id.match(/^cur(\d+)$/)?.[1] || el.getAttribute('data-knowledgeid') || el.getAttribute('data-chapterid')
    || el.querySelector('[id^="cur"]')?.id.match(/^cur(\d+)$/)?.[1];
  if (own) return own;
  const wrapper = el.parentElement?.closest('[id^="cur"]');
  if (wrapper?.querySelectorAll('.posCatalog_select,.cells').length === 1)
    return wrapper.id.match(/^cur(\d+)$/)?.[1];
}

function address(url?: string, base?: string) {
  const params = new URLSearchParams();
  let path = '';
  try {
    if (url) {
      const parsed = new URL(url,base);
      path = parsed.origin + parsed.pathname;
      for (const [key,value] of parsed.searchParams) params.set(key.toLowerCase(),value);
    }
  } catch { /* Partial URLs during rendering or in detached documents. */ }
  const num = params.get('num');
  return {
    path, course:params.get('courseid'), group:params.get('classid'),
    id:params.get('knowledgeid') || params.get('chapterid') || undefined,
    num:num !== null && /^\d+$/.test(num) ? Number(num) : undefined,
  };
}

export function cardState(doc: Document = document) {
  const frame = doc.querySelector<HTMLIFrameElement>('#iframe');
  let loaded: Document | null | undefined;
  try {
    loaded = frame?.contentDocument;
  } catch {
    loaded = null;
  }
  // An internal navigation can leave the iframe's src pointing at the previous card.
  const url = (loaded?.URL || frame?.src || '').split('#')[0];
  const loading = !!frame && (!url || /^about:blank/i.test(url) || loaded?.readyState === 'loading');
  return {frame, loaded, url, loading, ...address(url,doc.URL)};
}

function markedRow(el: HTMLElement) {
  const marker = '.posCatalog_active,' + active;
  return el.matches(marker) || !!el.querySelector(marker) ||
    el.parentElement?.matches('.posCatalog_active,.currents');
}

function currentRow(doc: Document, items: HTMLElement[]) {
  const byId = (id?:string) => {
    if (!id) return;
    const matches = items.filter(el=>rowId(el) === id);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const frame = byId(cardState(doc).id);
  if (frame) return frame;
  const marked = items.filter(markedRow);
  return marked.length === 1 ? marked[0] : byId(address(doc.URL).id);
}

export function getCurrentChapterTitle(doc: Document = document) {
  const row = currentRow(doc,catalog(doc));
  return label(row?.querySelector<HTMLElement>(name) ?? row ??
    doc.querySelector<HTMLElement>('.prev_title,.chapterText'));
}

function rowKey(row: HTMLElement, items: HTMLElement[]) {
  return rowId(row) || `@${items.indexOf(row)}`;
}

function tabKey(tab: HTMLElement, items: HTMLElement[]) {
  return tab.id || tab.querySelector('[id^="dct"]')?.id || `@${items.indexOf(tab)}`;
}

// Capture the destination before click handlers can replace the entire catalog.
export function navigationCheck(target: NextChapterTarget, doc: Document = document) {
  const before = cardState(doc);
  const isTab = target.kind === 'tab';
  const list = isTab ? taskTabs : catalog;
  const key = isTab ? tabKey : rowKey;
  const items = list(doc);
  const dest = items.find(el=>el.contains(target.el));
  const expected = dest && key(dest,items);
  const expectedId = !isTab && dest ? rowId(dest) : undefined;
  const expectedNum = isTab && dest ? items.indexOf(dest) : undefined;
  const previousId = before.id || address(doc.URL).id;
  return () => {
    const {frame,loaded,url,id,num,loading} = cardState(doc);
    if (before.frame || frame) {
      if (!frame || loading || url === before.url || (loaded && loaded === before.loaded)) return false;
      if (expectedNum !== undefined && num !== undefined && num !== expectedNum) return false;
    }
    if (isTab && id && previousId && id !== previousId) return false;
    if (!dest) {
      // The standalone forward button has no row to compare.
      const nextId = id || address(doc.URL).id;
      return nextId ? nextId !== previousId : !!url;
    }
    const now = list(doc);
    const current = isTab ? currentTask(doc,now) : currentRow(doc,now);
    if (id && expectedId && expectedId !== id) return false;
    return !!current && key(current,now) === expected;
  };
}

export function chapterKey(doc: Document = document) {
  const page = address(doc.URL);
  const card = cardState(doc);
  const items = catalog(doc);
  const row = currentRow(doc,items);
  const all = taskTabs(doc);
  const tab = currentTask(doc,all);
  const section = card.id || (row && rowKey(row,items)) || page.id;
  return [page.path,page.course,page.group,section,tab && tabKey(tab,all),card.num].join('|');
}

function canVisit(el: HTMLElement) {
  return !el.closest(disabled) && !el.querySelector('.icon_Completed,.icon_lock,.posCatalog_lock,[aria-disabled="true"]');
}

function pending(el: HTMLElement) {
  if (!canVisit(el)) return false;
  const badge = el.querySelector<HTMLElement>('.jobUnfinishCount') ??
    el.querySelector<HTMLElement>('.catalog_points_yi,.catalog_points_er,.roundpointStudent,.orangeNew,.orange01');
  if (!badge) return true; // A missing counter does not imply "completed".
  const status = clean(badge.textContent) || clean(badge.title);
  if (/已完成/.test(status)) return false;
  const count = status.match(/\d+/);
  if (count) return Number(count[0]) > 0;
  return badge.matches('.orange01,.orangeNew,.jobUnfinishCount') || /未完成|待完成/.test(status);
}

export function findNextChapterTarget(doc: Document = document): NextChapterTarget | null {
  const all = taskTabs(doc);
  const current = currentTask(doc,all);
  if (all.length > 1 && !current) return null;
  const index = current ? all.indexOf(current) : -1;
  if (index >= 0) {
    const next = all.slice(index+1).find(canVisit);
    if (next) {
      const el = next.matches('[onclick], [id^="dct"]') ? next :
        next.querySelector<HTMLElement>('[id^="dct"]') ?? next.querySelector<HTMLElement>('a,span') ?? next;
      return {kind:'tab', el, label:label(next) || label(el) || '下一任务点'};
    }
  }
  const items = catalog(doc);
  const row = currentRow(doc,items);
  if (row) {
    const next = items.slice(items.indexOf(row)+1).find(pending);
    if (!next) return null;
    const title = next.querySelector<HTMLElement>(name) ?? next;
    const clickTarget = next.matches('[onclick]')
      ? next
      : next.querySelector<HTMLElement>('[onclick]') ?? title;
    return {kind:'chapter',el:clickTarget,label:label(title) || '下一节'};
  }
  // Never wrap to the start when the catalog is still rendering.
  if (items.some(markedRow)) return null;
  const forward = doc.querySelector<HTMLElement>('#prevNextFocusNext');
  return forward && canVisit(forward) && !forward.hidden && forward.style.display !== 'none'
    ? {kind:'chapter',el:forward,label:'下一节'} : null;
}
