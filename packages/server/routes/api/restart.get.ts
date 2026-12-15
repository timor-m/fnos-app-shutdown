import { defineEventHandler, setResponseStatus } from "h3";
import { ok, fail } from "../../utils/api-response";
import { readRestart } from "../../services/schedule.service";

export default defineEventHandler(async (event) => {
  try { return ok(await readRestart()); }
  catch (error) {
    setResponseStatus(event, 503);
    return fail(error instanceof Error ? error.message : "重启计划读取失败");
  }
});
