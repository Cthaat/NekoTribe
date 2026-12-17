<!--
  帖子投票编辑器组件：用于在发帖/草稿编辑器内创建、修改或移除附带投票的草稿数据。
  约束选项数量在 postPollLimits.min 与 max 之间，支持截止时间与单/多选配置，并提示草稿完整性。
-->
<script setup lang="ts">
import { useId } from 'vue';
import { Trash2 } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { newPostPollDraft, postPollLimits, postPollPayload, type PostPollDraft } from '@/utils/post-poll-draft';

// disabled 用于发帖提交期间整体锁定 fieldset 内所有投票输入控件
defineProps<{ disabled?: boolean }>();
// 投票草稿双向绑定，null 表示当前帖子不附带投票
const draft = defineModel<PostPollDraft | null>({ required: true });
const { t } = useAppLocale();
// 为每个投票选项输入框生成实例级唯一 ID 前缀，确保多编辑器共存时不冲突
const editorId = useId();
</script>

<template>
  <div class="space-y-3">
    <Button v-if="!draft" type="button" size="sm" variant="outline" class="rounded-full text-xs shadow-none" :disabled="disabled" @click="draft = newPostPollDraft()">
      {{ t('post.poll.add') }}
    </Button>
    <fieldset v-else :disabled="disabled" class="space-y-3 rounded-xl border border-border/80 bg-muted/20 p-3 sm:p-4">
      <legend class="px-1 text-sm font-semibold">{{ t('post.poll.title') }}</legend>
      <!-- 投票选项列表：低于最小数量隐藏删除，达到上限隐藏新增 -->
      <div v-for="(_, index) in draft.options" :key="index" class="flex items-center gap-2">
        <Input v-model="draft.options[index]" :id="`${editorId}-${index}`" maxlength="240"
          :aria-label="t('post.poll.option', {index:index+1})" :placeholder="t('post.poll.option', {index:index+1})" />
        <Button v-if="draft.options.length > postPollLimits.min" type="button" variant="ghost" size="icon"
          :aria-label="t('post.poll.removeOption')" @click="draft.options.splice(index,1)"><Trash2 class="h-4 w-4" /></Button>
      </div>
      <Button v-if="draft.options.length < postPollLimits.max" type="button" variant="outline" size="sm"
        @click="draft.options.push('')">{{ t('post.poll.addOption') }}</Button>
      <!-- 截止时间与多选配置行 -->
      <div class="flex flex-wrap items-end gap-3 sm:gap-5">
        <label class="flex flex-1 flex-col gap-1 text-xs font-medium">
          {{ t('post.poll.cutoff') }}
          <Input v-model="draft.closesLocal" type="datetime-local" />
        </label>
        <label class="inline-flex min-h-9 items-center gap-2 text-sm">
          <input v-model="draft.multiple" type="checkbox" />{{ t('post.poll.multiple') }}
        </label>
      </div>
      <!-- 校验提示与移除投票操作：postPollPayload 返回空时提示用户补全有效选项/截止时间 -->
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span v-if="!postPollPayload(draft)" class="text-xs text-muted-foreground">{{ t('post.poll.complete') }}</span>
        <Button type="button" variant="ghost" size="sm" class="text-muted-foreground" @click="draft = null">
          {{ t('post.poll.remove') }}
        </Button>
      </div>
    </fieldset>
  </div>
</template>
