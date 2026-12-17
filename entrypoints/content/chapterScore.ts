export function paperHeader(text: string) {
  return text.split(/【(?:单选|多选|判断|填空|简答|论述|计算)|(?:^|\n)\s*(?:[一二三四五六七八九十]+|\d+)[、.．]\s*(?:单选|多选|判断|填空|简答|论述|计算)/,1)[0];
}

export function readPaper(text: string) {
  const headers = [...paperHeader(text).matchAll(/([^\n]+?)\s*题量\s*[:：]?\s*(\d+)\s*(?:道|题)?\s*[|｜,，;；]?\s*满分/g)];
  if (headers.length !== 1) return;
  const title = headers[0][1].replace(/\s/g,'');
  const count = Number(headers[0][2]);
  if (title && Number.isSafeInteger(count) && count > 0) return {title,count};
}

export function paperMax(text: string) {
  const header = paperHeader(text);
  if (header.split('满分').length !== 2) return;
  const max = Number(header.match(/满分\s*[:：]?\s*(\d+(?:\.\d+)?)(?:\s*分)?(?=\s|$|[，,|｜;；。）)]|重做|重新|再做)/)?.[1]);
  if (Number.isFinite(max) && max > 0) return max;
}

const stale = /未提交|提交失败|历史(?:记录|成绩|得分|作答|提交)|上次|上轮|最高(?:得分|成绩)|往次|历次/;

// 只认卷首独立的状态或回执，不把“提交成功后…”等说明当成平台确认。
export function submitted(text: string) {
  const header = paperHeader(text);
  if (stale.test(header.replace(/\s/g,''))) return false;
  return header.split('\n').some(line => {
    // innerText 可能把相邻的行内按钮拼到状态末尾。
    const status = line
      .replace(/\s/g,'')
      .replace(/(?:重做|重新作答|重新答题|再做一次|返回课程)(?:[（(]剩余\d+次[）)])?$/,'');
    return /^(?:(?:提交)?状态[:：]?)?(?:作业|测验|章节测验)?(?:已提交|提交成功|已成功提交|已完成)(?:[，,。！!]?(?:等待|待)批阅)?[。！!]?$/.test(status);
  });
}

export function readGrade(text: string) {
  const header = paperHeader(text);
  const compact = header.replace(/\s/g,'');
  if (stale.test(compact) || /待批|未批|待评|未评|批阅中|评分中|未出分|未公布/.test(compact)) return;
  const scores = [...header.matchAll(/(?:^|[\s，,|｜;；])(?:我的得分|总得分|总成绩|最终成绩|最终得分|本次成绩|本次得分|作答成绩|得分|成绩|我的成绩)\s*[:：]?\s*(\d+(?:\.\d+)?)(?:\s*分)?(?:\s*[\/／]\s*(\d+(?:\.\d+)?)(?:\s*分)?)?(?!\s*[\/／%％])(?=\s|[，,|｜;；。）)]|重做|重新|再做|$)/g)];
  if (scores.length !== 1) return;
  const score = Number(scores[0][1]);
  const declared = paperMax(header);
  const max = Number(scores[0][2] ?? declared);
  if (!Number.isFinite(max) || !(max > 0) || score > max || (header.includes('满分') && max !== declared)) return;
  return {score,max};
}
