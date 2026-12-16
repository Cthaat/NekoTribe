// @ts-check
// Nuxt 工程 ESLint 扁平配置入口，在 .nuxt/eslint.config.mjs 生成规则的基础上追加项目级代码风格约束。
import withNuxt from './.nuxt/eslint.config.mjs'

// 导出合并后的 ESLint 配置：强制相邻函数声明之间保留空行以提升可读性。
export default withNuxt({
  rules: {
    'padding-line-between-statements': [
      'error',
      { blankLine: 'always', prev: 'function', next: 'function' }
    ]
  }
})
