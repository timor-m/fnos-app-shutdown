<script setup lang="ts">
import type { WakePlan } from "../api";
import TimePicker from "./TimePicker.vue";

const props = defineProps<{ plan: WakePlan; index: number; timeLabel: string }>();
const days = [{ value: 1, label: "一" }, { value: 2, label: "二" }, { value: 3, label: "三" }, { value: 4, label: "四" }, { value: 5, label: "五" }, { value: 6, label: "六" }, { value: 0, label: "日" }];

function matchesDays(selected: number[]) {
  return props.plan.weekdays.length === selected.length && selected.every(day => props.plan.weekdays.includes(day));
}
function toggleDay(day: number) {
  props.plan.weekdays = props.plan.weekdays.includes(day) ? props.plan.weekdays.filter(d => d !== day) : [...props.plan.weekdays, day].sort();
}
</script>

<template>
  <div class="wake-plan-fields">
    <div class="wake-field"><span>{{ timeLabel }}</span><TimePicker v-model="plan.time" :aria-label="`计划 ${index + 1} ${timeLabel}`" /></div>
    <label class="wake-field">备注<input v-model="plan.note" class="input" maxlength="120" :placeholder="`例如：工作日${timeLabel}`" /></label>
  </div>
  <div class="wake-repeat">
    <span class="field-desc">重复</span>
    <div class="wake-presets">
      <button type="button" :aria-pressed="matchesDays([0,1,2,3,4,5,6])" :class="{ selected: matchesDays([0,1,2,3,4,5,6]) }" @click="plan.weekdays = [0,1,2,3,4,5,6]">每天</button>
      <button type="button" :aria-pressed="matchesDays([1,2,3,4,5])" :class="{ selected: matchesDays([1,2,3,4,5]) }" @click="plan.weekdays = [1,2,3,4,5]">工作日</button>
      <button type="button" :aria-pressed="matchesDays([0,6])" :class="{ selected: matchesDays([0,6]) }" @click="plan.weekdays = [0,6]">周末</button>
    </div>
    <div class="wake-days" role="group" :aria-label="`计划 ${index + 1} 重复星期`">
      <button v-for="day in days" :key="day.value" type="button" :aria-pressed="plan.weekdays.includes(day.value)" :aria-label="'星期' + day.label" :class="{ selected: plan.weekdays.includes(day.value) }" @click="toggleDay(day.value)">{{ day.label }}</button>
    </div>
  </div>
</template>
