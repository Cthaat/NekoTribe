<script setup lang="ts">
import { TabsContent } from '@/components/ui/tabs';

import GroupAuditLogPanel from '../GroupAuditLogPanel.vue';

defineProps<{ groupId: number; active: boolean }>();
</script>

<template>
  <TabsContent value="audit" class="mt-0 data-[state=active]:animate-in data-[state=active]:fade-in-0 data-[state=active]:slide-in-from-bottom-1 data-[state=active]:duration-200 motion-reduce:animate-none">
    <GroupAuditLogPanel v-if="active" :key="groupId" :group-id="groupId" />
  </TabsContent>
</template>
