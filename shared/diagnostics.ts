export interface DiagnosticEntry {
  time: number;
  event: string;
  detail: string;
}

interface DiagnosticStore {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<unknown>;
}

const KEY = 'diagnostics';
const MAX_ENTRIES = 500;
const MAX_BYTES = 256 * 1024;
const encoder = new TextEncoder();
const envelopeBytes = encoder.encode(JSON.stringify({ [KEY]: [] })).length;

// 敏感字段的值可能是带空格的字符串、整段 JSON 或多组 Cookie，舍弃其后的全文。
const credential = /(?:authorization|cookie|(?:api|access|private|secret)[_ -]?key|\bkey|token|password|passwd|secret|session(?:id)?|密钥|密码|令牌)["']?(?:\s|[:=：])/i;
const privateField = /(?:(?:user|student|course|class|school|work|exam|knowledge)[_ -]?id|uid|phone|email|question|answer|prompt|messages|content|手机号|姓名|学号|题干|题目|答案)["']?\s*[:=：]/i;

function redact(value: string, limit: number): string {
  const marker = '[已脱敏]';
  const text = value
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/(?:https?:\/\/|chrome-extension:\/\/|data:)[^\s"'<>]+/gi, marker)
    .replace(/\b(?:bearer|basic)\s+\S+|\bsk-[\w.-]+|\beyJ[\w-]+\.[\w.-]+/gi, marker)
    .replace(/[^\s"'<>]+/g, part => part.includes('@') ? marker : part)
    .replace(/\b1[3-9]\d{9}\b/g, marker);
  const index = Math.min(...[text.search(credential), text.search(privateField), text.length].filter(i => i >= 0));
  const safe = index === text.length ? text : text.slice(0, index) + marker;
  if (safe.length <= limit) return safe;
  return safe.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function entry(time: number, event: string, detail: string): DiagnosticEntry {
  return { time, event: redact(event, 128), detail: redact(detail, 4096) };
}

// 从最新一条向前计入 JSON 的 UTF-8 字节数，包括键名、括号、转义和逗号。
function recent(raw: unknown, newest?: DiagnosticEntry): DiagnosticEntry[] {
  const rows: unknown[] = Array.isArray(raw) ? raw : [];
  const retained: DiagnosticEntry[] = [];
  let bytes = envelopeBytes;
  if (newest) {
    retained.push(newest);
    bytes += encoder.encode(JSON.stringify(newest)).length;
  }
  for (let i = rows.length - 1; i >= 0 && retained.length < MAX_ENTRIES; i--) {
    const row = rows[i] as Partial<DiagnosticEntry> | null;
    if (!row || typeof row.time !== 'number' || !Number.isFinite(new Date(row.time).getTime()) ||
        typeof row.event !== 'string' || typeof row.detail !== 'string') continue;
    const item = entry(row.time, row.event, row.detail);
    bytes += encoder.encode(JSON.stringify(item)).length + (retained.length ? 1 : 0);
    if (bytes > MAX_BYTES) break;
    retained.push(item);
  }
  return retained.reverse();
}

/** 后台共用一个实例。读取、追加和清空按调用顺序执行，失败只影响当次调用。 */
export function createDiagnostics(store: DiagnosticStore) {
  let tail = Promise.resolve();
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = tail.then(task);
    tail = result.then(() => undefined, () => undefined);
    return result;
  }

  return {
    append(event: string, detail = ''): Promise<void> {
      const item = entry(Date.now(), event, detail);
      return enqueue(async () => {
        const saved = await store.get(KEY);
        await store.set({ [KEY]: recent(saved[KEY], item) });
      });
    },
    list(): Promise<DiagnosticEntry[]> {
      return enqueue(async () => recent((await store.get(KEY))[KEY]));
    },
    clear(): Promise<void> {
      return enqueue(async () => { await store.set({ [KEY]: [] }); });
    },
  };
}
