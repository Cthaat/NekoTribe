<!--
  AI 技能可用性状态条组件：供 AiConversation 顶部状态栏复用，
  通过 ARIA role="status" 展示当前技能名称与版本号、服务可用性状态及模型配置修订号。
-->
<script setup lang="ts">
import type { AiAvailabilityState, AiSkillSummary } from '@/services/ai-writing-controller';

/** availability 为服务就绪/禁用/加载状态；skill 与 modelConfigRevision 为服务端下发的元数据 */
defineProps<{ availability: AiAvailabilityState; skill?: AiSkillSummary; modelConfigRevision?: number }>();
const { t } = useAppLocale();
</script>

<template>
  <p role="status" class="text-sm text-muted-foreground">
    <span v-if="skill" class="mr-2 font-medium">
      {{ t('aiAvailability.skillVersion', { name: t(`aiAvailability.skillNames.${skill.id}`), version: skill.version }) }}
    </span>
    {{ t(`aiAvailability.${availability}`) }}
    <span v-if="modelConfigRevision !== undefined" class="mt-1 block">
      {{ t('aiAvailability.modelConfigRevision', { revision: modelConfigRevision }) }}
    </span>
  </p>
</template>
