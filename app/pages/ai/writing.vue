<!--
  AI 写作助手页面（/ai/writing）。
  采用默认应用外壳布局，直接委托 AiConversation 组件以 writing 写作模式提供生成与改写交互。
-->
<script setup lang="ts">
definePageMeta({ layout: 'default' });
</script>

<template><AiConversation purpose="writing" /></template>
