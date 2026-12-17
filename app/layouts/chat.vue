<script setup lang="ts">
import { ref } from 'vue';
import { Command } from 'lucide-vue-next';
import AppSidebar from '@/components/AppSidebar.vue';
import AppGlobalSearch from '@/components/AppGlobalSearch.vue';
import AppCommandPalette from '@/components/AppCommandPalette.vue';
import MobileTabBar from '@/components/MobileTabBar.vue';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger
} from '@/components/ui/sidebar';
import LanguageTriggerIcon from '@/components/LanguageTriggerIcon.vue';
import ColorModeIcon from '@/components/ColorModeIcon.vue';

const { t } = useAppLocale();
const paletteOpen = ref(false);
</script>

<template>
  <SidebarProvider class="h-dvh min-h-0 w-full overflow-hidden overflow-x-clip">
    <AppSidebar />
    <SidebarInset
      class="flex h-dvh min-h-0 max-h-dvh min-w-0 flex-col overflow-hidden overflow-x-clip md:h-[calc(100dvh_-_1rem)] md:max-h-[calc(100dvh_-_1rem)]"
    >
      <header
        class="sticky top-0 z-30 flex h-14 shrink-0 items-center gap-2 border-b border-border/60 bg-background/95 px-3 backdrop-blur supports-[backdrop-filter]:bg-background/80 sm:gap-4 sm:px-4"
      >
        <div class="flex items-center gap-2">
          <SidebarTrigger class="-ml-1" />
          <Separator
            orientation="vertical"
            class="data-[orientation=vertical]:h-4"
          />
        </div>
        <div class="min-w-0 flex-1">
          <div class="max-w-lg max-[420px]:[&_button]:hidden max-[420px]:[&_input]:pr-3">
            <AppGlobalSearch />
          </div>
        </div>
        <div class="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            class="hidden h-9 gap-1.5 px-2.5 text-muted-foreground hover:text-foreground sm:inline-flex"
            :aria-label="t('commandPalette.title')"
            :title="t('commandPalette.title')"
            aria-haspopup="dialog"
            aria-keyshortcuts="Control+K Meta+K"
            :aria-expanded="paletteOpen"
            @click="paletteOpen = true"
          >
            <Command class="size-3.5" aria-hidden="true" />
            <kbd class="pointer-events-none rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground">
              Ctrl K
            </kbd>
          </Button>
          <LanguageTriggerIcon />
          <ColorModeIcon />
        </div>
      </header>
      <main data-page-content class="min-h-0 flex-1 overflow-hidden pb-16 md:pb-0">
        <slot />
      </main>
    </SidebarInset>

    <MobileTabBar />
    <AppCommandPalette v-model:open="paletteOpen" />
  </SidebarProvider>
</template>
