/**
 * 图表 Tooltip Vue 组件转 HTML 字符串工具。
 * 用于将 Vue 组件（如 ChartTooltipContent）适配为 Unovis VisTooltip 所需的字符串模板回调，
 * 通过按键排序序列化与内存缓存减少高频悬浮时的重复离屏 DOM 渲染开销，并在 SSR 环境下安全短路。
 */
import type { ChartConfig } from '.';
import { isClient } from '@vueuse/core';
import { useId } from 'reka-ui';
import { h, render } from 'vue';

// 按组件实例 ID + 规范化数据键缓存已渲染的 Tooltip HTML，避免鼠标移动时重复挂载 VNode
const cache = new Map<string, string>();

// 对对象键进行排序后再序列化，确保字段顺序不同但内容相同的数据点命中同一缓存键
function serializeKey(key: Record<string, any>): string {
  return JSON.stringify(key, Object.keys(key).sort());
}

// 约束可作为 Tooltip 模板传入的普通 Vue 组件构造函数（排除 Fragment/Teleport/Suspense 内置类型）
interface Constructor<P = any> {
  __isFragment?: never;
  __isTeleport?: never;
  __isSuspense?: never;
  new (...args: any[]): {
    $props: P;
  };
}

/**
 * 将 Vue 组件包装为 Unovis Tooltip 所需的 `(data, x) => htmlString` 渲染函数。
 * 仅在客户端生效（依赖 document.createElement）；首次命中数据点时离屏渲染并写入缓存。
 */
export function componentToString<P>(
  config: ChartConfig,
  component: Constructor<P>,
  props?: P
) {
  // SSR 阶段不存在 DOM API，直接返回 undefined 避免服务端报错
  if (!isClient) return;

  // 为每个图表实例生成独立前缀，隔离不同图表的缓存空间
  const id = useId();

  return (_data: any, x: number | Date) => {
    // 兼容 Unovis 在不同图表类型下传入原始数据对象或 `{ data: ... }` 包装对象
    const data = 'data' in _data ? _data.data : _data;
    const serializedKey = `${id}-${serializeKey(data)}`;
    const cachedContent = cache.get(serializedKey);
    if (cachedContent) return cachedContent;

    // 离屏构造 VNode 并挂载至临时容器以提取渲染后的 HTML 片段
    const vnode = h<unknown>(component, {
      ...props,
      payload: data,
      config,
      x
    });
    const div = document.createElement('div');
    render(vnode, div);
    cache.set(serializedKey, div.innerHTML);
    return div.innerHTML;
  };
}
