# DESIGN.md — NekoTribe Pro / AI 写作方案页（`/account/pro`）

> 本规范基于人工选定的两份核心视觉参考提炼而成，并非复制原站，而是抽象为适配 **NekoTribe（Nuxt 4 + Tailwind CSS v4 + shadcn-vue `new-york` + Zinc OKLCH）** 的可执行设计规则：
> - **参考 1：Claude**（`https://claude.com/pricing`）— 出版感衬线标题与方案名、顶部克制分段切换、增量继承式权益写法（`包含免费版全部能力，此外：`）、首行直给额度边界。
> - **参考 2：Vercel**（`https://vercel.com/pricing`）— 纯单色黑白灰纪律、共享 `1px` 细线网格（零悬浮卡片、零阴影）、仅唯一推荐档使用反相实心主按钮、高可读结构化对比表。
> - **业务落地范围（A1）**：改造 `nuxt/app/pages/account/pro.vue`，完全基于 NekoTribe 当前真实能力（Free 共享配额 / BYOK 自接个人 AI 服务 / Pro 托管额度规划中 + 开源自托管视图 + 真实 `v2GetAccountUsage` 用量与数据导出），零虚假支付与零虚构 Social Proof。

---

## 1. Design Intent

用**出版物级的衬线排版秩序**结合**瑞士账本式的 `1px` 单色细线网格**，让独立创作者和社区高频用户在 15–30 秒内安静、透明地看懂 NekoTribe 的 AI 写作与资源使用边界，并在零营销压迫感下完成下一步操作（立即开始写作、自接个人 API Key、或查看实时配额与导出）。

---

## 2. Design Principles（5 条硬原则）

1. **排版先于装饰（Typography before decoration）**：靠衬线/无衬线的双轨层次、精准字重与等宽数字建立视觉重心，不靠彩色标签、图标墙或卡片堆砌抢注意力。
2. **空间与细线先于阴影（`Space > Border > Background > Shadow`）**：方案列共用同一张 `1px` 细线网格框架，默认全程 `shadow-none`，仅对唯一推荐列施加极淡单阶背景色差与反相主按钮。
3. **增量对比，决策减负（Incremental clarity）**：每档首屏严格限制 **5–6 条核心差异**，第一条直接交代配额/模型边界，进阶档统一采用“包含前一档全部能力，此外：”写法；完整细节下沉到下方结构化对比表。
4. **绝对诚实，拒绝假状态（Honest capability）**：不伪造支付扣费、不制造虚假年付倒计时或虚构用户数据；免费额度直接联动账号真实 `v2GetAccountUsage` 接口，Pro 档明确标注“规划中 · 暂未开放线上扣费”。
5. **功能先于动效（Function before effects）**：所有过渡仅服务于状态切换（分段滑块、折叠展开、按钮反馈），严禁任何纯装饰性入场动画，并严格遵守 60/120fps 合成层动效与 `prefers-reduced-motion` 降级标准。

---

## 3. Color（严格限制色相：仅 Zinc 中性色 + 语义错误态）

完全复用 NekoTribe 现有 `nuxt/app/assets/css/tailwind.css` 的 Zinc OKLCH 语义变量，**不引入任何新品牌彩相（严禁紫、蓝紫、荧光绿、霓虹色）**，确保与 `account.vue` 外壳及亮/暗双色切换无缝一致。

| 语义角色 | CSS Token | 亮色值（Light） | 暗色值（`.dark`） | 使用范围 |
|---|---|---|---|---|
| **Canvas** | `--background` | `oklch(1 0 0)` | `oklch(0.141 0.005 285.823)` | 页面底面、默认方案列、对比表常规行 |
| **Surface** | `--muted`（40%–50% 混合） | `color-mix(in oklch, var(--muted) 45%, transparent)` | `color-mix(in oklch, var(--muted) 35%, transparent)` | 唯一推荐列微弱底色、对比表分组表头、分段切换轨道 |
| **Primary text** | `--foreground` | `oklch(0.141 0.005 285.823)` | `oklch(0.985 0 0)` | Display 标题、方案名、价格数字、主功能项、对比表核心值 |
| **Secondary text** | `--muted-foreground` | `oklch(0.552 0.016 285.938)` | `oklch(0.705 0.015 286.067)` | 副标题、计费单位/说明、次级描述、FAQ 正文、非核心勾选符 |
| **Border** | `--border` | `oklch(0.92 0.004 286.32)` | `oklch(1 0 0 / 10%)` | 全局唯一 `1px` 结构细线（网格外框、列分割线、表行分割线、FAQ 底线） |
| **Accent（推荐态）** | `--foreground` / `--border` | 同 Primary 极细描边或柔和 `bg-secondary` 文本标 | 同 Primary 极细描边或柔和 `bg-secondary` 文本标 | 仅用于唯一推荐档的纯中性“推荐”小标，**不使用彩色高亮** |
| **Interactive（主按钮）** | `--primary` / `--primary-foreground` | 黑底白字 `oklch(0.21 ...)` / `oklch(0.985 0 0)` | 白底黑字 `oklch(0.985 0 0)` / `oklch(0.21 ...)` | **全方案区仅唯一推荐列使用实心反相按钮**；其余列一律使用 `variant="outline"` |
| **Error（仅异常态）** | `--destructive` | `oklch(0.577 0.245 27.325)` | `oklch(0.704 0.191 22.216)` | 仅用于真实接口加载/导出失败提示，禁止用于营销标签 |

---

## 4. Typography（编辑衬线 × 中性无衬线双轨）

### Font Families
- **Editorial Serif (`--font-editorial`)**：`'Source Serif 4', 'Noto Serif SC', Georgia, 'Songti SC', 'STSong', serif`（仅用于本页主 Display 标题与方案名称，呈现 Claude 式安静出版感；在离线或受限网络下平滑回退至系统衬线）。
- **UI Sans (`--font-sans`)**：`'Inter', 'Noto Sans SC', ui-sans-serif, system-ui, -apple-system, sans-serif`（用于全部界面正文、按钮、表格、配额与说明）。
- **Mono (`--font-mono`)**：`ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`（仅在出现技术端点/配额窗口标识时极少量使用）。

### Type Scale（中英混排安全字距，禁止拉丁式极负字距导致汉字黏连）

| 角色 | HTML / 用途 | Font Family | Size | Weight | Line Height | Tracking |
|---|---|---|---|---|---|---|
| **Display** | 页面主标题（语义用 `<h2>`，因外壳 `account.vue` 已占 `<h1>`） | Editorial Serif | `32px`（mobile） / `40px`（`sm:`） | `500` | `1.15` | `-0.02em`（中文自然舒展） |
| **H1（外壳既有）** | `account.vue` 顶部栏标题（不改动） | UI Sans | `20px` / `24px` | `600` | `1.25` | `-0.02em` |
| **H2（区块标题）** | 对比表 / 实时用量 / FAQ 区块标题 | Editorial Serif | `22px` / `24px` | `500` | `1.25` | `-0.015em` |
| **H3（方案名）** | `Free` / `自接模型 BYOK` / `Pro 托管版` | Editorial Serif | `22px` | `500` | `1.25` | `-0.01em` |
| **Pricing Number** | `¥0` / `¥0 平台费` / `即将推出`（带 `tabular-nums`） | UI Sans | `32px`（金额） / `26px`（中文状态） | `600` | `1.1` | `-0.025em` |
| **Body** | 页面副标题、FAQ 答案、说明段落 | UI Sans | `15px`（副标题） / `14px`（正文） | `400` | `1.6` | `0` |
| **Small** | 计费周期说明、套餐定位短句、表格单元格、配额附注 | UI Sans | `13px` | `400` | `1.5` | `0` |
| **Label** | 对比表分组眉题、用量指标标签、极简状态标 | UI Sans | `12px` | `500` | `1.35` | `0.02em` |
| **Button** | 方案主/次按钮、切换标签、导出操作 | UI Sans | `14px` | `500` | `1.2` | `0` |

> **数字排布规范**：价格、AI 配额（`used / limit`、`window_seconds`）、媒体文件数与字节数、会话数**全部强制应用 `tabular-nums`**，防止切换或刷新时发生水平抖动。

---

## 5. Spacing（严格 4px 基准递增尺度）

全页所有内边距、外边距与区块间隔必须从以下刻度中选取，**禁止随意写零散魔数**：

`4 / 8 / 12 / 16 / 24 / 32 / 48 / 64 / 96`（对应 Tailwind `1 / 2 / 3 / 4 / 6 / 8 / 12 / 16 / 24`）

- **单条列表项内部图标与文字间距**：`8px`（`gap-2`）
- **列表项行间距**：`12px`（`space-y-3`）
- **方案列内区块间距**（标题 → 价格 → 按钮 → 分割线 → 列表）：`16px` / `24px`
- **方案列内边距**：桌面端 `24px`（`p-6`），移动端 `20px`→ 统一收敛为 `24px`（`p-6`）保持对齐
- **Header 到方案网格间距**：`32px`（`mt-8`）
- **主功能区块间距**（方案网格 ↔ 实时用量 ↔ 对比表 ↔ FAQ）：`48px`（移动端） / `64px`（桌面端 `space-y-12 sm:space-y-16`），底部预留 `32px` 结束留白

---

## 6. Layout（适配 `account.vue` 既有 `max-w-5xl` 容器）

- **外层容器约束**：`/account/pro` 渲染于 `nuxt/app/pages/account.vue` 的 `<NuxtPage />` 内部，外层已提供 `max-w-5xl`（`1024px`）与水平边距 `px-3 sm:px-6`，以及全局 `AppSidebar` + 顶部 `header` + `AccountHeaderCard`。**页面内严禁重复渲染独立网站导航栏（Navigation）或营销页脚（Footer）**。
- **内容宽幅**：`w-full` 占满 `account.vue` 内部可用宽度（桌面端净宽约 `976px`）；Header 副标题与 FAQ 答案限制阅读行宽 `max-w-2xl`（`672px`），保持舒适阅读长度。
- **方案区网格（Vercel 共享细线网格）**：
  - `个人使用` 视角：桌面端 `lg:grid-cols-3`（3 列等宽，每列约 `325px`），**`gap-0`**，由外层 `rounded-lg border border-border overflow-hidden` 与内部 `divide-y lg:divide-y-0 lg:divide-x divide-border` 拼合。
  - `自托管部署` 视角：桌面端 `md:grid-cols-2`（2 列等宽），沿用同一套共享 `1px` 细线网格。
  - 每列使用 `flex flex-col`，使顶部描述/价格区与底部列表对齐，按钮位置清晰固定。
- **断点规则**：
  - `< 640px`（Mobile）：单列垂直堆叠，对比表外包 `overflow-x-auto` 保证不撑破视口。
  - `640px – 1023px`（Tablet）：实时用量 `sm:grid-cols-3`；3 档方案在 `< 1024px` 保持单列全宽或舒适阅读，不强塞三列挤扁文字。
  - `≥ 1024px`（Desktop）：完整 3 列共享细线网格 + 完整宽度对齐的对比矩阵与 FAQ。

---

## 7. Components（最小必要组件清单，基于现有 shadcn-vue）

原则：**绝不因为 `components/ui/` 里存在某个组件就强行使用它**。本页仅使用以下 6 个有明确决策功能的组件单元：

1. **Editorial Page Header（纯排版，无卡片）**
   - 直接以左对齐（匹配 `account.vue` 内容流）呈现衬线主标题 + 一句事实型副标题（不强行在上方加装饰性小胶囊 Eyebrow，杜绝 AI 机械三件套）。
   - 右侧（桌面端同行，移动端折行）放置克制的两项分段切换器。
2. **Mode Switcher（Claude 式顶部胶囊分段切换）**
   - 两个真实、对称的视角：`个人使用`（默认：Free / 自接模型 BYOK / Pro 托管版）与 `自托管部署`（NekoTribe 开源 Docker/本地模型部署说明）。
   - 单一中性浅灰轨道（`bg-muted/70 rounded-full p-1 border border-border/60`）+ `transform` 滑动纯白/暗灰滑块，**零彩色发光**。
3. **Shared-Border Pricing Grid（Vercel 式 `1px` 共享细线网格）**
   - 严禁套用 shadcn `Card` 独立浮卡堆叠，直接以原生语义 `<div class="grid ... divide-border border rounded-lg">` 构建。
   - 每列严格遵循统一顺序：**方案名（衬线）+ 极简状态标 → 一句话定位 → 价格数字 + 计费说明 → 单一清晰 CTA 按钮（shadcn `Button`）→ `1px` 内部横线 → 增量前缀 + 5–6 条要点（统一使用 Lucide `Check` `size-3.5 stroke-[1.75] text-muted-foreground`）**。
   - **唯一主次区分**：仅推荐列（`自接模型 BYOK`）使用极浅 `bg-muted/35` 底色 + 中性 `推荐` 文本标 + `Button variant="default"` 反相实心主按钮；另两列使用纯画布底色 + `Button variant="outline"`。
4. **Live Account Usage & Export Ledger（复用并收口 `AccountResources.vue`）**
   - 保留 `AccountResources.vue` 全部既有数据请求、会话取消与单测契约（`tests/account-resources-web.test.mjs`），以一致的 `1px` 共享细线网格呈现当前账号的真实 **AI 配额（含窗口秒数）、已上传媒体、AI 会话数** 以及 **JSON / Markdown 个人数据导出**，让用户“看完方案，直接核对自己的真实用量”。
5. **Structured Comparison Table（shadcn-vue `Table`）**
   - 按 3 个业务域分组：**AI 写作与知识库 / 配额与模型接入 / 社区与数据主权**。
   - 单元格优先写**明确事实短语或数值**（如 `共享配额窗口`、`由自选服务商决定`、`随时导出 JSON / Markdown`），仅在纯二元项使用 `Check` 或短横 `—`。
6. **Honest FAQ Disclosure（shadcn-vue `Accordion`）**
   - 5 个直击真实顾虑的问答（共享额度用完怎么办 / 自接 API Key 平台是否加价或存明文 / Pro 什么时候开放收费 / 写作数据归属与导出 / 开源自托管差异），单列展开，仅 `1px` 横分割线，**无外层卡片框**。

---

## 8. Radius / Border / Shadow

严格遵守 **`Space > Border > Background > Shadow`** 层级，限制圆角至 **3 个固定档位**：

| 层级 | Radius 档位 | Border 规则 | Shadow 规则 |
|---|---|---|---|
| **主容器**（Pricing Grid 外框、对比表外框、实时用量框） | `rounded-lg`（`10px`，复用 `--radius`） | `1px solid var(--border)` | **`shadow-none`** |
| **常规控件**（方案按钮、导出按钮、次级操作） | `rounded-md`（`8px`，复用 `--radius-md`） | 主按钮无边框；次按钮 `1px solid var(--border)` | **`shadow-none`** |
| **胶囊状态件**（顶部 Mode Switcher 轨道与滑块、极简状态标） | `rounded-full`（`9999px`） | 轨道 `1px solid var(--border)`；状态标 `1px solid var(--border)` | 仅分段激活滑块允许 `shadow-2xs`（`0 1px 2px rgb(0 0 0 / 0.06)`），其余全局 **`shadow-none`** |

---

## 9. Motion（物理弹簧引擎 + 全局可选手感曲线，遵守 60/120fps 合成层标准）

全站引入零依赖 60/120fps **速度保持物理弹簧引擎**（`nuxt/app/lib/motion/spring.ts` + `nuxt/app/composables/useSpringPhysics.ts`），并将手感曲线提升为**用户可在 `/account/appearance` 全局切换的偏好项**（`preferences.motion_feel`，写入 `<html data-motion-feel="...">` 实时同步全站）：

| 预设档位 | 参数（`stiffness / damping / mass`） | CSS 协同缓动 | 手感定位 |
|---|---|---|---|
| `crisp`（干脆利落 · Linear / Vercel） | `500 / 42 / 0.9` | `cubic-bezier(0.2, 1, 0.32, 1)` · `140–180ms` | 启动极快、收尾干净零晃动，适合效率工具感 |
| `silky`（丝滑润泽 · Family / Apple，**默认**） | `280 / 30 / 0.95` | `cubic-bezier(0.22, 1, 0.36, 1)` · `220–320ms` | 初段跟手、尾段绵长丝滑减速，无廉价回弹 |
| `springy`（轻弹微韧 · iOS 灵动） | `330 / 22 / 0.9` | `cubic-bezier(0.2, 1.12, 0.32, 1)` · `240–340ms` | 落位带克制 ~3% 物理微弹，连点切换鲜活灵敏 |

- **本页保留并落地的 5 项功能型交互（已排除指针微光与装饰炫技）**：
  1. **可打断物理滑动分段胶囊 + 流体高度与共享轴切换**：点击「个人使用 ↔ 自托管部署」时，激活胶囊保留速度实时掉头；方案内容区按方向轻微平移柔焦交替，同时容器高度通过弹簧平滑伸缩（Family Tray 流体高度），绝不跳屏。
  2. **逐位遮罩数字滚轮（NumberFlow 同款滚筒）**：实时 AI 配额、已上传媒体字节与历史会话数采用每位独立 `0–9` 垂直滚筒 + 上下柔顺透明遮罩，严格 `tabular-nums` 无抖动。
  3. **双轴磁吸对比表**：鼠标在行间扫动时背景条沿弹簧连续跟随；点击表头（Free / 自接模型 / Pro）时整列磁吸背板横向丝滑平移锁定焦点。
  4. **流体宽度状态按钮 + 物理按压 + SVG 勾号实时绘制**：按钮按下触发 `scale(0.965)` 弹簧回弹；异步导出（JSON / Markdown）与配额刷新期间按钮按弹簧平滑过渡宽度、文案微柔焦切换，完成态以 `stroke-dashoffset` 一笔画出勾号。
  5. **可中途打断的物理弹簧 FAQ 手风琴**：高度、文字柔焦微位移与右侧箭头旋转由同一弹簧驱动，展开一半随时再点即无缝反向接管。
- **强制降级**：在 `@media (prefers-reduced-motion: reduce)` 下弹簧自动切换为瞬时定格（`snap`），关闭位移与柔焦过渡。
- **严禁的动效**：指针跟随发光（已明确不选）、彩色流光描边（Border Beam）、整页滚动 `fade-in / fade-up`、卡片 hover 放大上浮与阴影扩散。

---

## 10. 明确禁止项（Anti AI-Slop 验收红线）

开发完成后的 Reference Review 与 AI-Slop Audit 必须逐条核查，**命中任意一条即返工删除**：

- [ ] 禁止蓝紫 / 霓虹 / 多彩渐变背景或渐变描边（含 Claude 原站 Ultra 卡那种外圈蓝光）
- [ ] 禁止大面积 Glassmorphism、模糊光斑、装饰性 Orb / Blob、悬浮 Floating UI 贴片
- [ ] 禁止把所有模块（Header、套餐、用量、对比表、FAQ）全都套进独立圆角 Card
- [ ] 禁止全页所有元素使用同一个大圆角（`rounded-2xl` / `rounded-3xl`）
- [ ] 禁止给推荐档叠加多层强调（发光边框 + 缩放放大 + 彩色角标 + 阴影）
- [ ] 禁止使用 `Label 胶囊 + Heading + Paragraph` 机械三件套重复铺满每个区块
- [ ] 禁止给每条功能配五颜六色的装饰性 Icon（全页权益清单只用单色细线 `Check`）
- [ ] 禁止虚构任何 Social Proof（假客户 Logo、假评价、假用户量、假增长百分比）
- [ ] 禁止模板化 AI 文案（`释放 AI 潜能 / 效率提升 10 倍 / 下一代 / 革命性 / 无缝体验 / 赋能` 等）
- [ ] 禁止伪造真实支付成功态或隐藏 Pro 尚未接入线上扣费的事实
- [ ] 禁止引入未通过 `nuxt/i18n/locales/zh.json` 与 `en.json` 双语同步的硬编码文案
