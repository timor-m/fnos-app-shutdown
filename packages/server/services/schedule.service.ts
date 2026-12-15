import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { getDataDir } from "../utils/data-paths";
import { resolveExecutorScriptPath } from "./executor.service";

export const DEFAULT_WAKE = { version: 1, enabled: false, device: "auto", alarm_policy: "preserve", plans: [] };
export const DEFAULT_RESTART = { version: 1, enabled: false, plans: [] };

type PlanKind = "wake" | "restart";
const PLANS = {
  wake: { name: "开机", detection: "开机支持", defaults: DEFAULT_WAKE },
  restart: { name: "重启", detection: "重启计划", defaults: DEFAULT_RESTART }
} as const;
const digest = (raw: string) => createHash("sha256").update(raw).digest("hex");

// A single signed runtime supplies validation and previews to both processes.
function planRuntime(kind: PlanKind, mode: "inspect" | "validate", config: unknown): Promise<any> {
  const { name, detection } = PLANS[kind];
  const script = resolveExecutorScriptPath();
  if (!script) return Promise.reject(new Error(`找不到${name}执行器脚本`));
  return new Promise((resolve, reject) => {
    const child = execFile("/bin/bash", [script, `--${kind}-${mode}`], {
      timeout: 10_000, maxBuffer: 512 * 1024
    }, (error, stdout, stderr) => {
      if (error) return reject(new Error(stderr.trim() || `${detection}检测失败；请确认系统提供 /usr/bin/python3（3.8+）`));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error(`${name}执行器返回了无效数据`)); }
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(config));
  });
}

async function current(kind: PlanKind) {
  try {
    const handle = await open(join(getDataDir(), `${kind}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 65536) throw new Error(`${PLANS[kind].name}配置必须为不超过 64 KiB 的普通文件`);
      const raw = await handle.readFile("utf8");
      return { raw, revision: digest(raw) };
    } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { raw: JSON.stringify(PLANS[kind].defaults), revision: "missing" };
  }
}

// validate 是配置原文的纯函数，按 revision 复用结果；inspect 涉及时钟与硬件，每次重新执行。
const validated = new Map<PlanKind, { revision: string; config: unknown }>();

async function readPlan(kind: PlanKind) {
  const { raw, revision } = await current(kind);
  let config: unknown, configError: string | null = null;
  try {
    if (Buffer.byteLength(raw) > 65536) throw new Error(`${PLANS[kind].name}配置超过 64 KiB`);
    const cached = validated.get(kind);
    if (cached?.revision === revision) config = cached.config;
    else {
      config = await planRuntime(kind, "validate", JSON.parse(raw));
      validated.set(kind, { revision, config });
    }
  } catch (error) {
    configError = error instanceof Error ? error.message : "配置损坏";
    config = PLANS[kind].defaults;
  }
  return { ...await planRuntime(kind, "inspect", config), revision, config_error: configError };
}

export const readWake = () => readPlan("wake");
export const readRestart = () => readPlan("restart");

// Serialize compare-and-save so concurrent tabs cannot both pass the revision check.
const saving: Record<PlanKind, Promise<unknown>> = { wake: Promise.resolve(), restart: Promise.resolve() };

function savePlan(kind: PlanKind, body: { revision?: string; config?: unknown }) {
  const task = saving[kind].then(async () => {
    const config = await planRuntime(kind, "validate", body.config);
    const before = await current(kind);
    if (body.revision !== before.revision) throw new Error("配置已被其他窗口修改，请刷新后重试");
    const directory = getDataDir();
    await mkdir(directory, { recursive: true });
    const path = join(directory, `${kind}.json`);
    const temporary = join(directory, `.${kind}-${randomUUID()}.tmp`);
    const raw = JSON.stringify(config, null, 2) + "\n";
    const handle = await open(temporary, "wx", 0o644);
    try {
      await handle.writeFile(raw, "utf8");
      await handle.sync();
    } finally { await handle.close(); }
    try { await rename(temporary, path); } finally { await unlink(temporary).catch(() => {}); }
    validated.set(kind, { revision: digest(raw), config });
    return readPlan(kind);
  });
  saving[kind] = task.then(() => {}, () => {});
  return task;
}

export const saveWake = (body: { revision?: string; config?: unknown }) => savePlan("wake", body);
export const saveRestart = (body: { revision?: string; config?: unknown }) => savePlan("restart", body);
