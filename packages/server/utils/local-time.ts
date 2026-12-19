// 契约 §3.0：时间戳一律本地时区 ISO 8601 带偏移，如 2026-08-11T23:30:01+08:00。
// 契约 §4.4：窗口判定粒度为分钟，左闭右开，start>end 表示跨零点。

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function pad2(n: number) {
  return String(n).padStart(2, "0");
}

export function toLocalIso(date: Date) {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);

  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
    + `T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
    + `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
  );
}

// HH:MM → 分钟数（0-1439）；非法返回 null。
export function parseWindowTime(value: unknown): number | null {
  if (typeof value !== "string" || !HHMM_RE.test(value)) {
    return null;
  }

  const [hh, mm] = value.split(":");
  return Number(hh) * 60 + Number(mm);
}

// 左闭右开；start>end 跨零点：[s,1440) ∪ [0,e)。
function isInWindowMinute(nowMin: number, startMin: number, endMin: number) {
  if (startMin < endMin) {
    return nowMin >= startMin && nowMin < endMin;
  }

  return nowMin >= startMin || nowMin < endMin;
}

export type ScheduleWindowPlan = {
  enabled: boolean;
  start: string;
  end: string;
  weekdays: number[];
};

export type ScheduleLike = {
  plans: ScheduleWindowPlan[];
  skip_dates: string[];
};

export type WindowBounds = {
  inWindow: boolean;
  start: Date;
  end: Date;
};

function monthDay(date: Date) {
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function atMinutes(date: Date, dayOffset: number, minutes: number) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + dayOffset, Math.floor(minutes / 60), minutes % 60, 0, 0);
}

function validPlan(plan: ScheduleWindowPlan): { start: number; end: number } | null {
  const start = parseWindowTime(plan.start);
  const end = parseWindowTime(plan.end);
  return start === null || end === null || start === end ? null : { start, end };
}

// 星期按“日历日”生效：同一天内的凌晨段与晚间段共用当天星期。
export function isInSchedule(now: Date, schedule: ScheduleLike) {
  if (schedule.skip_dates.includes(monthDay(now))) return false;
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const weekday = now.getDay();
  return schedule.plans.some((plan) => {
    if (!plan.enabled || !plan.weekdays.includes(weekday)) return false;
    const window = validPlan(plan);
    return Boolean(window && isInWindowMinute(nowMin, window.start, window.end));
  });
}

// 当前（若在排期内）或下一窗口的起止时刻；8 天内没有可用计划时返回 null。
export function scheduleWindow(now: Date, schedule: ScheduleLike): WindowBounds | null {
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const weekday = now.getDay();

  if (!schedule.skip_dates.includes(monthDay(now))) {
    let currentEnd: Date | null = null;
    let currentStart: Date | null = null;
    for (const plan of schedule.plans) {
      if (!plan.enabled || !plan.weekdays.includes(weekday)) continue;
      const window = validPlan(plan);
      if (!window || !isInWindowMinute(nowMin, window.start, window.end)) continue;
      const crossMidnight = window.start > window.end;
      const morning = crossMidnight && nowMin < window.end;
      const end = atMinutes(now, crossMidnight && !morning ? 1 : 0, window.end);
      const start = atMinutes(now, morning ? -1 : 0, window.start);
      if (!currentEnd || end.getTime() < currentEnd.getTime()) {
        currentEnd = end;
        currentStart = start;
      }
    }
    if (currentStart && currentEnd) return { inWindow: true, start: currentStart, end: currentEnd };
  }

  for (let offset = 0; offset <= 8; offset++) {
    const day = atMinutes(now, offset, 0);
    if (schedule.skip_dates.includes(monthDay(day))) continue;
    let candidate: WindowBounds | null = null;
    for (const plan of schedule.plans) {
      if (!plan.enabled || !plan.weekdays.includes(day.getDay())) continue;
      const window = validPlan(plan);
      if (!window) continue;
      const start = atMinutes(day, 0, window.start);
      if (start.getTime() <= now.getTime()) continue;
      const crossMidnight = window.start > window.end;
      const end = atMinutes(day, crossMidnight ? 1 : 0, window.end);
      if (!candidate || start.getTime() < candidate.start.getTime()) {
        candidate = { inWindow: false, start, end };
      }
    }
    if (candidate) return candidate;
  }

  return null;
}