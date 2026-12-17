<!--
  侧边栏账号切换下拉组件：基于 Select 展示可选邮箱账号列表，
  支持折叠态（仅显示图标）与展开态（图标 + 标签），默认选中首条账号记录。
-->
<script lang="ts" setup>
import { Icon } from '@iconify/vue';
import { computed, ref } from 'vue';
import { cn } from '@/lib/utils';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';

/** 组件入参：isCollapsed 控制侧边栏折叠时的紧凑图标展示，accounts 为可切换的账号项集合 */
interface AccountSwitcherProps {
  isCollapsed: boolean;
  accounts: {
    label: string;
    email: string;
    icon: string;
  }[];
}

const props = defineProps<AccountSwitcherProps>();
const { t } = useAppLocale();

// 默认以首个账号的 email 作为初始选中值，并派生对应的完整展示数据
const selectedEmail = ref<string>(
  props.accounts[0]?.email ?? ''
);
const selectedEmailData = computed(() =>
  props.accounts.find(
    item => item.email === selectedEmail.value
  )
);
</script>

<template>
  <Select v-model="selectedEmail">
    <SelectTrigger
      :aria-label="t('account.switcher.selectAccount')"
      :class="
        cn(
          'flex items-center gap-2 [&>span]:line-clamp-1 [&>span]:flex [&>span]:w-full [&>span]:items-center [&>span]:gap-1 [&>span]:truncate [&_svg]:h-4 [&_svg]:w-4 [&_svg]:shrink-0',
          {
            'flex h-9 w-9 shrink-0 items-center justify-center p-0 [&>span]:w-auto [&>svg]:hidden':
              isCollapsed
          }
        )
      "
    >
      <SelectValue
        :placeholder="
          t('account.switcher.selectAccountPlaceholder')
        "
      >
        <div
          v-if="selectedEmailData"
          class="flex items-center gap-3"
        >
          <Icon
            class="size-4"
            :icon="selectedEmailData.icon"
          />
          <span v-if="!isCollapsed">
            {{ selectedEmailData.label }}
          </span>
        </div>
      </SelectValue>
    </SelectTrigger>
    <SelectContent>
      <SelectItem
        v-for="account of accounts"
        :key="account.email"
        :value="account.email"
      >
        <div
          class="flex items-center gap-3 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-foreground"
        >
          <Icon class="size-4" :icon="account.icon" />
          {{ account.email }}
        </div>
      </SelectItem>
    </SelectContent>
  </Select>
</template>
