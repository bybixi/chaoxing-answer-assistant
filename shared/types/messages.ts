import type { Answer, Question, SolveResult } from './question';
import type { Settings } from './settings';

export type WorkMode = 'exam-paged' | 'structured-whole' | 'legacy';

/** 视频助手实时状态（SW 持有每标签页会话，跨切节存活） */
export interface VideoState {
  active: boolean;
  hasVideo: boolean;
  playing: boolean;
  paused: boolean;
  ended: boolean;
  currentTime: number;
  duration: number;
  rate: number;
  muted: boolean;
  completedCount: number;
  videoCountOnPage: number;
  chapterTitle?: string;
  message?: string;
  warning?: string;
  yieldQuiz?: boolean;
}

export type VideoCmd =
  | { action: 'start'; rate?: number; muted?: boolean; mixed?: boolean; resumeInstance?:string }
  | { action: 'stop' }
  | { action: 'setMixed'; mixed:boolean }
  | { action: 'setRate'; rate: number }
  | { action: 'setMute'; muted: boolean };

/**
 * 运行状态（SW 持有，跨页面导航存活 —— 新版考试页每切一题就整页刷新，
 * 引擎状态必须放在 SW，内容脚本只是"无状态工人"）
 */
export interface RunState {
  active: boolean;
  phase: 'idle' | 'collect' | 'solve' | 'fill' | 'done' | 'error' | 'stopped';
  /** collect/fill 阶段当前处理到的题号（0 起） */
  cursor: number;
  total: number;
  done: number;
  empty: number;
  failed: number;
  message?: string;
  /** 需要用户知道的逐题说明（留空/失败原因），最新的在前，最多保留几条 */
  notes?: string[];
}

/** SW 下发给内容脚本的一步指令 */
export type WorkCmd =
  | { cmd: 'PARSE'; cursor: number }
  | { cmd: 'FILL'; cursor: number }
  | { cmd: 'IDLE' };

type Req<F, R> = { req: F; res: R };

/**
 * 消息协议 v2（跨导航架构）。
 *
 * 通信拓扑：
 *  - content（每次页面加载）→ SW：WORK_HELLO（报到并领取任务）
 *  - SW → content：WORK_STEP（PARSE 或 FILL）
 *  - content → SW：QUESTION_PARSED / FILL_REQUEST / FILL_RESULT
 *  - SW → 顶层 frame：ENGINE_STATE（浮球展示）
 *  - 浮球 → SW：RUN_CMD（start/stop）、QUERY_STATE
 *  - 旧版作业页（dowork）继续走 CMD_START/ANSWER_ONE 那套
 */
export interface MessageMap {
  WORK_HELLO: Req<{ mode?: WorkMode; hasQuestions?: boolean } | void, { ok: true }>;
  ENGINE_STATE: Req<RunState, { ok: true }>;

  RUN_CMD: Req<'start' | 'stop' | 'retry', { ok: true }>;
  WORK_STEP: Req<WorkCmd & { runId: string }, { ok: true }>;

  /** PARSE 完成上报；paperIndex=答题卡上的实际位置。SW 返回下一题下标（null = 采集结束） */
  QUESTION_PARSED: Req<{ runId: string; question: Question; totalInPaper: number; paperIndex: number }, { goto: number | null }>;

  /** 回填取答案；SW 返回答案（跳转目标改为在 FILL_RESULT 中决定，避免末题多跳页） */
  FILL_REQUEST: Req<{ runId: string; qid: string; paperIndex: number }, { answer: Answer | null; reason?: string; goto: number | null }>;
  /** 回填结果上报：filled=已填 / empty=留空 / failed=失败；SW 返回下一题下标 */
  FILL_RESULT: Req<{ runId: string; qid: string; paperIndex?: number; kind: 'filled' | 'empty' | 'failed'; reason?: string }, { ok: true; goto: number | null }>;
  /** 逐题导航失败（答题卡找不到目标题等） */
  NAV_ERROR: Req<{ runId: string; phase: 'collect' | 'fill'; index: number; reason: string }, { ok: true }>;

  QUERY_STATE: Req<void, { state: RunState | null }>;

  /** 只解答屏幕上的当前题：不跳转、不动其他题（用于补答留空题） */
  SINGLE_SOLVE: Req<{ question: Question }, SolveResult>;

  /** 设置页测试模型连接 */
  TEST_CONNECTION: Req<Partial<Settings> | void, { ok: boolean; message: string; latencyMs?: number }>;

  /** 浮球一键打开设置页 */
  OPEN_OPTIONS: Req<void, { ok: true }>;

  /* ── 视频连播与章节推进 ── */
  VIDEO_HELLO: Req<{ alreadyFinished?: boolean; hasVideo?: boolean; instance?: string }, { ok: true }>;
  VIDEO_GONE: Req<{instance:string}, {ok:true}>;
  VIDEO_PROBE: Req<void,{instance:string; attached:boolean; quiz?:boolean; ended?:boolean; finished?:boolean; playing?:boolean; ready?:boolean; currentTime?:number; manualPaused?:boolean; blocked?:boolean}>;
  MIXED_FLOW: Req<{action:'restore'|'running'|'quiz'|'stop'; seen?:string[]; reason?:string}, {seen?:string[]}>;
  DIAGNOSTICS: Req<'list'|'clear',{entries:{time:number;event:string;detail:string}[]}>;
  VIDEO_INLINE: Req<'probe'|'fill'|'cancel',{present:boolean;filled?:boolean}>;
  VIDEO_CMD: Req<VideoCmd, { ok: true; waitingQuiz?:boolean; playing?: boolean; replacing?: boolean; reason?: string }>;
  VIDEO_STATE: Req<VideoState, { ok: true }>;
  VIDEO_ENDED: Req<{instance:string}, { ok: true }>;
  CHAPTER_STATUS: Req<void, {kind:'quiz'|'document'|'verification'|'unknown';key:string}>;
  CHAPTER_NEXT: Req<void, { ok: boolean; message: string; chapterTitle?: string }>;
  QUERY_VIDEO_STATE: Req<void, { state: VideoState | null; active?:boolean }>;

  /* ── 整卷/嵌套 iframe 作业页（由 SW 转发给 work frame） ── */
  ANSWER_ONE: Req<{ question: Question }, SolveResult>;
  CHAPTER: Req<{ resume?:{count:number;max:number}; action: 'probe' | 'solve' | 'submit' | 'result' | 'retry' | 'cancel'; frame?: number; title?: string; round: number; token: string },
    { resume?:{count:number;max:number}; frame?: number; title?: string; alreadyDone?: boolean; status: 'complete' | 'wait' | 'ready' | 'retry' | 'end'; message: string }>;
  CMD_START: Req<void, { ok: true }>;
  CMD_STOP: Req<void, { ok: true }>;
  CMD_RETRY: Req<void, { ok: true }>;
  CMD_SINGLE: Req<void, { ok: boolean; message: string }>;
}

export type MessageType = keyof MessageMap;

/** 统一信封，防止其他扩展/页面的消息混入 */
export const ENVELOPE = '__zhida';

export interface Envelope<K extends MessageType = MessageType> {
  [ENVELOPE]: true;
  type: K;
  payload: MessageMap[K]['req'];
}

export type Reply<K extends MessageType> =
  | { ok: true; data: MessageMap[K]['res'] }
  | { ok: false; error: string };
