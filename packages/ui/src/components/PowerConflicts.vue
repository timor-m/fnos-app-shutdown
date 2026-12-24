<script setup lang="ts">
import { computed, onActivated, onDeactivated, ref, watch } from "vue";
import { CircleAlert } from "lucide-vue-next";
import { apiGet, type WakeData, type RestartData, type ShutdownConfig } from "../api";
import { conflictGroups, powerKinds, powerLabels, type PowerPlans } from "../utils/power-conflicts";

const props = defineProps<{
  active: boolean;
  serverTime?: string;
  source: keyof PowerPlans;
  draft: PowerPlans[keyof PowerPlans];
}>();
const saved = ref<Partial<PowerPlans>>({});
const serverTime = ref("");
const unavailable = ref<string[]>([]);
const visible = ref(true);
onActivated(() => { visible.value = true; });
onDeactivated(() => { visible.value = false; });

// 只在进入页面或开启总开关时读取其他计划，编辑时间和星期只做本地计算。
watch(() => props.active && visible.value && props.draft.enabled, async (active, _, cleanup) => {
  let stale = false;
  cleanup(() => { stale = true; });
  saved.value = {};
  serverTime.value = "";
  unavailable.value = [];
  if (!active) return;
  const others = powerKinds.filter(k => k !== props.source);
  await Promise.all(others.map(async kind => {
    try {
      if (kind === "shutdown") {
        const result = await apiGet<{ config: ShutdownConfig }>("config");
        if (!stale) saved.value.shutdown = result.config;
      } else {
        const result = await apiGet<WakeData | RestartData>(kind);
        if (stale) return;
        serverTime.value = result.server_time;
        if (result.config_error) throw new Error();
        saved.value[kind] = result.config;
      }
    } catch {
      if (!stale) unavailable.value.push(powerLabels[kind]);
    }
  }));
}, { immediate: true });

const groups = computed(() => conflictGroups(props.source, { ...saved.value, [props.source]: props.draft }, props.serverTime || serverTime.value));
</script>

<template>
  <div v-if="draft.enabled && (groups.length || unavailable.length)" class="disabled-notice" role="status">
    <CircleAlert :size="18" aria-hidden="true" />
    <div>
      <div v-for="group in groups" :key="group.kind">
        <strong>与{{ powerLabels[group.kind] }}在未来 7 天有 {{ group.warnings.length }} 处计划冲突</strong>
        <ul>
          <li v-for="warning in group.warnings" :key="warning">{{ warning }}</li>
        </ul>
      </div>
      <div v-if="groups.length">按当前设置与其他已保存计划比对，不影响保存。</div>
      <div v-if="unavailable.length">{{ unavailable.join("、") }}配置读取失败，冲突检测不完整。</div>
    </div>
  </div>
</template>

<style scoped>
ul { padding: 0 0 0 18px; margin: 4px 0; max-height: 9em; overflow-y: auto; }
</style>
