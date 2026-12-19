import { createError, defineEventHandler } from "h3";
import { ok } from "../../utils/api-response";
import { readConfig } from "../../services/config.service";
import { writeSkip } from "../../services/skip.service";
import { scheduleWindow } from "../../utils/local-time";

export default defineEventHandler(async () => {
  const { config } = await readConfig();

  // 契约 §5-B：skip_until 取当前或下一窗口的 end，由应用负责算对。
  const window = scheduleWindow(new Date(), config.schedule);
  if (!window) throw createError({ statusCode: 400, statusMessage: "当前没有可跳过的关机计划" });

  const skip = await writeSkip(window.end);

  return ok({ skip });
});