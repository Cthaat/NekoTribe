<script setup lang="ts">
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Avatar,
  AvatarFallback,
  AvatarImage
} from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription
} from '@/components/ui/dialog';
import type { PreviewPostVM } from '@/types/posts';

defineProps<{
  title: string;
  description: string;
  empty: string;
  isDialogLoading: boolean;
  dialogError: string | null;
  selectableTweets: PreviewPostVM[];
}>();
const open = defineModel<boolean>('open', { required: true });
const emit = defineEmits<{ select: [tweet: PreviewPostVM] }>();

function getInitials(name: string): string {
  return name.trim().slice(0, 2).toUpperCase() || '?';
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>{{ title }}</DialogTitle>
        <DialogDescription>{{ description }}</DialogDescription>
      </DialogHeader>
      <ScrollArea class="max-h-[60vh] py-4 pr-4">
        <div
          v-if="isDialogLoading"
          class="space-y-3"
        >
          <Skeleton
            v-for="item in 4"
            :key="item"
            class="h-24 rounded-lg"
          />
        </div>

        <div
          v-else-if="dialogError"
          class="text-center text-destructive"
        >
          <p>{{ dialogError }}</p>
        </div>

        <div
          v-else-if="selectableTweets.length === 0"
          class="text-center text-muted-foreground"
        >
          <p>{{ empty }}</p>
        </div>

        <div v-else class="grid gap-4">
          <Button
            v-for="tweet in selectableTweets"
            :key="tweet.id"
            type="button"
            variant="outline"
            class="h-auto w-full justify-start rounded-lg p-3 text-left"
            @click="emit('select', tweet)"
          >
            <div class="flex min-w-0 gap-3">
              <Avatar class="h-8 w-8">
                <AvatarImage
                  :src="tweet.author.avatarUrl"
                  :alt="tweet.author.name"
                />
                <AvatarFallback>
                  {{ getInitials(tweet.author.name) }}
                </AvatarFallback>
              </Avatar>
              <div class="min-w-0 flex-1">
                <div class="flex items-center text-sm">
                  <span class="truncate font-bold">{{
                    tweet.author.name
                  }}</span>
                  <span class="ml-1 truncate text-muted-foreground">
                    @{{ tweet.author.username }}
                  </span>
                </div>
                <p
                  class="mt-1 line-clamp-3 whitespace-normal text-sm leading-snug text-muted-foreground"
                >
                  {{ tweet.content }}
                </p>
              </div>
            </div>
          </Button>
        </div>
      </ScrollArea>
    </DialogContent>
  </Dialog>
</template>
