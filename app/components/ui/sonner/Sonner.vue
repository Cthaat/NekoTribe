<script lang="ts" setup>
import { computed } from 'vue'
import { Toaster as Sonner, type ToasterProps } from 'vue-sonner'
import 'vue-sonner/style.css'

const props = defineProps<ToasterProps>()
const colorMode = useColorMode()
const resolvedTheme = computed<'light' | 'dark'>(() => {
  if (props.theme === 'light' || props.theme === 'dark') {
    return props.theme
  }
  return colorMode.value === 'dark' ? 'dark' : 'light'
})
</script>

<template>
  <Sonner
    class="toaster group"
    v-bind="props"
    :theme="resolvedTheme"
    :style="{
      '--normal-bg': 'var(--popover)',
      '--normal-text': 'var(--popover-foreground)',
      '--normal-border': 'var(--border)',
    }"
  />
</template>
