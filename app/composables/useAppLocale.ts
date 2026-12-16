/**
 * 应用多语言统一访问与切换组合式函数（app/composables/useAppLocale.ts）
 * 职责：将多样的语言标识（如 cn / zh-CN / en-US）规范化为受支持的 `'en' | 'zh'`，
 * 屏蔽不同 i18n 实例中 `locale`/`locales` 形态差异（Ref 或原始值），并在切换语言时
 * 同步更新 i18n 状态、用户偏好 Store 及浏览器端 `<html lang>` 属性。
 */
import { usePreferenceStore } from '@/stores/user';
import { computed, isRef } from 'vue';
import type { ComputedRef, Ref } from 'vue';

/** 应用受支持的规范化语言代码 */
export type AppLocaleCode = 'en' | 'zh';
type TranslationParams = Record<string, string | number>;
type LocaleList = Array<string | LocaleEntry>;

interface LocaleEntry {
  code: string;
  name?: string;
}

/** 兼容组合式 `useI18n()` 与插件注入 `$i18n` 的最小控制接口 */
interface I18nWithLocaleControls {
  locale: string | Ref<string>;
  locales?: LocaleList | Ref<LocaleList>;
  availableLocales?: string[];
  setLocale?: (
    locale: string
  ) => Promise<void> | void;
  t: (key: string, params?: TranslationParams) => string;
}

interface NuxtAppWithI18n {
  $i18n?: I18nWithLocaleControls;
}

/** 语言选择器展示的单项结构 */
export interface AppLocaleOption {
  code: AppLocaleCode;
  name: string;
}

/** 暴露给组件与控制器的统一多语言上下文 */
export interface AppLocaleContext {
  t: (
    key: string,
    params?: TranslationParams
  ) => string;
  locale: ComputedRef<AppLocaleCode>;
  localeOptions: ComputedRef<AppLocaleOption[]>;
  setAppLocale: (locale: string) => Promise<void>;
}

/** 将任意语言字符串规范化为 `'zh'` 或 `'en'`，未匹配或空值默认回退为 `'zh'` */
export function normalizeAppLocale(
  locale?: string | null
): AppLocaleCode {
  if (locale === 'zh' || locale === 'cn' || locale?.startsWith('zh')) {
    return 'zh';
  }

  if (locale === 'en' || locale?.startsWith('en')) {
    return 'en';
  }

  return 'zh';
}

/** 读取当前 i18n 语言值（兼容 Ref 与普通字符串两种实现） */
function readI18nLocale(
  i18n: I18nWithLocaleControls
): string {
  return isRef(i18n.locale)
    ? String(i18n.locale.value)
    : i18n.locale;
}

/** 在缺少异步 `setLocale` 方法时直接回写 i18n 当前语言 */
function writeI18nLocale(
  i18n: I18nWithLocaleControls,
  locale: AppLocaleCode
): void {
  if (isRef(i18n.locale)) {
    i18n.locale.value = locale;
    return;
  }

  i18n.locale = locale;
}

/** 提取 i18n 配置的可用语言列表（依次兼容数组、Ref 数组与 availableLocales） */
function readI18nLocales(
  i18n: I18nWithLocaleControls
): LocaleList {
  if (Array.isArray(i18n.locales)) {
    return i18n.locales;
  }

  if (isRef(i18n.locales)) {
    return i18n.locales.value;
  }

  return i18n.availableLocales ?? [];
}

/** 基于给定 i18n 适配器构造带偏好持久化和 `<html lang>` 同步能力的语言上下文 */
function createAppLocaleContext(
  i18n: I18nWithLocaleControls
): AppLocaleContext {
  const preferenceStore = usePreferenceStore();

  const t = (
    key: string,
    params?: TranslationParams
  ): string => i18n.t(key, params);

  const locale = computed<AppLocaleCode>(() =>
    normalizeAppLocale(readI18nLocale(i18n))
  );

  // 将底层配置映射为去重后的标准语言选项；配置为空时回退至中英内置列表
  const localeOptions = computed<AppLocaleOption[]>(() => {
    const rawLocales = readI18nLocales(i18n);
    if (!rawLocales?.length) {
      return [
        { code: 'en', name: 'English' },
        { code: 'zh', name: '简体中文' }
      ];
    }

    return rawLocales
      .map(localeItem => {
        if (typeof localeItem === 'string') {
          const code = normalizeAppLocale(localeItem);
          return {
            code,
            name:
              code === 'zh'
                ? t('preferences.language.zh')
                : t('preferences.language.en')
          };
        }

        const code = normalizeAppLocale(localeItem.code);
        return {
          code,
          name:
            localeItem.name ||
            (code === 'zh'
              ? t('preferences.language.zh')
              : t('preferences.language.en'))
        };
      })
      .filter(
        (item, index, list) =>
          list.findIndex(candidate => candidate.code === item.code) ===
          index
      );
  });

  // 切换应用语言：优先调用 i18n 异步切换，再同步持久化偏好与文档 lang 属性
  async function setAppLocale(nextLocale: string): Promise<void> {
    const normalizedLocale = normalizeAppLocale(nextLocale);

    if (i18n.setLocale) {
      await i18n.setLocale(normalizedLocale);
    } else {
      writeI18nLocale(i18n, normalizedLocale);
    }

    preferenceStore.updatePreference('language', normalizedLocale);

    if (import.meta.client) {
      document.documentElement.setAttribute('lang', normalizedLocale);
    }
  }

  return {
    t,
    locale,
    localeOptions,
    setAppLocale
  };
}

/** 在组件 `<script setup>` 中获取应用多语言上下文 */
export function useAppLocale(): AppLocaleContext {
  const i18n =
    useI18n() as unknown as I18nWithLocaleControls;

  return createAppLocaleContext(i18n);
}

/** 在插件或非 setup 场景下通过 `useNuxtApp().$i18n` 获取语言控制器 */
export function useAppLocaleController(): AppLocaleContext {
  const nuxtApp =
    useNuxtApp() as unknown as NuxtAppWithI18n;

  if (!nuxtApp.$i18n) {
    throw new Error(
      '[useAppLocaleController] Nuxt i18n is not available'
    );
  }

  return createAppLocaleContext(nuxtApp.$i18n);
}
