<!--
  个人资料编辑页面（/account/profile）。
  渲染资料设置说明页头，并通过 AccountSessionGate 守卫 ProfileForm 表单，确保仅在有效登录会话下可编辑。
-->
<script setup lang="ts">
import { UserCog } from 'lucide-vue-next';
import ProfileForm from '@/components/ProfileForm.vue';
import AccountSessionGate from '@/components/AccountSessionGate.vue';

const { t } = useAppLocale();
</script>

<template>
  <div class="grid gap-4">
    <section
      class="grid gap-4 rounded-xl border border-border/60 bg-card p-5 shadow-none sm:p-6"
    >
      <header class="flex items-start gap-3">
        <span
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary"
        >
          <UserCog class="h-4 w-4" />
        </span>
        <div class="min-w-0 grid gap-0.5">
          <h2 class="text-lg font-semibold tracking-tight">
            {{ t('account.profile.title') }}
          </h2>
          <p class="text-xs text-muted-foreground">
            {{ t('account.profile.description') }}
          </p>
        </div>
      </header>
    </section>

    <!-- 会话守卫容器：鉴权身份切换或失效时统一拦截并渲染重新打开提示，避免 ProfileForm 跨账号提交 -->
    <AccountSessionGate>
      <ProfileForm />
    </AccountSessionGate>
  </div>
</template>
