<script setup lang="ts">
import { AlertTriangle, Loader2, Trash2 } from 'lucide-vue-next';
import { TabsContent } from '@/components/ui/tabs';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { Group } from '@/types/groups';

defineProps<{ group: Group; deleting: boolean }>();
const deleteConfirm = defineModel<string>({ required: true });
const emit = defineEmits<{ delete: [] }>();
const { t } = useAppLocale();
</script>

<template>
  <TabsContent value="danger" class="mt-0 grid gap-4 data-[state=active]:animate-in data-[state=active]:fade-in-0 data-[state=active]:slide-in-from-bottom-1 data-[state=active]:duration-200 motion-reduce:animate-none">
    <section
      class="grid gap-4 rounded-xl border border-rose-500/30 bg-rose-50/40 p-5 shadow-none dark:bg-rose-950/20"
    >
      <div class="flex items-start gap-3">
        <span
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-rose-500/10 text-rose-600 dark:text-rose-400"
        >
          <AlertTriangle class="h-4 w-4" />
        </span>
        <div class="grid gap-1">
          <h3 class="text-sm font-semibold tracking-tight">
            {{ t('groups.manage.danger.title') }}
          </h3>
          <p class="text-xs text-muted-foreground">
            {{ t('groups.manage.danger.description') }}
          </p>
        </div>
      </div>
      <div class="grid gap-2">
        <Label
          for="delete-confirm"
          class="text-xs font-medium"
        >
          {{ t('groups.manage.danger.confirmLabel', { name: group.name }) }}
        </Label>
        <Input
          id="delete-confirm"
          v-model="deleteConfirm"
          class="h-9 shadow-xs"
          :disabled="!group.isOwner"
          :placeholder="group.name"
        />
        <Button
          variant="destructive"
          class="h-9 rounded-md shadow-xs"
          :disabled="
            !group.isOwner ||
            deleting ||
            deleteConfirm !== group.name
          "
          @click="emit('delete')"
        >
          <Loader2
            v-if="deleting"
            class="h-3.5 w-3.5 animate-spin"
          />
          <Trash2 v-else class="h-3.5 w-3.5" />
          {{ t('groups.manage.danger.delete') }}
        </Button>
      </div>
    </section>
  </TabsContent>
</template>
