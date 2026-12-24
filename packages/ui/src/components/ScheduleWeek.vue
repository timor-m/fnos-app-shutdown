<script setup lang="ts">
import { computed } from "vue";
import { CalendarDays, ChevronDown } from "lucide-vue-next";
import type { WakeConfig, WakeEvent } from "../api";

const props = defineProps<{
  config: Pick<WakeConfig, "plans" | "enabled">;
  serverTime: string;
  action: string;
  next: WakeEvent | null;
  dirty: boolean;
}>();
const today = computed(() => props.serverTime.slice(0, 10));
const days = computed(() => {
  // NAS 本地日期按日历推算，不随浏览器时区偏移。
  const start = new Date(today.value + "T00:00:00Z");
  const clock = props.serverTime.slice(11, 19);
  const plans = props.config.plans.filter(p => p.enabled).sort((a, b) => a.time.localeCompare(b.time));
  return Array.from({ length: 7 }, (_, index) => {
    const day = new Date(start.getTime() + index * 86400000);
    const date = day.toISOString().slice(0, 10);
    const name = index === 0 ? "今天" : "周" + "日一二三四五六"[day.getUTCDay()];
    return {
      date, name,
      plans: plans.filter(p => p.weekdays.includes(day.getUTCDay())
        && (index !== 0 || p.time + ":00" >= clock))
    };
  });
});
const count = computed(() => days.value.reduce((sum, day) => sum + day.plans.length, 0));
</script>

<template>
  <details class="panel">
    <summary>
      <CalendarDays :size="17" /><strong>未来 7 天</strong>
      <span>{{ count }} 次安排</span><ChevronDown class="chevron" :size="16" />
    </summary>
    <p v-if="!config.enabled" class="wake-notice wake-preview-note">定时{{ action }}已关闭 · 以下为计划预览</p>
    <p v-if="dirty" class="field-desc">当前编辑尚未保存，预览将在保存后更新。</p>
    <div v-if="!count" class="wake-empty">未来 7 天没有待执行的{{ action }}计划。</div>
    <div v-else class="week" :class="{ muted: !config.enabled }">
      <div class="days">
        <div v-for="day in days" :key="day.date" class="day" :class="{ today: day.date === today }">
          <div class="heading" :aria-current="day.date === today ? 'date' : undefined">
            {{ day.name }}<small>{{ day.date.slice(5).replace("-", "/") }}</small>
          </div>
          <div class="entries">
            <span v-if="!day.plans.length" class="empty">—</span>
            <div v-for="plan in day.plans" :key="plan.id">
              <time :datetime="day.date + 'T' + plan.time"
                :class="{ next: config.enabled && next?.id === plan.id && next.at.startsWith(day.date) }">{{ plan.time }}</time>
              <small v-if="plan.note">{{ plan.note }}</small>
            </div>
          </div>
        </div>
      </div>
    </div>
  </details>
</template>

<style scoped>
summary {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 30px;
  list-style: none;
  cursor: pointer;
  color: var(--text-2);
}
summary::-webkit-details-marker { display: none; }
summary strong { color: var(--text-1); }
summary span { margin-left: auto; font-size: 12px; }
details[open] .chevron { transform: rotate(180deg); }
details[open] summary { margin-bottom: 12px; }
.week { container-type: inline-size; overflow-wrap: anywhere; }
.muted .day:not(.today),
.muted .today .heading,
.muted .today .entries small { filter: grayscale(1); opacity: .7; }
.muted .today { background: var(--bg-inset); }
.days {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  overflow: hidden;
  text-align: center;
  font-variant-numeric: tabular-nums;
}
.day + .day { border-left: 1px solid var(--border); }
.heading {
  display: flex;
  align-items: baseline;
  justify-content: center;
  gap: 6px;
  padding: 10px 0;
  background: var(--bg-inset);
  font-size: 13px;
  font-weight: 600;
}
small { display: block; font-size: 12px; font-weight: 400; color: var(--text-2); }
.today { background: var(--brand-soft); }
.today .heading {
  color: var(--brand-text);
  background: transparent;
  box-shadow: inset 0 3px var(--brand);
}
.today .heading small { color: inherit; }
.today time { color: var(--brand-text); }
.entries { padding: 12px 5px; font-size: 15px; line-height: 1.5; }
.entries div + div { margin-top: 12px; }
.empty { color: var(--text-3); }
time { display: block; white-space: nowrap; font-weight: 600; }
.next { font-weight: 700; }
@container (max-width: 660px) {
  .heading { display: block; padding: 8px 0; font-size: 12px; }
  small { font-size: 11px; }
  .entries { padding: 9px 1px; font-size: clamp(11px, 3.4cqi, 14px); }
  .entries div + div { margin-top: 8px; }
}
@container (max-width: 280px) {
  .days { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .day:nth-child(5) { border-left: 0; }
}
</style>
