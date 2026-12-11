<script setup lang="ts">
import { computed, ref } from 'vue';
import { Sparkles } from 'lucide-vue-next';
import AccountSessionGate from '@/components/AccountSessionGate.vue';
import AccountSettingsPreferences from '@/components/AccountSettingsPreferences.vue';
import AccountVisibilitySettings from '@/components/AccountVisibilitySettings.vue';
import SecurityPage from '@/components/SecurityPage.vue';
import B31PushAndPrefsPanel from '@/components/b31/B31PushAndPrefsPanel.vue';
import B31UserListsPanel from '@/components/b31/B31UserListsPanel.vue';
import B31AccountExportsPanel from '@/components/b31/B31AccountExportsPanel.vue';
import B31PostThreadDialog from '@/components/b31/B31PostThreadDialog.vue';
import LiquidGlassSurface from '@/components/glass/LiquidGlassSurface.vue';
import { Button } from '@/components/ui/button';
import { isB31ClientEnabled } from '@/utils/b31-client';

const { t } = useAppLocale();
const b31ClientEnabled = computed(() =>
  isB31ClientEnabled(useRuntimeConfig().public)
);
const b31ThreadComposeOpen = ref(false);
</script>

<template>
  <div class="grid gap-4">
    <AccountSessionGate>
      <AccountSettingsPreferences />
    </AccountSessionGate>
    <AccountSessionGate>
      <AccountVisibilitySettings />
    </AccountSessionGate>
    <SecurityPage />
    <template v-if="b31ClientEnabled">
      <AccountSessionGate>
        <LiquidGlassSurface preset="island" class="flex items-center justify-between gap-3 rounded-2xl p-4">
          <div class="text-sm font-semibold">{{ t('b31.thread.composeTitle') }}</div>
          <Button size="sm" @click="b31ThreadComposeOpen = true">
            <Sparkles class="mr-1.5 h-3.5 w-3.5" />
            {{ t('b31.thread.openCompose') }}
          </Button>
        </LiquidGlassSurface>
      </AccountSessionGate>
      <AccountSessionGate>
        <B31PushAndPrefsPanel />
      </AccountSessionGate>
      <AccountSessionGate>
        <B31UserListsPanel />
      </AccountSessionGate>
      <AccountSessionGate>
        <B31AccountExportsPanel />
      </AccountSessionGate>
      <B31PostThreadDialog
        v-model:open="b31ThreadComposeOpen"
        mode="create"
      />
    </template>
  </div>
</template>
