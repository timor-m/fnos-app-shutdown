<script setup lang="ts">
import { AlarmClock, RotateCw, Settings2, type Component } from "lucide-vue-next";
import SettingsPage from "./SettingsPage.vue";
import RestartPage from "./RestartPage.vue";
import WakePage from "./WakePage.vue";

type PowerSection = "shutdown" | "restart" | "wake";
const props = defineProps<{ active: boolean; activeSection: PowerSection }>();
const emit = defineEmits<{ "update:section": [section: PowerSection]; "open-deploy": [] }>();
const tabs: { key: PowerSection; label: string; icon: Component }[] = [
  { key: "shutdown", label: "智能关机", icon: Settings2 },
  { key: "restart", label: "定时重启", icon: RotateCw },
  { key: "wake", label: "定时开机", icon: AlarmClock }
];
</script>

<template>
  <div class="power-page">
    <nav class="power-tabs" aria-label="电源功能">
      <button v-for="tab in tabs" :key="tab.key" type="button" :class="{ active: props.activeSection === tab.key }" :aria-current="props.activeSection === tab.key ? 'page' : undefined" @click="emit('update:section', tab.key)">
        <component :is="tab.icon" :size="16" />
        <span>{{ tab.label }}</span>
      </button>
    </nav>
    <KeepAlive><SettingsPage v-if="props.activeSection === 'shutdown'" :active="props.active && props.activeSection === 'shutdown'" /></KeepAlive>
    <KeepAlive><RestartPage v-if="props.activeSection === 'restart'" :active="props.active && props.activeSection === 'restart'" @open-deploy="emit('open-deploy')" /></KeepAlive>
    <KeepAlive><WakePage v-if="props.activeSection === 'wake'" :active="props.active && props.activeSection === 'wake'" @open-deploy="emit('open-deploy')" /></KeepAlive>
  </div>
</template>
