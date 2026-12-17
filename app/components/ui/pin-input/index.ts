// 验证码/PIN 码输入框（PinInput）UI 原语聚合导出入口
// 同时定义父级分组与子输入格之间同步校验错误状态的依赖注入键
import type { ComputedRef, InjectionKey } from 'vue'

// 由 PinInputGroup 提供、PinInputSlot 消费的响应式错误态注入键
export const PIN_INPUT_INVALID_KEY: InjectionKey<ComputedRef<boolean>> = Symbol('pin-input-invalid')

export { default as PinInput } from './PinInput.vue'
export { default as PinInputGroup } from './PinInputGroup.vue'
export { default as PinInputSeparator } from './PinInputSeparator.vue'
export { default as PinInputSlot } from './PinInputSlot.vue'
