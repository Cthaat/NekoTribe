<!--
  群组模块根路径重定向页（/groups）：
  默认将访问 /groups 的用户以 replace 方式重定向至本地化的群组发现页（/groups/discover），
  不保留多余的浏览器历史记录。
-->
<script setup lang="ts">
const localePath = useLocalePath();
// 立即重定向至发现子页，replace: true 避免回退死循环
await navigateTo(localePath('/groups/discover'), { replace: true });
</script>

<template>
  <div />
</template>
