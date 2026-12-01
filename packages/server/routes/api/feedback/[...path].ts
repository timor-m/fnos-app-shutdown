import { createError, isError, defineEventHandler, getHeader, getQuery, getRequestURL, getRouterParam, setHeader } from "h3";
import { getGatewayUser } from "../../../utils/gateway-user";
import { ok, fail } from "../../../utils/api-response";
import { ATTACHMENT_TYPES, MAX_ATTACHMENT_BYTES, feedbackEnvironment, sendFeedback } from "../../../services/feedback.service";

async function boundedBody(request: Request, max: number) {
  const reader = request.body?.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  if (reader) try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.length;
      if (size > max) { await reader.cancel(); throw createError({ statusCode: 413, statusMessage: "反馈或附件超过大小限制" }); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}

export default defineEventHandler(async event => {
  setHeader(event, "Cache-Control", "no-store");
  // Feedback identities are shared by this installation; loopback HTTP remains reserved for deployment.
  if (!getGatewayUser(event).authenticated && process.env.NODE_ENV !== "development") {
    event.res.status = 401;
    return fail("请通过飞牛登录后使用反馈功能");
  }
  try {
    const path = "/" + (getRouterParam(event, "path") || "");
    const method = event.req.method;
    const ticket = "/tickets/(?:[BSO]\\d{4,20}|FB-\\d{4}-\\d{6,20})";
    if (method === "GET" && path === "/environment") return ok(feedbackEnvironment());
    if (method === "GET" && /^\/attachments\/[1-9]\d{0,15}$/.test(path)) {
      if (!Number.isSafeInteger(Number(path.split("/").at(-1)))) throw createError({ statusCode: 400, statusMessage: "附件编号无效" });
      setHeader(event, "Cache-Control", "private, no-store");
      return await sendFeedback(path.replace("/attachments/", "/feedback-attachments/"), { attachment: true });
    }
    if (method === "GET" && (path === "/tickets" || new RegExp("^" + ticket + "$", "u").test(path))) {
      const allowed = path === "/tickets" ? ["page", "pageSize", "number", "q", "status", "category"] : ["eventPage", "eventPageSize"];
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(getQuery(event))) {
        if (!allowed.includes(key) || typeof value !== "string" || value.length > 80) throw createError({ statusCode: 400, statusMessage: "查询参数无效" });
        if (/^(page|pageSize|eventPage|eventPageSize)$/.test(key) && (!/^[1-9]\d*$/.test(value) || Number(value) > (key.endsWith("Size") ? 50 : 10000))) throw createError({ statusCode: 400, statusMessage: "分页参数无效" });
        params.set(key, value);
      }
      return ok(await sendFeedback(path.replace("/tickets", "/feedbacks") + (params.size ? "?" + params : "")));
    }
    if (method !== "POST" || !(path === "/upload" || path === "/tickets" || new RegExp("^" + ticket + "/(messages|resolution)$", "u").test(path))) throw createError({ statusCode: 404, statusMessage: "反馈接口不存在" });
    const origin = getHeader(event, "origin");
    // Nitro sees its own port behind Vite; permit only the configured dev frontend origin.
    const devOrigin = process.env.NODE_ENV === "development" ? process.env.VITE_DEV_SERVER_URL : undefined;
    if (!origin || (new URL(origin).host !== getRequestURL(event).host && origin !== devOrigin)) throw createError({ statusCode: 403, statusMessage: "请从应用页面提交反馈" });
    const key = getHeader(event, "idempotency-key") || "";
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(key)) throw createError({ statusCode: 400, statusMessage: "缺少有效请求标识" });
    if (path === "/upload") {
      const type = getHeader(event, "content-type") || "";
      if (!type.startsWith("multipart/form-data;")) throw createError({ statusCode: 415, statusMessage: "附件请求格式无效" });
      const bytes = await boundedBody(event.req, MAX_ATTACHMENT_BYTES + 65536);
      let form: FormData;
      try { form = await new Response(bytes, { headers: { "Content-Type": type } }).formData(); }
      catch { throw createError({ statusCode: 400, statusMessage: "附件请求格式无效" }); }
      const files = form.getAll("file"); const file = files[0];
      if (files.length !== 1 || !(file instanceof File) || !file.size || file.size > MAX_ATTACHMENT_BYTES || !ATTACHMENT_TYPES.includes(file.type)) throw createError({ statusCode: 400, statusMessage: "请选择不超过 10 MiB 的 JPG、PNG、WebP 图片或 PDF" });
      const suffix: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "application/pdf": "pdf" };
      const upload = new FormData(); upload.set("file", file, `attachment.${suffix[file.type]}`);
      return ok(await sendFeedback("/feedback-attachments", { method: "POST", key, body: upload }));
    }
    if (!getHeader(event, "content-type")?.startsWith("application/json")) throw createError({ statusCode: 415, statusMessage: "请求格式无效" });
    let body: Record<string, unknown>;
    try { body = JSON.parse((await boundedBody(event.req, 65536)).toString()); }
    catch (error) { if ((error as {statusCode?: number}).statusCode === 413) throw error; throw createError({ statusCode: 400, statusMessage: "反馈内容格式无效" }); }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw createError({ statusCode: 400, statusMessage: "反馈内容格式无效" });
    const allowed = path === "/tickets" ? ["category", "title", "description", "reproductionSteps", "attachmentIds"] : path.endsWith("/messages") ? ["content", "attachmentIds"] : ["action", "expectedVersion", "content"];
    if (Object.keys(body).some(key => !allowed.includes(key))) throw createError({ statusCode: 400, statusMessage: "反馈包含不支持的字段" });
    if (path === "/tickets") body.environment = feedbackEnvironment();
    return ok(await sendFeedback(path.replace("/tickets", "/feedbacks"), { method: "POST", key, json: true, body: JSON.stringify(body) }));
  } catch (error) {
    event.res.status = isError(error) ? error.status : 500;
    return fail(isError(error) ? error.message : "反馈服务暂不可用，请稍后重试");
  }
});
