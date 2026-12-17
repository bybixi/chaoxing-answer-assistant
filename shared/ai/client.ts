import { buildRetryPrompt, buildReviewPrompt, buildSystemPrompt, buildUserPrompt } from './prompt';
import { isSameAnswer, normalizeAnswer, validateAnswer } from './validate';
import { decideReviewOutcome } from './reviewDecision';
import { extractJson } from './extractJson';
import { AI_TIMEOUT_MS, requestWithRetry } from './request';
import { fetchImagesAsDataUrls } from '../imageFetch';
import { getSettings } from '../storage';
import { sameApiEndpoint, validateApiBase } from '../settingsSanitize';
import type { Answer, Question, SolveResult } from '../types/question';
import type { Settings } from '../types/settings';

export { extractJson };

/**
 * AI 求解（设计文档 §5.6）：只在 SW 里运行。
 * 单题一请求 —— 请求短小，天然规避 SW 单次事件 5 分钟上限（设计文档 D1）。
 */

/** 单题最多送几张图（题干 + 选项合计，兼容理科多公式小图），并配合总字节数上限防止请求体膨胀 */
const MAX_IMAGES_PER_QUESTION = 24;
/** 单题所有附图合计解码字节上限（12 MB），防止超大高清图撑爆请求体 */
const MAX_TOTAL_IMAGE_BYTES = 12 * 1024 * 1024;

function estimateDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(',');
  const base64Len = comma >= 0 ? dataUrl.length - comma - 1 : dataUrl.length;
  return Math.ceil((base64Len * 3) / 4);
}

/** 带标签的图片：让模型知道哪张是题干、哪张属于哪个选项 */
interface LabeledImage {
  tag: string;
  dataUrl: string;
}

type ChatMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string | Array<Record<string, unknown>>;
};

type RequestStyle = 'both' | 'thinking-only' | 'effort-only' | 'plain-temp0' | 'plain-bare';

/** 按端点+模型记忆有效的思考参数风格，避免后续题目反复 400 降级往返 */
const styleCache = new Map<string, RequestStyle>();

function joinUrl(base: string, path: string): string {
  const b = base.replace(/\/+$/, '');
  if (/\/chat\/completions$/.test(b)) return b; // 用户直接粘了完整端点
  // 用户粘了 …/v1（OpenAI 风格 base）时不能再补一次 /v1
  if (/\/v\d+$/.test(b)) return `${b}/chat/completions`;
  return `${b}${path}`;
}

function buildRequestBody(
  model: string,
  messages: ChatMessage[],
  style: RequestStyle,
  effort: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = { model, messages, stream: false };
  switch (style) {
    case 'both':
      body.thinking = { type: 'enabled' };
      body.reasoning_effort = effort || 'high';
      break;
    case 'thinking-only':
      body.thinking = { type: 'enabled' };
      break;
    case 'effort-only':
      body.reasoning_effort = effort || 'high';
      break;
    case 'plain-temp0':
      body.temperature = 0;
      break;
    case 'plain-bare':
      break;
  }
  return body;
}

async function chatCompletion(
  s: Settings,
  messages: ChatMessage[],
  model: string,
): Promise<{ content: string; reasoning: string }> {
  const url = joinUrl(s.apiBase, '/v1/chat/completions');
  const effort = s.thinkingEffort || 'high';
  const cacheKey = `${url}::${model}::${s.thinking ? effort : 'std'}`;

  const defaultOrder: RequestStyle[] = s.thinking
    ? ['both', 'thinking-only', 'effort-only', 'plain-temp0', 'plain-bare']
    : ['plain-temp0', 'plain-bare'];

  const cached = styleCache.get(cacheKey);
  const styles = cached
    ? [cached, ...defaultOrder.filter((st) => st !== cached)]
    : defaultOrder;

  const doFetch = (b: Record<string, unknown>) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${s.apiKey}`,
      },
      body: JSON.stringify(b),
      // ★ 必须带超时：无超时的话一次卡死的请求会让整个流程永远 in-flight
      signal: AbortSignal.timeout(AI_TIMEOUT_MS),
    });

  let res: Response | null = null;
  let usedStyle: RequestStyle = styles[0];
  for (let i = 0; i < styles.length; i++) {
    usedStyle = styles[i];
    res = await doFetch(buildRequestBody(model, messages, usedStyle, effort));
    if (res.ok) {
      styleCache.set(cacheKey, usedStyle);
      break;
    }
    // 只有 400/422 参数兼容错误才继续降级尝试，401/403/429/5xx 直接退出交给重试或报错
    if (res.status !== 400 && res.status !== 422) break;
    const detail = await res.text().catch(() => '');
    if (i === styles.length - 1 || !/thinking|reasoning[_ -]?effort|temperature/i.test(detail)) {
      throw new Error(`HTTP ${res.status} ${detail.slice(0, 200)}`);
    }
  }

  if (!res || !res.ok) {
    const text = res ? await res.text().catch(() => '') : '';
    const status = res?.status ?? 0;
    throw new Error(`HTTP ${status} ${text.slice(0, 200)}`);
  }

  const json = (await res.json()) as {
    choices?: {
      finish_reason?: string;
      message?: { content?: string; reasoning_content?: string };
    }[];
  };
  const choice = json?.choices?.[0];
  const msg = choice?.message;
  const incomplete = choice?.finish_reason === 'length' || choice?.finish_reason === 'content_filter';
  const content = !incomplete && typeof msg?.content === 'string' ? msg.content.trim() : '';
  const reasoning = msg?.reasoning_content ?? '';
  // 推理草稿可能包含已被推翻的答案，不能作为最终回复。
  return { content, reasoning };
}

/** 测试模型连通性（设置页使用） */
export async function testConnection(
  override?: Partial<Settings>,
): Promise<{ ok: boolean; message: string; latencyMs?: number }> {
  const saved = await getSettings();
  const s = { ...saved, ...override };
  if (typeof s.apiBase !== 'string' || !validateApiBase(s.apiBase).ok) {
    return { ok: false, message: '请检查 API 地址' };
  }
  if (saved.apiKey && saved.apiKey === s.apiKey && !sameApiEndpoint(saved.apiBase, s.apiBase)) {
    return { ok: false, message: 'API 地址已更换，请使用新地址对应的密钥' };
  }
  if (!s.apiBase || !s.apiKey || !s.model) {
    return { ok: false, message: '请先填写 API 地址、API Key 和文本模型名' };
  }
  const started = Date.now();
  try {
    const out = await chatCompletion(
      s,
      [
        { role: 'system', content: '你是连接测试助手，只简短回复 OK。' },
        { role: 'user', content: '请回复 OK' },
      ],
      s.model,
    );
    const latencyMs = Date.now() - started;
    if (!out.content.trim()) {
      return { ok: false, message: '接口返回成功但内容为空，请检查模型名' };
    }
    return {
      ok: true,
      latencyMs,
      message: `连接成功（${latencyMs} ms，模型：${s.model}）`,
    };
  } catch (err) {
    return { ok: false, message: `连接失败：${(err as Error).message}` };
  }
}

/** 单题求解主流程：抓图 → 调模型 → 本地校验 → 校验失败带反馈重试 → 低置信度独立复核 */
export async function solveQuestion(question: Question): Promise<SolveResult> {
  const s = await getSettings();
  if (!s.enabled) return { answer: null, reason: '插件已暂停' };
  if (!s.apiBase || !s.apiKey || !s.model)
    return { answer: null, reason: '未配置 API（地址/Key/模型），请到设置页填写' };

  // 图片题：必须配视觉模型且关键图片必须加载成功，否则宁空不错（设计文档 §5.6 第四道关）
  // ★ 题干图与**选项图**都要送 —— 数学公式常常长在选项里。
  const images: LabeledImage[] = [];
  const allPlan = [
    ...question.imgUrls.map((url, i) => ({
      tag: question.imgUrls.length > 1 ? `题干图片[图${i + 1}]` : '题干图片',
      url,
    })),
    ...question.options.flatMap((o) =>
      o.imgUrls.map((url, i) => ({
        tag: o.imgUrls.length > 1 ? `选项${o.key}的图片[图${i + 1}]` : `选项${o.key}的图片`,
        url,
      })),
    ),
  ];
  const hasAnyImage = allPlan.length > 0;
  if (hasAnyImage) {
    if (!s.visionModel)
      return { answer: null, reason: '题目含图片但未配置视觉模型，已留空' };
    if (allPlan.length > MAX_IMAGES_PER_QUESTION) {
      return {
        answer: null,
        reason: `题目附图共 ${allPlan.length} 张超过上限 ${MAX_IMAGES_PER_QUESTION}，为避免缺图误答已留空`,
      };
    }
    const failures: string[] = [];
    const fetched = await fetchImagesAsDataUrls(allPlan.map((p) => p.url), why=>failures.push(why));
    const byUrl = new Map(fetched.map((f) => [f.url, f.dataUrl]));
    let totalBytes = 0;
    for (const p of allPlan) {
      const dataUrl = byUrl.get(p.url);
      if (dataUrl) {
        totalBytes += estimateDataUrlBytes(dataUrl);
        images.push({ tag: p.tag, dataUrl });
      }
    }
    // 防护：抓图失败绝不静默降级为纯文本模型瞎猜
    if (images.length < allPlan.length) {
      return {
        answer: null,
        reason: `题目图片加载失败（仅成功 ${images.length}/${allPlan.length} 张）${failures[0] ?? ''}，已留空`,
      };
    }
    if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
      return {
        answer: null,
        reason: `题目附图总大小约 ${(totalBytes / 1024 / 1024).toFixed(1)} MB 超过上限 12 MB，为避免超时已留空`,
      };
    }
  }

  const keys = question.options.map(o => o.key);
  if (['single','multiple'].includes(question.type) &&
      (keys.length < 2 || new Set(keys).size !== keys.length)) {
    return { answer: null, reason: '页面选项缺失或重复，请检查题目结构' };
  }
  const choiceHint = question.type === 'single'
    ? '\n本题单选。请先独立推演并逐项排除，仅在 ' + keys.join('/') + ' 中选唯一最准确的一项，selections 必须为仅含一个选项标识的数组。'
    : question.type === 'multiple'
      ? '\n本题多选。请对 ' + keys.join('/') + ' 逐项独立判定正误后，将全部正确选项字母放入 selections 数组。'
      : '';
  const messages: ChatMessage[] = [
    { role: 'system', content: buildSystemPrompt() },
    buildUserMessage(buildUserPrompt(question) + choiceHint, images),
  ];

  const targetModel = images.length > 0 ? s.visionModel : s.model;
  let lastReason = '未知错误';

  for (let attempt = 0; attempt <= s.validateRetries; attempt++) {
    let text: string;
    try {
      // ★ 走退避重试：瞬时错误（429/5xx/超时）不再"一次定生死"
      const out = await requestWithRetry(
        () => chatCompletion(s, messages, targetModel),
        s.retries,
      );
      text = out.content;
    } catch (err) {
      return { answer: null, reason: `请求失败: ${(err as Error).message}` };
    }

    const raw = extractJson(text);
    if (!raw) {
      lastReason = '模型输出不是合法 JSON';
      if (text) {
        messages.push({ role: 'assistant', content: text });
        messages.push({ role: 'user', content: buildRetryPrompt(lastReason) });
      }
      continue;
    }

    const answer = normalizeForPage(raw, question);
    const v = validateAnswer(question, answer);
    if (v.ok) {
      const conf = answer.confidence ?? 1;
      if (conf >= s.minConfidence) return { answer };
      // 低置信度：先别放弃 —— 做一次独立复核（见 buildReviewPrompt）
      if (!s.reviewLowConfidence) {
        return { answer: null, reason: `置信度过低(${conf.toFixed(2)})，宁空不错` };
      }
      return await reviewLowConfidenceAnswer(s, question, answer, images, targetModel);
    }

    lastReason = v.reason! + choiceHint;
    messages.push({ role: 'assistant', content: text });
    messages.push({ role: 'user', content: buildRetryPrompt(lastReason) });
  }

  return { answer: null, reason: `校验未通过: ${lastReason}` };
}

// 旧版页面保留 A/B 键，回填按键精确查找。仅在语义能唯一定位时转换。
function normalizeForPage(raw: Record<string, unknown>, question: Question): Answer {
  const answer = normalizeAnswer(raw, question);
  if (question.type === 'judge' && question.options.length === 2 &&
      question.options.every(o => /^[AB]$/.test(o.key)) && answer.selections?.length === 1) {
    const matches = question.options.filter(o =>
      normalizeAnswer({ answer: o.key }, question).selections?.[0] === answer.selections![0]);
    if (matches.length === 1) answer.selections = [matches[0].key];
  }
  return answer;
}

/** 构造用户消息（有图时用多模态格式，并附"第N张图是什么"的说明） */
function buildUserMessage(userText: string, images: LabeledImage[]): ChatMessage {
  if (images.length === 0) return { role: 'user', content: userText };
  const legend = images.map((img, i) => `第${i + 1}张图 = ${img.tag}`).join('；');
  return {
    role: 'user',
    content: [
      { type: 'text', text: `${userText}\n\n【附图说明】${legend}` },
      ...images.map((img) => ({ type: 'image_url', image_url: { url: img.dataUrl } })),
    ],
  };
}

/**
 * 低置信度题目的独立复核。
 * ★ 题目信息与复核要求合并进**单条 user 消息**，避免连续两条 user 消息被 DeepSeek Reasoner 等模型报 400。
 */
async function reviewLowConfidenceAnswer(
  s: Settings,
  question: Question,
  candidate: Answer,
  images: LabeledImage[],
  model: string,
): Promise<SolveResult> {
  const originalConf = candidate.confidence ?? 0;
  const combinedPrompt = `${buildUserPrompt(question)}\n\n${buildReviewPrompt(question, candidate)}`;
  const messages: ChatMessage[] = [
    { role: 'system', content: buildSystemPrompt() },
    buildUserMessage(combinedPrompt, images),
  ];

  let out: { content: string };
  try {
    out = await requestWithRetry(() => chatCompletion(s, messages, model), s.retries);
  } catch (err) {
    return {
      answer: null,
      reason: `置信度过低(${originalConf.toFixed(2)})，且复核请求失败(${(err as Error).message.slice(0, 40)})，留空`,
    };
  }

  const raw = extractJson(out.content);
  if (!raw) {
    return { answer: null, reason: `置信度过低(${originalConf.toFixed(2)})，复核输出无法解析，留空` };
  }

  const reviewed = normalizeForPage(raw, question);
  const reviewValid = validateAnswer(question, reviewed).ok;
  const verdict = typeof raw.verdict === 'string' ? raw.verdict.trim().toLowerCase() : '';
  const rconf = reviewed.confidence ?? 0;
  const same = isSameAnswer(candidate, reviewed, question.type);

  const decision = decideReviewOutcome({
    candidateValid: validateAnswer(question, candidate).ok,
    reviewValid,
    rconf,
    originalConf,
    minConfidence: s.minConfidence,
    verdict,
    same,
  });

  switch (decision.action) {
    case 'adopt-candidate':
      return { answer: candidate, note: decision.note };
    case 'adopt-review':
      return { answer: reviewed, note: decision.note };
    default:
      return { answer: null, reason: decision.reason };
  }
}
