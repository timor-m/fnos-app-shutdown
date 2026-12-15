import { computed, onBeforeUnmount, onMounted, ref, type Ref } from "vue";
import { apiGet, apiSend, type WakePlan } from "./api";

type PlanConfig = { plans: WakePlan[] };
type PlanData<C extends PlanConfig> = { config: C; revision: string };

// 定时开机/定时重启共用的计划编辑逻辑：加载、草稿、冲突校验、保存与删除撤销。
export function useScheduleEditor<C extends PlanConfig, D extends PlanData<C>>(options: {
  api: "wake" | "restart";
  active: Ref<boolean>;
  newPlan: () => Omit<WakePlan, "id">;
  savedMessage: string;
}) {
  const data = ref<D | null>(null) as Ref<D | null>;
  const draft = ref<C | null>(null) as Ref<C | null>;
  const revision = ref("");
  const baseline = ref("");
  const loading = ref(false);
  const refreshing = ref(false);
  const saving = ref(false);
  const error = ref("");
  const message = ref("");
  const removedPlan = ref<{ plan: WakePlan; index: number } | null>(null);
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

  function accept(result: D, replaceDraft: boolean) {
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
    if (loading.value || saving.value || (!options.active.value && quiet)) return;
    const epoch = ++requestEpoch;
    loading.value = true;
    if (!quiet) { error.value = ""; refreshing.value = true; }
    try {
      const result = await apiGet<D>(options.api);
      if (epoch === requestEpoch) accept(result, !dirty.value);
    } catch (err) {
      if (!quiet) error.value = err instanceof Error ? err.message : "加载失败";
    } finally { loading.value = false; refreshing.value = false; }
  }
  async function save() {
    if (!draft.value || conflicts.value.length) return;
    ++requestEpoch;
    saving.value = true; error.value = ""; message.value = "";
    try {
      accept(await apiSend<D>("PUT", options.api, { revision: revision.value, config: draft.value }), true);
      message.value = options.savedMessage;
    } catch (err) { error.value = err instanceof Error ? err.message : "保存失败"; }
    finally { saving.value = false; }
  }
  function reset() { if (data.value) { accept(data.value, true); message.value = "已恢复服务器上的配置"; } }
  function add() {
    if (!draft.value || draft.value.plans.length >= 64) return;
    // Works on fnOS HTTP origins where crypto.randomUUID may not be exposed.
    const bytes = new Uint8Array(16); crypto.getRandomValues(bytes);
    const id = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
    draft.value.plans.push({ ...options.newPlan(), id });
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
  function beforeUnload(event: BeforeUnloadEvent) {
    if (dirty.value) { event.preventDefault(); event.returnValue = ""; }
  }

  let timer: ReturnType<typeof setInterval>;
  onMounted(() => { window.addEventListener("beforeunload", beforeUnload); void load(); timer = setInterval(() => void load(true), 15000); });
  onBeforeUnmount(() => { clearInterval(timer); window.removeEventListener("beforeunload", beforeUnload); });

  return { data, draft, loading, refreshing, saving, error, message, removedPlan, expandedPlan, dirty, conflicts, load, save, reset, add, removePlan, undoRemove };
}
