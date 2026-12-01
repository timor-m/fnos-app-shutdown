<script setup lang="ts">
import { FileText } from "lucide-vue-next";
defineProps<{ attachments?: { id: number; mimeType?: string }[] }>();
const base = import.meta.env.BASE_URL;
</script>
<template>
  <div v-if="attachments?.length" class="ticket-attachments">
    <a v-for="(file, index) in attachments" :key="file.id" :href="`${base}api/feedback/attachments/${file.id}`" target="_blank" rel="noopener noreferrer" :aria-label="`查看附件 ${index + 1}`">
      <span v-if="file.mimeType === 'application/pdf'" class="pdf-card"><FileText :size="28" /><strong>PDF 附件 {{ index + 1 }}</strong><span>查看 PDF</span></span>
      <img v-else :src="`${base}api/feedback/attachments/${file.id}`" :alt="`反馈附件 ${index + 1}，点击查看原图`" loading="lazy" />
    </a>
  </div>
</template>
<style scoped>
.ticket-attachments { display: grid; grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); gap: 10px; max-width: 480px; margin: 12px 0 0; }
a { display: block; overflow: hidden; border: 1px solid var(--border); border-radius: 10px; background: var(--bg-inset); color: var(--brand-text); text-decoration: none; }
a:hover { border-color: var(--brand); }
a:focus-visible { outline: 2px solid var(--brand); outline-offset: 3px; }
img { display: block; width: 100%; height: 130px; object-fit: contain; }
.pdf-card { min-height: 130px; display: flex; align-items: center; justify-content: center; flex-direction: column; gap: 8px; font-size: 12px; }
</style>
