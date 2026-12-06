export const logResultLabels = {
  poweroff: "已发起关机", restart: "已发起重启", unmet: "条件未满足", skipped: "已跳过", error: "执行异常", warning: "存在警告", pending: "进行中/无结果", unknown: "历史/未分类"
};
export type LogResult = keyof typeof logResultLabels;

// Only fixed contract markers are interpreted; message prose stays free text.
export function classifyLogRun(lines: string[]): LogResult {
  let result: LogResult = "unknown";
  let warning = false;
  for (const line of lines) {
    const message = line.replace(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] /, "");
    if (/^=== .*，run=[^）]+）===$/.test(message)) result = "pending";
    if (/^\[event=warning\](?: |$)/.test(message)) warning = true;
    const terminal = /^\[result=(poweroff|restart|window_end|max_rounds_reached|disabled|skipped|error)\](?: |$)/.exec(message)?.[1];
    if (terminal) result = terminal === "window_end" || terminal === "max_rounds_reached" ? "unmet" : terminal === "disabled" || terminal === "skipped" ? "skipped" : terminal as "poweroff" | "restart" | "error";
  }
  return warning && (result === "pending" || result === "unknown") ? "warning" : result;
}

export type LogFilter = { date: string; result: LogResult | ""; keyword: string };
const marker = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] === .*===$/;

/** Classify complete sessions before filtering, including sessions beyond the loaded page. */
export function matchingLogLines(lines: string[], filter: LogFilter): number[] {
  const groups: number[][] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!groups.length || marker.test(lines[i])) groups.push([]);
    groups[groups.length - 1].push(i);
  }
  const matched: number[] = [];
  const keyword = filter.keyword.trim().toLowerCase();
  for (const group of groups) {
    if (filter.result && classifyLogRun(group.map(i => lines[i])) !== filter.result) continue;
    const selected = new Set(group.filter(i => {
      if (filter.date && !lines[i].startsWith(`[${filter.date} `)) return false;
      const message = lines[i].replace(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\]\s*/, "");
      return !keyword || message.toLowerCase().includes(keyword);
    }));
    // Keep a session header while any of its rows remain, so unrelated records never merge.
    const header = group[0];
    if (marker.test(lines[header])) {
      if (group.slice(1).some(i => !selected.has(i))) selected.delete(header);
      else if (selected.size && (!filter.date || lines[header].startsWith(`[${filter.date} `))) selected.add(header);
    }
    matched.push(...selected);
  }
  return matched.sort((a, b) => a - b);
}
