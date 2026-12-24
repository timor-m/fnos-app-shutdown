import type { ShutdownConfig, WakeConfig } from "../api";

type Timed = Pick<WakeConfig, "enabled" | "plans">;
export type PowerPlans = {
  shutdown: Pick<ShutdownConfig, "enabled" | "schedule">;
  wake: Timed;
  restart: Timed;
};

export const powerLabels = { shutdown: "智能关机", wake: "定时开机", restart: "定时重启" };
export const powerKinds = Object.keys(powerLabels) as (keyof PowerPlans)[];

export function conflictGroups(source: keyof PowerPlans, plans: Partial<PowerPlans>, serverTime: string) {
  if (!plans[source]?.enabled) return [];
  return powerKinds.flatMap(kind => {
    if (kind === source || !plans[kind]?.enabled) return [];
    const warnings = powerConflicts(source, { [source]: plans[source], [kind]: plans[kind] }, serverTime);
    return warnings.length ? [{ kind, warnings }] : [];
  });
}

export function powerConflicts(source: keyof PowerPlans, plans: Partial<PowerPlans>, serverTime: string) {
  const warnings = new Set<string>();
  const { shutdown, wake, restart } = plans;
  if (!plans[source]?.enabled || !serverTime) return [];
  // 用 NAS 的本地日期做日历运算，避免浏览器时区改变星期。区间为 [现在, 下周同一时刻)。
  const date = new Date(serverTime.slice(0, 10) + "T00:00:00Z");
  const now = serverTime.slice(11, 16);
  const valid = /^([01]\d|2[0-3]):[0-5]\d$/;
  for (let offset = 0; offset <= 7; offset++, date.setUTCDate(date.getUTCDate() + 1)) {
    const day = date.getUTCDay();
    const md = date.toISOString().slice(5, 10);
    const label = md.replace("-", "/") + " 周" + "日一二三四五六"[day];
    const slots = (config?: Timed) => new Set(config?.enabled ? config.plans
      .filter(p => p.enabled && p.weekdays.includes(day) && valid.test(p.time)
        && (offset !== 0 || p.time >= now) && (offset !== 7 || p.time < now))
      .map(p => p.time) : []);
    const wakes = slots(wake);
    const restarts = slots(restart);
    const windows = shutdown?.enabled && !shutdown.schedule.skip_dates.includes(md)
      ? shutdown.schedule.plans.filter(p => p.enabled && p.weekdays.includes(day)
        && valid.test(p.start) && valid.test(p.end) && p.start !== p.end) : [];
    for (const time of [...new Set([...wakes, ...restarts])].sort()) {
      const at = label + " " + time;
      if (source !== "shutdown" && wakes.has(time) && restarts.has(time)) {
        warnings.add(at + " 同时安排了开机和重启，建议错开时间。");
      }
      for (const action of ["wake", "restart"] as const) {
        if (source !== "shutdown" && source !== action) continue;
        if (!(action === "wake" ? wakes : restarts).has(time)) continue;
        for (const { start, end } of windows) {
          const inside = start < end ? start <= time && time < end : time >= start || time < end;
          if (inside) warnings.add(at + (action === "wake" ? " 开机" : " 重启") + "落在关机时段 " + start + "–" + end + " 内，满足检查条件时可能自动关机。");
        }
      }
    }
  }
  return [...warnings];
}
