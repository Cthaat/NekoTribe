<!--
  审核模块根路径重定向页（/moderation）：
  在 setup 阶段将访问 /moderation 的用户以 replace 方式默认跳转至内容审核子页（/moderation/content），
  避免在浏览器历史栈留下无效的中间路由记录。
-->
<script setup lang="ts">
const localePath = useLocalePath();
// 立即重定向至默认内容审核标签页
await navigateTo(localePath('/moderation/content'), { replace: true });
</script>

<template>
  <div />
</template>
