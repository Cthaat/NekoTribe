<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { computed } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { TabsIndicator, TabsList, type TabsListProps } from 'reka-ui'
import { cn } from '@/lib/utils'
import { useTabScrub } from '@/composables/useTabScrub'

const props = withDefaults(defineProps<TabsListProps & {
  class?: HTMLAttributes['class']
  variant?: 'segmented' | 'underline'
}>(), {
  variant: 'segmented',
})

const delegatedProps = reactiveOmit(props, 'class', 'variant')
const isUnderline = computed(() => props.variant === 'underline')

const { scrubbing, scrubRect, hoverRect, events } = useTabScrub()

const hoverStyle = computed(() =>
  hoverRect.value
    ? {
        transform: `translate3d(${hoverRect.value.left}px, ${hoverRect.value.top}px, 0)`,
        width: `${hoverRect.value.width}px`,
        height: `${hoverRect.value.height}px`,
      }
    : undefined,
)

const scrubStyle = computed(() =>
  scrubRect.value
    ? {
        transform: `translate3d(${scrubRect.value.left}px, 0, 0)`,
        width: `${scrubRect.value.width}px`,
      }
    : undefined,
)
</script>

<template>
  <TabsList
    data-slot="tabs-list"
    v-bind="delegatedProps"
    :data-scrubbing="scrubbing ? 'true' : undefined"
    :class="cn(
      isUnderline
        ? 'relative inline-flex h-10 w-full items-center justify-start gap-6 rounded-none border-b border-border bg-transparent p-0 text-muted-foreground'
        : 'relative inline-flex h-9 w-fit items-center justify-center rounded-lg border border-border/70 bg-[var(--segmented-track)] p-[3px] text-muted-foreground',
      scrubbing && 'cursor-grabbing select-none touch-pan-y',
      props.class,
    )"
    @pointerdown="events.pointerdown"
    @pointermove="events.pointermove"
    @pointerup="events.pointerup"
    @pointercancel="events.pointercancel"
    @lostpointercapture="events.lostpointercapture"
    @pointerleave="events.pointerleave"
    @click.capture="events.clickCapture"
  >
    <span
      aria-hidden="true"
      :class="isUnderline ? 'tabs-hover-pill tabs-hover-pill-underline' : 'tabs-hover-pill'"
      :data-visible="Boolean(hoverRect && !scrubbing)"
      :style="hoverStyle"
    />
    <TabsIndicator
      aria-hidden="true"
      :class="cn(
        isUnderline ? 'tabs-underline-indicator' : 'tabs-pill absolute rounded-md',
        scrubbing && 'opacity-0',
      )"
    />
    <span
      v-if="scrubbing && scrubRect"
      aria-hidden="true"
      :class="isUnderline ? 'tabs-underline-indicator tabs-scrub-active' : 'tabs-pill tabs-scrub-active absolute rounded-md'"
      :style="scrubStyle"
    />
    <slot />
  </TabsList>
</template>
