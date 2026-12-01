import { createHash, randomBytes } from "node:crypto";
import { lstat, readFile, open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createError } from "h3";
import { getExecDir } from "../utils/data-paths.ts";
import { matchingLogLines, type LogFilter } from "../../shared/log-filter.ts";

export async function planLogClear(filter: LogFilter) {
  const file = join(getExecDir(), `${filter.date.slice(0, 7)}.log`);
  let raw = "";
  try {
    if (!(await lstat(file)).isFile()) throw Error("not a regular file");
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw createError({ statusCode: 503, statusMessage: "无法读取日志，请检查权限" });
  }
  const lines = raw ? raw.split("\n") : [];
  if (raw.endsWith("\n")) lines.pop();
  const indices = matchingLogLines(lines, filter);
  const snapshot = createHash("sha256").update(raw).digest("hex");
  return { file, raw, lines, indices, snapshot };
}

let clearing = false;
export async function clearLogSelection(filter: LogFilter, snapshot: string) {
  if (clearing) throw createError({ statusCode: 409, statusMessage: "正在清理日志，请稍后重试" });
  clearing = true;
  try {
    const plan = await planLogClear(filter);
    if (plan.snapshot !== snapshot) throw createError({ statusCode: 409, statusMessage: "日志已变化，请重新预览并确认" });
    if (!plan.indices.length) return 0;
    if (process.env.NODE_ENV === "development" && !process.env.FNOS_SOCKET_PATH) {
      const removed = new Set(plan.indices);
      const kept = plan.lines.filter((_, i) => !removed.has(i));
      const temp = `${plan.file}.${randomBytes(8).toString("hex")}.tmp`;
      try {
        const handle = await open(temp, "wx", 0o644);
        try { await handle.writeFile(kept.length ? kept.join("\n") + (plan.raw.endsWith("\n") ? "\n" : "") : ""); await handle.sync(); }
        finally { await handle.close(); }
        if (await readFile(plan.file, "utf8") !== plan.raw) throw createError({ statusCode: 409, statusMessage: "日志已变化，请重新预览并确认" });
        await rename(temp, plan.file);
      } finally { await unlink(temp).catch(() => {}); }
    } else {
      const input = `${filter.date.slice(0, 7)}\n${snapshot}\n${plan.indices.map(i => i + 1).join("\n")}\n`;
      await new Promise<void>((resolve, reject) => {
        const child = spawn("sudo", ["-n", "/usr/local/sbin/fnos-shutdown-executor.sh", "--clear-logs"], { stdio: ["pipe", "ignore", "pipe"], timeout: 15000 });
        let error = "";
        child.stderr.on("data", chunk => { if (error.length < 2048) error += chunk.toString(); });
        child.stdin.on("error", () => {});
        child.on("error", () => reject(createError({ statusCode: 503, statusMessage: "日志清理入口暂不可用，请等待执行器自动升级；仍不可用时到部署页修复" })));
        child.on("close", code => code === 0 ? resolve() : reject(createError({ statusCode: code === 4 || code === 2 ? 409 : 503, statusMessage: code === 4 || code === 2 ? error.trim() : "日志清理入口暂不可用，请等待执行器自动升级；仍不可用时到部署页修复" })));
        child.stdin.end(input);
      });
    }
    return plan.indices.length;
  } finally { clearing = false; }
}
