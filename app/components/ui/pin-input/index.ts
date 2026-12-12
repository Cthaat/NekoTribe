import type { ComputedRef, InjectionKey } from 'vue'

export const PIN_INPUT_INVALID_KEY: InjectionKey<ComputedRef<boolean>> = Symbol('pin-input-invalid')

export { default as PinInput } from './PinInput.vue'
export { default as PinInputGroup } from './PinInputGroup.vue'
export { default as PinInputSeparator } from './PinInputSeparator.vue'
export { default as PinInputSlot } from './PinInputSlot.vue'
