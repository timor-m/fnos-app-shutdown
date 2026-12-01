import { randomBytes } from "node:crypto";
import { mkdir, readFile, link, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createError } from "h3";
import packageInfo from "../../../package.json" with { type: "json" };
import { getDataDir } from "../utils/data-paths.ts";

export const FEEDBACK_APP_ID = "fnos-app-shutdown";
export const FEEDBACK_BASE = "https://gateway.lby.link/apps/v1";
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const ATTACHMENT_TYPES = ["image/jpeg", "image/png", "image/webp", "application/pdf"];

// A complete identity is published with link(2), so concurrent first requests share one winner.
export async function feedbackIdentity(dataDir = getDataDir(), machineId = process.env.TRIM_SYS_MACHINE_ID) {
  const headers: Record<string, string> = { "x-app-id": FEEDBACK_APP_ID };
  const device = machineId?.trim();
  if (device && /^[A-Za-z0-9][A-Za-z0-9._+:-]{7,127}$/.test(device) && !/^(.)\1+$/.test(device)) {
    headers["x-device-id"] = device;
    return headers;
  }
  const path = join(dataDir, "feedback-identity");
  async function readIdentity() {
    let value: string;
    try { value = await readFile(path, "utf8"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(value) || /^(.)\1+$/.test(value)) {
      throw createError({ statusCode: 503, statusMessage: "反馈安装标识损坏，请保留数据并联系维护人员" });
    }
    return value;
  }
  let identity = await readIdentity();
  if (!identity) {
    await mkdir(dataDir, { recursive: true });
    const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      await writeFile(temp, randomBytes(32).toString("base64url"), { mode: 0o600, flag: "wx" });
      try { await link(temp, path); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    } finally { await unlink(temp).catch(() => {}); }
    identity = await readIdentity();
  }
  if (!identity) throw createError({ statusCode: 503, statusMessage: "反馈安装标识无法读取，请重试" });
  headers["x-client-id"] = identity;
  return headers;
}

export function feedbackEnvironment() {
  return {
    app: { version: packageInfo.version },
    deployment: { type: process.env.FNOS_SOCKET_PATH ? "fnos" : "development", accessMode: process.env.FNOS_SOCKET_PATH ? "gateway" : "port" },
    server: { platform: process.platform, arch: process.arch, nodeVersion: process.version }
  };
}

export async function sendFeedback(path: string, options: { method?: "GET" | "POST"; body?: BodyInit; key?: string; json?: boolean; attachment?: boolean } = {}, dependencies = { fetch: globalThis.fetch, identity: () => feedbackIdentity() }) {
  const headers: Record<string, string> = { ...await dependencies.identity(), "x-version": packageInfo.version, "User-Agent": `FnosShutdown/${packageInfo.version} (${process.env.FNOS_SOCKET_PATH ? "fnOS" : "Development"}; ${process.platform}; ${process.arch})` };
  if (!process.env.FNOS_SOCKET_PATH) headers["x-debug"] = "1";
  if (options.key) headers["Idempotency-Key"] = options.key;
  if (options.json) headers["Content-Type"] = "application/json";
  let response: Response;
  try {
    response = await dependencies.fetch(FEEDBACK_BASE + path, { method: options.method || "GET", headers, body: options.body, redirect: "error", signal: AbortSignal.timeout(30_000) });
  } catch { throw createError({ statusCode: 502, statusMessage: "暂时无法连接反馈服务，请稍后重试" }); }
  if (options.attachment && response.ok) {
    const type = response.headers.get("content-type")?.split(";")[0] || "";
    if (!ATTACHMENT_TYPES.includes(type)) { await response.body?.cancel(); throw createError({ statusCode: 502, statusMessage: "附件响应异常" }); }
    const reader = response.body?.getReader();
    if (!reader) throw createError({ statusCode: 502, statusMessage: "附件响应异常" });
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        size += value.length;
        if (size > MAX_ATTACHMENT_BYTES) { await reader.cancel(); throw Error(); }
        chunks.push(value);
      }
    } catch { throw createError({ statusCode: 502, statusMessage: "附件响应异常" }); }
    finally { reader.releaseLock(); }
    return new Response(new Uint8Array(Buffer.concat(chunks)), { headers: { "Content-Type": type, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Content-Disposition": "inline" } });
  }
  let payload;
  try { payload = await response.json(); } catch { throw createError({ statusCode: 502, statusMessage: "反馈服务响应异常" }); }
  if (!response.ok || payload?.success !== true) {
    const code = payload?.code || payload?.data?.code;
    const codes: Record<string, string> = { APP_NOT_FOUND: "反馈服务尚未登记智能关机应用，请联系维护人员", APP_DISABLED: "智能关机的反馈服务已停用", DEVICE_ID_CONFLICT: "当前安装已绑定其他设备，请联系维护人员", INSTALLATION_AUTH_INVALID: "反馈安装身份无法验证，请联系维护人员" };
    const messages: Record<number, string> = { 400: "反馈内容不符合要求，请检查填写内容", 401: "反馈安装身份无法验证，请联系维护人员", 404: "未找到反馈或附件", 409: "反馈已有变化，请刷新后重试", 410: "附件已过期，请重新选择附件", 413: "反馈或附件超过大小限制", 415: "不支持的附件格式", 422: "附件无法读取，请检查格式或 PDF 密码保护", 429: "操作过于频繁，请稍后重试" };
    throw createError({ statusCode: response.status >= 500 || response.status === 401 ? 502 : response.ok ? 502 : response.status, statusMessage: codes[code] || messages[response.status] || "反馈服务暂不可用，请稍后重试" });
  }
  return payload.data;
}
