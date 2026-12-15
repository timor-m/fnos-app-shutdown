import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { getAppConfig } from "./runtime-config";

type LogLevel = "info" | "warn" | "error";

// 超出上限时滚动为 app.log.1，最多保留两份，避免请求日志无限增长。
const MAX_LOG_BYTES = 2 * 1024 * 1024;
let dirReady: Promise<unknown> | null = null;

function ensureDir(filePath: string) {
  if (!dirReady) {
    dirReady = mkdir(dirname(filePath), { recursive: true });
    dirReady.catch(() => { dirReady = null; });
  }
  return dirReady;
}

export async function writeLog(level: LogLevel, message: string, extra?: Record<string, unknown>) {
  const config = getAppConfig();
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    message,
    extra: extra || {}
  });

  try {
    const filePath = `${config.logDir}/app.log`;
    await ensureDir(filePath);
    const info = await stat(filePath).catch(() => null);
    if (info && info.size > MAX_LOG_BYTES) await rename(filePath, `${filePath}.1`);
    await appendFile(filePath, `${line}\n`, "utf8");
  } catch {
    // Ignore filesystem write failures in template mode.
  }
}
