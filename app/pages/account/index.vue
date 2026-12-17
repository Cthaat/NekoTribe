<!--
  账户中心默认索引路由（/account）。
  不承载实际业务内容，进入后立即以 replace 模式重定向至本地化的账户概览页（/account/overview）。
-->
<script setup lang="ts">
const localePath = useLocalePath();
// 使用 replace 替换当前历史条目，避免用户点击浏览器后退时陷入重定向循环
await navigateTo(localePath('/account/overview'), { replace: true });
</script>

<template>
  <div />
</template>
