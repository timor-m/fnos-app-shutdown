<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { ChevronDown, CircleAlert, Clock3, Plus, RefreshCw, RotateCw, Save, Trash2 } from "lucide-vue-next";
import { apiGet, apiSend, type RestartConfig, type RestartData, type RestartPlan } from "../api";
import { formatWeekdays } from "../utils";
import ScheduleFields from "./ScheduleFields.vue";

const props = defineProps<{ active: boolean }>();
const emit = defineEmits<{ "open-deploy": [] }>();
const data = ref<RestartData | null>(null);
const draft = ref<RestartConfig | null>(null);
const revision = ref("");
const baseline = ref("");
const loading = ref(false);
const saving = ref(false);
const error = ref("");
const message = ref("");
const removedPlan = ref<{ plan: RestartPlan; index: number } | null>(null);
const expandedPlan = ref<string | null>(null);
let requestEpoch = 0;

const dirty = computed(() => !!draft.value && JSON.stringify(draft.value) !== baseline.value);
const conflicts = computed(() => {
  const slots = new Set<string>();
  const errors: string[] = [];
  for (const [i, p] of (draft.value?.plans || []).entries()) {
    if (!p.weekdays.length) errors.push(`第 ${i + 1} 条计划需要选择星期`);
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(p.time)) errors.push(`第 ${i + 1} 条计划时间无效`);
    if (!p.enabled) continue;
    for (const day of p.weekdays) {
      const slot = `${day}-${p.time}`;
      if (slots.has(slot)) errors.push(`第 ${i + 1} 条计划与其他启用计划重复`);
      slots.add(slot);
    }
  }
  return [...new Set(errors)];
});
const stale = computed(() => {
  const state = data.value?.state;
  return !state?.checked_at || Date.parse(data.value!.server_time) - Date.parse(state.checked_at) > 180_000;
});
const pending = computed(() => data.value && JSON.stringify(data.value.config) !== JSON.stringify(data.value.state?.applied_config));
const statusText = computed(() => {
  if (!data.value?.installed) return "等待自动安装重启服务";
  if (stale.value) return "尚未收到近期执行器心跳";
  if (data.value.state?.result === "error") return "重启计划执行异常";
  if (pending.value) return "等待执行器应用配置";
  return data.value.config.enabled && data.value.config.plans.some(p => p.enabled) ? "计划已启用" : "定时重启已停用";
});

function accept(result: RestartData, replaceDraft: boolean) {
  data.value = result;
  if (replaceDraft) {
    draft.value = JSON.parse(JSON.stringify(result.config));
    removedPlan.value = null;
    if (!draft.value.plans.some(p => p.id === expandedPlan.value)) expandedPlan.value = null;
    baseline.value = JSON.stringify(draft.value);
    revision.value = result.revision;
  }
}
async function load(quiet = false) {
  if (loading.value || saving.value || (!props.active && quiet)) return;
  const epoch = ++requestEpoch;
  loading.value = true;
  if (!quiet) error.value = "";
  try {
    const result = await apiGet<RestartData>("restart");
    if (epoch === requestEpoch) accept(result, !dirty.value);
  } catch (err) {
    if (!quiet) error.value = err instanceof Error ? err.message : "加载失败";
  } finally { loading.value = false; }
}
async function save() {
  if (!draft.value || conflicts.value.length) return;
  ++requestEpoch;
  saving.value = true; error.value = ""; message.value = "";
  try {
    accept(await apiSend<RestartData>("PUT", "restart", { revision: revision.value, config: draft.value }), true);
    message.value = "配置已保存，执行器将在下一分钟采用；以执行状态为准。";
  } catch (err) { error.value = err instanceof Error ? err.message : "保存失败"; }
  finally { saving.value = false; }
}
function reset() { if (data.value) { accept(data.value, true); message.value = "已恢复服务器上的配置"; } }
function add() {
  if (!draft.value || draft.value.plans.length >= 64) return;
  const bytes = new Uint8Array(16); crypto.getRandomValues(bytes);
  const id = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  draft.value.plans.push({ id, enabled: true, time: "04:00", weekdays: [0], note: "" });
  expandedPlan.value = id;
  message.value = "";
}
function removePlan(index: number) {
  if (!draft.value) return;
  const [plan] = draft.value.plans.splice(index, 1);
  if (expandedPlan.value === plan.id) expandedPlan.value = null;
  removedPlan.value = { plan, index };
}
function undoRemove() {
  if (!draft.value || !removedPlan.value || draft.value.plans.length >= 64) return;
  draft.value.plans.splice(removedPlan.value.index, 0, removedPlan.value.plan);
  removedPlan.value = null;
}
function fmt(at: string) { return at.slice(0, 16).replace("T", " "); }
function beforeUnload(event: BeforeUnloadEvent) { if (dirty.value) { event.preventDefault(); event.returnValue = ""; } }

let timer: ReturnType<typeof setInterval>;
onMounted(() => { window.addEventListener("beforeunload", beforeUnload); void load(); timer = setInterval(() => void load(true), 15000); });
onBeforeUnmount(() => { clearInterval(timer); window.removeEventListener("beforeunload", beforeUnload); });
</script>

<template>
  <div class="wake-page restart-page">
    <div v-if="error" class="feedback error" role="alert">{{ error }} <button class="btn small" @click="load()">重试读取</button></div>
    <div v-if="loading && !data" class="feedback" role="status">正在读取重启计划…</div>
    <template v-if="data && draft">
      <section class="panel">
        <header class="panel-header">
          <h2 class="panel-title"><RotateCw :size="18" /> 定时重启</h2>
          <button class="btn small" :disabled="loading || saving" @click="load()"><RefreshCw :size="14" /> {{ loading ? "刷新中…" : "刷新状态" }}</button>
        </header>
        <div class="wake-detection-grid restart-status-grid">
          <div class="wake-summary"><span class="field-desc">执行状态</span><strong :class="{ 'wake-warning': stale || pending || data.state?.result === 'error' }">{{ statusText }}</strong><span class="field-desc">{{ data.state?.checked_at ? '最近检查 ' + fmt(data.state.checked_at) : '尚无执行器心跳' }}</span></div>
          <div class="wake-summary"><span class="field-desc">下一次重启</span><strong>{{ data.next_restart ? fmt(data.next_restart.at) : '暂无计划' }}</strong><span class="field-desc">{{ data.next_restart?.note || '按 NAS 系统时间执行' }}</span></div>
          <div class="wake-summary"><span class="field-desc">最近执行</span><strong>{{ data.state?.last_run ? fmt(data.state.last_run.at) : '尚未执行' }}</strong><span class="field-desc">重启不会沿用 RTC 开机闹钟</span></div>
        </div>
        <p v-if="!data.installed" class="wake-notice wake-deploy-notice"><span>已部署的执行器会在下次验签运行时自动补齐重启服务，通常不超过 10 分钟；首次安装仍需先完成部署。</span><button class="btn small" @click="emit('open-deploy')">查看部署</button></p>
        <p v-if="data.state?.error || data.status_error" class="feedback error" role="alert">{{ data.state?.error || data.status_error }}</p>
      </section>

      <section class="panel">
        <header class="panel-header"><h2 class="panel-title"><Clock3 :size="18" /> 重启计划配置</h2><span>按 NAS 时间 · {{ data.timezone }} · {{ fmt(data.server_time) }}</span></header>
        <p v-if="data.config_error" class="feedback error">原配置无法读取：{{ data.config_error }}。下方显示关闭状态的默认配置，保存将替换损坏配置。</p>
        <fieldset :disabled="saving" class="wake-fieldset">
          <div class="wake-options">
            <label class="wake-master"><span><strong>定时重启</strong><small>{{ draft.enabled ? '已开启 · 到点直接重启设备' : '已关闭 · 可先编辑计划' }}</small></span><input v-model="draft.enabled" class="wake-switch" role="switch" aria-label="启用定时重启" type="checkbox" /></label>
          </div>
          <p class="field-desc wake-config-hint">到点直接重启，不执行智能关机的空闲检查。</p>
          <div class="wake-toolbar"><span class="wake-list-title">重启时间 <span class="wake-count">{{ draft.plans.length }}</span></span><div class="actions-row"><button v-if="draft.plans.length > 1" class="btn small" @click="draft.plans.forEach(p => p.enabled = true)">全部启用</button><button v-if="draft.plans.length > 1" class="btn small" @click="draft.plans.forEach(p => p.enabled = false)">全部停用</button><button class="btn primary small" :disabled="draft.plans.length >= 64" @click="add"><Plus :size="14" /> 新增计划</button></div></div>
          <div v-if="!draft.plans.length" class="wake-empty"><RotateCw :size="30" /><strong>还没有重启计划</strong><span>添加每天、工作日、周末或指定星期的重启时间。</span><button class="btn" @click="add">添加第一个计划</button></div>
          <article v-for="(plan, index) in draft.plans" :key="plan.id" class="wake-plan" :class="{ 'wake-plan-off': !plan.enabled, 'is-expanded': expandedPlan === plan.id }">
            <div class="wake-plan-head">
              <button class="wake-plan-summary" type="button" :aria-expanded="expandedPlan === plan.id" :aria-label="`编辑${fmt(plan.time)}重启计划`" @click="expandedPlan = expandedPlan === plan.id ? null : plan.id"><strong>{{ plan.time }}</strong><span><b>{{ formatWeekdays(plan.weekdays) }}</b><small>{{ plan.note || '无备注' }}</small></span><ChevronDown :size="16" /></button>
              <label class="wake-enable" @click.stop><input v-model="plan.enabled" class="wake-switch" role="switch" :aria-label="'启用计划 ' + (index + 1)" type="checkbox" /></label>
            </div>
            <div v-if="expandedPlan === plan.id" class="wake-plan-edit"><ScheduleFields :plan="plan" :index="index" time-label="重启时间" /><button class="btn small wake-delete" :aria-label="'删除计划 ' + (index + 1)" title="删除计划（可撤销）" @click="removePlan(index)"><Trash2 :size="16" /><span>删除计划</span></button></div>
          </article>
          <div v-if="removedPlan" class="wake-undo" role="status"><span>已删除计划，保存后生效</span><button class="btn small" :disabled="draft.plans.length >= 64" @click="undoRemove">撤销删除</button></div>
        </fieldset>
        <p v-for="conflict in conflicts" :key="conflict" class="wake-warning" role="alert"><CircleAlert :size="14" /> {{ conflict }}</p>
        <div v-if="dirty || message" class="wake-save" :class="{ 'is-dirty': dirty }"><span role="status">{{ dirty ? '有未保存的修改' : message }}</span><div v-if="dirty" class="actions-row"><button class="btn" :disabled="saving" @click="reset">撤销修改</button><button class="btn primary" :disabled="saving || conflicts.length > 0" @click="save"><Save :size="15" /> {{ saving ? '保存中…' : '保存配置' }}</button></div></div>
      </section>

      <details class="panel wake-future"><summary><Clock3 :size="16" /><strong>未来 7 天</strong><span>{{ data.preview.length }} 次安排</span></summary><p v-if="!data.config.enabled" class="wake-notice wake-preview-note">定时重启已关闭 · 以下为计划预览</p><p v-if="dirty" class="field-desc">当前编辑尚未保存，预览将在保存后更新。</p><div v-if="!data.preview.length" class="wake-empty">未来 7 天没有启用的重启计划。</div><ol v-else class="wake-preview"><li v-for="event in data.preview" :key="event.id + event.timestamp"><time>{{ fmt(event.at) }}</time><span>{{ event.note || '定时重启' }}</span></li></ol></details>
    </template>
  </div>
</template>
