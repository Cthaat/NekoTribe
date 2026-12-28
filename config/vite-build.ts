import type { Plugin, UserConfig } from 'vite';

// Nuxt 4.7 still supplies the old CSS default separately for client and SSR.
export function normalizeCssSourcemap(config: Pick<UserConfig, 'css' | 'dev'>): void {
  const css = config.css;
  if (css?.devSourcemap === undefined) return;
  const fallback = css.devSourcemap;
  delete css.devSourcemap;
  const dev = config.dev ??= {};
  if (typeof dev.sourcemap !== 'boolean') {
    dev.sourcemap ??= {};
    dev.sourcemap.css ??= fallback;
  }
}

// Keep Nuxt's layout and route groups. Only separate libraries already needed on first load.
export function clientRuntimeChunk(): Plugin {
  return {
    name: 'nekotribe:client-runtime',
    apply: 'build',
    applyToEnvironment: environment => environment.name === 'client',
    outputOptions: {
      order: 'post',
      handler(options) {
        const splitting = options.codeSplitting;
        if (typeof splitting !== 'object' || !splitting.groups) return;
        splitting.groups.unshift({
          name: 'ui-runtime',
          tags: ['$initial'],
          test: /[/\\]node_modules[/\\](?:vue|@vue|vue-router|vue-i18n|@intlify|@vueuse|reka-ui|vue-sonner|@floating-ui)[/\\]/,
          priority: 10
        });
        return options;
      }
    }
  };
}
