<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, type Component } from "vue";
import { Activity, AlarmClock, AlertTriangle, CheckCircle2, ChevronRight, Clock, History, MinusCircle, MoonStar, Power, RefreshCw, RotateCw, ScanSearch, X, XCircle } from "lucide-vue-next";
import { apiGet, apiSend, fetchDryRun, formatTime, type DryRunCheckResult, type DryRunData, type ExecutorState, type RestartData, type WakeData, type StatusData } from "../api";
import { formatClock, formatCountdown, formatRelative } from "../utils";

const emit = defineEmits<{ (e: "open-deploy"): void; (e: "open-shutdown"): void; (e: "open-restart"): void; (e: "open-wake"): void }>();
const POLL_INTERVAL_MS = 30_000;
const PLAN_POLL_INTERVAL_MS = 300_000;
const loading = ref(true);
const error = ref("");
const status = ref<StatusData | null>(null);
const nowTs = ref(Date.now());
let timer: ReturnType<typeof setInterval> | null = null;

async function loadStatus(silent = false) {
  if (!silent) { loading.value = true; error.value = ""; }
  try {
    status.value = await apiGet<StatusData>("status");
    nowTs.value = Date.now();
  } catch (err) {
    if (!silent) error.value = err instanceof Error ? err.message : "加载失败";
  } finally { if (!silent) loading.value = false; }
}

const wake = ref<WakeData | null>(null);
const wakeError = ref("");
const wakeLoading = ref(false);
async function loadWake() {
  if (wakeLoading.value) return;
  wakeLoading.value = true;
  try { wake.value = await apiGet<WakeData>("wake"); wakeError.value = ""; }
  catch (err) { wake.value = null; wakeError.value = err instanceof Error ? err.message : "读取开机信息失败"; }
  finally { wakeLoading.value = false; }
}

const restart = ref<RestartData | null>(null);
const restartError = ref("");
const restartLoading = ref(false);
async function loadRestart() {
  if (restartLoading.value) return;
  restartLoading.value = true;
  try { restart.value = await apiGet<RestartData>("restart"); restartError.value = ""; }
  catch (err) { restart.value = null; restartError.value = err instanceof Error ? err.message : "读取重启信息失败"; }
  finally { restartLoading.value = false; }
}

const deployBanner = computed<{ cls: string; text: string } | null>(() => {
  const s = status.value;
  if (!s) return null;
  const state: ExecutorState = s.executor.state;
  switch (state) {
    case "undeployed": return { cls: "danger", text: "尚未检测到执行器，自动电源计划不会生效，请先完成部署。" };
    case "outdated": return { cls: "warn", text: `执行器版本过旧（脚本 ${s.executor.status?.script_version || "未知"} · 应用 ${s.executor.appVersion}），cron 下次触发将自动验签同步；也可到部署页重跑一键命令。` };
    case "stalled": return { cls: "warn", text: "超过 20 分钟未收到执行器心跳，cron 可能失效，请到部署向导检查。" };
    default: return null;
  }
});

const skipActive = computed(() => Boolean(status.value?.skip?.active));
const masterEnabled = computed(() => Boolean(status.value?.config?.enabled));
const skipEffective = computed(() => skipActive.value && masterEnabled.value);
const skipStateText = computed(() => {
  const skip = status.value?.skip;
  if (!skip?.active) return "未跳过";
  if (!masterEnabled.value) return "已暂停";
  return skip.skipUntil ? "生效中" : "fail-safe 生效中";
});
const skipUntilDetail = computed(() => {
  const skip = status.value?.skip;
  if (!skip?.active || !skip.skipUntil) return "";
  const until = `持续至 ${formatClock(skip.skipUntil)}`;
  return masterEnabled.value ? until : `总开关关闭 · ${until}`;
});
const skipWorking = ref(false);
const skipError = ref("");
const shutdownSummary = computed(() => {
  if (!status.value?.config.enabled) return "已停用";
  const t = status.value.tonight;
  if (!t.windowStart || !t.windowEnd) return "已启用";
  return `${t.windowStart.slice(11, 16)}–${t.windowEnd.slice(11, 16)} · ${skipEffective.value ? "今晚已跳过" : "已启用"}`;
});
async function toggleSkip() {
  skipWorking.value = true; skipError.value = "";
  try {
    await apiSend(skipActive.value ? "DELETE" : "POST", "skip");
    await loadStatus(true);
  } catch (err) { skipError.value = err instanceof Error ? err.message : "操作失败"; }
  finally { skipWorking.value = false; }
}

const lastActionText = computed(() => {
  const action = status.value?.executor.status?.last_action;
  if (!action) return null;
  const map: Record<string, string> = {
    disabled: "总开关已关闭，未进入监控", skipped: "今晚跳过生效，未进入监控", out_of_window: "触发时不在工作阶段内",
    monitoring: "正在监控循环中", window_end: "监控中离开工作阶段，正常结束", max_rounds_reached: "达到最大检查轮次，未关机",
    wake_failed: "开机闹钟准备失败，本次自动关机已暂停", poweroff: "全部检查通过，已发起关机", poweroff_failed: "关机命令执行失败，请查看运行日志"
  };
  return { text: map[action] || `未知状态：${action}`, time: status.value?.executor.status?.last_trigger };
});
const phaseCountdown = computed(() => {
  const t = status.value?.tonight;
  if (!t?.windowStart || !t.windowEnd) return "";
  const target = new Date(t.inWindow ? t.windowEnd : t.windowStart).getTime();
  if (Number.isNaN(target)) return "";
  return `约 ${formatCountdown(target - nowTs.value)}后${t.inWindow ? "结束" : "进入工作"}`;
});
const currentPhaseText = computed(() => {
  const t = status.value?.tonight;
  if (!t) return "-";
  if (t.monitoring) return "工作阶段 · 监控中";
  return t.inWindow ? "工作阶段" : "休息阶段";
});

function fmt(at: string) { return at.slice(0, 16).replace("T", " "); }
type PowerSection = "shutdown" | "restart" | "wake";
const nextAction = computed(() => {
  if (!status.value) return null;
  const candidates: { at: string; timestamp: number; title: string; detail: string; section: PowerSection }[] = [];
  const shutdownAt = status.value.tonight.windowStart;
  if (status.value.config.enabled && !skipActive.value && shutdownAt && status.value.tonight.windowEnd && Date.parse(shutdownAt) > nowTs.value) {
    candidates.push({ at: shutdownAt, timestamp: Date.parse(shutdownAt), title: "进入关机监测", detail: `${formatClock(status.value.tonight.windowStart)}–${formatClock(status.value.tonight.windowEnd)} · 空闲检查通过后关机`, section: "shutdown" });
  }
  if (restart.value?.config.enabled && restart.value.next_restart) {
    const event = restart.value.next_restart;
    candidates.push({ at: event.at, timestamp: event.timestamp * 1000, title: "定时重启", detail: event.note || "到点直接重启，不执行空闲检查", section: "restart" });
  }
  if (wake.value?.config.enabled && wake.value.next_wake) {
    const event = wake.value.next_wake;
    candidates.push({ at: event.at, timestamp: event.timestamp * 1000, title: "定时开机", detail: event.note || "通过 RTC 闹钟唤醒", section: "wake" });
  }
  return candidates.filter(item => item.timestamp > nowTs.value).sort((a, b) => a.timestamp - b.timestamp)[0] || null;
});
const nextActionCountdown = computed(() => nextAction.value ? `约 ${formatCountdown(nextAction.value.timestamp - nowTs.value)}后` : "");
const restartEnabledCount = computed(() => restart.value?.config.plans.filter(p => p.enabled).length || 0);
const wakeEnabledCount = computed(() => wake.value?.config.plans.filter(p => p.enabled).length || 0);

const showCheck = ref(false);
const checkPanel = ref<HTMLElement | null>(null);
const checkRunning = ref(false);
const checkError = ref("");
const checkResult = ref<DryRunData | null>(null);
async function runChecks() {
  showCheck.value = true; checkRunning.value = true; checkError.value = "";
  try { checkResult.value = await fetchDryRun(); }
  catch (err) { checkResult.value = null; checkError.value = err instanceof Error ? err.message : "检测失败"; }
  finally {
    checkRunning.value = false;
    if (window.matchMedia("(pointer: coarse)").matches) {
      await nextTick();
      checkPanel.value?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
    }
  }
}
function onCheckClick() {
  if (showCheck.value && !checkRunning.value) { showCheck.value = false; return; }
  void runChecks();
}
const CHECK_NAME_ZH: Record<string, string> = {
  cpu: "CPU 使用率", load: "系统负载", users: "登录用户", ssh: "SSH 连接", disk_io: "磁盘 IO", network: "网络活动",
  min_uptime: "最小运行时间", smb_sessions: "SMB 会话", tcp_sessions: "TCP 连接", download_active: "下载活跃",
  vm_running: "虚拟机", process_running: "关键进程", disk_scrub: "阵列清洗", host_online: "主机在线"
};
const RESULT_ICON: Record<DryRunCheckResult, Component> = { pass: CheckCircle2, busy: XCircle, skip: MinusCircle, fail: AlertTriangle };
const RESULT_CLASS: Record<DryRunCheckResult, string> = { pass: "text-ok", busy: "cr-danger", skip: "cr-muted", fail: "text-warn" };

let planTimer: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  void loadStatus(); void loadWake(); void loadRestart();
  timer = setInterval(() => void loadStatus(true), POLL_INTERVAL_MS);
  // 计划状态变化慢，降低刷新频率，减少执行器子进程调用。
  planTimer = setInterval(() => { void loadWake(); void loadRestart(); }, PLAN_POLL_INTERVAL_MS);
});
onBeforeUnmount(() => { if (timer) clearInterval(timer); if (planTimer) clearInterval(planTimer); });
</script>

<template>
  <div v-if="loading" class="skeleton-block"><div class="skeleton" style="width: 100%; height: 76px"></div><div class="skeleton" style="width: 68%"></div><div class="skeleton" style="width: 54%"></div></div>
  <div v-else-if="error" class="feedback error">{{ error }}<button class="btn small" type="button" @click="loadStatus()">重试</button></div>
  <template v-else-if="status">
    <div v-if="deployBanner" class="status-banner" :class="deployBanner.cls"><AlertTriangle :size="16" class="banner-icon" /><p>{{ deployBanner.text }}</p><button class="btn small" type="button" @click="emit('open-deploy')">前往部署向导</button></div>

    <section class="panel overview-panel">
      <header class="panel-header"><h2 class="panel-title"><Activity :size="18" /> 运行概览</h2><span>每 30 秒自动刷新</span></header>
      <button v-if="nextAction" class="next-power" type="button" @click="nextAction.section === 'shutdown' ? emit('open-shutdown') : nextAction.section === 'restart' ? emit('open-restart') : emit('open-wake')">
        <span class="next-power-icon"><Clock :size="19" /></span>
        <span class="next-power-content"><span class="next-power-meta">下一次电源安排<small>{{ nextActionCountdown }}</small></span><small class="next-power-time">{{ fmt(nextAction.at) }}</small><span class="next-power-title">{{ nextAction.title }}</span><small>{{ nextAction.detail }}</small></span>
        <ChevronRight class="next-power-arrow" :size="18" />
      </button>
      <div v-else class="next-power next-power-empty"><span class="next-power-icon"><Clock :size="19" /></span><span class="next-power-content"><span class="next-power-meta">下一次电源安排</span><strong>暂无未来安排</strong><small>可在电源页启用关机、重启或开机计划。</small></span></div>

      <div class="power-overview-grid">
        <button type="button" @click="emit('open-shutdown')"><Power :size="18" /><span><strong>智能关机</strong><small>{{ shutdownSummary }}</small></span></button>
        <button type="button" @click="emit('open-restart')"><RotateCw :size="18" /><span><strong>定时重启</strong><small v-if="restartError">读取失败</small><small v-else-if="restart?.config.enabled">{{ restartEnabledCount }} 条启用{{ restart.next_restart ? ' · ' + fmt(restart.next_restart.at) : '' }}</small><small v-else>已停用</small></span></button>
        <button type="button" @click="emit('open-wake')"><AlarmClock :size="18" /><span><strong>定时开机</strong><small v-if="wakeError">读取失败</small><small v-else-if="wake?.config.enabled">{{ wakeEnabledCount }} 条启用{{ wake.next_wake ? ' · ' + fmt(wake.next_wake.at) : '' }}</small><small v-else>已停用</small></span></button>
      </div>

      <div class="overview-status-line"><Activity :size="15" /><span>当前阶段</span><strong>{{ currentPhaseText }}</strong><small v-if="phaseCountdown">{{ phaseCountdown }}</small></div>
      <div v-if="lastActionText" class="overview-status-line"><History :size="15" /><span>最近动作</span><strong>{{ lastActionText.text }}</strong><small>{{ formatRelative(lastActionText.time, nowTs) }} · {{ formatTime(lastActionText.time) }}</small></div>
      <div class="overview-status-line skip-overview"><MoonStar :size="15" /><span>今晚跳过</span><strong :class="{ 'text-warn': skipEffective }">{{ skipStateText }}</strong><small v-if="skipUntilDetail">{{ skipUntilDetail }}</small><button class="btn small" :class="skipActive ? 'danger' : 'primary'" type="button" :disabled="skipWorking" @click="toggleSkip">{{ skipWorking ? '处理中…' : skipActive ? '取消跳过' : '今晚跳过' }}</button></div>

      <p v-if="status.executor.status?.config_fallback" class="badge-hint warn status-hint">执行器读取配置时触发了默认值兜底，请到「电源 → 智能关机」检查并重新保存配置。</p>
      <p v-if="skipError" class="badge-hint warn status-hint">{{ skipError }}</p>
      <div class="status-actions"><p>只读检测，不会执行关机。</p><button class="btn small" type="button" :disabled="checkRunning" @click="onCheckClick"><ScanSearch :size="14" :class="{ spinning: checkRunning }" />{{ checkRunning ? '检测中…' : showCheck ? '收起检测结果' : '检测关机条件' }}</button></div>
    </section>

    <section v-if="showCheck" ref="checkPanel" class="panel overview-check-panel">
      <div class="checkrun">
        <div class="checkrun-head">
          <div class="checkrun-result">
            <span v-if="checkRunning" class="checkrun-summary">正在检测…</span>
            <template v-else-if="checkError"><XCircle :size="17" class="cr-danger" /><span class="checkrun-summary bad">检测失败</span></template>
            <template v-else-if="checkResult"><component :is="checkResult.overall === 'pass' ? CheckCircle2 : XCircle" :size="17" :class="checkResult.overall === 'pass' ? 'text-ok' : 'cr-danger'" /><span class="checkrun-summary" :class="checkResult.overall === 'pass' ? 'ok' : 'bad'">{{ checkResult.overall === 'pass' ? '当前满足关机条件' : '当前不满足关机条件' }}</span></template>
          </div>
          <span v-if="checkResult && !checkRunning" class="checkrun-time">{{ formatTime(checkResult.ranAt) }}</span>
          <div class="checkrun-actions"><button class="icon-btn" type="button" :disabled="checkRunning" title="重新检测" @click="runChecks"><RefreshCw :size="13" :class="{ spinning: checkRunning }" /></button><button class="icon-btn" type="button" title="关闭" @click="showCheck = false"><X :size="13" /></button></div>
        </div>
        <p v-if="checkError" class="checkrun-error">{{ checkError }}</p>
        <p v-else-if="checkResult?.executionMode === 'unprivileged'" class="badge-hint warn status-hint">当前为低权限检测；SMB、虚拟机和 Btrfs 清洗可能因权限显示失败。请到部署页重新执行一键部署命令，以获得与 root 执行器一致的结果。</p>
        <div v-if="checkResult" class="checkrun-list"><div v-for="c in checkResult.checks" :key="c.name" class="checkrun-item"><component :is="RESULT_ICON[c.result]" :size="15" :class="RESULT_CLASS[c.result]" /><span class="checkrun-name">{{ CHECK_NAME_ZH[c.name] || c.name }}</span><span class="checkrun-detail" :title="c.detail">{{ c.enabled ? c.detail : '未启用（视为通过）' }}</span></div></div>
      </div>
    </section>
  </template>
</template>

<style scoped>
.overview-panel { margin-top: 0; }
.next-power { display: flex; align-items: center; width: 100%; gap: 12px; padding: 13px 14px; border: 1px solid color-mix(in srgb, var(--brand) 24%, var(--border)); border-left: 3px solid var(--brand); border-radius: 6px; background: color-mix(in srgb, var(--brand) 5%, var(--bg-card)); color: var(--text-1); text-align: left; cursor: pointer; transition: border-color .15s ease, background-color .15s ease; }
.next-power:hover { border-color: color-mix(in srgb, var(--brand) 45%, var(--border)); background: color-mix(in srgb, var(--brand) 8%, var(--bg-card)); }
.next-power:focus-visible { outline: 2px solid var(--brand); outline-offset: 2px; }
.next-power-icon { display: grid; place-items: center; flex: 0 0 34px; width: 34px; height: 34px; border-radius: 50%; background: var(--brand-soft); color: var(--brand-text); }
.next-power-content { display: grid; flex: 1; gap: 4px; min-width: 0; }
.next-power-meta { display: flex; justify-content: space-between; gap: 8px; color: var(--text-2); font-size: 12px; }
.next-power-meta small { color: var(--brand-text); font-weight: 500; }
.next-power-time { color: var(--text-2); font-size: 12px; font-variant-numeric: tabular-nums; }
.next-power-content > small { color: var(--text-2); font-size: 12px; }
.next-power strong { color: var(--text-1); font-size: 17px; line-height: 1.35; font-variant-numeric: tabular-nums; }
.next-power-title { color: var(--text-1); font-size: 17px; font-weight: 600; line-height: 1.35; }
.next-power-arrow { flex-shrink: 0; color: var(--text-3); }
.next-power-empty { cursor: default; }
.next-power-empty:hover { border-color: color-mix(in srgb, var(--brand) 24%, var(--border)); background: color-mix(in srgb, var(--brand) 5%, var(--bg-card)); }
.power-overview-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0; margin-top: 0; }
.power-overview-grid button { display: flex; align-items: center; gap: 10px; min-width: 0; padding: 11px 2px; border: 0; border-bottom: 1px solid var(--border); border-radius: 0; background: transparent; color: var(--text-2); text-align: left; cursor: pointer; }
.power-overview-grid button:hover { background: transparent; color: var(--brand-text); }
.power-overview-grid button > span { display: flex; flex: 1; align-items: baseline; justify-content: space-between; gap: 12px; min-width: 0; }
.power-overview-grid strong { color: var(--text-1); font-size: 13px; flex-shrink: 0; }
.power-overview-grid small { color: var(--text-2); font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; text-align: right; }
.overview-status-line { display: grid; grid-template-columns: 18px 74px minmax(120px, auto) 1fr; align-items: baseline; gap: 6px; padding: 10px 2px; border-bottom: 1px solid var(--border); font-size: 12px; }
.overview-status-line > svg { color: var(--text-2); }
.overview-status-line > span, .overview-status-line small { color: var(--text-2); }
.overview-status-line strong { font-size: 12px; font-weight: 600; }
.skip-overview { align-items: center; }
.skip-overview .btn { justify-self: end; }
.overview-check-panel { margin-top: 10px; scroll-margin-top: 72px; }
@media (max-width: 760px) {
  .power-overview-grid { grid-template-columns: 1fr; gap: 6px; }
  .power-overview-grid button { align-items: center; padding: 10px; }
  .next-power strong, .next-power-title { font-size: 16px; }
  .overview-status-line { grid-template-columns: 18px 64px minmax(0, 1fr); }
  .overview-status-line small { grid-column: 3; }
  .skip-overview { grid-template-columns: 18px 64px minmax(0, 1fr) auto; }
  .skip-overview small { grid-column: 3; }
  .skip-overview .btn { grid-column: 4; grid-row: 1 / 3; }
}
@media (max-width: 390px) {
  .next-power { gap: 9px; padding: 12px 10px; }
  .next-power-icon { display: none; }
  .next-power-meta { flex-wrap: wrap; gap: 2px 8px; }
  .overview-status-line small { overflow-wrap: anywhere; }
  .status-actions { align-items: stretch; }
}
</style>
