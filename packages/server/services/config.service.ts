import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../utils/atomic-file.ts";
import { getConfigFilePath } from "../utils/data-paths.ts";
import { parseWindowTime } from "../utils/local-time.ts";

// 契约 §3.1 v2：关机计划取代单一 window 与 calendar_rules 检查项。
// 星期按“日历日”生效：跨零点窗口的凌晨段按当天星期判定，与旧版逐分钟等价。
export type ShutdownPlan = {
  id: string;
  enabled: boolean;
  start: string;
  end: string;
  weekdays: number[];
  note: string;
};

export type ShutdownSchedule = {
  plans: ShutdownPlan[];
  skip_dates: string[];
};

export type ShutdownConfig = {
  version: 2;
  enabled: boolean;
  schedule: ShutdownSchedule;
  check_interval_sec: number;
  max_checks: number;
  checks: {
    cpu: { enabled: boolean; max_percent: number };
    load: { enabled: boolean; max_per_core: number };
    users: { enabled: boolean; max_active: number };
    ssh: { enabled: boolean; ports: number[] };
    disk_io: { enabled: boolean; max_iowait_percent: number };
    network: {
      enabled: boolean;
      max_rx_kbps: number;
      max_tx_kbps: number;
      exclude_interfaces: string[];
    };
    min_uptime: { enabled: boolean; min_sec: number };
    smb_sessions: { enabled: boolean };
    tcp_sessions: { enabled: boolean; ports: number[] };
    download_active: { enabled: boolean; ports: number[]; max_connections: number };
    vm_running: { enabled: boolean };
    process_running: { enabled: boolean; names: string[] };
    disk_scrub: { enabled: boolean };
    host_online: { enabled: boolean; hosts: string[]; route_unreachable_as_offline: boolean };
  };
};

const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];
const MAX_PLANS = 16;

function defaultSchedule(): ShutdownSchedule {
  return {
    plans: [{ id: "default", enabled: true, start: "23:00", end: "08:00", weekdays: [...WEEKDAYS], note: "" }],
    skip_dates: []
  };
}

export function defaultConfig(): ShutdownConfig {
  return {
    version: 2,
    enabled: true,
    schedule: defaultSchedule(),
    check_interval_sec: 60,
    max_checks: 60,
    checks: {
      cpu: { enabled: true, max_percent: 10 },
      load: { enabled: true, max_per_core: 0.5 },
      users: { enabled: true, max_active: 0 },
      ssh: { enabled: true, ports: [8975] },
      disk_io: { enabled: true, max_iowait_percent: 30 },
      network: {
        enabled: true,
        max_rx_kbps: 10,
        max_tx_kbps: 0,
        exclude_interfaces: ["lo", "docker*", "br-*", "veth*", "ovs*"]
      },
      min_uptime: { enabled: false, min_sec: 1800 },
      smb_sessions: { enabled: false },
      tcp_sessions: { enabled: true, ports: [8005, 5666, 5667, 443, 80] },
      download_active: { enabled: false, ports: [], max_connections: 0 },
      vm_running: { enabled: false },
      process_running: { enabled: false, names: [] },
      disk_scrub: { enabled: false },
      host_online: { enabled: false, hosts: [], route_unreachable_as_offline: false }
    }
  };
}

const IFACE_RE = /^[a-zA-Z0-9_*?-]+$/;
const PLAN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const WEEKDAY_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validatePorts(value: unknown): string | null {
  if (!Array.isArray(value)) {
    return "必须是整数数组";
  }
  for (const port of value) {
    if (!isInt(port) || port < 1 || port > 65535) {
      return `端口 ${JSON.stringify(port)} 非法：每项需为 1-65535 的整数`;
    }
  }
  return null;
}

function validateExcludeInterfaces(value: unknown): string | null {
  if (!Array.isArray(value)) {
    return "必须是字符串数组";
  }
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || item.length > 32 || !IFACE_RE.test(item)) {
      return `接口模式 ${JSON.stringify(item)} 非法：每项仅含 [a-zA-Z0-9_*?-] 且 ≤32 字符`;
    }
  }
  return null;
}

function validateStringList(
  value: unknown,
  re: RegExp,
  maxLen: number,
  describe: (item: unknown) => string
): string | null {
  if (!Array.isArray(value)) {
    return "必须是字符串数组";
  }
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || item.length > maxLen || !re.test(item)) {
      return describe(item);
    }
  }
  return null;
}

const PROC_NAME_RE = /^[a-zA-Z0-9_.+-]+$/;
const HOST_RE = /^[a-zA-Z0-9.-]+$/;
const SKIP_DATE_RE = /^(\d{2})-(\d{2})$/;

function validateSkipWeekdays(value: unknown): string | null {
  if (!Array.isArray(value)) {
    return "必须是整数数组";
  }
  for (const item of value) {
    if (!isInt(item) || item < 0 || item > 6) {
      return `星期 ${JSON.stringify(item)} 非法：每项需为 0-6 的整数（0=周日）`;
    }
  }
  return null;
}

function isValidSkipDate(item: string): boolean {
  const m = SKIP_DATE_RE.exec(item);
  if (!m) return false;
  const month = Number(m[1]);
  const day = Number(m[2]);
  if (month < 1 || month > 12) return false;
  const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= DAYS_IN_MONTH[month - 1];
}

function validateSkipDates(value: unknown): string | null {
  if (!Array.isArray(value)) {
    return "必须是字符串数组";
  }
  for (const item of value) {
    if (typeof item !== "string" || !isValidSkipDate(item)) {
      return `日期 ${JSON.stringify(item)} 非法：每项需为合法 MM-DD`;
    }
  }
  return null;
}

function normalizeSkipDates(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string" && isValidSkipDate(item)))].sort();
}

function planProgress(plan: ShutdownPlan) {
  const start = parseWindowTime(plan.start);
  const end = parseWindowTime(plan.end);
  return start === null || end === null ? null : { start, end };
}

// 每个日历日的生效区间：同日窗口为 [start,end)；跨零点为 [0,end) ∪ [start,1440)。
function daySegments(plan: ShutdownPlan): { start: number; end: number }[] {
  const progress = planProgress(plan);
  if (!progress) return [];
  return progress.start < progress.end
    ? [{ start: progress.start, end: progress.end }]
    : [{ start: 0, end: progress.end }, { start: progress.start, end: 1440 }];
}

function segmentsOverlap(a: { start: number; end: number }, b: { start: number; end: number }) {
  return a.start < b.end && b.start < a.end;
}

function validatePlan(value: unknown, index: number, seenIds: Set<string>, onError: (path: string, problem: string) => void): ShutdownPlan | null {
  const path = `schedule.plans[${index}]`;
  if (!isPlainObject(value)) {
    onError(path, "必须是对象");
    return null;
  }

  const id = value.id;
  if (typeof id !== "string" || !PLAN_ID_RE.test(id)) {
    onError(`${path}.id`, "计划 ID 需为 1-64 位字母、数字、_ 或 -");
    return null;
  }
  if (seenIds.has(id)) {
    onError(`${path}.id`, "计划 ID 重复");
    return null;
  }
  seenIds.add(id);

  if (typeof value.enabled !== "boolean") {
    onError(`${path}.enabled`, "必须是布尔值");
  }
  const start = value.start;
  const end = value.end;
  if (typeof start !== "string" || !WEEKDAY_RE.test(start)) {
    onError(`${path}.start`, "开始时间需为 HH:MM（00:00-23:59）");
    return null;
  }
  if (typeof end !== "string" || !WEEKDAY_RE.test(end)) {
    onError(`${path}.end`, "结束时间需为 HH:MM（00:00-23:59）");
    return null;
  }
  if (start === end) {
    onError(`${path}.end`, "开始与结束时间不能相同");
    return null;
  }

  const weekdays: number[] = [];
  if (Array.isArray(value.weekdays)) {
    for (const day of value.weekdays) {
      if (!isInt(day) || day < 0 || day > 6) {
        onError(`${path}.weekdays`, "星期取值须为 0-6 的整数");
      } else if (!weekdays.includes(day)) {
        weekdays.push(day);
      }
    }
  } else {
    onError(`${path}.weekdays`, "必须是整数数组");
  }

  let note = "";
  if (value.note !== undefined) {
    if (typeof value.note !== "string" || value.note.length > 120 || /[\x00-\x1f]/.test(value.note)) {
      onError(`${path}.note`, "备注最多 120 字，不能包含控制字符");
    } else {
      note = value.note;
    }
  }

  const enabled = value.enabled === true;
  if (enabled && weekdays.length === 0) {
    onError(`${path}.weekdays`, "启用的计划至少需要选择一天");
    return null;
  }

  return { id, enabled, start, end, weekdays: [...weekdays].sort((a, b) => a - b), note };
}

function validateScheduleV2(input: Record<string, unknown>, onError: (path: string, problem: string) => void): ShutdownSchedule {
  const plansInput = input.plans;
  if (!Array.isArray(plansInput)) {
    onError("schedule.plans", "必须是数组");
    return defaultSchedule();
  }
  if (plansInput.length > MAX_PLANS) {
    onError("schedule.plans", `最多 ${MAX_PLANS} 条计划`);
  }

  const seenIds = new Set<string>();
  const plans: ShutdownPlan[] = [];
  for (const [index, value] of plansInput.slice(0, MAX_PLANS).entries()) {
    const plan = validatePlan(value, index, seenIds, onError);
    if (plan) plans.push(plan);
  }

  // 同一天内的时间重叠会让“是否在排期”产生歧义；写入前拒绝，读取时保留并提示。
  for (let i = 0; i < plans.length; i++) {
    for (let j = i + 1; j < plans.length; j++) {
      const a = plans[i];
      const b = plans[j];
      if (!a.enabled || !b.enabled) continue;
      const sharedDay = a.weekdays.some((day) => b.weekdays.includes(day));
      if (!sharedDay) continue;
      const overlap = daySegments(a).some((x) => daySegments(b).some((y) => segmentsOverlap(x, y)));
      if (overlap) {
        onError("schedule.plans", `第 ${i + 1} 条与第 ${j + 1} 条计划在同一星期内时间重叠`);
      }
    }
  }

  const skipDates = normalizeSkipDates(input.skip_dates);
  if (input.skip_dates !== undefined) {
    const problem = validateSkipDates(input.skip_dates);
    if (problem) onError("schedule.skip_dates", problem);
  }

  return { plans, skip_dates: skipDates };
}

// 旧版 window + checks.calendar_rules → 单计划 + 例外日期；逐分钟等价。
function migrateLegacy(input: Record<string, unknown>, onError: (path: string, problem: string) => void): ShutdownSchedule {
  let start = "23:00";
  let end = "08:00";
  const window = input.window;
  if (isPlainObject(window)) {
    const s = typeof window.start === "string" ? window.start : "";
    const e = typeof window.end === "string" ? window.end : "";
    if (parseWindowTime(s) !== null && parseWindowTime(e) !== null && s !== e) {
      start = s;
      end = e;
    } else {
      onError("window", "需为 HH:MM 且开始与结束不同，已使用默认 23:00-08:00");
    }
  } else {
    onError("window", "缺少窗口配置，已使用默认 23:00-08:00");
  }

  let skipWeekdays: number[] = [];
  let skipDates: string[] = [];
  const calendar = isPlainObject(input.checks) ? input.checks.calendar_rules : undefined;
  if (isPlainObject(calendar) && calendar.enabled === true) {
    const weekdayProblem = validateSkipWeekdays(calendar.skip_weekdays);
    if (weekdayProblem) onError("checks.calendar_rules.skip_weekdays", weekdayProblem);
    else skipWeekdays = (calendar.skip_weekdays as number[]).filter((day) => day >= 0 && day <= 6);

    const dateProblem = validateSkipDates(calendar.skip_dates);
    if (dateProblem) onError("checks.calendar_rules.skip_dates", dateProblem);
    else skipDates = normalizeSkipDates(calendar.skip_dates);
  }

  const weekdays = WEEKDAYS.filter((day) => !skipWeekdays.includes(day));
  return {
    plans: [{
      id: "legacy",
      enabled: weekdays.length > 0,
      start,
      end,
      weekdays,
      note: ""
    }],
    skip_dates: skipDates
  };
}

export function validateConfig(
  input: unknown,
  onError: (path: string, problem: string) => void
): ShutdownConfig {
  const config = defaultConfig();

  if (!isPlainObject(input)) {
    onError("config", "必须是 JSON 对象");
    return config;
  }

  if ("enabled" in input) {
    if (typeof input.enabled === "boolean") {
      config.enabled = input.enabled;
    } else {
      onError("enabled", "必须是布尔值");
    }
  }

  if (isPlainObject(input.schedule) && Array.isArray(input.schedule.plans)) {
    config.schedule = validateScheduleV2(input.schedule, onError);
  } else {
    config.schedule = migrateLegacy(input, onError);
  }

  if ("check_interval_sec" in input) {
    const value = input.check_interval_sec;
    if (isInt(value) && value >= 10 && value <= 3600) {
      config.check_interval_sec = value;
    } else {
      onError("check_interval_sec", "必须是 10-3600 的整数");
    }
  }

  if ("max_checks" in input) {
    const value = input.max_checks;
    if (isInt(value) && value >= 1 && value <= 720) {
      config.max_checks = value;
    } else {
      onError("max_checks", "必须是 1-720 的整数");
    }
  }

  if ("checks" in input) {
    if (!isPlainObject(input.checks)) {
      onError("checks", "必须是对象");
    } else {
      validateChecks(input.checks, config, onError);
    }
  }

  return config;
}

function validateChecks(
  checks: Record<string, unknown>,
  config: ShutdownConfig,
  onError: (path: string, problem: string) => void
) {
  if ("cpu" in checks) validateCheckItem("cpu", checks.cpu, config, onError);
  if ("load" in checks) validateCheckItem("load", checks.load, config, onError);
  if ("users" in checks) validateCheckItem("users", checks.users, config, onError);
  if ("ssh" in checks) validateCheckItem("ssh", checks.ssh, config, onError);
  if ("disk_io" in checks) validateCheckItem("disk_io", checks.disk_io, config, onError);
  if ("network" in checks) validateCheckItem("network", checks.network, config, onError);
  if ("min_uptime" in checks) validateCheckItem("min_uptime", checks.min_uptime, config, onError);
  if ("smb_sessions" in checks) validateCheckItem("smb_sessions", checks.smb_sessions, config, onError);
  if ("tcp_sessions" in checks) validateCheckItem("tcp_sessions", checks.tcp_sessions, config, onError);
  if ("download_active" in checks) validateCheckItem("download_active", checks.download_active, config, onError);
  if ("vm_running" in checks) validateCheckItem("vm_running", checks.vm_running, config, onError);
  if ("process_running" in checks) validateCheckItem("process_running", checks.process_running, config, onError);
  if ("disk_scrub" in checks) validateCheckItem("disk_scrub", checks.disk_scrub, config, onError);
  if ("host_online" in checks) validateCheckItem("host_online", checks.host_online, config, onError);
}

type CheckName = keyof ShutdownConfig["checks"];

function validateCheckItem(
  name: CheckName,
  value: unknown,
  config: ShutdownConfig,
  onError: (path: string, problem: string) => void
) {
  const prefix = `checks.${name}`;

  if (!isPlainObject(value)) {
    onError(prefix, "必须是对象");
    return;
  }

  if ("enabled" in value) {
    if (typeof value.enabled === "boolean") {
      config.checks[name].enabled = value.enabled;
    } else {
      onError(`${prefix}.enabled`, "必须是布尔值");
    }
  }

  switch (name) {
    case "cpu":
      if ("max_percent" in value) {
        const v = value.max_percent;
        if (isFiniteNumber(v) && v >= 0 && v <= 100) config.checks.cpu.max_percent = v;
        else onError("checks.cpu.max_percent", "必须是 0-100 的数字");
      }
      break;
    case "load":
      if ("max_per_core" in value) {
        const v = value.max_per_core;
        if (isFiniteNumber(v) && v >= 0 && v <= 64) config.checks.load.max_per_core = v;
        else onError("checks.load.max_per_core", "必须是 0-64 的数字");
      }
      break;
    case "users":
      if ("max_active" in value) {
        const v = value.max_active;
        if (isInt(v) && v >= 0 && v <= 100) config.checks.users.max_active = v;
        else onError("checks.users.max_active", "必须是 0-100 的整数");
      }
      break;
    case "ssh":
      if ("ports" in value) {
        const problem = validatePorts(value.ports);
        if (problem === null) config.checks.ssh.ports = value.ports as number[];
        else onError("checks.ssh.ports", problem);
      }
      break;
    case "disk_io":
      if ("max_iowait_percent" in value) {
        const v = value.max_iowait_percent;
        if (isInt(v) && v >= 0 && v <= 100) config.checks.disk_io.max_iowait_percent = v;
        else onError("checks.disk_io.max_iowait_percent", "必须是 0-100 的整数");
      }
      break;
    case "network":
      if ("max_rx_kbps" in value) {
        const v = value.max_rx_kbps;
        if (isInt(v) && v >= 0 && v <= 1048576) config.checks.network.max_rx_kbps = v;
        else onError("checks.network.max_rx_kbps", "必须是 0-1048576 的整数");
      }
      if ("max_tx_kbps" in value) {
        const v = value.max_tx_kbps;
        if (isInt(v) && v >= 0 && v <= 1048576) config.checks.network.max_tx_kbps = v;
        else onError("checks.network.max_tx_kbps", "必须是 0-1048576 的整数");
      }
      if ("exclude_interfaces" in value) {
        const problem = validateExcludeInterfaces(value.exclude_interfaces);
        if (problem === null) config.checks.network.exclude_interfaces = value.exclude_interfaces as string[];
        else onError("checks.network.exclude_interfaces", problem);
      }
      break;
    case "min_uptime":
      if ("min_sec" in value) {
        const v = value.min_sec;
        if (isInt(v) && v >= 0 && v <= 86400) config.checks.min_uptime.min_sec = v;
        else onError("checks.min_uptime.min_sec", "必须是 0-86400 的整数");
      }
      break;
    case "smb_sessions":
      break;
    case "tcp_sessions":
      if ("ports" in value) {
        const problem = validatePorts(value.ports);
        if (problem === null) config.checks.tcp_sessions.ports = value.ports as number[];
        else onError("checks.tcp_sessions.ports", problem);
      }
      break;
    case "download_active":
      if ("ports" in value) {
        const problem = validatePorts(value.ports);
        if (problem === null) config.checks.download_active.ports = value.ports as number[];
        else onError("checks.download_active.ports", problem);
      }
      if ("max_connections" in value) {
        const v = value.max_connections;
        if (isInt(v) && v >= 0 && v <= 65535) config.checks.download_active.max_connections = v;
        else onError("checks.download_active.max_connections", "必须是 0-65535 的整数");
      }
      break;
    case "vm_running":
      break;
    case "process_running":
      if ("names" in value) {
        const problem = validateStringList(
          value.names,
          PROC_NAME_RE,
          64,
          (item) => `进程名 ${JSON.stringify(item)} 非法：每项仅含 [a-zA-Z0-9_.+-] 且 ≤64 字符`
        );
        if (problem === null) config.checks.process_running.names = value.names as string[];
        else onError("checks.process_running.names", problem);
      }
      break;
    case "disk_scrub":
      break;
    case "host_online":
      if ("hosts" in value) {
        const problem = validateStringList(
          value.hosts,
          HOST_RE,
          64,
          (item) => `主机 ${JSON.stringify(item)} 非法：每项仅含 [a-zA-Z0-9.-] 且 ≤64 字符`
        );
        if (problem === null) config.checks.host_online.hosts = value.hosts as string[];
        else onError("checks.host_online.hosts", problem);
      }
      if ("route_unreachable_as_offline" in value) {
        if (typeof value.route_unreachable_as_offline === "boolean") {
          config.checks.host_online.route_unreachable_as_offline = value.route_unreachable_as_offline;
        } else {
          onError("checks.host_online.route_unreachable_as_offline", "必须是布尔值");
        }
      }
      break;
  }
}

export type ReadConfigResult = {
  config: ShutdownConfig;
  fallback: boolean;
};

export async function readConfig(): Promise<ReadConfigResult> {
  let raw: string;
  try {
    raw = await readFile(getConfigFilePath(), "utf8");
  } catch {
    return { config: defaultConfig(), fallback: true };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { config: defaultConfig(), fallback: true };
  }

  if (!isPlainObject(parsed)) {
    return { config: defaultConfig(), fallback: true };
  }

  const config = validateConfig(parsed, () => {});
  return { config, fallback: false };
}

export type StoredShutdownConfig = ShutdownConfig & {
  window: { start: string; end: string };
  schedule_days: Record<string, string[]>;
  schedule_skip_dates: string[];
  checks: ShutdownConfig["checks"] & {
    calendar_rules: { enabled: boolean; skip_weekdays: number[]; skip_dates: string[] };
  };
};

// executor 用扁平结构读取逐日区间；旧字段供尚未更新的 executor 兼容。
function buildScheduleDays(schedule: ShutdownSchedule): Record<string, string[]> {
  const days: Record<string, string[]> = {};
  for (const day of WEEKDAYS) {
    const intervals = new Set<string>();
    for (const plan of schedule.plans) {
      if (!plan.enabled || !plan.weekdays.includes(day)) continue;
      intervals.add(`${plan.start}-${plan.end}`);
    }
    days[String(day)] = [...intervals].sort((a, b) => a.slice(0, 5).localeCompare(b.slice(0, 5)));
  }
  return days;
}

function legacyMirror(schedule: ShutdownSchedule) {
  const enabledPlans = schedule.plans.filter((plan) => plan.enabled && plan.weekdays.length > 0);
  if (enabledPlans.length === 1) {
    const plan = enabledPlans[0];
    return {
      window: { start: plan.start, end: plan.end },
      calendarRules: {
        enabled: true,
        skip_weekdays: WEEKDAYS.filter((day) => !plan.weekdays.includes(day)),
        skip_dates: [...schedule.skip_dates]
      }
    };
  }
  // 多计划无法用旧字段等价表达：写入 fail-safe 镜像，旧 executor 永远不会关机。
  return {
    window: { start: "00:00", end: "00:01" },
    calendarRules: { enabled: true, skip_weekdays: [...WEEKDAYS], skip_dates: [] }
  };
}

export function toStoredConfig(config: ShutdownConfig): StoredShutdownConfig {
  const legacy = legacyMirror(config.schedule);
  return {
    version: 2,
    enabled: config.enabled,
    schedule_days: buildScheduleDays(config.schedule),
    schedule_skip_dates: [...config.schedule.skip_dates],
    check_interval_sec: config.check_interval_sec,
    max_checks: config.max_checks,
    window: legacy.window,
    checks: {
      ...config.checks,
      calendar_rules: legacy.calendarRules
    },
    // 旧执行器将 checks 之前的 enabled 都视为总开关，计划原文须放在其后。
    schedule: config.schedule
  };
}

export async function writeConfig(config: ShutdownConfig) {
  await writeFileAtomic(getConfigFilePath(), `${JSON.stringify(toStoredConfig(config), null, 2)}\n`);
}