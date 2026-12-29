<script setup lang="ts">
import { Check, Copy, Link, Loader2 } from 'lucide-vue-next';
import { TabsContent } from '@/components/ui/tabs';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { useGroupInvites } from './useGroupInvites';
import { PILL_BASE } from './pill';

const props = defineProps<{
  state: ReturnType<typeof useGroupInvites>;
  formatDate: (value: string | null) => string;
  canModerateMembers: boolean;
}>();
const { t } = useAppLocale();
const {
  invites, invitePage, hasMoreInvites, inviteLoadFailed, inviteMaxUses,
  inviteExpireHours, loadingInvites, creatingInvite, createInvite, loadInvites,
  copyInvite, isInviteCopied
} = props.state;

function invitePillClass(isValid: boolean): string {
  return isValid
    ? `${PILL_BASE} border-emerald-200/60 bg-emerald-100/60 text-emerald-700 dark:border-emerald-900/40 dark:bg-emerald-950/40 dark:text-emerald-300`
    : `${PILL_BASE} border-border/60 bg-muted/40 text-muted-foreground`;
}
</script>

<template>
  <TabsContent value="invites" class="mt-0 grid gap-5 data-[state=active]:animate-in data-[state=active]:fade-in-0 data-[state=active]:slide-in-from-bottom-1 data-[state=active]:duration-200 motion-reduce:animate-none">
    <section
      class="grid gap-4 rounded-xl border bg-card p-5 shadow-[var(--card-surface-shadow)]"
    >
      <div class="flex items-center gap-2">
        <span
          class="flex h-7 w-7 items-center justify-center rounded-md bg-sky-500/10 text-sky-600 dark:text-sky-400"
        >
          <Link class="h-4 w-4" />
        </span>
        <h3 class="text-sm font-semibold tracking-tight">
          {{ t('groups.manage.invites.create') }}
        </h3>
      </div>
      <div class="grid gap-3 md:grid-cols-[1fr_1fr_auto] md:items-end">
        <div class="grid gap-1.5">
          <Label
            for="invite-max-uses"
            class="text-xs font-medium"
          >
            {{ t('groups.manage.invites.maxUses') }}
          </Label>
          <Input
            id="invite-max-uses"
            v-model.number="inviteMaxUses"
            type="number"
            min="1"
            class="h-9 shadow-xs tabular-nums"
          />
        </div>
        <div class="grid gap-1.5">
          <Label
            for="invite-expire-hours"
            class="text-xs font-medium"
          >
            {{ t('groups.manage.invites.expireHours') }}
          </Label>
          <Input
            id="invite-expire-hours"
            v-model.number="inviteExpireHours"
            type="number"
            min="1"
            class="h-9 shadow-xs tabular-nums"
          />
        </div>
        <Button
          class="h-9 w-full rounded-md shadow-xs md:w-auto"
          :disabled="
            !canModerateMembers || creatingInvite
          "
          @click="createInvite"
        >
          <Loader2
            v-if="creatingInvite"
            class="h-3.5 w-3.5 animate-spin"
          />
          <Link v-else class="h-3.5 w-3.5" />
          {{ t('groups.manage.invites.create') }}
        </Button>
      </div>
    </section>

    <div class="grid gap-2">
      <div
        v-for="invite in invites"
        :key="invite.invite_id"
        class="grid gap-3 rounded-lg border border-border/60 bg-card p-3 shadow-xs transition-shadow hover:shadow-sm md:grid-cols-[minmax(0,1fr)_120px_140px_auto] md:items-center"
      >
        <div class="min-w-0 grid gap-1">
          <div class="flex min-w-0 flex-wrap items-center gap-2">
            <span
              class="break-all rounded-md bg-muted/40 px-2 py-0.5 font-mono text-xs"
            >
              {{ invite.invitee ? '@' + invite.invitee.username : invite.invite_code || '-' }}
            </span>
            <span :class="invitePillClass(invite.is_valid)">
              {{ invite.status }}
            </span>
          </div>
          <p class="truncate text-[11px] text-muted-foreground">
            {{ t('groups.manage.invites.expiresAt', { date: formatDate(invite.expires_at) }) }}
          </p>
        </div>
        <div class="text-xs tabular-nums text-muted-foreground">
          <span class="font-medium text-foreground">
            {{ invite.used_count }}
          </span>
          / {{ invite.max_uses ?? '-' }}
        </div>
        <div class="truncate text-xs text-muted-foreground">
          {{ invite.inviter.display_name || invite.inviter.username }}
        </div>
        <div class="flex justify-end">
          <button
            type="button"
            class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
            :aria-label="
              t('groups.manage.actions.copyInvite')
            "
            :title="
              t('groups.manage.actions.copyInvite')
            "
            :disabled="!invite.is_valid || !!invite.invitee || !invite.invite_code"
            @click="copyInvite(invite)"
          >
            <span class="stateful-btn-stack">
              <span class="stateful-btn-layer" :data-active="isInviteCopied(`invite:${invite.invite_id}`) ? 'false' : 'true'" :aria-hidden="isInviteCopied(`invite:${invite.invite_id}`)">
                <Copy class="h-3.5 w-3.5" />
              </span>
              <span class="stateful-btn-layer" :data-active="isInviteCopied(`invite:${invite.invite_id}`) ? 'true' : 'false'" :aria-hidden="!isInviteCopied(`invite:${invite.invite_id}`)">
                <Check class="h-3.5 w-3.5 text-emerald-500" />
              </span>
            </span>
          </button>
        </div>
      </div>

      <AppEmptyState
        v-if="!loadingInvites && !inviteLoadFailed && invites.length === 0"
        compact
        :icon="Link"
        :title="t('groups.manage.invites.empty')"
      />
      <p v-if="loadingInvites" role="status" class="text-sm text-muted-foreground">{{ t('common.loading') }}</p>
      <p v-else-if="inviteLoadFailed" role="alert" class="text-sm text-destructive">{{ t('groups.manage.feedback.loadInvitesFailed') }}</p>
      <div v-if="!loadingInvites" class="flex flex-wrap gap-2">
        <Button v-if="inviteLoadFailed" variant="outline" @click="loadInvites(invitePage)">{{ t('common.retry') }}</Button>
        <Button v-if="invitePage > 1" variant="outline" @click="loadInvites(invitePage - 1)">{{ t('groups.audit.previous') }}</Button>
        <Button v-if="hasMoreInvites" variant="outline" @click="loadInvites(invitePage + 1)">{{ t('groups.audit.next') }}</Button>
      </div>
    </div>
  </TabsContent>
</template>
