<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, ref, watch } from "vue";
import { FileText, ImagePlus, X } from "lucide-vue-next";
import FeedbackImageEditor from "./FeedbackImageEditor.vue";
const editingFile = ref<File | null>(null);
onDeactivated(() => { editingFile.value = null; });
function saveEdited(file: File) { files.value = files.value.map(original => original === editingFile.value ? file : original); editingFile.value = null; }
const files = defineModel<File[]>({ required: true });
const props = withDefaults(defineProps<{ disabled?: boolean; label?: string }>(), { label: "问题附件" });
const input = ref<HTMLInputElement | null>(null);
const error = ref("");
const urls = new Map<File, string>();
const previews = computed(() => files.value.map(file => ({ file, url: urls.get(file) || "" })));
watch(files, () => {
  for (const [file, url] of urls) if (!files.value.includes(file)) { URL.revokeObjectURL(url); urls.delete(file); }
  for (const file of files.value) if (!urls.has(file)) urls.set(file, URL.createObjectURL(file));
  if (!files.value.length) error.value = "";
}, { immediate: true, flush: "sync" });
onBeforeUnmount(() => { for (const url of urls.values()) URL.revokeObjectURL(url); });
function choose(event: Event) {
  const field = event.target as HTMLInputElement;
  const added: File[] = []; const problems = new Set<string>();
  for (const file of Array.from(field.files || [])) {
    if (!["image/jpeg", "image/png", "image/webp", "application/pdf"].includes(file.type)) { problems.add("仅支持 JPG、PNG、WebP 图片和 PDF"); continue; }
    if (!file.size || file.size > 10 * 1024 * 1024) { problems.add("单个附件需大于 0 且不超过 10 MiB"); continue; }
    added.push(file);
  }
  files.value = [...files.value, ...added]; error.value = [...problems].join("；"); field.value = "";
}
function remove(index: number) { files.value = files.value.filter((_, i) => i !== index); error.value = ""; }
</script>

<template>
  <section class="attachment-picker" :aria-label="props.label">
    <div class="attachment-heading"><h4>{{ props.label }} <span>选填</span></h4><span>已添加 {{ files.length }} 个</span></div>
    <p>支持 JPG、PNG、WebP 和 PDF，单个最多 10 MiB。图片可涂鸦或打码，PDF 请先自行遮挡隐私信息。</p>
    <input ref="input" class="attachment-input" type="file" :aria-label="`选择${props.label}`" accept="image/jpeg,image/png,image/webp,application/pdf" multiple :disabled="disabled" @change="choose" />
    <div class="attachment-grid">
      <div v-for="(preview, index) in previews" :key="preview.url" class="attachment-tile">
        <a :href="preview.url" target="_blank" rel="noopener noreferrer" :aria-label="`预览附件 ${index + 1}：${preview.file.name}`" class="attachment-preview">
          <span v-if="preview.file.type === 'application/pdf'" class="attachment-pdf"><FileText :size="26" /><span>PDF</span></span>
          <img v-else :src="preview.url" :alt="`附件 ${index + 1}`" />
        </a>
        <button v-if="preview.file.type !== 'application/pdf'" class="attachment-edit" type="button" :disabled="disabled" :aria-label="`编辑附件 ${index + 1}：涂鸦或打码`" @click="editingFile = preview.file">涂鸦 / 打码</button>
        <button class="attachment-remove" type="button" :disabled="disabled" :aria-label="`删除附件 ${index + 1}`" @click="remove(index)"><X :size="14" /></button>
        <span class="attachment-name" :title="preview.file.name">{{ preview.file.name }}</span>
      </div>
      <button class="attachment-add" type="button" :disabled="disabled" :aria-label="`添加${props.label}`" @click="input?.click()"><ImagePlus :size="24" /><span>添加附件</span></button>
    </div>
    <p v-if="error" class="attachment-error" role="alert">{{ error }}</p>
  </section>
  <FeedbackImageEditor v-if="editingFile" :file="editingFile" @cancel="editingFile = null" @save="saveEdited" />
</template>

<style scoped>
.attachment-picker { min-width: 0; }
.attachment-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 6px; }
.attachment-heading h4 { margin: 0; font-size: 13px; font-weight: 600; }
.attachment-heading h4 span { margin-left: 5px; font-weight: 400; }
.attachment-heading > span, .attachment-heading h4 span { color: var(--text-3); font-size: 11px; }
.attachment-picker p { margin: 0; color: var(--text-3); font-size: 11px; line-height: 1.8; }
.attachment-input { display: none; }
.attachment-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 120px)); gap: 10px; margin-top: 10px; }
.attachment-tile { position: relative; min-width: 0; }
.attachment-preview, .attachment-add { display: block; width: 100%; aspect-ratio: 4 / 3; padding: 0; border: 1px solid var(--border); border-radius: 10px; background: var(--bg-inset); overflow: hidden; }
.attachment-preview img { display: block; width: 100%; height: 100%; object-fit: contain; }
.attachment-add { display: flex; align-items: center; justify-content: center; flex-direction: column; gap: 7px; color: var(--brand-text); border-style: dashed; font: inherit; font-size: 12px; cursor: pointer; }
.attachment-add:hover:not(:disabled) { border-color: var(--brand); background: var(--brand-soft); }
.attachment-edit { position: absolute; bottom: 24px; left: 5px; right: 5px; padding: 4px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg-card); color: var(--brand-text); font: inherit; font-size: 11px; cursor: pointer; }
.attachment-remove { position: absolute; top: 5px; right: 5px; display: grid; place-items: center; width: 27px; height: 27px; padding: 0; border: 1px solid var(--border); border-radius: 50%; background: var(--bg-card); color: var(--text-2); cursor: pointer; }
.attachment-name { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: 5px; color: var(--text-2); font-size: 11px; }
.attachment-pdf { display: flex; height: 100%; align-items: center; justify-content: center; flex-direction: column; gap: 5px; color: var(--brand-text); font-size: 11px; }
.attachment-picker .attachment-error { color: var(--danger); margin-top: 8px; }
button:disabled { opacity: .5; cursor: default; }
a:focus-visible, button:focus-visible { outline: 2px solid var(--brand); outline-offset: 3px; }
</style>
