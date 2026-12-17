<!--
  账户会话门控包装组件：用于包裹账户设置等敏感表单区域。
  监听 authQueueFor 的会话代际（revision）变化，当发生账号切换或登录态变更时自动卸载插槽内容并提示重新打开，
  通过递增 contentRevision 变更子容器 key，强制子组件以新会话身份彻底重建状态。
-->
<script setup lang="ts">
import { ref, onUnmounted } from 'vue';
import { useNuxtApp } from '#app';
import { authQueueFor } from '@/services/auth-request-queue';
import { Button } from '@/components/ui/button';

const { t } = useAppLocale();
const queue = authQueueFor(useNuxtApp());
// 记录当前挂载内容所属的认证代际；一旦与 queue.revision 不一致即标记会话已失效
let ownerRevision = queue.revision;
let disposed = false;
const expired = ref(queue.isIdentityChanging);
const changing = ref(queue.isIdentityChanging);
// 递增该序号用于刷新插槽包装节点的 key，确保重新打开后子组件完全重建
const contentRevision = ref(0);
const stopObserving = queue.subscribe(() => {
  changing.value = queue.isIdentityChanging;
  if (queue.revision !== ownerRevision) expired.value = true;
});
onUnmounted(() => { disposed = true; stopObserving(); });
/** 用户确认会话变更后重新挂载插槽内容，并绑定至最新认证代际 */
function reopen(): void {
  if (disposed || changing.value) return;
  ownerRevision = queue.revision;
  contentRevision.value++;
  expired.value = false;
}
</script>

<template>
  <div v-if="expired" key="preferences-expired" role="status" class="grid gap-3 rounded-xl border border-border/60 bg-card p-5">
    <p>{{ t('account.settings.sessionChanged') }}</p>
    <Button :disabled="changing" class="w-fit" @click="reopen">{{ t('account.settings.reopen') }}</Button>
  </div>
  <div v-else :key="'preferences-' + contentRevision"><slot /></div>
</template>
