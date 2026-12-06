<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, onMounted, ref } from "vue";
import { ArrowLeft, Check, CircleHelp, Copy, Lightbulb, MessageCircle, Plus, RefreshCw, Search, X } from "lucide-vue-next";
import { apiGet, copyToClipboard, fetchAbout } from "../api";
import FeedbackAttachments from "./FeedbackAttachments.vue";
import FeedbackAttachmentPicker from "./FeedbackAttachmentPicker.vue";

type Attachment = { id: number; mimeType?: string };
type Ticket = { number: string; title: string; category: string; status: string; version: number; fixedVersion?: string; createdAt: string; description?: string; reproductionSteps?: string; attachments?: Attachment[]; events?: { id: number; actorType: string; content: string; toStatus?: string; fixedVersion?: string; createdAt: string; attachments?: Attachment[] }[]; eventTotal?: number };
const statuses: Record<string, string> = { received: "已收到", needs_info: "待补充", confirmed: "已确认", in_progress: "处理中", fixed_pending_release: "已修复，待发布", released_pending_verification: "已发布，待验证", resolved: "已解决", closed: "已关闭" };
const categories: Record<string, string> = { problem: "使用问题", suggestion: "功能建议", other: "其他反馈" };
const screen = ref<"list" | "detail">("list");
const items = ref<Ticket[]>([]), selected = ref<Ticket | null>(null);
const page = ref(1), total = ref(0);
const q = ref(""), status = ref("");
const busy = ref(false), error = ref(""), notice = ref("");
const qqGroup = ref("");
const qqCopyState = ref<"idle" | "copied" | "error">("idle");
let qqCopyTimer: ReturnType<typeof setTimeout> | null = null;
const category = ref("problem"), title = ref(""), description = ref(""), steps = ref(""), message = ref("");
const files = ref<File[]>([]), messageFiles = ref<File[]>([]);
const composeDialog = ref<HTMLDialogElement | null>(null);
const composeOpen = ref(false), submitting = ref(false), environmentLoading = ref(false);
const composeError = ref("");
const feedbackTypes = [{ value: "problem", label: "使用问题", icon: CircleHelp }, { value: "suggestion", label: "功能建议", icon: Lightbulb }, { value: "other", label: "其他反馈", icon: MessageCircle }];
let savedOverflow = "";
const environment = ref<Record<string, Record<string, string>> | null>(null);
const environmentRows = computed(() => Object.entries(environment.value || {}).flatMap(([group, fields]) => Object.entries(fields).map(([key, value]) => ({ label: ({ version: "应用版本", type: "部署方式", accessMode: "访问方式", platform: "系统", arch: "架构", nodeVersion: "Node.js" } as Record<string, string>)[key] || group, value: ({ fnos: "fnOS", development: "开发环境", gateway: "统一网关", port: "端口直连", darwin: "macOS", linux: "Linux", win32: "Windows", x64: "x86_64", arm64: "aarch64" } as Record<string, string>)[value] || value }))));
const operations = new Map<string, { signature: string; key: string }>();
const uploads = new WeakMap<File, { key: string; id?: number; at?: number }>();
// Works on HTTP NAS pages where crypto.randomUUID is unavailable.
function uuid() { return Array.from(crypto.getRandomValues(new Uint8Array(24)), n => n.toString(16).padStart(2, "0")).join(""); }
async function request<T>(path: string, init: RequestInit): Promise<T> {
  const res = await fetch(`${import.meta.env.BASE_URL}api/feedback/${path}`, init);
  let result;
  try { result = await res.json(); } catch { throw Error("反馈服务响应异常，请稍后重试"); }
  if (!res.ok || !result.ok) throw Error(result.error?.message || "反馈服务暂不可用");
  return result.data;
}
async function post<T>(path: string, body: unknown): Promise<T> {
  const signature = JSON.stringify(body); const previous = operations.get(path);
  const key = previous?.signature === signature ? previous.key : uuid();
  operations.set(path, { signature, key });
  const result = await request<T>(path, { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key }, body: signature });
  operations.delete(path); return result;
}
async function upload(list: File[]) {
  const ids: number[] = [];
  for (const file of list) {
    let state = uploads.get(file);
    if (!state || (state.at && Date.now() - state.at > 23 * 3600000)) { state = { key: uuid() }; uploads.set(file, state); }
    if (!state.id) {
      const form = new FormData(); form.set("file", file);
      const result = await request<{ id: number }>("upload", { method: "POST", headers: { "Idempotency-Key": state.key }, body: form });
      state.id = result.id; state.at = Date.now();
    }
    ids.push(state.id);
  }
  return ids;
}
async function run(task: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true; error.value = ""; notice.value = "";
  try { await task(); } catch (cause) { error.value = cause instanceof Error ? cause.message : "操作失败，请重试"; }
  finally { busy.value = false; }
}
async function loadList() {
  const params = new URLSearchParams({ page: String(page.value), pageSize: "20", ...(q.value.trim() ? (/^(?:[BSO]\d{4,20}|FB-\d{4}-\d{6,20})$/.test(q.value.trim()) ? { number: q.value.trim() } : { q: q.value.trim() }) : {}), ...(status.value ? { status: status.value } : {}) });
  const result = await apiGet<{ items: Ticket[]; total: number }>(`feedback/tickets?${params}`);
  items.value = result.items; total.value = result.total;
}
async function detail(number = selected.value?.number) {
  if (!number) return;
  const result = await apiGet<Ticket>(`feedback/tickets/${number}?eventPage=1&eventPageSize=50`);
  const events = [...(result.events || [])];
  for (let nextPage = 2; events.length < (result.eventTotal ?? events.length); nextPage++) {
    const next = await apiGet<Ticket>(`feedback/tickets/${number}?eventPage=${nextPage}&eventPageSize=50`);
    if (!next.events?.length) throw Error("处理记录未完整加载，请刷新重试");
    events.push(...next.events);
  }
  result.events = events;
  if (selected.value?.number !== result.number) { message.value = ""; messageFiles.value = []; }
  selected.value = result; screen.value = "detail";
}
function open(number: string) { void run(() => detail(number)); }
async function loadEnvironment() {
  environmentLoading.value = true;
  composeError.value = "";
  try { environment.value = await apiGet("feedback/environment"); }
  catch { environment.value = null; composeError.value = "运行环境读取失败，请重试后提交"; }
  finally { environmentLoading.value = false; }
}
function compose() {
  if (composeOpen.value) return;
  composeError.value = "";
  savedOverflow = document.body.style.overflow;
  document.body.style.overflow = "hidden";
  composeOpen.value = true;
  composeDialog.value?.showModal();
  void loadEnvironment();
}
function finishClose() {
  if (!composeOpen.value) return;
  composeOpen.value = false;
  document.body.style.overflow = savedOverflow;
}
function closeCompose() {
  if (submitting.value) return;
  composeDialog.value?.close();
  finishClose();
}
function releaseDialog() { composeDialog.value?.close(); finishClose(); }
onDeactivated(releaseDialog);
onBeforeUnmount(() => { releaseDialog(); if (qqCopyTimer) clearTimeout(qqCopyTimer); });
async function submit() {
  if (submitting.value || environmentLoading.value || !environment.value) return;
  if (!title.value.trim() || !description.value.trim()) { composeError.value = "请填写标题和详细描述"; return; }
  submitting.value = true; composeError.value = "";
  try {
    const result = await post<Ticket>("tickets", { category: category.value, title: title.value.trim(), description: description.value.trim(), ...(category.value === "problem" ? { reproductionSteps: steps.value.trim() } : {}), attachmentIds: await upload(files.value) });
    title.value = ""; description.value = ""; steps.value = ""; files.value = [];
    releaseDialog();
    selected.value = result; screen.value = "detail";
    await run(async () => { await detail(result.number); });
    notice.value = `反馈已提交，编号 ${result.number}`;
  } catch (cause) { composeError.value = cause instanceof Error ? cause.message : "提交失败，请重试"; }
  finally { submitting.value = false; }
}
async function update(action: "message" | "confirm" | "reopen") {
  if (!selected.value) return;
  const ticket = selected.value;
  if (action !== "confirm" && !message.value.trim() && !(action === "message" && messageFiles.value.length)) { error.value = "请填写补充说明或添加附件"; return; }
  await run(async () => {
    const body = action === "message" ? { content: message.value.trim(), attachmentIds: await upload(messageFiles.value) } : { action, expectedVersion: ticket.version, content: message.value.trim() };
    const result = await post<Ticket>(`tickets/${ticket.number}/${action === "message" ? "messages" : "resolution"}`, body);
    // Preserve the new revision if the detail refresh fails.
    if (result.version) selected.value = { ...ticket, ...result };
    message.value = ""; if (action === "message") messageFiles.value = [];
    notice.value = "操作已保存"; await detail();
  });
}
function statusTone(value: string) {
  if (value === "resolved") return "is-done";
  if (value === "closed") return "is-closed";
  if (["needs_info", "released_pending_verification"].includes(value)) return "is-attention";
  if (["confirmed", "in_progress", "fixed_pending_release"].includes(value)) return "is-active";
  return "is-received";
}
function time(value: string) { return new Date(value).toLocaleString(); }
async function copyQqGroup() {
  try { await copyToClipboard(qqGroup.value); qqCopyState.value = "copied"; }
  catch { qqCopyState.value = "error"; }
  if (qqCopyTimer) clearTimeout(qqCopyTimer);
  qqCopyTimer = setTimeout(() => { qqCopyState.value = "idle"; }, 2000);
}
onMounted(() => {
  void run(loadList);
  void fetchAbout().then(result => { qqGroup.value = result.app.qqGroup; }).catch(() => {});
});
</script>

<template>
  <section class="panel tickets">
    <header class="panel-header"><div class="ticket-heading"><h2 class="panel-title"><MessageCircle :size="18" />反馈与进度</h2><p class="ticket-subtitle">让每一个问题都有后续</p></div><button v-if="screen === 'list'" class="btn primary small" :disabled="busy" @click="compose"><Plus :size="15" />提交反馈</button><button v-else class="btn small" :disabled="busy" @click="screen = 'list'; run(loadList)"><ArrowLeft :size="15" />返回列表</button></header>
    <p v-if="error" class="ticket-error" role="alert">{{ error }} <button class="btn small" :disabled="busy" @click="run(screen === 'list' ? loadList : () => detail())">重试</button></p>
    <p v-if="notice" class="ticket-notice" role="status">{{ notice }}</p>
    <p v-if="busy" role="status">正在处理…</p>
    <template v-if="screen === 'list'">
      <form class="ticket-toolbar" @submit.prevent="page = 1; run(loadList)"><input v-model="q" class="input" aria-label="搜索反馈" placeholder="搜索编号或标题" maxlength="80" /><select v-model="status" class="input" aria-label="反馈状态" :disabled="busy" @change="page = 1; run(loadList)"><option value="">全部状态</option><option v-for="(label, key) in statuses" :key="key" :value="key">{{ label }}</option></select><button class="btn small" :disabled="busy"><Search :size="15" />搜索</button><button class="btn small" type="button" :disabled="busy" @click="run(loadList)"><RefreshCw :size="15" />刷新</button></form>
      <p v-if="!busy && !items.length && !error" class="empty-state">暂无反馈，可以提交使用问题或功能建议。</p>
      <button v-for="item in items" :key="item.number" class="ticket-row" :disabled="busy" @click="open(item.number)"><span><small>{{ item.number }} · {{ categories[item.category] || item.category }}</small><strong>{{ item.title }}</strong><small>{{ time(item.createdAt) }}<span v-if="item.fixedVersion"> · 修复版本 {{ item.fixedVersion }}</span></small></span><span class="ticket-status" :class="statusTone(item.status)">{{ statuses[item.status] || item.status }}</span></button>
      <div v-if="total > 20" class="ticket-toolbar"><button class="btn small" :disabled="busy || page === 1" @click="page--; run(loadList)">上一页</button><span>第 {{ page }} 页 · 共 {{ total }} 条</span><button class="btn small" :disabled="busy || page * 20 >= total" @click="page++; run(loadList)">下一页</button></div>
      <footer v-if="qqGroup" class="ticket-community"><span><MessageCircle :size="16" /><span>QQ 交流群 <strong>{{ qqGroup }}</strong><small>使用交流、问题讨论与版本建议</small></span></span><button class="btn small qq-copy" :class="{ copied: qqCopyState === 'copied', error: qqCopyState === 'error' }" type="button" :aria-live="qqCopyState === 'idle' ? undefined : 'polite'" @click="copyQqGroup"><Check v-if="qqCopyState === 'copied'" :size="14" /><Copy v-else :size="14" />{{ qqCopyState === 'copied' ? '已复制' : qqCopyState === 'error' ? '复制失败' : '复制群号' }}</button></footer>
    </template>
    <article v-else-if="selected" class="ticket-detail">
      <header class="ticket-detail-header">
        <div class="ticket-meta">
          <span class="ticket-number">{{ selected.number }}</span>
          <span>{{ categories[selected.category] || selected.category }}</span>
          <span class="ticket-status" :class="statusTone(selected.status)">{{ statuses[selected.status] || selected.status }}</span>
        </div>
        <h3>{{ selected.title }}</h3>
        <p class="ticket-date">提交于 {{ time(selected.createdAt) }}</p>
      </header>

      <section class="ticket-section" aria-labelledby="ticket-description-heading">
        <h4 id="ticket-description-heading">问题描述</h4>
        <p class="ticket-text">{{ selected.description }}</p>
        <FeedbackAttachments :attachments="selected.attachments" />
      </section>
      <section v-if="selected.reproductionSteps" class="ticket-section" aria-labelledby="ticket-steps-heading">
        <h4 id="ticket-steps-heading">复现步骤</h4>
        <p class="ticket-text">{{ selected.reproductionSteps }}</p>
      </section>

      <section class="ticket-section" aria-labelledby="ticket-progress-heading">
        <div class="ticket-section-heading">
          <h4 id="ticket-progress-heading">处理进度</h4>
          <button class="ticket-icon-button" type="button" :disabled="busy" :aria-busy="busy" aria-label="刷新进度" title="刷新进度" @click="run(async () => { await detail(); notice = '处理进度已刷新'; })">
            <RefreshCw :size="16" :class="{ 'is-spinning': busy }" />
          </button>
        </div>
        <p v-if="selected.fixedVersion" class="ticket-version">修复版本：{{ selected.fixedVersion }}</p>
        <ol v-if="selected.events?.length" class="ticket-timeline">
          <li v-for="(event, index) in selected.events" :key="event.id" :class="{ 'is-latest': index === 0 }">
            <div class="ticket-event-heading">
              <span v-if="index === 0" class="ticket-latest">最新</span>
              <strong :class="{ 'is-admin': event.actorType === 'admin' }">{{ event.actorType === 'admin' ? '管理员' : event.actorType === 'user' ? '我' : '系统' }}</strong>
              <span v-if="event.toStatus" class="ticket-status" :class="statusTone(event.toStatus)">{{ statuses[event.toStatus] || event.toStatus }}</span>
              <span v-else class="ticket-reply-kind">补充回复</span>
            </div>
            <div class="ticket-event-meta">
              <time>{{ time(event.createdAt) }}</time>
              <span v-if="event.fixedVersion">修复版本 {{ event.fixedVersion }}</span>
            </div>
            <p v-if="event.content" class="ticket-text">{{ event.content }}</p>
            <FeedbackAttachments :attachments="event.attachments" />
          </li>
        </ol>
        <p v-else class="ticket-muted">暂无处理记录</p>
      </section>

      <section class="ticket-section ticket-followup" aria-labelledby="ticket-followup-heading">
        <h4 id="ticket-followup-heading">补充说明</h4>
        <p class="ticket-muted">此安装的用户共享反馈记录，请勿填写账号、密钥或私人文件内容。</p>
        <form class="ticket-form" @submit.prevent="update('message')">
          <textarea v-model="message" class="input" aria-label="补充说明" rows="4" maxlength="3000" :disabled="busy" placeholder="补充问题情况，或说明仍未解决的现象…" />
          <FeedbackAttachmentPicker v-model="messageFiles" label="补充附件" :disabled="busy" />
          <div class="ticket-actions">
            <button class="btn primary" :disabled="busy || (!message.trim() && !messageFiles.length)">{{ busy ? '正在处理…' : '发送补充' }}</button>
            <button v-if="selected.status === 'released_pending_verification'" class="btn" type="button" :disabled="busy" @click="update('confirm')">确认已解决</button>
            <button v-if="['released_pending_verification', 'resolved'].includes(selected.status)" class="btn" type="button" :disabled="busy || !message.trim()" @click="update('reopen')">仍未解决</button>
          </div>
        </form>
      </section>
      <footer class="ticket-detail-footer">
        <span>请通过反馈编号跟进问题；在 QQ 群交流时可附上此编号。</span>
        <button class="btn small" type="button" :disabled="busy" @click="run(async () => { await copyToClipboard(selected!.number); notice = '反馈编号已复制'; })"><Copy :size="14" />复制编号</button>
      </footer>
    </article>

    <Teleport to="body">
      <dialog ref="composeDialog" class="feedback-dialog" aria-labelledby="feedback-compose-title" aria-describedby="feedback-compose-description" @cancel.prevent="closeCompose" @close="finishClose" @click="event => { if (event.target === composeDialog) closeCompose(); }">
        <div class="feedback-dialog-shell">
          <header class="feedback-dialog-header">
            <div><h3 id="feedback-compose-title">提交反馈</h3><p id="feedback-compose-description">描述问题，让我们更好地了解你的想法</p></div>
            <button class="feedback-dialog-close" type="button" aria-label="关闭反馈弹窗" :disabled="submitting" @click="closeCompose"><X :size="20" /></button>
          </header>
          <form class="feedback-compose-form" @submit.prevent="submit">
            <div class="feedback-dialog-body">
              <fieldset :disabled="submitting" class="feedback-compose-fields">
                <fieldset class="feedback-type-field"><legend>反馈类型</legend><div class="feedback-type-options">
                  <button v-for="type in feedbackTypes" :key="type.value" type="button" :aria-pressed="category === type.value" @click="category = type.value"><component :is="type.icon" :size="15" /><span>{{ type.label }}</span></button>
                </div></fieldset>
                <label class="feedback-field"><span>问题标题 <span class="feedback-required">*</span></span><input v-model="title" class="input" required maxlength="80" placeholder="用一句话概括问题或建议" /></label>
                <label class="feedback-field"><span>详细描述 <span class="feedback-required">*</span></span><textarea v-model="description" class="input" required rows="4" maxlength="3000" placeholder="具体遇到了什么？期望是什么？请勿填写账号、密钥或私人文件内容。" /></label>
                <FeedbackAttachmentPicker v-model="files" :disabled="submitting" />
                <details v-if="category === 'problem'" class="feedback-compose-details"><summary>复现步骤 <span>选填</span></summary><label class="feedback-field"><span>描述操作顺序</span><textarea v-model="steps" class="input" rows="2" maxlength="2000" placeholder="例如：打开哪个页面，进行了什么操作……" /></label></details>
                <details class="feedback-compose-details feedback-environment" :aria-busy="environmentLoading">
                  <summary>随反馈附带的信息<span class="feedback-environment-hint">附带版本与运行环境，便于定位问题，不包含配置、日志、账号或密钥。</span></summary>
                  <p v-if="environmentLoading" role="status">正在读取运行环境…</p>
                  <p v-if="!environment && !environmentLoading">运行环境读取失败。<button type="button" @click="loadEnvironment">重试</button></p>
                  <dl v-if="environment"><div v-for="row in environmentRows" :key="row.label"><dt>{{ row.label }}</dt><dd>{{ row.value }}</dd></div></dl>
                </details>
                <p v-if="composeError" class="ticket-error" role="alert">{{ composeError }} <button v-if="!environment && !environmentLoading" type="button" class="btn small" @click="loadEnvironment">重试</button></p>
              </fieldset>
            </div>
            <footer class="feedback-dialog-footer"><span>提交前请确认附件已遮挡隐私信息</span><div><button class="btn" type="button" :disabled="submitting" @click="closeCompose">取消</button><button class="btn primary" type="submit" :disabled="submitting || environmentLoading || !environment">{{ submitting ? '正在提交…' : '提交反馈' }}</button></div></footer>
          </form>
        </div>
      </dialog>
    </Teleport>
  </section>
</template>

<style scoped>
.tickets { color: var(--text-1); min-width: 0; }
small { color: var(--text-2); }
.ticket-heading { display: grid; gap: 3px; min-width: 0; }
.ticket-subtitle { margin: 0; color: var(--text-2); font-size: 12px; line-height: 1.6; }
.ticket-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin: 16px 0; }
.ticket-toolbar input { flex: 1; min-width: 180px; }
.ticket-toolbar select { width: auto; }
.ticket-form { display: grid; gap: 14px; min-width: 0; }
.ticket-form textarea { resize: vertical; min-height: 112px; font: inherit; line-height: 1.75; }
.ticket-form .input { width: 100%; box-sizing: border-box; }
.ticket-row { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 18px 0; width: 100%; background: transparent; border: 0; border-bottom: 1px solid var(--border); color: inherit; text-align: left; cursor: pointer; }
.ticket-row > span:first-child { display: grid; gap: 8px; min-width: 0; }
.ticket-row strong { overflow-wrap: anywhere; }
.ticket-row:hover { background: var(--bg-hover); }
.ticket-status { display: inline-flex; align-items: center; padding: 4px 9px; border-radius: 6px; font-size: 12px; font-weight: 600; line-height: 1.5; white-space: nowrap; background: var(--bg-inset); color: var(--text-2); }
.ticket-status.is-received { background: var(--info-soft); color: var(--info); }
.ticket-status.is-active { background: var(--brand-soft); color: var(--brand-text); }
.ticket-status.is-attention { background: var(--warning-soft); color: var(--warning); }
.ticket-status.is-done { background: var(--success-soft); color: var(--success); }
.ticket-error { color: var(--danger); }
.ticket-notice { color: var(--success); }
.ticket-error, .ticket-notice { margin: 12px 0; font-size: 13px; line-height: 1.7; }
.ticket-community { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--border); }
.ticket-community > span { display: flex; align-items: center; gap: 8px; min-width: 0; color: var(--text-2); }
.ticket-community > span > span { display: grid; gap: 3px; font-size: 12px; }
.ticket-community strong { color: var(--text-1); font-size: 13px; font-variant-numeric: tabular-nums; }
.ticket-community small { font-size: 11px; }
.ticket-community > button { flex-shrink: 0; }
.ticket-community .qq-copy.copied { border-color: var(--success); color: var(--success); }
.ticket-community .qq-copy.error { border-color: var(--danger); color: var(--danger); }
.ticket-detail { padding: 14px 4px 0; min-width: 0; }
.ticket-detail h3, .ticket-detail h4, .ticket-detail p { margin: 0; }
.ticket-detail-header { display: grid; gap: 10px; }
.ticket-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; color: var(--text-2); font-size: 12px; }
.ticket-meta > .ticket-status { margin-left: auto; }
.ticket-number { font-variant-numeric: tabular-nums; color: var(--text-2); }
.ticket-detail-header h3 { font-size: 19px; font-weight: 600; line-height: 1.6; overflow-wrap: anywhere; }
.ticket-detail h4 { font-size: 15px; font-weight: 600; line-height: 1.6; }
.ticket-date, .ticket-muted { color: var(--text-2); font-size: 12px; line-height: 1.8; }
.ticket-section { margin-top: 28px; min-width: 0; }
.ticket-text { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; font-weight: 400; line-height: 1.85; color: var(--text-2); }
.ticket-section > .ticket-text { margin-top: 10px; }
.ticket-section-heading { display: flex; align-items: center; gap: 6px; }
.ticket-icon-button { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; padding: 0; border: 0; border-radius: 7px; background: transparent; color: var(--text-2); cursor: pointer; flex-shrink: 0; }
.ticket-icon-button:hover:not(:disabled) { background: var(--bg-hover); color: var(--brand-text); }
.ticket-icon-button:disabled { opacity: .5; cursor: default; }
.ticket-detail .ticket-version { margin-top: 8px; font-size: 12px; line-height: 1.8; color: var(--text-2); overflow-wrap: anywhere; }
.ticket-timeline { list-style: none; padding: 0 0 0 20px; margin: 18px 0 0 6px; border-left: 2px solid var(--brand-soft); }
.ticket-timeline li { position: relative; margin: 0 0 22px; padding: 0; min-width: 0; }
.ticket-timeline li:last-child { margin-bottom: 0; }
.ticket-timeline li::before { content: ''; position: absolute; left: -26px; top: 7px; width: 10px; height: 10px; border: 2px solid var(--bg-card); border-radius: 50%; background: var(--border-strong); }
.ticket-timeline li.is-latest { padding: 14px; border: 1px solid var(--brand-soft); border-radius: 12px; background: color-mix(in srgb, var(--brand-soft) 45%, var(--bg-card)); }
.ticket-timeline li.is-latest::before { left: -28px; top: 20px; width: 12px; height: 12px; background: var(--brand); box-shadow: 0 0 0 3px var(--brand-soft); }
.ticket-event-heading { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.ticket-event-heading strong { font-size: 13px; font-weight: 600; line-height: 1.6; }
.ticket-event-heading .is-admin { color: var(--brand-text); }
.ticket-latest { padding: 2px 7px; border-radius: 999px; background: var(--brand); color: white; font-size: 11px; font-weight: 600; line-height: 1.6; }
.ticket-reply-kind { color: var(--text-3); font-size: 12px; }
.ticket-event-meta { display: flex; flex-wrap: wrap; gap: 2px 12px; margin: 7px 0; font-size: 12px; line-height: 1.7; color: var(--text-3); overflow-wrap: anywhere; }
.ticket-followup { padding-top: 24px; border-top: 1px solid var(--border); }
.ticket-followup > .ticket-muted { margin: 6px 0 12px; }
.ticket-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.ticket-detail-footer { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-top: 28px; padding-top: 18px; border-top: 1px solid var(--border); }
.ticket-detail-footer > span { font-size: 12px; color: var(--text-3); line-height: 1.8; }
.ticket-detail-footer > button { flex-shrink: 0; }
.is-spinning { animation: ticket-spin 1s linear infinite; }
@keyframes ticket-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .is-spinning { animation: none; } }
@media (max-width: 600px) {
  .ticket-row { align-items: flex-start; }
  .ticket-toolbar { gap: 8px; }
  .ticket-detail { padding: 8px 0 0; }
  .ticket-detail-header h3 { font-size: 17px; }
  .ticket-section { margin-top: 24px; }
  .ticket-timeline { padding-left: 17px; margin-left: 5px; }
  .ticket-timeline li::before { left: -23px; }
  .ticket-timeline li.is-latest { padding: 12px; }
  .ticket-timeline li.is-latest::before { left: -25px; }
  .ticket-detail-footer { flex-direction: column; align-items: stretch; gap: 10px; }
  .ticket-detail-footer > button { align-self: flex-start; }
}

.feedback-dialog { width: min(600px, calc(100vw - 48px)); max-width: none; max-height: calc(100dvh - 48px); padding: 0; margin: auto; border: 1px solid var(--border); border-radius: 20px; background: var(--bg-card); color: var(--text-1); box-shadow: var(--shadow-lg); overflow: hidden; }
.feedback-dialog::backdrop { background: rgba(0, 0, 0, .5); backdrop-filter: blur(4px); }
.feedback-dialog-shell { display: flex; flex-direction: column; max-height: calc(100dvh - 48px); }
.feedback-dialog-header { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 18px 22px; border-bottom: 1px solid var(--border); flex-shrink: 0; }
.feedback-dialog-header h3 { margin: 0; font-size: 17px; line-height: 1.6; font-weight: 600; }
.feedback-dialog-header p { margin: 4px 0 0; color: var(--text-2); font-size: 12px; line-height: 1.7; }
.feedback-dialog-close { display: grid; place-items: center; width: 34px; height: 34px; padding: 0; flex-shrink: 0; border: 0; border-radius: 9px; background: var(--bg-inset); color: var(--text-2); cursor: pointer; }
.feedback-compose-form { display: flex; flex-direction: column; min-height: 0; }
.feedback-dialog-body { min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 20px 22px; }
.feedback-compose-fields { display: grid; gap: 18px; padding: 0; border: 0; margin: 0; min-width: 0; }
.feedback-type-field { padding: 0; margin: 0; border: 0; min-width: 0; }
.feedback-type-field legend { margin-bottom: 8px; padding: 0; font-size: 13px; font-weight: 600; }
.feedback-type-options { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; padding: 3px; border: 1px solid var(--border); border-radius: 10px; background: var(--bg-inset); }
.feedback-type-options button { display: flex; align-items: center; justify-content: center; gap: 5px; padding: 8px 4px; border: 1px solid transparent; border-radius: 7px; background: transparent; color: var(--text-2); font: inherit; font-size: 12px; cursor: pointer; }
.feedback-type-options button[aria-pressed="true"] { background: var(--bg-card); color: var(--brand-text); border-color: var(--brand-soft); box-shadow: var(--shadow-sm); font-weight: 600; }
.feedback-field { display: grid; gap: 7px; min-width: 0; font-size: 13px; font-weight: 600; }
.feedback-field .input { display: block; width: 100%; min-width: 0; box-sizing: border-box; font: inherit; font-weight: 400; font-size: 13px; line-height: 1.7; }
.feedback-field textarea { resize: vertical; }
.feedback-required { color: var(--danger); }
.feedback-compose-details { padding: 12px; border-radius: 10px; background: var(--bg-inset); }
.feedback-compose-details summary { font-size: 12px; color: var(--text-2); line-height: 1.7; cursor: pointer; }
.feedback-compose-details summary > span:not(.feedback-environment-hint) { margin-left: 6px; color: var(--text-3); font-size: 11px; }
.feedback-compose-details > .feedback-field { margin-top: 12px; font-weight: 400; font-size: 12px; }
.feedback-environment-hint { display: block; margin: 5px 0 0; color: var(--text-3); font-size: 11px; }
.feedback-environment p { margin: 10px 0 0; font-size: 12px; color: var(--text-2); line-height: 1.8; }
.feedback-environment p > button { padding: 0; margin-left: 8px; border: 0; background: none; color: var(--brand-text); cursor: pointer; }
.feedback-environment dl { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 20px; margin: 14px 0 0; }
.feedback-environment dt { color: var(--text-3); font-size: 11px; }
.feedback-environment dd { margin: 4px 0 0; font-size: 12px; overflow-wrap: anywhere; line-height: 1.6; }
.feedback-dialog-footer { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 14px 22px; border-top: 1px solid var(--border); flex-shrink: 0; }
.feedback-dialog-footer > span { font-size: 11px; color: var(--text-3); line-height: 1.7; }
.feedback-dialog-footer > div { display: flex; gap: 10px; flex-shrink: 0; }
.feedback-dialog button:focus-visible, .feedback-dialog summary:focus-visible { outline: 2px solid var(--brand); outline-offset: 3px; }
.feedback-dialog button:disabled { opacity: .5; cursor: default; }
@media (max-width: 760px), (pointer: coarse) {
  .feedback-dialog { width: 100%; max-height: 96dvh; margin: auto 0 0; border-width: 1px 0 0; border-radius: 20px 20px 0 0; }
  .feedback-dialog-shell { max-height: 96dvh; }
  .feedback-dialog-header { padding: 16px; }
  .feedback-dialog-body { padding: 18px 16px; }
  .feedback-dialog-footer { flex-direction: column; align-items: stretch; gap: 10px; padding: 12px 16px max(12px, env(safe-area-inset-bottom)); }
  .feedback-dialog-footer > div > button { flex: 1; min-height: 40px; }
}
</style>
