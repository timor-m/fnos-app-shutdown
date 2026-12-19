import { defineEventHandler } from "h3";
import { ok } from "../../utils/api-response";
import { readConfig } from "../../services/config.service";
import { readExecutorStatus } from "../../services/executor.service";
import { readSkip } from "../../services/skip.service";
import { scheduleWindow, toLocalIso } from "../../utils/local-time";

export default defineEventHandler(async () => {
  const now = new Date();
  const [{ config }, executor, skip] = await Promise.all([
    readConfig(),
    readExecutorStatus(now),
    readSkip(now)
  ]);

  const window = scheduleWindow(now, config.schedule);

  return ok({
    executor: {
      state: executor.state,
      status: executor.status,
      appVersion: executor.appVersion,
      statusReadError: executor.statusReadError
    },
    skip,
    config: {
      enabled: config.enabled,
      checkIntervalSec: config.check_interval_sec,
      maxChecks: config.max_checks
    },
    tonight: {
      windowStart: window ? toLocalIso(window.start) : null,
      windowEnd: window ? toLocalIso(window.end) : null,
      inWindow: window?.inWindow ?? false,
      monitoring: executor.status?.monitoring === true
    }
  });
});