import { createError, defineEventHandler, getHeader, getRequestURL, isError, setResponseStatus, setHeader } from "h3";
import { getGatewayUser } from "../../../utils/gateway-user";
import { ok, fail } from "../../../utils/api-response";
import { planLogClear, clearLogSelection } from "../../../services/log-clear.service";
import { logResultLabels, type LogFilter } from "../../../../shared/log-filter";

export default defineEventHandler(async event => {
  setHeader(event, "Cache-Control", "no-store");
  try {
    if (!getGatewayUser(event).authenticated && process.env.NODE_ENV !== "development") throw createError({ statusCode: 401, statusMessage: "请通过飞牛登录后清理日志" });
    const origin = getHeader(event, "origin");
    const devOrigin = process.env.NODE_ENV === "development" ? process.env.VITE_DEV_SERVER_URL : undefined;
    if (!origin || (new URL(origin).host !== getRequestURL(event).host && origin !== devOrigin)) throw createError({ statusCode: 403, statusMessage: "请从应用页面清理日志" });
    const reader = event.req.body?.getReader(); let raw = "";
    if (reader) try {
      let size = 0; const chunks: Uint8Array[] = [];
      while (true) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > 4096) { await reader.cancel(); throw createError({ statusCode: 413, statusMessage: "清理条件过长" }); } chunks.push(value); }
      raw = Buffer.concat(chunks).toString("utf8");
    } finally { reader.releaseLock(); }
    let body;
    try { body = JSON.parse(raw); } catch { throw createError({ statusCode: 400, statusMessage: "清理条件无效" }); }
    const filter = body?.filter as LogFilter;
    if (!filter || typeof filter.date !== "string" || !/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(filter.date) || typeof filter.keyword !== "string" || filter.keyword.length > 200 || typeof filter.result !== "string" || (filter.result !== "" && !Object.hasOwn(logResultLabels, filter.result))) throw createError({ statusCode: 400, statusMessage: "清理条件无效" });
    if (body.action === "preview") { const plan = await planLogClear(filter); return ok({ count: plan.indices.length, snapshot: plan.snapshot }); }
    if (body.action !== "clear" || typeof body.snapshot !== "string" || !/^[a-f0-9]{64}$/.test(body.snapshot)) throw createError({ statusCode: 400, statusMessage: "请先预览并确认清理范围" });
    return ok({ deleted: await clearLogSelection(filter, body.snapshot) });
  } catch (error) { setResponseStatus(event, isError(error) ? error.status : 500); return fail(isError(error) ? error.message : "日志清理失败，请稍后重试"); }
});
