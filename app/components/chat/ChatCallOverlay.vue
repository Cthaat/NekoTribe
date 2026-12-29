<script setup lang="ts">
import { toast } from 'vue-sonner';
import CallHistoryDialog from '@/components/b22/CallHistoryDialog.vue';
import type { ChatState } from '@/composables/useChatState';
import type { ChatDirectMessages } from '@/composables/useChatDirectMessages';

const { state, directActions } = defineProps<{
  state: ChatState;
  directActions: ChatDirectMessages;
}>();

const { t, route, app, directConversations, b22CallHistoryOpen, navTab } = state;
const { openDirectConversation } = directActions;

// The live WebRTC dialog stays mounted in app.vue across route changes.
async function handleSelectCallConversation(
  conversationId: number
): Promise<void> {
  const conversation = directConversations.value.find(
    item => item.conversation_id === conversationId
  );
  if (!conversation) {
    toast.info(t('b22.search.jumpNotice'));
    return;
  }
  b22CallHistoryOpen.value = false;
  navTab.value = 'direct';
  await openDirectConversation(conversation);
}
</script>

<template>
  <CallHistoryDialog
    v-model:open="b22CallHistoryOpen"
    @select-conversation="handleSelectCallConversation"
  />
</template>
