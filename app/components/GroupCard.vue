<!--
  群组卡片组件（GroupCard）
  职责：在群组列表/发现页中渲染单个群组摘要，展示封面图、头像、隐私级别、管理身份、人数与帖子统计、分类标签及快捷操作。
  上游/下游：接收父组件传入的 Group 数据，通过 groupMembershipAction 推导操作意图，向上派发 join / leave / view-detail / settings 事件。
  关键不变量：无封面图时隐私与角色徽章回落到正文顶部行；标签最多截断展示 3 个；操作菜单与底部按钮通过 @click.stop 阻止触发卡片详情跳转。
-->
<script setup lang="ts">
import { computed } from 'vue';
import {
  Users,
  Lock,
  Globe,
  Shield,
  MoreHorizontal,
  UserPlus,
  LogOut,
  Settings,
  Eye,
  Crown,
  ShieldCheck
} from 'lucide-vue-next';
import {
  Card,
  CardContent,
  CardFooter
} from '@/components/ui/card';
import {
  Avatar,
  AvatarFallback,
  AvatarImage
} from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import type { Group } from '@/types/groups';
import { groupMembershipAction } from '@/services/groups';

export type { Group } from '@/types/groups';

const props = defineProps<{
  group: Group;
}>();
const { t } = useAppLocale();
// 根据当前用户在群组中的成员状态与权限，计算底部主按钮应执行的操作意图（加入/退出/无）
const membershipAction = computed(() => groupMembershipAction(props.group));

const emit = defineEmits<{
  (e: 'join', id: number): void;
  (e: 'leave', id: number): void;
  (e: 'view-detail', group: Group): void;
  (e: 'settings', id: number): void;
}>();

// 提取群名首字符作为无头像时的回退标识（使用 Array.from 避免拆分多字节 Unicode/Emoji）
const groupInitial = computed(() => {
  const trimmed = (props.group.name || '').trim();
  return trimmed ? Array.from(trimmed)[0]!.toUpperCase() : 'G';
});

// 按隐私可见性级别映射对应的展示图标，异常值统一回退为公开图标
const privacyIcon = computed(() => {
  switch (props.group.privacy) {
    case 'public':
      return Globe;
    case 'private':
      return Lock;
    case 'secret':
      return Shield;
    default:
      return Globe;
  }
});

// 按隐私可见性级别映射国际化文案，异常值统一回退为公开文案
const privacyText = computed(() => {
  switch (props.group.privacy) {
    case 'public':
      return t('groups.filters.privacy.public');
    case 'private':
      return t('groups.filters.privacy.private');
    case 'secret':
      return t('groups.filters.privacy.secret');
    default:
      return t('groups.filters.privacy.public');
  }
});

// 将成员总数按万/千量级压缩为可读文本，不足一千时直接返回原始数值
const formatMemberCount = (count: number) => {
  if (count >= 10000) {
    return t('groups.number.tenThousand', {
      value: (count / 10000).toFixed(1)
    });
  } else if (count >= 1000) {
    return t('groups.number.thousand', {
      value: (count / 1000).toFixed(1)
    });
  }
  return count.toString();
};

// 根据计算出的成员动作派发退出或加入事件，由外层页面负责接口调用与状态刷新
const handleJoinLeave = () => {
  if (membershipAction.value?.event === 'leave') {
    emit('leave', props.group.id);
  } else if (membershipAction.value?.event === 'join') {
    emit('join', props.group.id);
  }
};

// 点击卡片主体或菜单查看项时，向父组件派发打开详情弹窗事件
const handleViewDetail = () => {
  emit('view-detail', props.group);
};

// 群主或管理员点击管理入口时，派发打开群设置弹窗事件
const handleSettings = () => {
  emit('settings', props.group.id);
};
</script>

<template>
  <Card
    class="group/card relative flex cursor-pointer flex-col overflow-hidden rounded-[20px] border-0 bg-card py-0 shadow-[0_1px_3px_rgba(15,23,42,0.03)] transition-all duration-200 ease-out hover:shadow-[0_2px_10px_rgba(15,23,42,0.05)] dark:shadow-none dark:hover:bg-[#171B21]"
    @click="handleViewDetail"
  >
    <!-- Cover image (rendered only when coverImage is present) -->
    <div
      v-if="group.coverImage"
      class="relative h-[96px] overflow-hidden bg-secondary"
    >
      <img
        :src="group.coverImage"
        :alt="group.name"
        class="h-full w-full object-cover transition-transform duration-300 group-hover/card:scale-[1.03]"
      />

      <div class="absolute right-2.5 top-2.5 flex items-center gap-1.5">
        <Badge
          variant="secondary"
          class="gap-1 border-0 bg-card/88 px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground"
        >
          <component :is="privacyIcon" class="h-3 w-3" />
          {{ privacyText }}
        </Badge>
      </div>

      <div
        v-if="group.isOwner || group.isAdmin"
        class="absolute left-2.5 top-2.5"
      >
        <Badge
          v-if="group.isOwner"
          variant="secondary"
          class="gap-1 border-0 bg-card/88 px-2.5 py-0.5 text-[11px] font-medium text-foreground"
        >
          <Crown class="h-3 w-3 text-primary" />
          {{ t('groups.actions.manage') }}
        </Badge>
        <Badge
          v-else-if="group.isAdmin"
          variant="secondary"
          class="gap-1 border-0 bg-card/88 px-2.5 py-0.5 text-[11px] font-medium text-foreground"
        >
          <ShieldCheck class="h-3 w-3 text-primary" />
          Admin
        </Badge>
      </div>
    </div>

    <CardContent class="relative flex-1 px-4 pt-4 pb-3">
      <!-- 无封面图时将角色与隐私徽章内联展示在内容顶部 -->
      <div
        v-if="!group.coverImage"
        class="mb-2.5 flex flex-wrap items-center justify-between gap-1.5"
      >
        <div class="flex items-center gap-1.5">
          <Badge
            v-if="group.isOwner"
            variant="secondary"
            class="gap-1 border-0 bg-secondary px-2 py-0.5 text-[11px] font-medium text-foreground"
          >
            <Crown class="h-3 w-3 text-primary" />
            {{ t('groups.actions.manage') }}
          </Badge>
          <Badge
            v-else-if="group.isAdmin"
            variant="secondary"
            class="gap-1 border-0 bg-secondary px-2 py-0.5 text-[11px] font-medium text-foreground"
          >
            <ShieldCheck class="h-3 w-3 text-primary" />
            Admin
          </Badge>
        </div>
        <Badge
          variant="secondary"
          class="ml-auto gap-1 border-0 bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
        >
          <component :is="privacyIcon" class="h-3 w-3" />
          {{ privacyText }}
        </Badge>
      </div>
      <!-- 群组头像、名称统计与更多操作菜单 -->
      <div class="mb-2.5 flex items-center gap-3">
        <Avatar
          class="h-12 w-12 shrink-0 rounded-[14px] border-0 bg-secondary"
        >
          <AvatarImage
            :src="group.avatar"
            :alt="group.name"
            class="rounded-[14px] object-cover"
          />
          <AvatarFallback
            class="rounded-[14px] bg-secondary text-base font-semibold uppercase text-muted-foreground"
          >
            {{ groupInitial }}
          </AvatarFallback>
        </Avatar>

        <div class="min-w-0 flex-1">
          <h3 class="line-clamp-1 text-[15px] font-semibold leading-snug tracking-tight text-foreground">
            {{ group.name }}
          </h3>
          <div class="mt-0.5 flex items-center gap-1.5 text-xs text-[var(--ink-tertiary)]">
            <Users class="h-3.5 w-3.5 shrink-0" />
            <span class="tabular-nums font-medium">
              {{ formatMemberCount(group.memberCount) }}
            </span>
            <span>{{ t('groups.stats.members') }}</span>
            <span>·</span>
            <span class="tabular-nums font-medium">
              {{ t('groups.stats.posts', { count: group.postCount }) }}
            </span>
          </div>
        </div>

        <DropdownMenu>
          <DropdownMenuTrigger as-child @click.stop>
            <Button
              variant="ghost"
              size="icon"
              class="size-8 shrink-0 text-muted-foreground hover:text-foreground"
              :aria-label="t('common.more')"
            >
              <MoreHorizontal class="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" class="w-48 rounded-2xl border-0 shadow-md">
            <DropdownMenuItem @click.stop="handleViewDetail">
              <Eye class="mr-2 h-4 w-4" />
              {{ t('groups.actions.viewDetail') }}
            </DropdownMenuItem>
            <DropdownMenuSeparator
              v-if="group.isOwner || group.isAdmin"
            />
            <DropdownMenuItem
              v-if="group.isOwner || group.isAdmin"
              @click.stop="handleSettings"
            >
              <Settings class="mr-2 h-4 w-4" />
              {{ t('groups.actions.settings') }}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <p v-if="group.description?.trim()" class="line-clamp-2 text-[13.5px] leading-relaxed text-muted-foreground">
        {{ group.description }}
      </p>

      <div
        v-if="group.category || (group.tags && group.tags.length > 0)"
        class="mt-3 flex flex-wrap gap-1.5"
      >
        <Badge
          v-if="group.category"
          variant="secondary"
          class="rounded-full border-0 bg-secondary px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground"
        >
          {{ group.category }}
        </Badge>
        <Badge
          v-for="tag in group.tags?.slice(0, 3)"
          :key="tag"
          variant="secondary"
          class="rounded-full border-0 bg-[var(--primary-soft)] px-2.5 py-0.5 text-[11px] font-medium text-primary"
        >
          #{{ tag }}
        </Badge>
      </div>
    </CardContent>

    <!-- 底部主操作区：阻止点击冒泡，按成员状态渲染加入/退出或群主管理按钮 -->
    <CardFooter
      class="border-0 bg-transparent px-4 pt-0 pb-4"
      @click.stop
    >
      <Button
        v-if="membershipAction"
        variant="ghost"
        size="sm"
        class="pressable h-9 w-full rounded-full font-semibold transition-colors"
        :class="
          membershipAction.event === 'leave'
            ? 'bg-secondary text-secondary-foreground hover:bg-secondary/80'
            : 'bg-[var(--primary-soft)] text-primary hover:bg-primary hover:text-primary-foreground'
        "
        @click="handleJoinLeave"
      >
        <component
          :is="membershipAction.event === 'leave' ? LogOut : UserPlus"
          class="h-3.5 w-3.5"
        />
        {{
          membershipAction.event === 'leave' && group.membershipStatus === 'active'
            ? t('groups.joinedBadge')
            : t(`groups.actions.${membershipAction.label}`)
        }}
      </Button>
      <Button
        v-else-if="group.isOwner"
        variant="ghost"
        size="sm"
        class="pressable h-9 w-full rounded-full bg-secondary font-semibold text-secondary-foreground hover:bg-secondary/80"
        @click="handleSettings"
      >
        <Settings class="h-3.5 w-3.5" />
        {{ t('groups.actions.manage') }}
      </Button>
    </CardFooter>
  </Card>
</template>
