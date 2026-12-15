export function readPaper(text: string) {
  const header = text.match(/([^\n]+?)\s*题量\s*[:：]?\s*(\d+)\s*(?:道|题)?\s*满分/);
  if (!header || !Number(header[2])) return;
  return {title: header[1].replace(/\s/g,''),count:Number(header[2])};
}

export function readGrade(text: string) {
  const header = text.split(/【(?:单选|多选|判断|填空)|一[、.．]\s*(?:单选|多选|判断|填空)/)[0];
  if (/待批阅|未批阅|待评分|批阅中|未出分/.test(header)) return;
  const scores = [...header.matchAll(/(?:^|\s)(?:我的得分|总得分|最终成绩|本次得分|得分|成绩|我的成绩)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(?:分)?(?:\s*\/\s*(\d+(?:\.\d+)?))?(?=\s|重做|重新|再做|$)/g)];
  const maxima = [...header.matchAll(/满分\s*[:：]?\s*(\d+(?:\.\d+)?)/g)];
  if (scores.length !== 1 || maxima.length > 1) return;
  const score = Number(scores[0][1]);
  const max = Number(scores[0][2] ?? maxima[0]?.[1]);
  if (!(max > 0) || score > max || (maxima.length && max !== Number(maxima[0][1]))) return;
  return {score,max};
}
