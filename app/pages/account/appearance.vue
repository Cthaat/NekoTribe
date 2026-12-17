<script setup lang="ts">
import { computed, ref } from 'vue';
import {
  Activity,
  Languages,
  Layers,
  LayoutGrid,
  Palette,
  Type
} from 'lucide-vue-next';
import { usePreferenceStore } from '@/stores/user';
import { normalizeMotionFeel, type MotionFeel } from '@/lib/motion/spring';
import type { LanguageCode } from '@/stores/type';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import SpringSegmentedControl from '@/components/motion/SpringSegmentedControl.vue';
import UserAvatar from '@/components/UserAvatar.vue';

const pref = usePreferenceStore();
const { locale, t, setAppLocale } = useAppLocale();
const { setThemeWithTransition } = useThemeTransition();

const theme = computed(() => pref.preferences.theme_mode);

const compact = computed({
  get: () => pref.preferences.compact_mode,
  set: v => pref.updatePreference('compact_mode', v)
});

const fontSize = computed({
  get: () => pref.preferences.font_size,
  set: v => pref.updatePreference('font_size', v)
});

const lang = computed({
  get: () => locale.value,
  set: (v: LanguageCode) => {
    void setAppLocale(v);
  }
});

const glassIntensity = computed<'standard' | 'subtle'>({
  get: () => (pref.preferences.glass_intensity === 'subtle' ? 'subtle' : 'standard'),
  set: v => pref.updatePreference('glass_intensity', v === 'subtle' ? 'subtle' : 'standard')
});

const glassOptions = computed(() => [
  { value: 'standard', label: t('account.appearance.glassStandard') },
  { value: 'subtle', label: t('account.appearance.glassSubtle') }
]);

const motionFeel = computed<MotionFeel>({
  get: () => normalizeMotionFeel(pref.preferences.motion_feel),
  set: (v: MotionFeel) => pref.updatePreference('motion_feel', normalizeMotionFeel(v))
});

const motionPresets = computed(() => [
  {
    value: 'crisp' as const,
    label: t('account.appearance.motionFeelCrisp'),
    tag: t('account.appearance.motionFeelCrispTag'),
    description: t('account.appearance.motionFeelCrispDesc')
  },
  {
    value: 'silky' as const,
    label: t('account.appearance.motionFeelSilky'),
    tag: t('account.appearance.motionFeelSilkyTag'),
    description: t('account.appearance.motionFeelSilkyDesc')
  },
  {
    value: 'springy' as const,
    label: t('account.appearance.motionFeelSpringy'),
    tag: t('account.appearance.motionFeelSpringyTag'),
    description: t('account.appearance.motionFeelSpringyDesc')
  }
]);

const motionPreviewTab = ref('one');
const motionPreviewOptions = computed(() => [
  { value: 'one', label: t('account.appearance.motionFeelSample1') },
  { value: 'two', label: t('account.appearance.motionFeelSample2') },
  { value: 'three', label: t('account.appearance.motionFeelSample3') }
]);
</script>

<template>
  <div class="grid gap-6">
    <Card>
      <CardHeader class="!flex flex-row items-center justify-between gap-2 pb-2">
        <CardTitle class="text-sm font-medium text-muted-foreground">
          {{ t('account.appearance.previewTitle') }}
        </CardTitle>
        <Badge variant="outline" class="font-normal text-muted-foreground">
          {{ theme === 'dark' ? t('account.appearance.themeDark') : theme === 'light' ? t('account.appearance.themeLight') : t('account.appearance.themeSystem') }}
        </Badge>
      </CardHeader>
      <CardContent>
        <div
          class="mx-auto max-w-md rounded-lg border border-border bg-background transition-[padding] duration-[var(--dur-fast)] ease-[var(--ease-emphasized)]"
          :class="compact ? 'p-3' : 'p-4'"
        >
          <div class="flex items-center gap-3">
            <UserAvatar
              :src="pref.preferences.user.avatarUrl"
              :name="pref.preferences.user.name || 'NekoTribe'"
              :username="pref.preferences.user.username || 'nekotribe'"
              :seed="pref.preferences.user.id || 1"
              size="sm"
            />
            <div class="min-w-0 flex-1">
              <p class="truncate text-sm font-semibold">
                {{ pref.preferences.user.name || t('app.brand.name') }}
              </p>
              <p class="truncate text-xs text-muted-foreground">
                {{ t('app.brand.tagline') }}
              </p>
            </div>
            <Button
              size="sm"
              :variant="compact ? 'default' : 'outline'"
              @click="compact = !compact"
            >
              {{ compact ? t('account.appearance.compactOn') : t('account.appearance.compactOff') }}
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>

    <div class="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader class="flex-row items-center gap-3 space-y-0">
          <span class="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted text-foreground">
            <Palette class="size-4" />
          </span>
          <div>
            <CardTitle class="text-base">{{ t('account.appearance.theme') }}</CardTitle>
            <CardDescription class="text-xs">{{ t('account.appearance.description') }}</CardDescription>
          </div>
        </CardHeader>
        <CardContent class="flex flex-wrap gap-2">
          <Button
            :variant="theme === 'light' ? 'default' : 'outline'"
            size="sm"
            @click="setThemeWithTransition('light', $event)"
          >
            {{ t('account.appearance.themeLight') }}
          </Button>
          <Button
            :variant="theme === 'dark' ? 'default' : 'outline'"
            size="sm"
            @click="setThemeWithTransition('dark', $event)"
          >
            {{ t('account.appearance.themeDark') }}
          </Button>
          <Button
            :variant="theme === 'system' ? 'default' : 'outline'"
            size="sm"
            @click="setThemeWithTransition('system', $event)"
          >
            {{ t('account.appearance.themeSystem') }}
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader class="flex-row items-center gap-3 space-y-0">
          <span class="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted text-foreground">
            <Languages class="size-4" />
          </span>
          <div>
            <CardTitle class="text-base">{{ t('account.appearance.language') }}</CardTitle>
          </div>
        </CardHeader>
        <CardContent class="flex flex-wrap gap-2">
          <Button
            :variant="lang === 'zh' ? 'default' : 'outline'"
            size="sm"
            @click="lang = 'zh'"
          >
            {{ t('preferences.language.zh') }}
          </Button>
          <Button
            :variant="lang === 'en' ? 'default' : 'outline'"
            size="sm"
            @click="lang = 'en'"
          >
            {{ t('preferences.language.en') }}
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader class="flex-row items-center gap-3 space-y-0">
          <span class="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted text-foreground">
            <Type class="size-4" />
          </span>
          <div>
            <CardTitle class="text-base">{{ t('account.appearance.fontSize') }}</CardTitle>
          </div>
        </CardHeader>
        <CardContent class="flex flex-wrap gap-2">
          <Button
            :variant="fontSize === 'small' ? 'default' : 'outline'"
            size="sm"
            @click="fontSize = 'small'"
          >
            {{ t('account.appearance.fontSmall') }}
          </Button>
          <Button
            :variant="fontSize === 'normal' ? 'default' : 'outline'"
            size="sm"
            @click="fontSize = 'normal'"
          >
            {{ t('account.appearance.fontNormal') }}
          </Button>
          <Button
            :variant="fontSize === 'large' ? 'default' : 'outline'"
            size="sm"
            @click="fontSize = 'large'"
          >
            {{ t('account.appearance.fontLarge') }}
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader class="flex-row items-center gap-3 space-y-0">
          <span class="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted text-foreground">
            <LayoutGrid class="size-4" />
          </span>
          <div>
            <CardTitle class="text-base">{{ t('account.appearance.compactMode') }}</CardTitle>
          </div>
        </CardHeader>
        <CardContent class="flex flex-wrap gap-2">
          <Button
            :variant="!compact ? 'default' : 'outline'"
            size="sm"
            @click="compact = false"
          >
            {{ t('account.appearance.compactOff') }}
          </Button>
          <Button
            :variant="compact ? 'default' : 'outline'"
            size="sm"
            @click="compact = true"
          >
            {{ t('account.appearance.compactOn') }}
          </Button>
        </CardContent>
      </Card>

      <Card class="lg:col-span-2">
        <CardHeader class="!flex flex-row flex-wrap items-center justify-between gap-3 space-y-0">
          <div class="flex items-center gap-3">
            <span class="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted text-foreground">
              <Layers class="size-4" />
            </span>
            <div>
              <CardTitle class="text-base">{{ t('account.appearance.glassIntensity') }}</CardTitle>
              <CardDescription class="text-xs">{{ t('account.appearance.glassIntensityDesc') }}</CardDescription>
            </div>
          </div>
          <SpringSegmentedControl
            v-model="glassIntensity"
            :options="glassOptions"
            :aria-label="t('account.appearance.glassIntensity')"
          />
        </CardHeader>
      </Card>

      <Card class="lg:col-span-2">
        <CardHeader class="!flex flex-row items-center justify-between gap-3 space-y-0">
          <div class="flex items-center gap-3">
            <span class="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted text-foreground">
              <Activity class="size-4" />
            </span>
            <div>
              <CardTitle class="text-base">{{ t('account.appearance.motionFeel') }}</CardTitle>
              <CardDescription class="text-xs">{{ t('account.appearance.motionFeelDesc') }}</CardDescription>
            </div>
          </div>
          <Badge variant="outline" class="hidden sm:inline-flex">
            {{ motionPresets.find((p) => p.value === motionFeel)?.label }}
          </Badge>
        </CardHeader>
        <CardContent class="space-y-4">
          <div
            class="grid gap-2.5 sm:grid-cols-3"
            role="radiogroup"
            :aria-label="t('account.appearance.motionFeel')"
          >
            <button
              v-for="preset in motionPresets"
              :key="preset.value"
              type="button"
              role="radio"
              :aria-checked="motionFeel === preset.value"
              class="flex cursor-pointer flex-col gap-1 rounded-lg border p-3.5 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              :class="motionFeel === preset.value
                ? 'border-foreground bg-muted/50 text-foreground'
                : 'border-border bg-background text-foreground hover:bg-muted/30'"
              @click="motionFeel = preset.value"
            >
              <div class="flex items-center justify-between gap-2">
                <span class="text-sm font-medium">{{ preset.label }}</span>
                <span class="text-xs text-muted-foreground">{{ preset.tag }}</span>
              </div>
              <p class="text-xs leading-relaxed text-muted-foreground">
                {{ preset.description }}
              </p>
            </button>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-background px-4 py-3">
            <span class="text-xs text-muted-foreground">
              {{ t('account.appearance.motionFeelTryHint') }}
            </span>
            <SpringSegmentedControl
              v-model="motionPreviewTab"
              :options="motionPreviewOptions"
              :aria-label="t('account.appearance.motionFeelTryHint')"
            />
          </div>
        </CardContent>
      </Card>
    </div>
  </div>
</template>
