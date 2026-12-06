<script setup lang="ts">
import { computed, onMounted, ref, watch, type Component } from "vue";
import { ArrowLeft, ChevronRight, Info, Package } from "lucide-vue-next";
import { apiGet, type StatusData } from "../api";
import DeployPage from "./DeployPage.vue";
import AboutPage from "./AboutPage.vue";

type MoreSection = "menu" | "deploy" | "about";
const props = defineProps<{ activeSection: MoreSection }>();
const emit = defineEmits<{ "update:section": [section: MoreSection] }>();
const status = ref<StatusData | null>(null);
const items: { key: Exclude<MoreSection, "menu">; title: string; description: string; icon: Component }[] = [
  { key: "deploy", title: "部署与修复", description: "安装、升级或检查 root 执行器", icon: Package },
  { key: "about", title: "关于与系统信息", description: "应用版本、NAS 状态和项目链接", icon: Info }
];
const titles = { menu: "更多", deploy: "部署与修复", about: "关于与系统信息" };
const deployState = computed(() => {
  const state = status.value?.executor.state;
  return !state || state === "ok" ? "" : ({ undeployed: "未部署", outdated: "版本过旧", stalled: "运行异常" } as const)[state];
});
async function loadStatus() {
  try { status.value = await apiGet<StatusData>("status"); } catch { status.value = null; }
}
onMounted(loadStatus);
watch(() => props.activeSection, section => { if (section === "menu") void loadStatus(); });
</script>

<template>
  <div class="more-page">
    <section v-if="props.activeSection === 'menu'" class="panel more-menu">
      <header class="panel-header"><h2 class="panel-title">更多</h2></header>
      <button v-for="item in items" :key="item.key" class="more-link" type="button" @click="emit('update:section', item.key)">
        <span class="more-link-icon"><component :is="item.icon" :size="20" /></span>
        <span class="more-link-text"><strong>{{ item.title }}</strong><small>{{ item.description }}</small></span>
        <span v-if="item.key === 'deploy' && deployState" class="more-alert">{{ deployState }}</span>
        <ChevronRight :size="18" class="more-chevron" />
      </button>
    </section>
    <template v-else>
      <div class="more-detail-head">
        <button class="btn small" type="button" @click="emit('update:section', 'menu')"><ArrowLeft :size="16" /> 更多</button>
        <strong>{{ titles[props.activeSection] }}</strong>
      </div>
      <KeepAlive><DeployPage v-if="props.activeSection === 'deploy'" /></KeepAlive>
      <KeepAlive><AboutPage v-if="props.activeSection === 'about'" /></KeepAlive>
    </template>
  </div>
</template>
