<script setup lang="ts">
import { Bell, BellOff, Copy, Hash, Link, Loader2, Search, UserPlus } from 'lucide-vue-next';
import GroupManageModal from '@/components/GroupManageModal.vue';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Switch } from '@/components/ui/switch';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import { Textarea } from '@/components/ui/textarea';
import type { ChatState } from '@/composables/useChatState';
import type { ChatChannelMessages } from '@/composables/useChatChannelMessages';
import type { ChatGroups } from '@/composables/useChatGroups';
import type { ChatInvites } from '@/composables/useChatInvites';

const { state, channelActions, groupActions, invites } = defineProps<{
  state: ChatState;
  channelActions: ChatChannelMessages;
  groupActions: ChatGroups;
  invites: ChatInvites;
}>();

const {
  t, activeGroup, inviteDialogOpen, notificationSettingsOpen, groupSettingsOpen,
  groupSettingsModel, chatChannels
} = state;
const { isMutePending, handleToggleChannelMute } = channelActions;
const {
  channelWriteBusy, createChannelDialogOpen, editingChannelId, createChannelName,
  channelCategory, channelPrivate, channelNameBytes, channelCategoryBytes,
  canSubmitCreateChannel, handleGroupSettingsUpdated, handleGroupDeleted, submitChannel
} = groupActions;
const {
  inviteSearchQuery, inviteMessage, inviteMaxUses, inviteExpireHours, selectedInvitee,
  createdInvite, isSearchingInviteUsers, isCreatingInvite, inviteResultUnknown, pendingInvitee,
  inviteCandidates, inviteUrl, copyCreatedInvite, selectInvitee, submitInvite
} = invites;
</script>

<template>
  <Dialog :open="createChannelDialogOpen" @update:open="open => { if (!channelWriteBusy) createChannelDialogOpen = open; }">
    <DialogContent
      class="overflow-hidden rounded-xl border-border/60 p-0 sm:max-w-md"
    >
      <DialogHeader
        class="border-b border-border/60 bg-background/60 px-5 py-3 backdrop-blur"
      >
        <DialogTitle class="flex items-center gap-2 text-base">
          <span
            class="flex h-7 w-7 items-center justify-center rounded-md bg-sky-500/10 text-sky-600 dark:text-sky-400"
          >
            <Hash class="h-4 w-4" />
          </span>
          {{ t(editingChannelId === null ? 'chat.dialogs.createChannel.title' : 'chat.actions.editChannel') }}
        </DialogTitle>
        <DialogDescription class="text-xs text-muted-foreground">
          {{
            editingChannelId === null
              ? t('chat.dialogs.createChannel.description', { category: channelCategory || t('chat.defaultCategoryName') })
              : t('chat.dialogs.createChannel.editDescription')
          }}
        </DialogDescription>
      </DialogHeader>

      <form
        class="grid gap-4 px-5 py-4"
        @submit.prevent="submitChannel"
      >
        <div class="grid gap-2">
          <Label
            for="create-channel-name"
            class="text-xs font-medium"
          >
            {{ t('chat.dialogs.createChannel.nameLabel') }}
          </Label>
          <Input
            id="create-channel-name"
            v-model="createChannelName"
            :placeholder="t('chat.prompts.channelName')"
            :disabled="channelWriteBusy"
            autocomplete="off"
            class="h-9 shadow-xs"
          />
          <p v-if="channelNameBytes > 100" class="text-xs text-destructive">
            {{ t('chat.dialogs.createChannel.byteLimit', { max: 100 }) }}
          </p>
        </div>
        <div class="grid gap-2">
          <Label for="chat-channel-category">{{ t('chat.dialogs.createChannel.categoryLabel') }}</Label>
          <Input id="chat-channel-category" v-model="channelCategory" :disabled="channelWriteBusy" />
          <p v-if="channelCategoryBytes > 50" class="text-xs text-destructive">
            {{ t('chat.dialogs.createChannel.byteLimit', { max: 50 }) }}
          </p>
        </div>
        <div class="flex items-center gap-2">
          <Switch id="chat-channel-private" v-model="channelPrivate" :disabled="channelWriteBusy" />
          <Label for="chat-channel-private">{{ t('chat.dialogs.createChannel.privateLabel') }}</Label>
        </div>

        <DialogFooter
          class="-mx-5 -mb-4 mt-1 border-t border-border/60 bg-background/60 px-5 py-3"
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            class="h-9 rounded-md shadow-xs"
            :disabled="channelWriteBusy"
            @click="createChannelDialogOpen = false"
          >
            {{ t('common.cancel') }}
          </Button>
          <Button
            type="submit"
            size="sm"
            class="h-9 rounded-md shadow-xs"
            :disabled="!canSubmitCreateChannel"
          >
            <Loader2
              v-if="channelWriteBusy"
              class="h-3.5 w-3.5 animate-spin"
            />
            {{
              channelWriteBusy
                ? t('common.processing')
                : t(editingChannelId === null ? 'common.create' : 'common.submit')
            }}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>

  <Dialog :open="inviteDialogOpen" @update:open="value => { if (!isCreatingInvite) inviteDialogOpen = value; }">
    <DialogContent
      class="flex max-h-[calc(100dvh-1rem)] flex-col overflow-hidden rounded-xl border-border/60 p-0 sm:max-w-2xl"
    >
      <DialogHeader
        class="border-b border-border/60 bg-background/60 px-5 py-3 backdrop-blur"
      >
        <DialogTitle class="flex items-center gap-2 text-base">
          <span
            class="flex h-7 w-7 items-center justify-center rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
          >
            <UserPlus class="h-4 w-4" />
          </span>
          {{ t('chat.invite.title') }}
        </DialogTitle>
        <DialogDescription class="text-xs text-muted-foreground">
          {{
            t('chat.invite.description', {
              group: activeGroup?.name || t('chat.groupFallbackName')
            })
          }}
        </DialogDescription>
      </DialogHeader>

      <div
        class="grid flex-1 gap-5 overflow-y-auto px-4 py-4 sm:px-5 md:grid-cols-[1.15fr_0.85fr]"
      >
        <div class="grid gap-4">
          <div class="grid gap-2">
            <Label
              for="chat-invite-search"
              class="text-xs font-medium"
            >
              {{ t('chat.invite.searchLabel') }}
            </Label>
            <div class="relative">
              <Search
                class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                id="chat-invite-search"
                v-model="inviteSearchQuery"
                class="h-9 pl-9 shadow-xs"
                :placeholder="t('chat.invite.searchPlaceholder')"
                autocomplete="off"
                :disabled="isCreatingInvite || inviteResultUnknown"
              />
            </div>
            <p class="text-[11px] text-muted-foreground">
              {{ t('chat.invite.searchHint') }}
            </p>
          </div>

          <div
            v-if="selectedInvitee"
            class="flex items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/30 p-3"
          >
            <div class="flex min-w-0 items-center gap-3">
              <Avatar class="h-9 w-9 ring-1 ring-border/60">
                <AvatarImage
                  :src="selectedInvitee.avatarUrl"
                  :alt="selectedInvitee.name"
                />
                <AvatarFallback>
                  {{ selectedInvitee.name.slice(0, 2) }}
                </AvatarFallback>
              </Avatar>
              <div class="min-w-0">
                <div class="truncate text-sm font-medium">
                  {{ selectedInvitee.name }}
                </div>
                <div class="truncate text-xs text-muted-foreground">
                  @{{ selectedInvitee.username }}
                </div>
              </div>
            </div>
            <Button
              variant="ghost"
              size="sm"
              class="h-8 rounded-md"
              :disabled="isCreatingInvite || inviteResultUnknown"
              @click="selectedInvitee = null"
            >
              {{ t('chat.invite.clearSelection') }}
            </Button>
          </div>

          <ScrollArea
            class="h-64 rounded-lg border border-border/60 bg-card"
          >
            <div class="p-2">
              <div
                v-if="isSearchingInviteUsers"
                class="flex items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground"
              >
                <Loader2 class="h-3.5 w-3.5 animate-spin" />
                {{ t('chat.invite.searching') }}
              </div>
              <div
                v-else-if="
                  inviteSearchQuery.trim().length >= 2 &&
                  inviteCandidates.length === 0
                "
                class="p-6 text-center text-sm text-muted-foreground"
              >
                {{ t('chat.invite.noResults') }}
              </div>
              <div
                v-else-if="inviteSearchQuery.trim().length < 2"
                class="p-6 text-center text-sm text-muted-foreground"
              >
                {{ t('chat.invite.emptySearch') }}
              </div>
              <Button
                v-for="user in inviteCandidates"
                :key="user.id"
                variant="ghost"
                class="h-auto w-full justify-start gap-3 rounded-md p-2 text-left"
                :disabled="isCreatingInvite || inviteResultUnknown"
                :class="{
                  'bg-muted': selectedInvitee?.id === user.id
                }"
                @click="selectInvitee(user)"
              >
                <Avatar class="h-9 w-9 ring-1 ring-border/60">
                  <AvatarImage
                    :src="user.avatarUrl"
                    :alt="user.name"
                  />
                  <AvatarFallback>
                    {{ user.name.slice(0, 2) }}
                  </AvatarFallback>
                </Avatar>
                <div class="min-w-0 flex-1">
                  <div class="truncate text-sm font-medium">
                    {{ user.name }}
                  </div>
                  <div class="truncate text-xs text-muted-foreground">
                    @{{ user.username }}
                  </div>
                </div>
                <span
                  v-if="selectedInvitee?.id === user.id"
                  class="inline-flex items-center rounded-full border border-emerald-200/60 bg-emerald-100/60 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:border-emerald-900/40 dark:bg-emerald-950/40 dark:text-emerald-300"
                >
                  {{ t('chat.invite.selected') }}
                </span>
              </Button>
            </div>
          </ScrollArea>
        </div>

        <div class="grid gap-4">
          <section
            class="rounded-lg border border-border/60 bg-card p-4 shadow-none"
          >
            <div class="flex items-center gap-2 text-sm font-medium">
              <span
                class="flex h-7 w-7 items-center justify-center rounded-md bg-sky-500/10 text-sky-600 dark:text-sky-400"
              >
                <Link class="h-3.5 w-3.5" />
              </span>
              {{ t('chat.invite.linkTitle') }}
            </div>
            <p class="mt-2 text-xs text-muted-foreground">
              {{ t('chat.invite.linkDescription') }}
            </p>
          </section>

          <div class="grid grid-cols-2 gap-3">
            <div class="grid gap-2">
              <Label
                for="chat-invite-max-uses"
                class="text-xs font-medium"
              >
                {{ t('chat.invite.maxUses') }}
              </Label>
              <Input
                id="chat-invite-max-uses"
                v-model.number="inviteMaxUses"
                type="number"
                min="1"
                class="h-9 shadow-xs"
                :disabled="pendingInvitee !== null || isCreatingInvite || inviteResultUnknown"
              />
            </div>
            <div class="grid gap-2">
              <Label
                for="chat-invite-expire-hours"
                class="text-xs font-medium"
              >
                {{ t('chat.invite.expireHours') }}
              </Label>
              <Input
                id="chat-invite-expire-hours"
                v-model.number="inviteExpireHours"
                type="number"
                min="1"
                class="h-9 shadow-xs"
                :disabled="isCreatingInvite || inviteResultUnknown"
              />
            </div>
          </div>

          <div class="grid gap-2">
            <Label
              for="chat-invite-message"
              class="text-xs font-medium"
            >
              {{ t('chat.invite.messageLabel') }}
            </Label>
            <Textarea
              id="chat-invite-message"
              v-model="inviteMessage"
              class="min-h-24 resize-none shadow-xs"
              :placeholder="t('chat.invite.messagePlaceholder')"
              maxlength="200"
              :disabled="isCreatingInvite || inviteResultUnknown"
            />
          </div>

          <p v-if="inviteResultUnknown" role="alert" class="text-sm text-destructive">
            {{ t('chat.invite.resultUnknown') }}
          </p>
          <section
            v-if="createdInvite"
            class="rounded-lg border border-emerald-200/60 bg-emerald-50/40 p-3 shadow-none dark:border-emerald-900/40 dark:bg-emerald-950/20"
          >
            <div class="text-sm font-medium text-emerald-800 dark:text-emerald-200">
              {{ t('chat.invite.createdTitle') }}
            </div>
            <div
              v-if="inviteUrl(createdInvite)"
              class="mt-2 flex items-center gap-2"
            >
              <Input
                :model-value="inviteUrl(createdInvite) || ''"
                readonly
                class="h-8 text-xs shadow-xs"
              />
              <Button
                size="icon"
                variant="outline"
                class="size-8 shrink-0"
                :aria-label="t('common.copy')"
                @click="copyCreatedInvite"
              >
                <Copy class="h-3.5 w-3.5" />
              </Button>
            </div>
            <p
              v-else
              class="mt-2 text-xs text-emerald-700/80 dark:text-emerald-300/80"
            >
              {{ t('chat.invite.targetedCreated') }}
            </p>
          </section>
        </div>
      </div>

      <DialogFooter
        class="border-t border-border/60 bg-background/60 px-5 py-3"
      >
        <Button
          type="button"
          variant="outline"
          size="sm"
          class="h-9 rounded-md shadow-xs"
          :disabled="isCreatingInvite"
          @click="inviteDialogOpen = false"
        >
          {{ t('common.cancel') }}
        </Button>
        <Button
          type="button"
          size="sm"
          class="h-9 rounded-md shadow-xs"
          :disabled="isCreatingInvite || isSearchingInviteUsers || !activeGroup || inviteResultUnknown || pendingInvitee === undefined"
          @click="submitInvite"
        >
          <Loader2
            v-if="isCreatingInvite"
            class="h-3.5 w-3.5 animate-spin"
          />
          {{
            isCreatingInvite
              ? t('common.processing')
              : pendingInvitee !== null
                ? t('chat.invite.sendInvite')
                : t('chat.invite.createLink')
          }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="notificationSettingsOpen">
    <DialogContent
      class="flex max-h-[calc(100dvh-1rem)] flex-col overflow-hidden rounded-xl border-border/60 p-0 sm:max-w-lg"
    >
      <DialogHeader
        class="border-b border-border/60 bg-background/60 px-5 py-3 backdrop-blur"
      >
        <DialogTitle class="flex items-center gap-2 text-base">
          <span
            class="flex h-7 w-7 items-center justify-center rounded-md bg-amber-500/10 text-amber-600 dark:text-amber-400"
          >
            <Bell class="h-4 w-4" />
          </span>
          {{ t('chat.notifications.groupTitle') }}
        </DialogTitle>
        <DialogDescription class="text-xs text-muted-foreground">
          {{
            t('chat.notifications.groupDescription', {
              group: activeGroup?.name || t('chat.groupFallbackName')
            })
          }}
        </DialogDescription>
      </DialogHeader>

      <ScrollArea class="max-h-[56vh] flex-1 px-5 py-4">
        <div class="grid gap-2 pr-2">
          <AppEmptyState
            v-if="chatChannels.length === 0"
            compact
            :icon="BellOff"
            :title="t('chat.notifications.noChannels')"
          />
          <div
            v-for="channel in chatChannels"
            :key="channel.id"
            class="flex items-center justify-between gap-4 rounded-lg border border-border/60 bg-card p-3 shadow-none"
          >
            <div class="min-w-0">
              <div class="flex items-center gap-2">
                <span
                  :class="[
                    'flex h-7 w-7 items-center justify-center rounded-md',
                    channel.isMuted
                      ? 'bg-muted/60 text-muted-foreground'
                      : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                  ]"
                >
                  <component
                    :is="channel.isMuted ? BellOff : Bell"
                    class="h-3.5 w-3.5"
                  />
                </span>
                <span class="truncate text-sm font-medium">
                  # {{ channel.name }}
                </span>
              </div>
              <p class="mt-1 text-[11px] text-muted-foreground">
                {{
                  channel.isMuted
                    ? t('chat.notifications.channelMuted')
                    : t('chat.notifications.channelUnmuted')
                }}
              </p>
            </div>
            <Switch
              :model-value="!!channel.isMuted"
              :disabled="isMutePending(channel.id)"
              @update:model-value="
                () => handleToggleChannelMute(channel.id)
              "
            />
          </div>
        </div>
      </ScrollArea>
    </DialogContent>
  </Dialog>

  <GroupManageModal
    v-if="groupSettingsModel"
    v-model:open="groupSettingsOpen"
    :group="groupSettingsModel"
    @updated="handleGroupSettingsUpdated"
    @deleted="handleGroupDeleted"
  />
</template>
