<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, type Component } from "vue";
import { Gauge, MessageCircle, Moon, MoreHorizontal, Power, Rocket, ScrollText, Sun } from "lucide-vue-next";
import appIcon from "./assets/app-icon.png";
import StatusPage from "./components/StatusPage.vue";
import PowerPage from "./components/PowerPage.vue";
import LogsPage from "./components/LogsPage.vue";
import FeedbackPage from "./components/FeedbackPage.vue";
import MorePage from "./components/MorePage.vue";

type TabKey = "status" | "power" | "logs" | "feedback" | "more";
type PowerSection = "shutdown" | "restart" | "wake";
type MoreSection = "menu" | "deploy" | "about";

const tabs: { key: TabKey; label: string; icon: Component }[] = [
  { key: "status", label: "概览", icon: Gauge },
  { key: "power", label: "电源", icon: Power },
  { key: "logs", label: "日志", icon: ScrollText },
  { key: "feedback", label: "反馈", icon: MessageCircle },
  { key: "more", label: "更多", icon: MoreHorizontal }
];

const activeTab = ref<TabKey>("status");
const activePower = ref<PowerSection>("shutdown");
const activeMore = ref<MoreSection>("menu");
const powerVisited = ref(false);
const moreVisited = ref(false);

const BASE_PATH = import.meta.env.BASE_URL.replace(/\/$/, "");

function applyPath() {
  if (location.hash.startsWith("#/")) {
    history.replaceState(null, "", `${BASE_PATH}/${location.hash.slice(2)}${location.search}`);
  }
  const relative = location.pathname.startsWith(BASE_PATH) ? location.pathname.slice(BASE_PATH.length) : "";
  const [root, section] = relative.replace(/^\/+|\/+$/g, "").split("/");
  if (root === "power" && ["shutdown", "restart", "wake"].includes(section)) {
    activeTab.value = "power";
    activePower.value = section as PowerSection;
    powerVisited.value = true;
  } else if (root === "more" && (!section || ["deploy", "about"].includes(section))) {
    activeTab.value = "more";
    activeMore.value = (section || "menu") as MoreSection;
    moreVisited.value = true;
  } else if (["logs", "feedback"].includes(root)) {
    activeTab.value = root as "logs" | "feedback";
  } else {
    activeTab.value = "status";
    if (root && root !== "overview") history.replaceState(null, "", `${BASE_PATH}/overview${location.search}`);
  }
}
function writePath(path: string) {
  const target = `${BASE_PATH}${path}${location.search}`;
  if (`${location.pathname}${location.search}` === target) return;
  history.pushState(null, "", target);
  applyPath();
}
function selectTab(tab: TabKey) {
  if (tab === "power") writePath(`/power/${activePower.value}`);
  else if (tab === "more") {
    const section = activeTab.value === "more" ? "menu" : activeMore.value;
    writePath(`/more${section === "menu" ? "" : `/${section}`}`);
  }
  else writePath(`/${tab === "status" ? "overview" : tab}`);
}
function openPower(section: PowerSection) {
  writePath(`/power/${section}`);
}
function openMore(section: MoreSection) {
  writePath(`/more${section === "menu" ? "" : `/${section}`}`);
}
applyPath();

type Theme = "light" | "dark";
const THEME_KEY = "fnos-shutdown-theme";
const media = window.matchMedia("(prefers-color-scheme: dark)");
const theme = ref<Theme>(readInitialTheme());

function readInitialTheme(): Theme {
  const stored = localStorage.getItem(THEME_KEY);
  if (stored === "light" || stored === "dark") return stored;
  return media.matches ? "dark" : "light";
}
function applyTheme(value: Theme) {
  document.documentElement.dataset.theme = value;
}
function toggleTheme() {
  theme.value = theme.value === "dark" ? "light" : "dark";
  localStorage.setItem(THEME_KEY, theme.value);
  applyTheme(theme.value);
}
function onSystemThemeChange(e: MediaQueryListEvent) {
  if (!localStorage.getItem(THEME_KEY)) {
    theme.value = e.matches ? "dark" : "light";
    applyTheme(theme.value);
  }
}
applyTheme(theme.value);

const showBackTop = ref(false);
let scrollTicking = false;
function onWindowScroll() {
  if (scrollTicking) return;
  scrollTicking = true;
  requestAnimationFrame(() => {
    showBackTop.value = window.scrollY > 2 * window.innerHeight;
    scrollTicking = false;
  });
}
function backToTop() {
  window.scrollTo({ top: 0, behavior: "smooth" });
}

onMounted(() => {
  media.addEventListener("change", onSystemThemeChange);
  window.addEventListener("scroll", onWindowScroll, { passive: true });
  window.addEventListener("popstate", applyPath);
});
onBeforeUnmount(() => {
  media.removeEventListener("change", onSystemThemeChange);
  window.removeEventListener("scroll", onWindowScroll);
  window.removeEventListener("popstate", applyPath);
});
</script>

<template>
  <header class="topbar">
    <div class="topbar-inner">
      <div class="app-title">
        <img class="app-logo" :src="appIcon" alt="智能关机" />
        <div class="app-title-text">
          <h1>智能关机</h1>
          <p>关机、重启与开机计划</p>
        </div>
      </div>
      <nav class="tabs" aria-label="主导航">
        <button v-for="tab in tabs" :key="tab.key" class="tab" :class="{ active: activeTab === tab.key }" type="button" :aria-current="activeTab === tab.key ? 'page' : undefined" @click="selectTab(tab.key)">
          <component :is="tab.icon" :size="16" />
          <span class="tab-label">{{ tab.label }}</span>
        </button>
      </nav>
      <button class="theme-toggle" type="button" :title="theme === 'dark' ? '切换到明亮主题' : '切换到暗黑主题'" :aria-label="theme === 'dark' ? '切换到明亮主题' : '切换到暗黑主题'" @click="toggleTheme">
        <Sun v-if="theme === 'dark'" :size="18" />
        <Moon v-else :size="18" />
      </button>
    </div>
  </header>

  <main class="shell" :class="`shell-${activeTab}`">
    <StatusPage v-if="activeTab === 'status'" @open-deploy="openMore('deploy')" @open-shutdown="openPower('shutdown')" @open-restart="openPower('restart')" @open-wake="openPower('wake')" />
    <PowerPage v-if="powerVisited" v-show="activeTab === 'power'" :active="activeTab === 'power'" :active-section="activePower" @update:section="openPower($event)" @open-deploy="openMore('deploy')" />
    <LogsPage v-if="activeTab === 'logs'" />
    <KeepAlive><FeedbackPage v-if="activeTab === 'feedback'" /></KeepAlive>
    <MorePage v-if="moreVisited" v-show="activeTab === 'more'" :active-section="activeMore" @update:section="openMore($event)" />
  </main>

  <nav class="mobile-tabs" aria-label="主导航">
    <button v-for="tab in tabs" :key="tab.key" type="button" :class="{ active: activeTab === tab.key }" :aria-current="activeTab === tab.key ? 'page' : undefined" @click="selectTab(tab.key)">
      <component :is="tab.icon" :size="20" />
      <span>{{ tab.label }}</span>
    </button>
  </nav>

  <Transition name="back-top">
    <button v-if="showBackTop" class="back-top" type="button" title="回到顶部" aria-label="回到顶部" @click="backToTop">
      <Rocket :size="20" />
    </button>
  </Transition>
</template>
