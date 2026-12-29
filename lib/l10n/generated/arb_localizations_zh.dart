// ignore: unused_import
import 'package:intl/intl.dart' as intl;
import 'arb_localizations.dart';

// ignore_for_file: type=lint

/// The translations for Chinese (`zh`).
class ArbLocalizationsZh extends ArbLocalizations {
  ArbLocalizationsZh([String locale = 'zh']) : super(locale);

  @override
  String get draftDiscardLocal => '丢弃本地草稿';

  @override
  String get draftConfirmDiscardLocal => '清空编辑器中的文字和此设备上的本地草稿？';

  @override
  String get draftDiscardLocalError => '无法删除设备上的本地草稿。';

  @override
  String get postMarkdownOption => 'Markdown 长文';

  @override
  String get postMarkdownBody => 'Markdown 正文';

  @override
  String postMarkdownBytes({required String maximum, required String used}) {
    return '$used / $maximum 字节';
  }

  @override
  String get postMarkdownInvalid => '请输入非空的 Markdown 正文，最多 16,384 字节。';

  @override
  String get postMarkdownTooLong => 'Markdown 正文超过 16,384 字节。';

  @override
  String get postMarkdownLinkFailed => '无法打开链接。';

  @override
  String get profilePinLabel => '个人主页置顶';

  @override
  String get profilePinSet => '置顶到个人主页';

  @override
  String get profilePinClear => '取消主页置顶';

  @override
  String get draftTitle => '云端草稿';

  @override
  String get draftBlank => '空白草稿';

  @override
  String get draftEmpty => '暂无云端草稿';

  @override
  String get draftMore => '加载更多草稿';

  @override
  String get draftRefresh => '刷新草稿';

  @override
  String get draftSave => '保存云端草稿';

  @override
  String get draftSaved => '草稿已保存';

  @override
  String get draftDelete => '删除草稿';

  @override
  String get draftConfirmDelete => '删除此草稿并取消它的定时发布？';

  @override
  String get draftSchedule => '定时发布';

  @override
  String get draftUnschedule => '取消定时';

  @override
  String get draftPublish => '立即发布草稿';

  @override
  String get draftOpenPost => '查看已发布的帖子';

  @override
  String get draftStatusDraft => '草稿';

  @override
  String get draftStatusScheduled => '已定时';

  @override
  String get draftStatusFailed => '发布失败';

  @override
  String get draftStatusPublished => '已发布';

  @override
  String get draftErrorPermissionDenied => '账号或群权限不足';

  @override
  String get draftErrorContentUnavailable => '正文、附件或投票不可发布';

  @override
  String get draftConfirmSave => '保存会取消此草稿原定的发布时间。';

  @override
  String draftConfirmSchedule({required String date}) {
    return '将当前草稿设为在 $date 发布。';
  }

  @override
  String get draftConfirmPublish => '将当前草稿立即发布为帖子。';

  @override
  String get draftInvalid => '检查正文和地点长度、Markdown 正文及投票选项。';

  @override
  String get draftNotPublishable => '请完善可发布的内容，并检查投票截止时间。';

  @override
  String get draftFutureDate => '发布时间必须晚于当前时间。';

  @override
  String get draftBeforePoll => '发布时间必须早于投票截止时间。';

  @override
  String draftAttachment({required String id}) {
    return '已上传附件 $id';
  }

  @override
  String get pollAttach => '添加投票';

  @override
  String get pollLoading => '正在读取投票…';

  @override
  String pollOption({required String number}) {
    return '选项 $number';
  }

  @override
  String get pollAddOption => '添加选项';

  @override
  String get pollRemoveLastOption => '移除最后一项';

  @override
  String get pollMultiple => '允许多选';

  @override
  String get pollInvalidOptions => '请输入 2–6 个不同的选项，每项最多 240 字节。';

  @override
  String get pollInvalidDeadline => '截止时间必须晚于当前时间。';

  @override
  String pollClosesAt({required String date}) {
    return '截止于 $date';
  }

  @override
  String pollClosedAt({required String date}) {
    return '已于 $date 截止';
  }

  @override
  String pollBallots({required String count}) {
    return '$count 人投票';
  }

  @override
  String pollOptionResults({required String count, required String percent}) {
    return '$count 票 · $percent';
  }

  @override
  String get pollSingleChoice => '单选';

  @override
  String get pollMultipleChoice => '多选';

  @override
  String get pollYourChoice => '你的选择';

  @override
  String get pollVote => '提交投票';

  @override
  String get pollVoteConflict => '投票已截止或你已提交选票。';

  @override
  String get moderationAppealsStatusAll => '全部申诉';

  @override
  String get moderationAppealsStatusPending => '待处理';

  @override
  String get moderationAppealsStatusApproved => '已通过';

  @override
  String get moderationAppealsStatusRejected => '已驳回';

  @override
  String get moderationAppealsHandled => '该申诉已处理，列表已刷新。';

  @override
  String get moderationAppealsReplyTooLong => '回复不得超过 2000 字节。';

  @override
  String get moderationAppealsLoadMore => '加载更多申诉';

  @override
  String get accountStatementsAppealPending => '已有待处理的申诉。';

  @override
  String get accountStatementsLoadMore => '加载更多记录';

  @override
  String get accountStatementsAppealTooLong => '申诉内容不得超过 2000 字节';

  @override
  String get accountStatementsActions => '处置记录操作';

  @override
  String get accountStatementsMarkRead => '标记已读';

  @override
  String get accountStatementsMarkUnread => '标记未读';

  @override
  String get accountStatementsResolve => '标记已解决';

  @override
  String get accountStatementsDismiss => '忽略';

  @override
  String get accountStatementsStatusAll => '全部状态';

  @override
  String get accountStatementsStatusUnread => '未读';

  @override
  String get accountStatementsStatusRead => '已读';

  @override
  String get accountStatementsStatusResolved => '已解决';

  @override
  String get accountStatementsStatusDismissed => '已忽略';

  @override
  String get accountStatementsStatusAppealed => '已申诉';

  @override
  String get accountStatementsTypeAll => '全部类型';

  @override
  String get accountStatementsTypeInfo => '提示';

  @override
  String get accountStatementsTypeWarning => '警告';

  @override
  String get accountStatementsTypeStrike => '违规';

  @override
  String get accountStatementsTypeSuspension => '停用';

  @override
  String get searchGlobal => '全站搜索';

  @override
  String get searchSessionChanged => '会话已更改，请返回并重新搜索。';

  @override
  String get searchPosts => '帖子';

  @override
  String get searchUsers => '用户';

  @override
  String get searchRecommendedUsers => '推荐用户';

  @override
  String get searchNoRecommendations => '暂无推荐用户';

  @override
  String get searchNoUsers => '未找到匹配的用户';

  @override
  String get searchLoadMoreUsers => '加载更多用户';

  @override
  String get searchRecent => '最近搜索';

  @override
  String get searchClearRecent => '清除';

  @override
  String get searchClearQuery => '清除搜索内容';

  @override
  String get accountViewProfile => '查看主页';

  @override
  String get accountShortcuts => '快捷入口';

  @override
  String get accountShortcutPosts => '我的帖子';

  @override
  String get accountShortcutLikes => '喜欢';

  @override
  String get accountShortcutBookmarks => '收藏';

  @override
  String get accountShortcutGroups => '群组';

  @override
  String get accountShortcutWriting => 'AI 写作';

  @override
  String get accountShortcutKnowledge => 'AI 知识';

  @override
  String get accountShortcutAnalytics => '数据分析';

  @override
  String get accountShortcutModeration => '审核中心';

  @override
  String get appearancePreviewTitle => '实时预览';

  @override
  String get appearancePreviewSampleName => '小橘猫';

  @override
  String get appearancePreviewSampleMsg => '点击下方色点即可实时切换主题色';

  @override
  String get appearanceStudioEngineImpeller => 'Impeller 物理折射着色器';

  @override
  String get appearanceStudioBadge => 'Glass';

  @override
  String get appearanceStudioTabOptics => '光学镜面';

  @override
  String get appearanceStudioTabPhysics => '物理弹性';

  @override
  String get appearanceStudioClearAction => '透明折射';

  @override
  String get appearanceStudioTintedAction => '高亮着色';

  @override
  String get appearanceStudioSlideLabel => '右滑触发反馈预览';

  @override
  String get appearanceStudioSlideSuccess => '已触发确认';

  @override
  String get appearanceMotionFeelTitle => '交互手感曲线';

  @override
  String get appearanceMotionFeelDesc => '全局调节选项卡滑动、数字滚动、表格追踪与展开收起的弹簧物理节奏。';

  @override
  String get appearanceMotionFeelCrisp => '干脆利落';

  @override
  String get appearanceMotionFeelCrispTag => '高阻尼';

  @override
  String get appearanceMotionFeelCrispDesc =>
      '启动快、收尾干净无多余余震，偏向 Linear / Vercel 工具效率感。';

  @override
  String get appearanceMotionFeelSilky => '丝滑润泽';

  @override
  String get appearanceMotionFeelSilkyTag => '默认推荐';

  @override
  String get appearanceMotionFeelSilkyDesc =>
      '初段跟手、尾段绵长柔顺，接近 Family / Apple 的流畅阻尼。';

  @override
  String get appearanceMotionFeelSpringy => '轻弹微韧';

  @override
  String get appearanceMotionFeelSpringyTag => '微过冲';

  @override
  String get appearanceMotionFeelSpringyDesc => '落位带克制的物理微弹，连点切换中途掉头时更具灵动反馈。';

  @override
  String get appearanceMotionFeelTryHint => '实时试滑：点击切换感受当前全局弹簧曲线';

  @override
  String get appearanceMotionFeelSample1 => '个人写作';

  @override
  String get appearanceMotionFeelSample2 => '自接模型';

  @override
  String get appearanceMotionFeelSample3 => '自托管';

  @override
  String get proPricingTitle => 'AI 写作与资源方案';

  @override
  String get proPricingSubtitle => '基础写作与社区功能免费开放；高频创作者可直连个人 API，免平台加价。';

  @override
  String get proPricingModePersonal => '个人使用';

  @override
  String get proPricingModeSelfHost => '自托管部署';

  @override
  String get proPricingMotionLink => '调整全局手感曲线';

  @override
  String get proPricingFreeName => 'Free';

  @override
  String get proPricingFreeTagline => '适合日常发帖、社区交流与轻量写作。';

  @override
  String get proPricingFreePrice => '¥0';

  @override
  String get proPricingFreeNote => '内置共享 AI 配额窗口，注册即用';

  @override
  String get proPricingFreeCta => '前往 AI 写作';

  @override
  String get proPricingFreeF0 => '共享 AI 写作配额（起草、润色、标签建议与讨论总结）';

  @override
  String get proPricingFreeF1 => 'AI 知识问答与流式多轮草稿恢复';

  @override
  String get proPricingFreeF2 => '完整推文、群组协作与实时私信';

  @override
  String get proPricingFreeF3 => '标准媒体上传与历史写作会话保存';

  @override
  String get proPricingFreeF4 => '随时导出全部帖子与收藏（JSON / Markdown）';

  @override
  String get proPricingByokName => '自接模型 BYOK';

  @override
  String get proPricingByokBadge => '推荐';

  @override
  String get proPricingByokTagline => '适合高频独立创作者，直接调用个人模型服务商。';

  @override
  String get proPricingByokPrice => '¥0';

  @override
  String get proPricingByokUnit => '平台费';

  @override
  String get proPricingByokNote => '直接向所选服务商结算，NekoTribe 零抽成';

  @override
  String get proPricingByokCta => '配置个人 AI 服务';

  @override
  String get proPricingByokInherit => '包含 Free 全部能力，此外：';

  @override
  String get proPricingByokF0 => '额度与速率由个人服务商决定，不受站点共享窗口限制';

  @override
  String get proPricingByokF1 =>
      '内置 DeepSeek、SiliconFlow、OpenRouter、Gemini、Ollama、OpenAI 预设';

  @override
  String get proPricingByokF2 => '支持任意自定义 OpenAI-compatible 端点与模型名';

  @override
  String get proPricingByokF3 => '密钥由服务端加密保存，可随时测试连通性或彻底移除';

  @override
  String get proPricingByokF4 => '写作草稿仅归本人审阅，不会自动公开发布';

  @override
  String get proPricingProName => 'Pro 托管版';

  @override
  String get proPricingProBadge => '规划中';

  @override
  String get proPricingProTagline => '面向不想自行维护 API Key 的长期创作者。';

  @override
  String get proPricingProPrice => '即将推出';

  @override
  String get proPricingProNote => '尚未接入在线支付，本页不收取任何费用';

  @override
  String get proPricingProCta => '查看当前实时用量';

  @override
  String get proPricingProInherit => '包含 Free 全部能力，此外：';

  @override
  String get proPricingProF0 => '更高平台托管 AI 写作与情感分析配额窗口';

  @override
  String get proPricingProF1 => '免配置 API Key，直接使用站点托管推理节点';

  @override
  String get proPricingProF2 => '更高媒体上传容量与长会话保留上限';

  @override
  String get proPricingProF3 => '更完整的资源账单与历史配额明细';

  @override
  String get proPricingProF4 => '开放前可先用「自接模型 BYOK」零等待写作';

  @override
  String get proPricingSelfSoloName => '单人自托管';

  @override
  String get proPricingSelfSoloBadge => '开源免费';

  @override
  String get proPricingSelfSoloTagline => '数据与推理模型完全运行在你自己的机器上。';

  @override
  String get proPricingSelfSoloPrice => '¥0';

  @override
  String get proPricingSelfSoloNote => '基于仓库 Docker Compose 或本地源码启动';

  @override
  String get proPricingSelfSoloCta => '查看个人 AI 服务连接';

  @override
  String get proPricingSelfSoloF0 => '开箱支持本机 Ollama 离线模型或 OpenAI-compatible 端点';

  @override
  String get proPricingSelfSoloF1 => '通过 AI_MODEL_CONFIG_FILE 热切换写作、知识问答与审核模型';

  @override
  String get proPricingSelfSoloF2 => '支持 SQLite、Oracle 与独立对象存储路径';

  @override
  String get proPricingSelfSoloF3 => '无第三方追踪，所有帖子与草稿完全归属本地';

  @override
  String get proPricingSelfTeamName => '小组 / 社区实例';

  @override
  String get proPricingSelfTeamBadge => '多后端可选';

  @override
  String get proPricingSelfTeamTagline => '面向独立社区、课堂项目或小型团队自建。';

  @override
  String get proPricingSelfTeamPrice => '开源免费';

  @override
  String get proPricingSelfTeamNote => 'Nuxt / Go / Rust 三套同契约后端按需部署';

  @override
  String get proPricingSelfTeamCta => '查看账户与站点设置';

  @override
  String get proPricingSelfTeamInherit => '包含单人自托管全部能力，此外：';

  @override
  String get proPricingSelfTeamF0 => '三套后端遵循同一份 OpenAPI v2 契约，可平滑迁移';

  @override
  String get proPricingSelfTeamF1 => '可为成员自定义共享 AI 配额窗口与速率策略';

  @override
  String get proPricingSelfTeamF2 => '受控 Skill 发布机制与社区内容审核工作台';

  @override
  String get proPricingSelfTeamF3 => '同时支持 Web、Android 与 Windows 桌面客户端';

  @override
  String get proPricingUsageTitle => '当前账户实时用量';

  @override
  String get proPricingUsageSubtitle => '数据来自账号实时接口，便于结合自身频率决定是否配置个人提供方。';

  @override
  String get proPricingUsageRefresh => '刷新用量';

  @override
  String get proPricingUsageRefreshing => '同步中…';

  @override
  String get proPricingUsageRefreshed => '已同步最新';

  @override
  String get proPricingUsageExportTitle => '导出个人数据';

  @override
  String get proPricingUsageExportDesc => '无论是否升级，你都可以随时带走本人帖子与当前可见收藏引用。';

  @override
  String get proPricingUsageExportJson => '导出 JSON';

  @override
  String get proPricingUsageExportMd => '导出 Markdown';

  @override
  String get proPricingUsageExporting => '正在打包…';

  @override
  String get proPricingUsageExported => '已开始下载';

  @override
  String get proPricingUsageQuotaUnit => '单位';

  @override
  String proPricingUsageQuotaWindow({required String seconds}) {
    return '每 $seconds 秒重置';
  }

  @override
  String proPricingUsageMediaFiles({required String files}) {
    return '$files 个文件';
  }

  @override
  String get proPricingUsageConversationsUnit => '条会话';

  @override
  String get proPricingUsageLoginHint => '登录后即可在此查看实时 AI 配额窗口并导出个人数据。';

  @override
  String get proPricingCompareTitle => '完整能力对比';

  @override
  String get proPricingCompareSubtitle => '点击任意方案列标题可锁定整列高亮对照，数据全部对应当前真实能力。';

  @override
  String get proPricingCompareFeatureCol => '能力项';

  @override
  String get proPricingCompareColFree => 'Free';

  @override
  String get proPricingCompareColByok => '自接模型 BYOK';

  @override
  String get proPricingCompareColPro => 'Pro（规划中）';

  @override
  String get proPricingCompareGWriting => 'AI 写作与知识库';

  @override
  String get proPricingCompareW0 => '写作模式（起草 / 润色 / 标签 / 总结）';

  @override
  String get proPricingCompareW1 => '流式增量生成与多轮历史恢复';

  @override
  String get proPricingCompareW2 => 'AI 知识问答';

  @override
  String get proPricingCompareGQuota => '配额与模型接入';

  @override
  String get proPricingCompareQ0 => '可用请求额度';

  @override
  String get proPricingCompareQ0Free => '共享时间窗口';

  @override
  String get proPricingCompareQ0Byok => '由个人服务商决定';

  @override
  String get proPricingCompareQ0Pro => '更高托管窗口（规划）';

  @override
  String get proPricingCompareQ1 => '自定义模型与本地 Ollama';

  @override
  String get proPricingCompareQ1Byok => '7 预设 + 自定义端点';

  @override
  String get proPricingCompareQ1Pro => '托管节点 + 自选';

  @override
  String get proPricingCompareQ2 => '平台额外费用';

  @override
  String get proPricingCompareQ2Byok => '¥0（零抽成）';

  @override
  String get proPricingCompareQ2Pro => '暂未开放收费';

  @override
  String get proPricingCompareGPrivacy => '数据主权与隐私';

  @override
  String get proPricingCompareP0 => '导出个人数据（JSON / Markdown）';

  @override
  String get proPricingCompareP0Val => '随时导出';

  @override
  String get proPricingCompareP1 => '个人 API Key 服务端加密保存';

  @override
  String get proPricingCompareP1Val => '加密存储，可随时移除';

  @override
  String get proPricingCompareP2 => '写作草稿自动公开发布';

  @override
  String get proPricingCompareP2Val => '不会（仅本人可见）';

  @override
  String get proPricingCompareYes => '支持';

  @override
  String get proPricingFaqTitle => '常见问题';

  @override
  String get proPricingFaqQ0 => '自己填 API Key 会被平台加价，或者明文保存吗？';

  @override
  String get proPricingFaqA0 =>
      '不会加价、零抽成。你在「个人 AI 服务」页面配置的密钥会由服务端加密保存，仅用于代理你自己的写作与问答请求，你可以随时一键测试连通性或彻底删除。';

  @override
  String get proPricingFaqQ1 => '免费共享额度用完了怎么办？';

  @override
  String get proPricingFaqA1 =>
      '站点共享配额按固定秒数窗口自动重置，页面上方会实时显示当前已用额度与重置周期；如果你需要连续高强度写作，随时切到「自接模型 BYOK」即可免等待继续写。';

  @override
  String get proPricingFaqQ2 => 'Pro 托管版现在可以付费开通吗？';

  @override
  String get proPricingFaqA2 =>
      '目前尚未接入在线支付与自动扣费，本页不会向你收取任何费用。现阶段建议直接使用免费共享配额，或通过 BYOK 连接你常用的模型服务商。';

  @override
  String get proPricingFaqQ3 => '写作助手里的内容和社区帖子能否导出带走？';

  @override
  String get proPricingFaqA3 =>
      '可以。本页及「资源与数据」页均直接提供 JSON 与 Markdown 一键导出，不设付费门槛；写作草稿也仅保存在你个人会话中，除非你主动用作帖子，否则不会公开发布。';

  @override
  String get proPricingFaqQ4 => '单人自托管和直接在当前站点使用有什么区别？';

  @override
  String get proPricingFaqA4 =>
      '两者功能一致。直接在本站使用免部署、适合立刻上手；如果你希望把数据库、上传媒体与本地 Ollama 模型完全留在自己电脑或服务器上，可按开源文档用 Docker 独立部署。';

  @override
  String get proPricingBillingViewPlans => '查看方案对比';

  @override
  String get chatSelectConversation => '选择一个对话开始聊天';

  @override
  String get chatSelectConversationHint => '从左侧列表选择私信或群聊频道';

  @override
  String get chatDateToday => '今天';

  @override
  String get chatDateYesterday => '昨天';

  @override
  String get groupJoinedCheck => '已加入';

  @override
  String get rightRailTrending => '正在流行';

  @override
  String get rightRailWhoToFollow => '推荐关注';

  @override
  String get rightRailEmptyTrending => '登录后发现热门话题';

  @override
  String get rightRailNoTrending => '暂无热门话题';

  @override
  String get rightRailEmptyUsers => '暂无推荐用户';

  @override
  String get rightRailFollow => '关注';

  @override
  String get rightRailFollowing => '已关注';

  @override
  String rightRailPostsCount({required String count}) {
    return '$count 篇帖子';
  }

  @override
  String get authTerms => '服务条款';

  @override
  String get visibilityTitle => '账户关系管理';

  @override
  String get visibilityActions => '关系操作';

  @override
  String get visibilityBlocks => '已拉黑';

  @override
  String get visibilityMutes => '已静音';

  @override
  String get visibilityBlock => '拉黑';

  @override
  String get visibilityMute => '长期静音';

  @override
  String get visibilityMuteDay => '静音 24 小时';

  @override
  String get visibilityUnblock => '解除拉黑';

  @override
  String get visibilityUnmute => '取消静音';

  @override
  String get visibilityPermanent => '长期静音';

  @override
  String visibilityUntil({required String date}) {
    return '静音至 $date';
  }

  @override
  String get visibilityLoading => '正在读取列表…';

  @override
  String get visibilityLoadFailed => '无法读取列表。';

  @override
  String get visibilityRetry => '重试';

  @override
  String get visibilityEmptyBlocks => '没有已拉黑的账号。';

  @override
  String get visibilityEmptyMutes => '没有已静音的账号。';

  @override
  String get visibilityPrevious => '上一页';

  @override
  String get visibilityNext => '下一页';

  @override
  String visibilityConfirmBlock({required String name}) {
    return '拉黑 $name 会取消双方的关注。';
  }

  @override
  String get visibilitySaved => '关系已更新';

  @override
  String get visibilitySessionChanged => '会话已切换。请返回并重新打开此页。';

  @override
  String get aiAvailabilityLoading => '正在读取功能状态…';

  @override
  String get aiAvailabilityEnabled => '生成功能已启用。';

  @override
  String get aiAvailabilitySelectExplicitly => '明确使用此技能';

  @override
  String aiAvailabilityModelConfigRevision({required String revision}) {
    return '当前模型配置版本 $revision';
  }

  @override
  String get aiAvailabilityDisabled => '生成功能暂未启用，你仍可查看或删除历史会话。';

  @override
  String get aiAvailabilityUnconfigured => '生成所需的模型配置暂不可用，你仍可查看或删除历史会话。';

  @override
  String get aiAvailabilityUnknown => '暂时无法读取功能状态，请刷新后重试。';

  @override
  String get aiAvailabilityRefresh => '刷新功能状态';

  @override
  String aiSkillMetadata({
    required String name,
    required String status,
    required String version,
  }) {
    return '技能 · $name · v$version · $status';
  }

  @override
  String get aiSkillKnowledgeAnswer => '知识问答';

  @override
  String get aiSkillWritingDraft => '写作草稿';

  @override
  String get aiSkillGroupBrief => '群运营草稿';

  @override
  String get aiSkillModerationAdvice => '审核辅助';

  @override
  String get aiSkillEnabled => '已启用';

  @override
  String get aiSkillDisabled => '未启用';

  @override
  String get aiModelVersion => '模型版本';

  @override
  String aiReplyConfigRevision({required String revision}) {
    return '生成时的模型配置版本 $revision';
  }

  @override
  String get aiKnowledgeTitle => 'AI 知识助手';

  @override
  String get aiKnowledgeScopeLabel => '知识范围';

  @override
  String get aiKnowledgeScopePublic => '平台公开知识';

  @override
  String get aiKnowledgeScopePersonal => '我的收藏与帖子';

  @override
  String get aiKnowledgeScopeGroup => '已加入的群';

  @override
  String get aiKnowledgeScopeChecking => '正在重新确认知识访问权限…';

  @override
  String get aiKnowledgeScopeChooseGroup => '选择群组';

  @override
  String get aiKnowledgeScopeNoGroups => '暂无可用于知识问答的群。';

  @override
  String get aiKnowledgeAllComments => '查看全部评论';

  @override
  String get aiKnowledgeCitedCommentMissing => '引用的评论已不存在或无法查看。';

  @override
  String get aiKnowledgeDescription => '根据所选范围检索资料并回答问题，请结合来源核对。';

  @override
  String get aiKnowledgeEmpty => '输入与所选知识范围相关的问题';

  @override
  String get aiKnowledgeHistoryEmpty => '暂无知识会话';

  @override
  String get aiKnowledgePlaceholder => '输入你想了解的问题';

  @override
  String get aiKnowledgeSearchLabel => '检索词';

  @override
  String get aiKnowledgeSearchPlaceholder => '输入资料中出现的文字';

  @override
  String get aiKnowledgeSearchHint => '精确匹配；可修改检索词后重试。';

  @override
  String get aiKnowledgeSearchInvalid => '请输入不含控制字符、最多 256 UTF-8 字节的检索词。';

  @override
  String get aiKnowledgeInsufficient => '当前范围内没有找到匹配的资料，请尝试其他文字。';

  @override
  String get aiKnowledgeSources => '参考来源';

  @override
  String get aiKnowledgeRecheckSources => '重新核对引用';

  @override
  String get aiKnowledgePost => '帖子';

  @override
  String get aiKnowledgeComment => '评论';

  @override
  String get aiKnowledgeGroupPost => '群帖子';

  @override
  String get aiKnowledgeGroupComment => '群评论';

  @override
  String aiKnowledgeGroupKnowledgeDoc({
    required String id,
    required String revision,
  }) {
    return '群文档 #$id · 版本 $revision';
  }

  @override
  String get aiKnowledgeTerms => '平台条款';

  @override
  String get aiWritingTitle => 'AI 写作助手';

  @override
  String get aiWritingHistory => '历史会话';

  @override
  String get aiWritingConversationTitle => '会话标题（可选）';

  @override
  String get aiWritingConversationTitleTooLong => '标题太长，请缩短后保存。';

  @override
  String get aiWritingNew => '新建会话';

  @override
  String get aiWritingHistoryEmpty => '暂无写作会话';

  @override
  String get aiWritingHistoryFailed => '历史会话读取失败，请重试。';

  @override
  String get aiWritingReplySaved => '回复已保存，暂时无法读取。请刷新会话查看。';

  @override
  String get aiWritingMore => '加载更多';

  @override
  String get aiWritingDelete => '删除会话';

  @override
  String get aiWritingDeleteTitle => '删除此会话？';

  @override
  String get aiWritingDeletePrompt => '会话及其消息将被删除，且无法从这里恢复。';

  @override
  String get aiWritingConversationMissing => '此会话已不存在或无法访问，可以开始新会话。';

  @override
  String get aiWritingDeleteUnknown => '删除未确认，请刷新会话状态或稍后重试。';

  @override
  String get aiWritingCancel => '取消';

  @override
  String get aiWritingDescription => '生成的内容仅供审阅，不会自动发布。';

  @override
  String get aiWritingEmpty => '输入写作需求，开始生成草稿';

  @override
  String get aiWritingPlaceholder => '描述你想写的内容';

  @override
  String get aiWritingModeLabel => '写作模式';

  @override
  String get aiWritingSourcePlaceholder => '粘贴要处理的原文';

  @override
  String get aiWritingSummarizePost => '用 AI 总结讨论';

  @override
  String get aiWritingSummaryUnavailable => '无法读取可总结的公开讨论，请刷新后重试。';

  @override
  String get aiWritingDiscussionPrefilled => '已带入公开帖子和部分已加载的评论。可以先编辑，再发送给写作助手。';

  @override
  String get aiWritingModeDraft => '起草';

  @override
  String get aiWritingModePolish => '润色';

  @override
  String get aiWritingModeTags => '推荐标签';

  @override
  String get aiWritingModeSummary => '总结讨论';

  @override
  String get aiWritingInstructionPolish => '润色以下原文，使表达清楚顺畅，保留原意和事实。';

  @override
  String get aiWritingInstructionTags => '根据以下原文建议最多五个相关标签，并简要说明选择理由。';

  @override
  String get aiWritingInstructionSummary => '总结以下讨论，列出主要观点、已确认的结论和未解决的问题。';

  @override
  String get aiWritingSend => '发送';

  @override
  String get aiWritingBytes => '字节';

  @override
  String get aiWritingRetry => '重新生成回复';

  @override
  String get aiWritingReplyCopied => '已复制回复';

  @override
  String get aiWritingCopyFailed => '无法复制回复，请手动选择文字';

  @override
  String get aiWritingCopyReply => '复制回复';

  @override
  String get aiWritingUseAsPost => '用作帖子';

  @override
  String get aiWritingApplyToComposer => '用到当前帖子';

  @override
  String get aiProviderTitle => '个人 AI 服务';

  @override
  String get aiProviderScope => '仅用于本人的 AI 写作。';

  @override
  String get aiProviderPreset => '服务预设';

  @override
  String get aiProviderPresetDefault => 'OpenAI 默认地址';

  @override
  String get aiProviderPresetProvided => '管理员预设';

  @override
  String get aiProviderAddress => '服务地址';

  @override
  String get aiProviderModel => '模型 ID';

  @override
  String get aiProviderInvalidModel => '模型 ID 格式不正确。';

  @override
  String get aiProviderKey => 'API 密钥';

  @override
  String get aiProviderEnterKey => '请输入此预设对应的 API 密钥。';

  @override
  String get aiProviderKeepKey => '留空保留已保存的密钥。';

  @override
  String get aiProviderInvalidKey => '请输入 1–512 个不含空格的可打印 ASCII 字符。';

  @override
  String get aiProviderEnable => '在个人 AI 写作中启用';

  @override
  String get aiProviderUnavailable => '当前部署暂未开放个人 AI 服务配置。';

  @override
  String get aiProviderReconnect => '此连接需要重新填写 API 密钥。';

  @override
  String get aiProviderTest => '试连已保存的配置';

  @override
  String get aiProviderRemove => '移除连接';

  @override
  String get aiProviderRemoveTitle => '移除已保存的个人 AI 连接？';

  @override
  String get aiProviderConfirmRemove => '确认移除';

  @override
  String get aiProviderSaved => '连接设置已保存。';

  @override
  String get aiProviderVerified => '连接验证成功。';

  @override
  String get aiProviderRemoved => '连接已移除。';

  @override
  String get aiProviderLoadFailed => '无法读取个人 AI 服务设置。';

  @override
  String get aiProviderSaveFailed => '未能确认保存结果。请刷新设置后再试。';

  @override
  String get aiProviderTestFailed => '试连失败，请核对已保存的模型和密钥。';

  @override
  String get aiProviderRemoveFailed => '未能确认移除结果。请刷新设置后再试。';

  @override
  String get aiWritingComposerSource => '发送前可检查或编辑正文。采用回复时只替换当前编辑器里的正文。';

  @override
  String get aiWritingPostTooLong => '请将正文精简到 280 字以内，原回复会保留。';

  @override
  String get aiWritingEditPost => '编辑后用作帖子';

  @override
  String get aiWritingShorten => '精简至 280 字内';

  @override
  String get aiWritingShortenPrompt =>
      '请保留事实和关键限定，将以下回复精简为不超过 280 个字符的帖子正文，只输出正文。';

  @override
  String get aiWritingKeepInput => '请先处理输入框中的草稿，以免被覆盖。';

  @override
  String get aiWritingPostDraft => '帖子草稿';

  @override
  String get aiWritingDiscussionChanged => '公开讨论已变化或无法核实，请返回原帖重新选择。';

  @override
  String get aiWritingStop => '停止生成';

  @override
  String get aiWritingStopped => '已停止等待回复。请刷新会话，查看回复是否已保存。';

  @override
  String get aiWritingRefresh => '刷新会话状态';

  @override
  String get aiWritingFailed => '生成或读取失败，请刷新会话后重试。';

  @override
  String get aiWritingAppendUnknown => '消息提交结果未知，请先刷新会话确认后再继续。';

  @override
  String get aiWritingSequenceConflict => '会话已有更新。请核对最新消息，再决定是否继续生成。';

  @override
  String get aiWritingTooLong => '消息超过 65536 字节，请缩短后重试。';

  @override
  String get appTitle => 'NekoTribe';

  @override
  String get windowMinimize => '最小化';

  @override
  String get windowMaximize => '最大化';

  @override
  String get windowRestore => '还原';

  @override
  String get windowClose => '关闭';

  @override
  String get tabHome => '首页';

  @override
  String get tabDiscover => '发现';

  @override
  String get tabNotifications => '通知';

  @override
  String get tabMessages => '消息';

  @override
  String get tabProfile => '我的';

  @override
  String get authLogin => '登录';

  @override
  String get githubOauthSignIn => '使用 GitHub 登录';

  @override
  String get githubOauthTitle => 'GitHub 绑定';

  @override
  String get githubOauthLink => '绑定 GitHub';

  @override
  String get githubOauthUnlink => '解绑 GitHub';

  @override
  String get githubOauthUnlinkConfirm => '确定解除此 GitHub 账号的绑定吗？';

  @override
  String get githubOauthUnlinked => '尚未绑定 GitHub。';

  @override
  String get githubOauthOpen => '打开 GitHub';

  @override
  String get githubOauthOpenHint => '在 GitHub 完成授权后返回此窗口。';

  @override
  String get githubOauthWaiting => '等待 GitHub 授权完成。';

  @override
  String get githubOauthOpenFailed => '无法打开 GitHub，请重试。';

  @override
  String get githubOauthExpired => '授权已过期，请重新开始。';

  @override
  String get githubOauthAuthorizationFailed => 'GitHub 授权未完成，或此 GitHub 账号尚未绑定。';

  @override
  String get githubOauthConflict => '无法更改 GitHub 绑定。请检查绑定冲突，并保留至少一种登录方式。';

  @override
  String get githubOauthUnavailable => '当前服务器尚未启用 GitHub 登录。';

  @override
  String get passkeysSignIn => '使用 Passkey 登录';

  @override
  String get passkeysTitle => 'Passkey';

  @override
  String get passkeysAdd => '登记 Passkey';

  @override
  String get passkeysRemove => '移除 Passkey';

  @override
  String get passkeysName => '名称（可选）';

  @override
  String get passkeysNameTooLong => '名称最多 80 个字符。';

  @override
  String get passkeysEmpty => '尚未登记 Passkey。';

  @override
  String get passkeysCreated => '登记于';

  @override
  String get passkeysLastUsed => '上次使用';

  @override
  String get passkeysServerUnavailable => '当前服务器尚未启用 Passkey。';

  @override
  String get passkeysDeviceUnavailable => '当前设备或浏览器不支持 Passkey。';

  @override
  String get passkeysDomainUnavailable => '当前设备或网站未与 Passkey 域名关联。';

  @override
  String get passkeysNoAvailableCredentials => '没有可用于登录当前服务器的 Passkey。';

  @override
  String get authSecureBrowserRequired =>
      '此页面无法使用安全登录存储。请使用 HTTPS 打开站点，本机开发可使用 localhost。';

  @override
  String get authRegister => '注册';

  @override
  String get authLogout => '退出登录';

  @override
  String get authAccount => '邮箱/用户名';

  @override
  String get authPassword => '密码';

  @override
  String get authConfirmPassword => '确认密码';

  @override
  String get authUsername => '用户名';

  @override
  String get authDisplayName => '昵称';

  @override
  String get authOtp => '验证码';

  @override
  String get authSendOtp => '获取验证码';

  @override
  String authOtpRetrySeconds({required String seconds}) {
    return '$seconds 秒后重试';
  }

  @override
  String get authOtpSent => '验证码已发送';

  @override
  String get authPasswordReset => '密码已重置';

  @override
  String get authForgotPassword => '忘记密码';

  @override
  String get authTwoFactorCode => '两步验证码';

  @override
  String get authSubmit => '提交';

  @override
  String get authSignInRequired => '请先登录后继续。';

  @override
  String get authRememberMe => '记住我';

  @override
  String get authInviteCodeOptional => '邀请码（可选）';

  @override
  String get authOtpRequired => '请先获取验证码';

  @override
  String get authPasswordMismatch => '两次输入的密码不一致';

  @override
  String get authPasswordTooShort => '密码至少需要6个字符';

  @override
  String get authEmailInvalid => '邮箱格式错误';

  @override
  String get authNameTooShort => '用户名和昵称至少需要2个字符';

  @override
  String get authAgreeTerms => '我已阅读并同意服务条款';

  @override
  String get authAgreeTermsRequired => '请先同意服务条款';

  @override
  String get authRegistered => '注册成功，请登录';

  @override
  String get authNoAccount => '还没有账号？';

  @override
  String get authHaveAccount => '已有账号？';

  @override
  String get chatConversation => '会话';

  @override
  String get chatEmptyMessages => '还没有消息';

  @override
  String get chatSearchMessages => '搜索频道消息';

  @override
  String get chatDmSearchMessages => '搜索私信';

  @override
  String get chatSearchSender => '发送者';

  @override
  String get chatSearchSelf => '我';

  @override
  String get chatSearchStartDate => '开始日期';

  @override
  String get chatSearchEndDate => '结束日期';

  @override
  String get chatSearchClear => '清除筛选';

  @override
  String get chatSearchNoSenders => '暂无可选的发送者';

  @override
  String get chatSearchDateRange => '开始日期须早于或等于结束日期';

  @override
  String get chatSearchQueryTooLong => '关键词最多 400 字节';

  @override
  String get chatSearchEmpty => '没有找到匹配的消息';

  @override
  String get callStart => '发起通话';

  @override
  String get callVoice => '语音通话';

  @override
  String get callVideo => '视频通话';

  @override
  String get callIncomingVoice => '收到语音通话邀请';

  @override
  String get callIncomingVideo => '收到视频通话邀请';

  @override
  String get callSelectMember => '选择通话成员';

  @override
  String get callNoMembers => '没有其他可选成员';

  @override
  String get callAccept => '接听';

  @override
  String get callReject => '拒绝';

  @override
  String get callHangup => '挂断';

  @override
  String get callPreparing => '正在准备麦克风或相机';

  @override
  String get callRinging => '等待对方接听…';

  @override
  String get callConnecting => '正在连接…';

  @override
  String get callRejected => '通话邀请已被拒绝';

  @override
  String get callTimeout => '通话等待超时';

  @override
  String get callBusy => '有参与者正在通话';

  @override
  String get callUnavailable => '通话服务暂不可用';

  @override
  String get callDisconnected => '连接断开，通话已结束';

  @override
  String get callEnded => '通话已结束';

  @override
  String get callAnsweredElsewhere => '已在其他设备接听';

  @override
  String get callUnsupported => '当前平台不支持音视频通话';

  @override
  String get callInsecure => '浏览器需要在安全环境中访问麦克风与相机';

  @override
  String get callPermission => '麦克风或相机权限被拒绝';

  @override
  String get callDeviceUnavailable => '无法使用麦克风或相机';

  @override
  String get callFailed => '无法建立通话连接';

  @override
  String get chatDmEmpty => '还没有私信，打个招呼吧';

  @override
  String get chatDmRead => '已读';

  @override
  String get chatDmTyping => '对方正在输入…';

  @override
  String get chatChannelTyping => '有人正在输入…';

  @override
  String get chatDmContentSize => '私信正文最多 4000 字节。';

  @override
  String get chatDmCancelReply => '取消回复';

  @override
  String get chatDmReact => '添加表情回应';

  @override
  String get chatDmSend => '发送私信';

  @override
  String get chatSend => '发送消息';

  @override
  String get chatDmLoadOlder => '加载更早的消息';

  @override
  String get chatMessageHint => '输入消息...';

  @override
  String get chatPin => '置顶';

  @override
  String get chatUnpin => '取消置顶';

  @override
  String get chatReply => '回复';

  @override
  String get chatReplyingTo => '正在回复';

  @override
  String get chatCancelReply => '取消回复';

  @override
  String get chatEditMessage => '编辑消息';

  @override
  String get chatDeleteMessage => '删除消息';

  @override
  String get chatDeleteMessageBody => '这条消息将从频道中移除。';

  @override
  String get chatDeleteDirectMessageBody => '删除后，双方都无法在会话中查看这条私信。';

  @override
  String get chatMessageUpdated => '消息已更新';

  @override
  String get chatMessageDeleted => '消息已删除';

  @override
  String get chatDeletedMessage => '消息已删除';

  @override
  String get chatEdited => '已编辑';

  @override
  String get chatUploadAttachment => '上传附件';

  @override
  String get chatAttachmentCount => '每条消息最多发送 32 个附件。';

  @override
  String get chatAttachmentEmpty => '请选择非空附件。';

  @override
  String get chatAttachmentReselect => '附件上传失败，请重新选择。';

  @override
  String get feedEmpty => '暂时没有动态';

  @override
  String get feedLoading => '加载中...';

  @override
  String get feedRefresh => '下拉刷新';

  @override
  String get feedBackToTop => '回到顶部 · 刷新';

  @override
  String get motionReadingProgress => '阅读进度';

  @override
  String get composePlaceholder => '说点什么...';

  @override
  String get composePublish => '发布';

  @override
  String get composeMedia => '添加图片';

  @override
  String get composeVideo => '添加视频';

  @override
  String get composeMediaLimit => '每篇帖子最多添加 4 件附件。';

  @override
  String get composeMediaSize => '单个附件大小不能超过 500 MiB。';

  @override
  String get composePublishUnconfirmed => '无法确认是否已发布，草稿仍保留。请先查看发布结果，再决定是否重试。';

  @override
  String get composeMediaRetry => '本次上传的登录凭据已失效，请重新选择未上传的附件。';

  @override
  String get mediaCopyVideoLink => '复制视频链接';

  @override
  String get mediaOpenVideoInBrowser => '在浏览器中播放';

  @override
  String get mediaVideoOpenFailed => '无法打开浏览器，请复制视频链接。';

  @override
  String get mediaOpenVideo => '展开视频播放器';

  @override
  String get mediaCloseVideo => '收起视频播放器';

  @override
  String get mediaVideoLinkCopied => '已复制视频链接。';

  @override
  String get composeMediaVisibilityLocked => '移除附件后可切换公开范围。';

  @override
  String get composeMediaInUse => '此附件仍被使用，无法删除。';

  @override
  String get composeImageDescription => '生成图片描述和话题';

  @override
  String get composeImageSuggestions => '图片描述和话题';

  @override
  String get composeImageAltText => '图片替代文本';

  @override
  String get composeImageAltInvalid => '使用单行文本，最多 500 字节。';

  @override
  String get composeImageTopics => '话题建议';

  @override
  String composeImageTopicsLimit({required String count}) {
    return '草稿还可添加 $count 个话题。';
  }

  @override
  String get composeImageApply => '应用到草稿';

  @override
  String get composeLocation => '位置';

  @override
  String get composeLocationHint => '添加地点';

  @override
  String get composeTags => '标签';

  @override
  String get composeTagsHint => '用逗号分隔，正文里的 #标签 也会自动加入';

  @override
  String get commonCancel => '取消';

  @override
  String get commonClose => '关闭';

  @override
  String get commonConfirm => '确认';

  @override
  String get commonSave => '保存';

  @override
  String get commonEdit => '编辑';

  @override
  String get commonDelete => '删除';

  @override
  String get commonShare => '分享';

  @override
  String get commonLike => '点赞';

  @override
  String get commonUnlike => '取消点赞';

  @override
  String get postCommentReply => '回复评论';

  @override
  String get postCommentReplySent => '回复已发送';

  @override
  String get postCommentDeleteTitle => '删除这条评论？';

  @override
  String get postCommentDeleteBody => '评论删除后无法恢复，其他人的回复会保留。';

  @override
  String get commonComment => '评论';

  @override
  String get commonBookmark => '收藏';

  @override
  String get commonUnbookmark => '取消收藏';

  @override
  String get commonReport => '举报';

  @override
  String get commonMore => '更多';

  @override
  String get commonFollow => '关注';

  @override
  String get commonUnfollow => '取关';

  @override
  String get commonSearch => '搜索';

  @override
  String get commonSettings => '设置';

  @override
  String get commonTheme => '主题';

  @override
  String get commonLanguage => '语言';

  @override
  String get commonLoading => '加载中';

  @override
  String get commonError => '出错了';

  @override
  String get commonRetry => '重试';

  @override
  String get commonNetworkError => '网络错误';

  @override
  String get commonCopy => '复制';

  @override
  String get commonDone => '完成';

  @override
  String get commonBack => '返回';

  @override
  String get errorConnection => '无法连接到服务，请确认后端入口已启动后重试。';

  @override
  String get errorUnauthorized => '登录已失效，请重新登录';

  @override
  String get errorForbidden => '没有权限执行此操作';

  @override
  String get errorNotFound => '内容不存在或已删除';

  @override
  String get errorValidation => '请检查输入后重试';

  @override
  String get errorGeneric => '出了点问题，请稍后重试';

  @override
  String get errorTimeout => '请求超时，请检查网络后重试';

  @override
  String get commonSuccess => '成功';

  @override
  String get commonCreate => '创建';

  @override
  String get commonPost => '发布';

  @override
  String get commonDetails => '详情';

  @override
  String get commonAll => '全部';

  @override
  String get commonUnread => '未读';

  @override
  String get commonCurrent => '当前';

  @override
  String get commonPublic => '公开';

  @override
  String get commonFollowersOnly => '关注者';

  @override
  String get commonMentionedOnly => '提及的人';

  @override
  String get commonPrivate => '私密';

  @override
  String get commonReason => '原因';

  @override
  String get commonSubmit => '提交';

  @override
  String get commonRestore => '恢复';

  @override
  String get commonMarkRead => '标为已读';

  @override
  String get commonMarkUnread => '标为未读';

  @override
  String get commonPrevious => '上一项';

  @override
  String get commonNext => '下一项';

  @override
  String get mediaOpen => '打开媒体';

  @override
  String get mediaDownload => '下载附件';

  @override
  String get mediaCancelDownload => '取消下载';

  @override
  String get mediaDownloadFailed => '无法下载附件。';

  @override
  String get mediaLightboxTitle => '媒体预览';

  @override
  String get themeMode => '明暗模式';

  @override
  String get themeColor => '主题色';

  @override
  String get themeColorPink => '玫粉';

  @override
  String get themeGlass => '液态玻璃';

  @override
  String get themeGlassStandard => '灵动通透';

  @override
  String get themeGlassSubtle => '柔和克制';

  @override
  String get themeColorBlue => '蓝色';

  @override
  String get themeColorGreen => '绿色';

  @override
  String get themeColorAmber => '琥珀';

  @override
  String get themeColorViolet => '紫色';

  @override
  String get themeColorTeal => '青绿';

  @override
  String get settingsOptionSystem => '跟随系统';

  @override
  String get settingsOptionLight => '浅色';

  @override
  String get settingsOptionDark => '深色';

  @override
  String get settingsOptionZh => '中文';

  @override
  String get settingsOptionEn => '英文';

  @override
  String get settingsSectionAppearance => '外观';

  @override
  String get settingsSectionAccount => '账户入口';

  @override
  String get settingsSectionPrivacy => '账户与隐私';

  @override
  String get settingsSectionNotifications => '通知';

  @override
  String get settingsSectionSentiment => 'SentimentFlow';

  @override
  String get settingsSectionSecurity => '安全';

  @override
  String get settingsSectionEndpoint => '服务器端点';

  @override
  String get settingsAppearanceTitle => '外观';

  @override
  String get settingsAppearanceWorkspace => '外观工作台';

  @override
  String get settingsAppearanceCompact => '紧凑模式';

  @override
  String get settingsAppearanceCompactHint => '缩小界面控件的间距。';

  @override
  String get settingsAppearanceFontSize => '字号大小';

  @override
  String get settingsAppearanceFontSizeHint => '调节全局正文阅读比例。';

  @override
  String get settingsAppearanceFontSizeSmall => '紧凑';

  @override
  String get settingsAppearanceFontSizeNormal => '标准';

  @override
  String get settingsAppearanceFontSizeLarge => '舒适大字';

  @override
  String get settingsAppearanceHighContrast => '高对比色调';

  @override
  String get settingsAccountProfile => '个人主页';

  @override
  String get settingsAccountEditProfile => '编辑资料';

  @override
  String get settingsAccountGroups => '群组';

  @override
  String get settingsAccountMyPosts => '我的推文';

  @override
  String get settingsAccountPersonalAnalysis => '个人分析';

  @override
  String get settingsAccountDataAnalysis => '数据分析';

  @override
  String get settingsSectionContent => '内容';

  @override
  String get settingsSectionTools => '工具与设置';

  @override
  String get settingsSectionAi => 'AI 助手';

  @override
  String get settingsAccountLikedPosts => '已点赞推文';

  @override
  String get settingsAccountBookmarks => '收藏';

  @override
  String get settingsAccountPro => 'NekoTribe Pro';

  @override
  String get accountResourcesTitle => '资源与数据';

  @override
  String get accountResourcesAiTitle => 'AI 用量';

  @override
  String get accountResourcesQuota => 'AI 配额';

  @override
  String accountResourcesQuotaValue({
    required String limit,
    required String seconds,
    required String used,
  }) {
    return '每 $seconds 秒 $used / $limit 单位';
  }

  @override
  String get accountResourcesUnavailable => '暂不可用';

  @override
  String get accountResourcesMedia => '已上传媒体';

  @override
  String accountResourcesMediaValue({
    required String bytes,
    required String files,
  }) {
    return '$files 个文件 · $bytes 字节';
  }

  @override
  String get accountResourcesHistory => 'AI 会话数';

  @override
  String get accountResourcesExport => '导出个人数据';

  @override
  String get accountResourcesExportDescription => '下载本人帖子及当前可见的收藏引用。';

  @override
  String get accountResourcesExportFailed => '导出下载失败。';

  @override
  String get settingsAccountBilling => '账单';

  @override
  String get profileSaved => '资料已保存';

  @override
  String get profileDisplayName => '昵称';

  @override
  String get profileBio => '简介';

  @override
  String get profileLocation => '所在地';

  @override
  String get profileWebsite => '网站';

  @override
  String get profilePhone => '手机号';

  @override
  String get profileBirthDate => '生日';

  @override
  String get profileBirthDateInvalid => '请输入有效日期，格式为 YYYY-MM-DD。';

  @override
  String get profileSessionChanged => '会话已变化，请重新打开资料编辑页。';

  @override
  String get profileChangeAvatar => '更换头像';

  @override
  String get profileAvatarUpdated => '头像已更新';

  @override
  String get settingsPrivacyLoginAlerts => '登录提醒';

  @override
  String get settingsPrivacyShowOnlineStatus => '显示在线状态';

  @override
  String get settingsPrivacyAllowDmStrangers => '允许陌生人私信';

  @override
  String get settingsPrivacyProfileVisibility => '个人资料可见性';

  @override
  String get settingsNotificationsPush => '推送通知';

  @override
  String get settingsNotificationsEmail => '邮件通知';

  @override
  String get settingsSentimentEnable => '启用 AI 情感分析';

  @override
  String get settingsSentimentProbabilities => '返回概率';

  @override
  String get settingsSentimentMetadata => '包含元数据';

  @override
  String get settingsSentimentModel => '默认模型';

  @override
  String get settingsSentimentTopK => 'Top-K 结果数';

  @override
  String get settingsSentimentRuntimeReady => 'SentimentFlow 已连接';

  @override
  String get settingsSecuritySecurity => '安全';

  @override
  String get settingsSecuritySessions => '登录设备';

  @override
  String get settingsSecurityStatements => '账户状态';

  @override
  String get feedTabRecommended => '推荐';

  @override
  String get feedTabFollowing => '关注';

  @override
  String get feedTabTrending => '热门';

  @override
  String get feedTabGroups => '群动态';

  @override
  String get feedRecommendedExplanation =>
      '推荐综合关注的作者、近 30 天点赞或收藏帖子的标签、发布时间，以及你的推荐反馈。';

  @override
  String get feedRecommendedInfoTitle => '关于推荐内容';

  @override
  String get postShowMore => '显示更多';

  @override
  String get postShowLess => '收起';

  @override
  String get commonLinkCopied => '链接已复制';

  @override
  String get feedGroupsAuthRequired => '登录后可查看你加入的群的动态。';

  @override
  String get feedLoadMore => '加载更多';

  @override
  String get feedFollowingAuthRequired => '登录后可查看你关注用户的动态。';

  @override
  String get postTitle => '帖子';

  @override
  String get tagAnalyticsTitle => '话题统计';

  @override
  String get tagAnalyticsPosts => '帖子';

  @override
  String get tagAnalyticsAuthors => '作者';

  @override
  String get tagAnalyticsViews => '浏览';

  @override
  String get tagAnalyticsLikes => '点赞';

  @override
  String get tagAnalyticsEngagement => '平均互动分';

  @override
  String get tagAnalyticsRetry => '重新加载话题统计';

  @override
  String get postEditTitle => '编辑推文';

  @override
  String get postEditUnconfirmed => '无法确认编辑是否已保存。当前改动仍保留，请先查看帖子，再决定是否重试。';

  @override
  String get postEditLanguageJa => '日文';

  @override
  String get postEditLanguageKo => '韩文';

  @override
  String get postEditSessionChanged => '会话已变化，请返回后重新打开编辑页面。';

  @override
  String get postEditKeepAttachments => '保留的附件';

  @override
  String get postEditAttachment => '附件';

  @override
  String get postPublishWithAttachmentRemoval => '移除私有附件并公开？';

  @override
  String get postPublishAttachmentRemovalNotice => '公开后，这篇帖子将只保留公开附件。';

  @override
  String get postContent => '内容';

  @override
  String get postVisibility => '可见范围';

  @override
  String get postDeleteTitle => '删除推文';

  @override
  String get postDeleteBody => '这条推文将从 NekoTribe 中移除。';

  @override
  String get postDeleted => '推文已删除';

  @override
  String get postQuoteTitle => '引用推文';

  @override
  String get postQuoteHint => '添加你的评论';

  @override
  String get postQuoteMenu => '引用';

  @override
  String get postQuotePosted => '引用已发布';

  @override
  String get postQuoteUnconfirmed => '无法确认转发是否已发布。请先刷新查看，再决定是否重试。';

  @override
  String get postFeedbackSaved => '反馈已保存，下次刷新推荐时生效';

  @override
  String get postFeedbackNotInterested => '不感兴趣';

  @override
  String get postFeedbackShowLess => '少看此作者';

  @override
  String get tweetTimelineHome => '首页动态';

  @override
  String get tweetTimelineMentions => '提及';

  @override
  String get tweetTimelineBookmarks => '收藏';

  @override
  String get tweetTimelineLikes => '点赞';

  @override
  String get accountLikesSort => '点赞列表排序';

  @override
  String get accountLikesSortNewest => '最新点赞';

  @override
  String get accountLikesSortOldest => '最早点赞';

  @override
  String get accountLikesSortPopular => '热门动态';

  @override
  String get accountPostsSearch => '搜索我的动态';

  @override
  String get accountPostsClearSearch => '清除搜索';

  @override
  String get accountPostsMore => '加载更多动态';

  @override
  String get accountPostsPublish => '发布动态';

  @override
  String get accountPostsPostStats => '单条动态统计';

  @override
  String get accountPostsVisibilityFilter => '按可见范围筛选已加载动态';

  @override
  String get accountPostsVisibilityAll => '全部可见范围';

  @override
  String get accountPostsVisibilityEmpty => '已加载的动态中没有匹配项';

  @override
  String get accountPostsSort => '我的动态排序';

  @override
  String get accountPostsSortNewest => '最新发布';

  @override
  String get accountPostsSortOldest => '最早发布';

  @override
  String get accountPostsSortPopular => '热门动态';

  @override
  String get tweetTimelineTrending => '热门';

  @override
  String get tweetTimelineUser => '用户动态';

  @override
  String get tweetTimelineMine => '我的动态';

  @override
  String get reportSubmitted => '举报已提交';

  @override
  String get reportReasonSpam => '垃圾内容';

  @override
  String get reportReasonAbuse => '辱骂 / 骚扰';

  @override
  String get reportReasonHate => '仇恨言论';

  @override
  String get reportReasonSexual => '色情内容';

  @override
  String get reportReasonViolence => '暴力内容';

  @override
  String get reportReasonMisinformation => '虚假信息';

  @override
  String get reportReasonCopyright => '版权问题';

  @override
  String get reportReasonOther => '其他';

  @override
  String get reportDetails => '补充说明';

  @override
  String get profileFollowers => '粉丝';

  @override
  String profileMutualFollowing({required String count}) {
    return '共同关注 $count 人';
  }

  @override
  String get profileFollowing => '关注';

  @override
  String get profilePosts => '动态';

  @override
  String get profileLikes => '点赞';

  @override
  String get profileMessage => '私信';

  @override
  String get profileTabPosts => '帖子';

  @override
  String get profileTabReplies => '回复';

  @override
  String get profileTabMedia => '媒体';

  @override
  String get profileEditProfile => '编辑资料';

  @override
  String get profileOnline => '在线';

  @override
  String get profileOffline => '离线';

  @override
  String profilePostsSubtitle({required String count}) {
    return '$count 篇帖子';
  }

  @override
  String get postStatsReposts => '转发';

  @override
  String get postStatsLikes => '喜欢';

  @override
  String get postStatsComments => '评论';

  @override
  String get postStatsViews => '浏览';

  @override
  String get postReplyPlaceholder => '发布你的回复';

  @override
  String get notificationEmpty => '暂无通知';

  @override
  String get notificationDirectUnavailable => '这条私信的会话已不可访问。';

  @override
  String get notificationInbox => '返回通知列表';

  @override
  String get notificationTrash => '已删除的通知';

  @override
  String get notificationTrashEmpty => '暂无已删除的通知';

  @override
  String get notificationRealtimeUnavailable => '实时通知暂不可用。';

  @override
  String get notificationRealtimeConnecting => '正在连接实时通知…';

  @override
  String get notificationFilter => '筛选';

  @override
  String get notificationFilterAllTypes => '全部类型';

  @override
  String get notificationFilterFollows => '关注';

  @override
  String get notificationFilterLikes => '点赞';

  @override
  String get notificationFilterComments => '评论';

  @override
  String get notificationFilterMentions => '提及';

  @override
  String get notificationFilterGroups => '群组';

  @override
  String get notificationFilterSystem => '系统';

  @override
  String get notificationTabAll => '全部';

  @override
  String get notificationTabUnread => '未读';

  @override
  String get unreadSummary => '未读摘要';

  @override
  String get unreadChannels => '群聊频道';

  @override
  String get unreadInvites => '待处理的群组邀请';

  @override
  String get unreadModeration => '待审核案件';

  @override
  String get unreadStale => '未读摘要未能更新';

  @override
  String get notificationTabMentions => '提及';

  @override
  String get notificationTabSystem => '系统';

  @override
  String get notificationDeviceDetails => '设备详情';

  @override
  String get notificationMarkAllRead => '全部标为已读';

  @override
  String get notificationMarkListedRead => '将列表中的通知标为已读';

  @override
  String get notificationDeleted => '已删除';

  @override
  String get chatEmpty => '暂无对话';

  @override
  String get chatDirect => '私信';

  @override
  String get chatGroups => '群聊';

  @override
  String get chatNoGroups => '暂无可聊天的群组';

  @override
  String get chatNoChannels => '这个群组暂无频道';

  @override
  String get chatMoreGroups => '加载更多群组';

  @override
  String get chatConversationsPreviousPage => '上一页';

  @override
  String get chatConversationsNextPage => '下一页';

  @override
  String get chatChannelContextChanged => '会话已变化，请重新打开频道列表。';

  @override
  String get chatChooseChannel => '选择频道';

  @override
  String get chatCreateChannel => '新建频道';

  @override
  String get chatChannelName => '频道名称';

  @override
  String get chatChannelCategory => '频道分类';

  @override
  String get chatChannelNameLimit => '频道名称最多 100 个 UTF-8 字节。';

  @override
  String get chatChannelCategoryLimit => '分类最多 50 个 UTF-8 字节。';

  @override
  String get chatPrivateChannel => '私密频道';

  @override
  String get chatMuted => '已静音';

  @override
  String get chatMuteChannel => '静音频道';

  @override
  String get chatUnmuteChannel => '取消静音';

  @override
  String get chatEditChannel => '编辑频道';

  @override
  String get chatDeleteChannel => '删除频道';

  @override
  String get chatDeleteChannelBody => '这个频道和其中的消息将被删除。';

  @override
  String chatMembersChannels({
    required String channels,
    required String members,
  }) {
    return '$members 位成员 · $channels 个频道';
  }

  @override
  String get chatMembersRefresh => '刷新成员';

  @override
  String get chatMembersEmpty => '暂无群聊成员';

  @override
  String get chatMemberOwner => '群主';

  @override
  String get chatMemberAdmin => '管理员';

  @override
  String get chatMemberModerator => '版主';

  @override
  String get chatMemberSilenced => '已禁言';

  @override
  String get chatMemberOnline => '在线';

  @override
  String get chatMemberOffline => '离线';

  @override
  String get groupTitle => '群组';

  @override
  String get groupDiscover => '发现群组';

  @override
  String get groupPopular => '热门群组';

  @override
  String get groupSharePost => '复制群动态链接';

  @override
  String get groupSummaryUnavailable => '无法读取可总结的公开群讨论，请刷新后重试。';

  @override
  String get groupCommentOrderLabel => '评论排序';

  @override
  String get groupCommentOrderNewest => '最新';

  @override
  String get groupCommentOrderOldest => '最早';

  @override
  String get groupCommentOrderPopular => '热门';

  @override
  String get groupCommentTooLong => '评论不得超过 1000 字节。';

  @override
  String get groupCommentUnconfirmed => '未能确认评论结果，请先刷新评论核对。';

  @override
  String get groupShareCopied => '已复制群动态链接';

  @override
  String get groupShareUnavailable => '此客户端尚未配置可分享的网页地址。';

  @override
  String get groupFilterTitle => '筛选群组';

  @override
  String get groupFilterActive => '群组筛选已启用';

  @override
  String get groupFilterSearch => '群组名称或描述';

  @override
  String get groupFilterAll => '不限';

  @override
  String get groupFilterClear => '清除筛选';

  @override
  String get groupFilterApply => '应用筛选';

  @override
  String get groupFilterEmpty => '没有符合条件的群组';

  @override
  String get groupMy => '我的群组';

  @override
  String get groupInvites => '邀请';

  @override
  String get groupInvitePreview => '预览群组邀请';

  @override
  String get groupInviteInput => '输入邀请码或链接';

  @override
  String get groupInviteInvalid => '此邀请码或链接无效。';

  @override
  String get groupInvitePending => '入群申请等待审批。';

  @override
  String get groupInviteUnavailable => '当前无法加入此群组。';

  @override
  String get groupInviteJoined => '你已加入此群组。';

  @override
  String get groupInviteOpenGroup => '打开群组';

  @override
  String get groupCreateTitle => '创建群组';

  @override
  String get groupName => '名称';

  @override
  String get groupSlug => '短链接';

  @override
  String get groupDescription => '简介';

  @override
  String get groupAvatar => '群组头像';

  @override
  String get groupAvatarHint => '用于列表、聊天和成员邀请中的群组识别';

  @override
  String get groupCover => '群组封面';

  @override
  String get groupCoverHint => '上传一张横向图片作为群组页封面';

  @override
  String get groupUploadAvatar => '上传群组头像';

  @override
  String get groupUploadCover => '上传群组封面';

  @override
  String get groupPrivacy => '隐私';

  @override
  String get groupPrivacyPublic => '公开';

  @override
  String get groupPrivacyPrivate => '私密';

  @override
  String get groupPrivacySecret => '秘密';

  @override
  String get groupCategory => '分类';

  @override
  String get groupCategoryTech => '科技';

  @override
  String get groupCategoryGame => '游戏';

  @override
  String get groupCategoryMusic => '音乐';

  @override
  String get groupCategoryArt => '艺术';

  @override
  String get groupCategoryLife => '生活';

  @override
  String get groupCategoryStudy => '学习';

  @override
  String get groupCategoryWork => '工作';

  @override
  String get groupCategoryOther => '其他';

  @override
  String get groupTags => '标签';

  @override
  String get groupTagsHint => '用逗号或空格分隔，最多 8 个';

  @override
  String get groupJoinApproval => '需要审核入组';

  @override
  String get groupJoinApprovalHint => '开启后，新成员加入前需要管理员批准';

  @override
  String get groupPostPermission => '发帖权限';

  @override
  String get groupPostPermissionAll => '所有成员';

  @override
  String get groupPostPermissionModeratorUp => '管理员和版主';

  @override
  String get groupPostPermissionAdminOnly => '仅管理员';

  @override
  String get groupInviteMaxUses => '邀请次数';

  @override
  String get groupInviteExpireHours => '有效小时';

  @override
  String get groupDangerTitle => '危险操作';

  @override
  String get groupDeleteConfirm => '输入群组名称确认删除';

  @override
  String get groupDelete => '删除群组';

  @override
  String get groupEmpty => '暂无群组';

  @override
  String get groupEmptyMy => '你还没有加入任何群组';

  @override
  String get groupInvitesEmpty => '暂无邀请';

  @override
  String get groupInvitesViewAll => '查看全部邀请';

  @override
  String get groupInvitesTargetUnavailable => '这条邀请已不可用。';

  @override
  String get groupInviteResponseAccept => '接受邀请';

  @override
  String get groupInviteResponseReject => '拒绝邀请';

  @override
  String get groupInviteResponseAccepted => '已接受邀请';

  @override
  String get groupInviteResponseRejected => '已拒绝邀请';

  @override
  String get groupInviteResponseUnknown => '无法确认处理结果，正在重新读取邀请。';

  @override
  String get postCommentsEmpty => '还没有评论';

  @override
  String get postRepliesTitle => '回复帖';

  @override
  String get postRepliesEmpty => '还没有回复帖';

  @override
  String get postRepliesWrite => '发布回复帖';

  @override
  String get postRepliesMore => '加载更多回复帖';

  @override
  String get postRepostsTitle => '转发帖';

  @override
  String get postRepostsEmpty => '还没有转发帖';

  @override
  String get postRepostsMore => '加载更多转发帖';

  @override
  String get postLikersTitle => '查看点赞用户';

  @override
  String get postLikersEmpty => '本页没有可见的点赞用户';

  @override
  String get postLikersFailed => '无法加载点赞名单';

  @override
  String get postLikersExpired => '会话已变化，请返回帖子重新打开名单';

  @override
  String get postLikersRetry => '重试';

  @override
  String get postLikersPrevious => '上一页';

  @override
  String get postLikersNext => '下一页';

  @override
  String get groupGroup => '群组';

  @override
  String get groupInviteFrom => '来自';

  @override
  String get groupMembers => '成员';

  @override
  String get groupJoin => '加入';

  @override
  String get groupCancelRequest => '取消入群申请（待审批）';

  @override
  String get groupMembershipOwner => '你是群主';

  @override
  String get groupMembershipUnavailable => '当前无法加入群组';

  @override
  String get groupMemberPostsOnly => '仅正式成员可查看此群组的动态';

  @override
  String get groupLeave => '退出';

  @override
  String get moderationAdviceTitle => 'AI 审核助手';

  @override
  String get moderationAdviceDescription =>
      '根据目标的公开正文和已发布规则生成建议。请复核建议后，再决定是否处置。';

  @override
  String get moderationAdviceGenerate => '生成建议';

  @override
  String get moderationAdviceRefresh => '刷新历史';

  @override
  String get moderationAdviceGenerating => '正在生成建议…';

  @override
  String get moderationAdviceStopGeneration => '停止生成';

  @override
  String get moderationAdviceGenerationSaved => '建议已保存，暂时无法读取。请刷新历史查看。';

  @override
  String get moderationAdviceGenerationStopped => '已停止等待建议。请刷新历史，查看建议是否已保存。';

  @override
  String get moderationAdviceLoading => '正在加载历史…';

  @override
  String get moderationAdviceEmpty => '该目标暂无已保存的建议。';

  @override
  String get moderationAdviceAnalysisTextOnly => '仅文字分析';

  @override
  String get moderationAdviceAnalysisTextAndImages => '图文分析';

  @override
  String get moderationAdviceExpired => '依据或规则已变化，这条建议已失效。';

  @override
  String get moderationAdviceInsufficient => '公开正文不足以生成建议，请人工核查。';

  @override
  String get moderationAdviceUnavailable => '审核助手暂时不可用。';

  @override
  String get moderationAdviceConflict => '目标、规则或历史已变化，请刷新历史后重试。';

  @override
  String get moderationAdviceFailed => '无法读取或生成建议，请刷新历史后重试。';

  @override
  String get moderationAdviceForbidden => '你没有权限查看此建议。';

  @override
  String get moderationAdviceSessionChanged => '会话已变更，请重新打开审核队列。';

  @override
  String moderationAdviceRule({required String id, required String version}) {
    return '规则 #$id · 版本 $version';
  }

  @override
  String get moderationAdviceOpenSource => '查看审核原文';

  @override
  String get moderationAdviceFeedbackLabel => '给这条审核建议评分';

  @override
  String get moderationAdviceFeedbackSaving => '正在保存评分…';

  @override
  String get moderationAdviceDeleteConversation => '删除当前 AI 会话';

  @override
  String get moderationAdviceDeleteHistoricalConversation => '删除这条建议所在会话';

  @override
  String get moderationAdviceDeleteHistoricalPrompt => '删除所选历史会话中的全部建议和评分？';

  @override
  String get moderationAdviceDeletePrompt => '删除当前 AI 会话中的建议与评分？其他会话和审核案件会保留。';

  @override
  String get moderationAdviceConfirmDelete => '确认删除会话';

  @override
  String get moderationAdviceDeleting => '正在删除 AI 会话…';

  @override
  String get moderationAdviceDeleted => '已删除 AI 会话。';

  @override
  String get moderationAdviceDeleteUnknown => '无法确认删除结果，请刷新历史核对。';

  @override
  String get moderationAdviceFeedbackSaved => '评分已保存。';

  @override
  String get moderationAdviceFeedbackUnavailable => '评分服务暂时不可用，你可以刷新历史继续查看建议。';

  @override
  String get moderationAdviceFeedbackFailed => '无法确认评分是否保存，请刷新历史后再试。';

  @override
  String get moderationAdviceFeedbackHelpful => '有帮助';

  @override
  String get moderationAdviceFeedbackIncorrect => '有误';

  @override
  String get moderationAdviceFeedbackInsufficient => '依据不足';

  @override
  String get moderationAdviceLoadingRule => '正在加载规则…';

  @override
  String get moderationAdviceRuleUnavailable => '当前客户端版本未包含这版规则。';

  @override
  String get moderationAdviceRiskNone => '未发现风险';

  @override
  String get moderationAdviceRiskSpam => '垃圾信息';

  @override
  String get moderationAdviceRiskHarassment => '骚扰';

  @override
  String get moderationAdviceRiskHate => '仇恨';

  @override
  String get moderationAdviceRiskViolence => '暴力';

  @override
  String get moderationAdviceRiskAdult => '成人内容';

  @override
  String get moderationAdviceRiskMisinformation => '虚假信息';

  @override
  String get moderationAdviceRiskCopyright => '版权';

  @override
  String get moderationAdviceRiskOther => '其他风险';

  @override
  String get moderationAdviceRecommendationNoAction => '建议无需处置';

  @override
  String get moderationAdviceRecommendationHumanReview => '建议人工复核';

  @override
  String get moderationAdviceRecommendationConsiderRemoval => '建议考虑移除';

  @override
  String get aiGroupDraftTitle => '群运营草稿';

  @override
  String get aiGroupDraftHistory => '会话历史';

  @override
  String get aiGroupDraftNew => '新会话';

  @override
  String get aiGroupDraftDelete => '删除会话';

  @override
  String get aiGroupDraftDeleteQuestion => '删除此会话和其中的草稿？';

  @override
  String get aiGroupDraftConfirmDelete => '确认删除';

  @override
  String get aiGroupDraftDeleted => '会话已删除。';

  @override
  String get aiGroupDraftDeleteFailed => '未能确认删除，请刷新历史。';

  @override
  String get aiGroupDraftUntitled => '群运营会话';

  @override
  String get aiGroupDraftNoHistory => '当前群还没有草稿会话。';

  @override
  String get aiGroupDraftMore => '加载更多';

  @override
  String get aiGroupDraftKind => '草稿类型';

  @override
  String get aiGroupDraftSearchTerm => '检索词（可选）';

  @override
  String get aiGroupDraftSearchInvalid => '检索词最多 256 UTF-8 字节，且不能含控制字符。';

  @override
  String get aiGroupDraftWeeklyReport => '周报';

  @override
  String get aiGroupDraftSkill => '技能';

  @override
  String get aiGroupDraftAutomaticSkill => '自动选择技能';

  @override
  String get aiGroupDraftGroupBriefSkill => '群运营';

  @override
  String get aiGroupDraftFaq => '常见问答';

  @override
  String get aiGroupDraftAnnouncement => '公告草稿';

  @override
  String get aiGroupDraftActivityPlan => '活动策划';

  @override
  String get aiGroupDraftGenerate => '生成草稿';

  @override
  String get aiGroupDraftGenerating => '正在生成草稿…';

  @override
  String get aiGroupDraftWorking => '处理中…';

  @override
  String get aiGroupDraftSessionChanged => '登录会话已变更，请重新打开群管理。';

  @override
  String get aiGroupDraftForbidden => '此功能仅限公开群的群主和活跃管理员。';

  @override
  String get aiGroupDraftConflict => '会话或素材已变更，请刷新。';

  @override
  String get aiGroupDraftUnavailable => '群运营暂不可用，请稍后刷新。';

  @override
  String get aiGroupDraftQuota => 'AI 请求额度已用完，请稍后重试。';

  @override
  String aiGroupDraftQuotaRetry({required String seconds}) {
    return 'AI 请求额度已用完，请在 $seconds 秒后重试。';
  }

  @override
  String get aiGroupDraftGenerationSaved => '草稿已保存，暂时无法读取。请刷新历史查看。';

  @override
  String get aiGroupDraftRequestFailed => '操作未完成，请刷新历史后重试。';

  @override
  String get aiGroupDraftConversationMissing => '此会话已不可用。';

  @override
  String get aiGroupDraftInsufficient => '当前时间范围内没有可用的公开素材。';

  @override
  String get aiGroupDraftCancelled => '已取消等待。可以刷新历史确认草稿是否已保存。';

  @override
  String get aiGroupDraftReview => '审阅并编辑';

  @override
  String get aiGroupDraftReviewTitle => '审阅后发布到本群';

  @override
  String get aiGroupDraftDraftText => '发帖正文';

  @override
  String get aiGroupDraftPublishAsAnnouncement => '发布为群公告';

  @override
  String get aiGroupDraftConfirmPublish => '确认发布';

  @override
  String get aiGroupDraftPublished => '已发布到本群。';

  @override
  String get aiGroupDraftSavedToCloud => '已保存到本群的云端草稿。';

  @override
  String get aiGroupDraftSaveCloudFailed => '无法保存云端草稿，请重试。';

  @override
  String get aiGroupDraftPublishFailed => '未能确认发布结果，请先到群动态核对。';

  @override
  String get aiGroupDraftCheckGroupPosts => '打开群动态';

  @override
  String get aiGroupDraftConfirmPublicationRetry => '我已核对群动态，确认需要重新发布';

  @override
  String get aiGroupDraftReviewRestored =>
      '编辑内容已保留。若上次发布结果未知，请先到群动态核对，再决定是否重新发布。';

  @override
  String get aiGroupDraftTooLong => '正文超过 4000 字节，请缩短后再发布。';

  @override
  String aiGroupDraftDraftBytes({required String bytes}) {
    return '$bytes / 4000 字节';
  }

  @override
  String get aiGroupDraftOpenPost => '查看已发布的帖子';

  @override
  String get aiGroupDraftPost => '帖子';

  @override
  String get aiGroupDraftComment => '评论';

  @override
  String get aiGroupDraftSources => '资料来源';

  @override
  String aiGroupDraftUsedTools({required String tools}) {
    return '已使用工具：$tools';
  }

  @override
  String get aiGroupDraftPublicSearch => '搜索公开内容';

  @override
  String get aiGroupDraftPublicStatistics => '统计公开活动';

  @override
  String get aiGroupDraftCommunitySentimentSummary => '汇总社区情感样本';

  @override
  String get aiGroupDraftSourceUnavailable => '这条来源已无法查看。';

  @override
  String get aiGroupDraftStaleDraft => '资料已变更，历史草稿不可用。';

  @override
  String get groupNewPost => '发布群组动态';

  @override
  String get groupPostsTitle => '群组动态';

  @override
  String get groupFilterAllGroups => '全部群组';

  @override
  String get groupPostsLoadMore => '加载更多群组动态';

  @override
  String get groupTypeAll => '全部';

  @override
  String get groupTypePinned => '置顶';

  @override
  String get groupTypeAnnouncement => '公告';

  @override
  String get groupPin => '置顶';

  @override
  String get groupUnpin => '取消置顶';

  @override
  String get groupNotifications => '群组通知';

  @override
  String get groupNotificationsHint => '接收这个群组的帖子和评论通知';

  @override
  String get groupMemberUpdated => '成员已更新';

  @override
  String get groupMemberRemoved => '成员已移除';

  @override
  String get groupMemberApproved => '成员已通过';

  @override
  String get groupMemberRejected => '成员已拒绝';

  @override
  String get groupChangeRole => '调整角色';

  @override
  String get groupMute => '禁言';

  @override
  String get groupUnmute => '解除禁言';

  @override
  String get groupRemoveMember => '移除成员';

  @override
  String get groupPendingMembers => '待审核成员';

  @override
  String get groupApproveMember => '通过入组';

  @override
  String get groupRejectMember => '拒绝入组';

  @override
  String get groupMemberSearch => '搜索已加载成员';

  @override
  String get groupEmptyMembers => '暂无成员';

  @override
  String get groupTransferOwnership => '转让所有权';

  @override
  String get groupOwnershipTransferred => '群组所有权已转让';

  @override
  String get groupComposeHint => '和群组成员分享一些内容...';

  @override
  String get groupComposeAnnouncement => '发布为群公告';

  @override
  String get groupComposeAddImage => '添加图片';

  @override
  String get groupComposeUploading => '正在上传图片';

  @override
  String get groupComposeRemoveImage => '移除图片';

  @override
  String groupComposeImageNumber({required String number}) {
    return '图片 $number';
  }

  @override
  String get groupComposeAttachmentLimit => '图片地址总长度超出限制。';

  @override
  String get groupComposeAttachmentFailed => '图片上传失败，请重试。';

  @override
  String get groupComposeTooLong => '正文超过 4000 字节，请缩短后再发布。';

  @override
  String get groupComposeSuccess => '已发布到该群组。';

  @override
  String get groupComposeUnconfirmed => '未能确认发布结果，请先刷新群动态核对。';

  @override
  String get groupNoPosts => '这个群组还没有动态';

  @override
  String get groupManage => '管理群组';

  @override
  String get groupAuditTitle => '审计日志';

  @override
  String get groupAuditEmpty => '本页没有审计日志';

  @override
  String get groupAuditFailed => '无法加载审计日志';

  @override
  String get groupAuditExpired => '会话已变化，请重新打开群组管理';

  @override
  String groupAuditActor({required String id}) {
    return '操作者 #$id';
  }

  @override
  String groupAuditUser({required String id}) {
    return '目标用户 #$id';
  }

  @override
  String groupAuditPost({required String id}) {
    return '目标帖子 #$id';
  }

  @override
  String groupAuditComment({required String id}) {
    return '目标评论 #$id';
  }

  @override
  String get groupAuditRetry => '重试';

  @override
  String get groupAuditPrevious => '上一页';

  @override
  String get groupAuditNext => '下一页';

  @override
  String get groupUpdated => '群组已更新';

  @override
  String get groupInviteCreated => '邀请已创建';

  @override
  String get groupInviteCodeHint => '分享此邀请码给好友加入群组。';

  @override
  String get groupInviteCopied => '邀请码已复制';

  @override
  String get groupInviteHistoryTitle => '邀请历史';

  @override
  String get groupInviteHistoryFailed => '无法读取邀请历史';

  @override
  String get groupInviteHistoryEmpty => '本页没有邀请';

  @override
  String get groupInviteHistoryExpires => '到期时间';

  @override
  String get groupInviteHistoryCopy => '复制邀请码';

  @override
  String get groupInviteRecipientTitle => '邀请指定用户';

  @override
  String get groupInviteRecipientQuery => '用户名或昵称';

  @override
  String get groupInviteRecipientSearch => '搜索用户';

  @override
  String get groupInviteRecipientMessage => '邀请留言（可选）';

  @override
  String get groupInviteRecipientSend => '发送邀请';

  @override
  String get groupInviteRecipientSent => '邀请已发送';

  @override
  String get groupInviteRecipientEmpty => '没有找到匹配的用户';

  @override
  String get groupInviteRecipientSearchFailed => '无法搜索用户，请重试。';

  @override
  String get groupInviteRecipientRejected => '邀请未发送，请确认接收人和群组权限。';

  @override
  String get groupInviteRecipientUnknown => '无法确认是否已发送，请先到邀请历史核对。';

  @override
  String get groupInviteRecipientInvalidHours => '邀请有效期须为 1 至 8760 小时。';

  @override
  String get groupInviteRecipientMessageTooLong => '邀请留言不能超过 200 个 UTF-8 字节。';

  @override
  String get groupCreateInvite => '创建邀请';

  @override
  String get groupMembersTitle => '成员';

  @override
  String get discoverTrendingTags => '趋势标签';

  @override
  String get searchEmpty => '没有找到相关内容';

  @override
  String get accountAnalyticsTitle => '个人分析';

  @override
  String get accountAnalyticsDescription => '查看近 14 天的内容表现和互动趋势：';

  @override
  String get accountAnalyticsEmpty => '暂无个人分析数据';

  @override
  String get accountAnalyticsTotalPosts => '总动态';

  @override
  String get accountAnalyticsPostsThisWeek => '本周动态';

  @override
  String get accountAnalyticsLikesReceived => '收到点赞';

  @override
  String get accountAnalyticsLikesGiven => '送出点赞';

  @override
  String get accountAnalyticsCommentsMade => '发出评论';

  @override
  String get accountAnalyticsEngagementScore => '互动得分';

  @override
  String get accountAnalyticsDailyTitle => '每日趋势';

  @override
  String get accountAnalyticsDailyRange => '统计范围';

  @override
  String accountAnalyticsRangeDays({required String days}) {
    return '近 $days 天';
  }

  @override
  String get accountAnalyticsDailyFailed => '无法加载每日统计。';

  @override
  String get accountAnalyticsDailyDescription => '按天汇总发布、收到互动和主动互动。';

  @override
  String get accountAnalyticsDailyEmpty => '暂无趋势数据';

  @override
  String get accountAnalyticsDailyPosts => '动态';

  @override
  String get accountAnalyticsDailyReceived => '收到';

  @override
  String get accountAnalyticsDailyOutgoing => '主动';

  @override
  String get accountDataTitle => '数据分析';

  @override
  String get accountDataDescription => '查看自己发布内容的浏览、互动和点赞率。';

  @override
  String get accountDataEmpty => '暂无数据分析';

  @override
  String get accountDataEmptyContent => '无正文内容';

  @override
  String get accountDataTotalPosts => '动态数';

  @override
  String accountDataCoverage({
    required String confirmed,
    required String loaded,
  }) {
    return '已加载 $loaded 条帖子，其中 $confirmed 条有统计数据';
  }

  @override
  String get accountDataAnalyticsUnavailable => '这条帖子的统计暂不可用';

  @override
  String get accountDataTotalViews => '总浏览';

  @override
  String get accountDataTotalInteractions => '总互动';

  @override
  String get accountDataAvgLikeRate => '平均点赞率';

  @override
  String get accountDataViews => '浏览';

  @override
  String get accountDataLikes => '点赞';

  @override
  String get accountDataComments => '评论';

  @override
  String get accountDataReplies => '回复';

  @override
  String get accountDataRetweets => '转发';

  @override
  String get accountDataEngagement => '互动';

  @override
  String get accountDataLikeRate => '点赞率';

  @override
  String get accountSessionsTitle => '登录设备';

  @override
  String get accountSessionsRevoke => '退出此设备';

  @override
  String get accountSessionsRevokeOthers => '撤销其他设备';

  @override
  String get accountSessionsRevokeOthersBody => '要退出所有其他设备吗？';

  @override
  String get accountSessionsEmpty => '暂无活跃登录设备';

  @override
  String get accountSessionsRefresh => '刷新设备列表';

  @override
  String get accountSessionsPreviousPage => '上一页';

  @override
  String get accountSessionsNextPage => '下一页';

  @override
  String get accountSessionsUnknownDevice => '未知设备';

  @override
  String get accountSessionsIp => 'IP';

  @override
  String get accountSessionsLast => '最近访问';

  @override
  String get accountSecurityTitle => '安全';

  @override
  String get accountSecuritySessionChanged => '会话已变化，请重新打开安全设置。';

  @override
  String get accountSecurityReopen => '重新打开安全设置';

  @override
  String get settingsReopen => '重新打开设置';

  @override
  String get settingsSessionChanged => '会话已变化，请重新打开设置。';

  @override
  String get settingsSaveUncertain => '无法确认保存结果，请重新读取设置后再修改。';

  @override
  String get settingsPrivacyUnknownVisibility => '现有未知值';

  @override
  String get accountSecurityReloadStatus => '重新读取状态';

  @override
  String get accountSecurityStatusUnknown => '状态尚未确认，重新读取后可设置双因素认证。';

  @override
  String get accountSecurityStatusUnknownShort => '未知';

  @override
  String get accountSecuritySetup2fa => '设置两步验证';

  @override
  String get accountSecuritySetup2faHint => '使用 Google Authenticator 等验证器应用';

  @override
  String get accountSecuritySetupSecret => '设置密钥：';

  @override
  String get accountSecurityEnterCode => '输入验证码';

  @override
  String get accountSecurityEnabled => '两步验证已启用';

  @override
  String get accountSecurityDisabled => '两步验证已关闭';

  @override
  String get accountSecurityTwoFactorEnabled => '已启用，需要验证码或恢复码才能关闭。';

  @override
  String get accountSecurityTwoFactorDisabled => '未启用，开启前需要验证当前密码。';

  @override
  String get accountSecurityCurrentPassword => '当前密码';

  @override
  String get accountSecurityStart2fa => '开始设置';

  @override
  String get accountSecurityDisable2fa => '关闭两步验证';

  @override
  String get accountSecurityCodeOrRecovery => '验证码或恢复码';

  @override
  String get accountSecurityRecoveryCodes => '恢复码';

  @override
  String get accountSecurityRecoveryCodesHint => '请妥善保存这些恢复码，每个仅可使用一次。';

  @override
  String get accountSecurityRecoveryCodesCopyAll => '复制全部';

  @override
  String get accountSecurityRecoveryCodesCopied => '恢复码已复制';

  @override
  String get accountSecurityStatusOn => '已开启';

  @override
  String get accountSecurityStatusOff => '未开启';

  @override
  String get accountSecurityPasswordRequired => '请输入当前密码';

  @override
  String get accountSecurityDisableRequired => '请输入当前密码和验证码';

  @override
  String get accountSecurityChangeEmailTitle => '修改邮箱';

  @override
  String get accountSecurityChangeEmailHint => '向新邮箱发送验证码后完成更换。';

  @override
  String get accountSecurityNewEmail => '新邮箱';

  @override
  String get accountSecurityChangeEmail => '修改邮箱';

  @override
  String get accountSecurityEmailRequired => '请输入新邮箱';

  @override
  String get accountSecurityEmailChangeRequired => '请输入新邮箱和验证码';

  @override
  String get accountSecurityEmailChanged => '邮箱已修改，请重新登录';

  @override
  String get accountSecurityEmailCodeSent => '验证码已发送到新邮箱';

  @override
  String get accountSecurityEmailReloginHint => '修改完成后需要重新登录。';

  @override
  String get accountSecurityDeleteAccountTitle => '删除账号';

  @override
  String get accountSecurityDeleteAccountHint => '删除账号会移除当前账户并退出登录。';

  @override
  String get accountSecurityDeleteConfirmation => '输入 DELETE 确认删除';

  @override
  String get accountSecurityDeleteRequired => '请输入当前密码和确认文本';

  @override
  String get accountSecurityAccountDeleted => '账号已删除';

  @override
  String get accountSecurityDeleteAccount => '删除账号';

  @override
  String get accountStatementsTitle => '账户状态';

  @override
  String get accountStatementsEmpty => '暂无账户状态记录';

  @override
  String get accountStatementsSubmitAppeal => '提交申诉';

  @override
  String get accountStatementsAppealHint => '请说明你的申诉理由...';

  @override
  String get accountStatementsAppealSubmitted => '申诉已提交';

  @override
  String get accountStatementsAppeal => '申诉';

  @override
  String get termsTitle => '服务条款';

  @override
  String get termsHeading => 'NekoTribe 服务条款';

  @override
  String get termsUpdated => '最后更新：2025-07-16';

  @override
  String get termsAcceptanceTitle => '1. 接受条款';

  @override
  String get termsAcceptanceBody => '使用 NekoTribe 即表示你同意遵守这些条款以及维护社区安全的规则。';

  @override
  String get termsAccountsTitle => '2. 账户';

  @override
  String get termsAccountsBody => '你需要对自己的账户活动、凭据以及选择发布的信息负责。';

  @override
  String get termsConductTitle => '3. 行为规范';

  @override
  String get termsConductBody => '请勿骚扰他人、发布违法内容、滥用平台功能或规避审核措施。';

  @override
  String get termsTerminationTitle => '4. 限制与终止';

  @override
  String get termsTerminationBody => '违反安全、法律或平台完整性要求时，账户或内容可能被限制。';

  @override
  String get termsQuestionsTitle => '5. 问题反馈';

  @override
  String get termsQuestionsBody => '如需复核或支持，请使用关于页面或账户状态流程中的反馈入口。';

  @override
  String get aboutTitle => '关于 NekoTribe';

  @override
  String get aboutDescription =>
      '支持发帖、社群、实时聊天、通知和审核。登录后可用 AI 问答和写作，群管理员可生成运营草稿，审核人员可查看审核建议。';

  @override
  String get aboutAi => 'AI 助手';

  @override
  String get aboutAiKnowledge => '知识问答';

  @override
  String get aboutAiKnowledgeSubtitle => '就公开帖子、评论和平台规则提问。';

  @override
  String get aboutAiWriting => 'AI 写作';

  @override
  String get aboutAiWritingSubtitle => '生成、润色或总结内容草稿。';

  @override
  String get aboutSocialFeed => '社交动态';

  @override
  String get aboutGroups => '群组';

  @override
  String get aboutChat => '实时聊天';

  @override
  String get aboutSafety => '安全';

  @override
  String get aboutExplorePosts => '浏览推文';

  @override
  String get aboutExplorePostsSubtitle => '查看公开时间线和热门内容。';

  @override
  String get aboutGroupsSubtitle => '登录后打开群组发现。';

  @override
  String get aboutTerms => '条款';

  @override
  String get aboutTermsSubtitle => '阅读 NekoTribe 服务条款。';

  @override
  String get aboutFeedback => '站内反馈';

  @override
  String get aboutFeedbackSubtitle => '直接向服务端提交缺陷、建议或交互体验问题，并查看处理进度。';

  @override
  String get aboutFeedbackCategory => '反馈类别';

  @override
  String get aboutFeedbackCatBug => '问题缺陷';

  @override
  String get aboutFeedbackCatFeature => '功能建议';

  @override
  String get aboutFeedbackCatUx => '交互体验';

  @override
  String get aboutFeedbackCatOther => '其他';

  @override
  String get aboutFeedbackSubject => '主题';

  @override
  String get aboutFeedbackSubjectHint => '用一句话概括你遇到的问题或想法';

  @override
  String get aboutFeedbackMessage => '详细说明';

  @override
  String get aboutFeedbackMessageHint => '描述复现步骤、所在页面或期望行为（至少 5 个字符）';

  @override
  String get aboutFeedbackSubmit => '提交反馈';

  @override
  String get aboutFeedbackSubmitted => '反馈已保存至服务端';

  @override
  String get aboutFeedbackFailed => '反馈提交失败，请稍后重试';

  @override
  String get aboutFeedbackSignIn => '登录后可直接提交站内反馈并查看历史记录。';

  @override
  String get aboutFeedbackHistory => '我的提交记录';

  @override
  String get aboutFeedbackEmpty => '暂无站内反馈记录。';

  @override
  String get aboutFeedbackStatusOpen => '待处理';

  @override
  String get aboutFeedbackStatusAcknowledged => '已确认';

  @override
  String get aboutFeedbackStatusResolved => '已解决';

  @override
  String get billingCurrentPlan => '当前方案';

  @override
  String get billingFree => '免费';

  @override
  String get billingNextDate => '下次账单日期';

  @override
  String get billingStatus => '账单状态';

  @override
  String get billingActive => '正常';

  @override
  String get billingPending => '待处理';

  @override
  String get billingPaid => '已支付';

  @override
  String get billingHistory => '账单历史';

  @override
  String get billingDemoNotice => '演示数据，与网页一致，非真实扣费';

  @override
  String get proWorkspace => '可升级工作台';

  @override
  String get proDescription =>
      '启用账单后，NekoTribe Pro 会提供 AI 辅助、实时协作、高级安全工具和更高操作额度。';

  @override
  String get proAiTitle => 'AI 情感工作流';

  @override
  String get proAiSubtitle => '从账户设置和编辑器流程中调整模型输出。';

  @override
  String get proRealtimeTitle => '实时社区工具';

  @override
  String get proRealtimeSubtitle => '私信和群组频道可在所有平台使用。';

  @override
  String get proSafetyTitle => '安全仪表盘';

  @override
  String get proSafetySubtitle => '审核队列、申诉和举报共用一个移动端友好的界面。';

  @override
  String get proViewBilling => '查看账单';

  @override
  String get proDemoNotice => '功能介绍页，支付尚未开通';

  @override
  String get moderationTitle => '审核中心';

  @override
  String get moderationPending => '待处理';

  @override
  String get moderationApproved => '已通过';

  @override
  String get moderationRejected => '已拒绝';

  @override
  String get moderationTabsOverview => '概览';

  @override
  String get moderationAiOpsTitle => 'AI 运维与评测';

  @override
  String get moderationAiOpsBackend => '后端';

  @override
  String get moderationAiOpsRevision => '修订版本';

  @override
  String get moderationAiOpsQuota => '全局 AI 配额';

  @override
  String get moderationAiOpsIndex => '知识索引';

  @override
  String get moderationAiOpsPoints => '向量点数';

  @override
  String get moderationAiOpsFeedback => '按模型版本统计的审核反馈';

  @override
  String get moderationAiOpsUnavailable => '暂不可用';

  @override
  String get moderationAiOpsKnowledge => '知识问答';

  @override
  String get moderationAiOpsWriting => '写作';

  @override
  String get moderationAiOpsGroup => '群运营';

  @override
  String get moderationAiOpsModeration => '审核建议';

  @override
  String get moderationAiOpsUnconfigured => '未配置';

  @override
  String get moderationAiOpsMissingCredential => '凭据不可用';

  @override
  String get moderationAiOpsUnreachable => '提供方不可达';

  @override
  String get moderationAiOpsModelUnavailable => '模型不可用';

  @override
  String get moderationAiOpsReady => '可用';

  @override
  String get moderationAiOpsSyncing => '同步中';

  @override
  String get moderationAiOpsPruning => '清理中';

  @override
  String get moderationAiOpsWaiting => '等待中';

  @override
  String get moderationAiOpsStopped => '已停止';

  @override
  String get moderationAiOpsHelpful => '有帮助';

  @override
  String get moderationAiOpsIncorrect => '不准确';

  @override
  String get moderationAiOpsInsufficient => '信息不足';

  @override
  String get moderationTabsContent => '内容';

  @override
  String get moderationTabsReports => '举报';

  @override
  String get moderationTabsUsers => '用户';

  @override
  String get moderationTabsAppeals => '申诉';

  @override
  String get moderationTabsSettings => '设置';

  @override
  String get moderationStatsEmpty => '暂无审核统计';

  @override
  String get moderationStatsPending => '待处理';

  @override
  String get moderationStatsApproved => '已通过';

  @override
  String get moderationStatsRejected => '已拒绝';

  @override
  String get moderationStatsFlagged => '已标记';

  @override
  String get moderationStatsTodayProcessed => '今日处理';

  @override
  String get moderationStatsOpenReports => '未处理举报';

  @override
  String get moderationStatsAvgMinutes => '平均分钟';

  @override
  String get moderationStatsAppealSuccess => '申诉通过率';

  @override
  String get moderationContentEmpty => '暂无内容记录';

  @override
  String get moderationContentFilters => '筛选案件';

  @override
  String get moderationContentSearch => '搜索帖子或作者';

  @override
  String get moderationContentFilterStatus => '案件状态';

  @override
  String get moderationContentFilterPriority => '优先级';

  @override
  String get moderationContentFilterReason => '举报原因';

  @override
  String get moderationContentFilterDate => '举报时间';

  @override
  String get moderationContentFilterSort => '排序';

  @override
  String get moderationContentOptionPending => '待处理';

  @override
  String get moderationContentOptionApproved => '已通过';

  @override
  String get moderationContentOptionRejected => '已拒绝';

  @override
  String get moderationContentOptionFlagged => '已标记';

  @override
  String get moderationContentOptionRemoved => '已移除';

  @override
  String get moderationContentOptionRestored => '已恢复';

  @override
  String get moderationContentOptionLow => '低';

  @override
  String get moderationContentOptionNormal => '普通';

  @override
  String get moderationContentOptionHigh => '高';

  @override
  String get moderationContentOptionUrgent => '紧急';

  @override
  String get moderationContentOptionToday => '今天';

  @override
  String get moderationContentOptionYesterday => '昨天';

  @override
  String get moderationContentOptionWeek => '最近 7 天';

  @override
  String get moderationContentOptionMonth => '最近 30 天';

  @override
  String get moderationContentOptionNewest => '最新举报';

  @override
  String get moderationContentOptionOldest => '最早举报';

  @override
  String get moderationContentOptionMostReports => '举报最多';

  @override
  String get moderationContentOptionMostEngagement => '互动最多';

  @override
  String get moderationContentReports => '举报';

  @override
  String moderationContentSentiment({
    required String confidence,
    required String label,
  }) {
    return '情感倾向：$label · $confidence';
  }

  @override
  String get moderationContentSentimentNegative => '负面';

  @override
  String get moderationContentSentimentNeutral => '中性';

  @override
  String get moderationContentSentimentPositive => '正面';

  @override
  String get moderationReject => '拒绝';

  @override
  String get moderationApprove => '通过';

  @override
  String get moderationBulkTitle => '批量审核';

  @override
  String get moderationAssignmentOwner => '领取人：';

  @override
  String get moderationAssignmentUnassigned => '未领取';

  @override
  String get moderationAssignmentClaim => '领取审核';

  @override
  String get moderationAssignmentRelease => '释放审核';

  @override
  String get moderationAssignmentClaimDone => '已领取审核';

  @override
  String get moderationAssignmentReleaseDone => '已释放审核';

  @override
  String get moderationBulkSelected => '已选帖子';

  @override
  String get moderationBulkSelectPost => '选择帖子';

  @override
  String get moderationBulkAction => '审核动作';

  @override
  String get moderationBulkNote => '备注';

  @override
  String get moderationBulkNoteTooLong => '备注最多 1000 个 UTF-8 字节';

  @override
  String get moderationBulkApprove => '通过举报并下架';

  @override
  String get moderationBulkReject => '驳回举报并恢复展示';

  @override
  String get moderationBulkFlag => '标记待审';

  @override
  String get moderationBulkRemove => '下架帖子';

  @override
  String get moderationBulkRestore => '恢复帖子';

  @override
  String get moderationBulkProcessed => '已处理帖子';

  @override
  String get moderationReportsEmpty => '暂无未处理举报';

  @override
  String get moderationReportsEmptyResolved => '暂无已处理举报';

  @override
  String get moderationReportsFilterOpen => '待处理';

  @override
  String get moderationReportsFilterResolved => '已处理';

  @override
  String get moderationReportsDismiss => '驳回举报';

  @override
  String get moderationReportsResolve => '处理完成';

  @override
  String get moderationReportsReopen => '重新打开';

  @override
  String get moderationUsersSearch => '搜索用户';

  @override
  String get moderationUsersActive => '正常';

  @override
  String get moderationUsersSuspended => '已停用';

  @override
  String get moderationUsersDisabled => '已禁用';

  @override
  String get moderationUsersPending => '待处理';

  @override
  String get moderationUsersSortNewest => '最新加入';

  @override
  String get moderationUsersSortOldest => '最早加入';

  @override
  String get moderationUsersSortReports => '举报最多';

  @override
  String get moderationUsersEmpty => '暂无用户';

  @override
  String get moderationUsersReports => '举报';

  @override
  String get moderationUsersRestriction => '限制';

  @override
  String get moderationUsersReasonNote => '原因 / 备注';

  @override
  String get moderationUsersDurationHours => '持续小时数';

  @override
  String get moderationUsersDurationDefault => '留空使用默认值';

  @override
  String get moderationUsersDurationInvalid => '请输入有效的整数小时数。';

  @override
  String get moderationUsersAddNote => '添加备注';

  @override
  String get moderationUsersBan => '封禁';

  @override
  String get moderationUsersUnban => '解封';

  @override
  String get moderationUsersMute => '禁言';

  @override
  String get moderationUsersUnmute => '解除禁言';

  @override
  String get moderationAppealsEmpty => '暂无申诉记录';

  @override
  String get moderationAppealsApprove => '通过申诉';

  @override
  String get moderationAppealsReject => '驳回申诉';

  @override
  String get moderationAppealsResponseHint => '可选管理员回复';

  @override
  String get moderationSettingsTitle => '审核设置';

  @override
  String get moderationSettingsDescription => '配置自动审核阈值、流程约束和处罚默认值。';

  @override
  String get moderationSettingsEmpty => '暂无审核设置';

  @override
  String get moderationSettingsSaved => '审核设置已保存';

  @override
  String get moderationSettingsDefinitionsAutoHideReportThresholdLabel =>
      '举报提级阈值';

  @override
  String get moderationSettingsDefinitionsAutoHideReportThresholdDescription =>
      '未结案举报达到该人数时，提高内容案件的审核优先级。同一举报人只计一次，设为 0 可关闭。';

  @override
  String get moderationSettingsDefinitionsRequireNoteOnRejectLabel => '拒绝时要求备注';

  @override
  String get moderationSettingsDefinitionsRequireNoteOnRejectDescription =>
      '审核员拒绝或下架内容时应填写处理说明。';

  @override
  String get moderationSettingsDefinitionsAllowModeratorClaimLabel =>
      '允许领取审核任务';

  @override
  String get moderationSettingsDefinitionsAllowModeratorClaimDescription =>
      '审核员可以领取或释放审核队列中的记录。';

  @override
  String get moderationSettingsDefinitionsDefaultMuteHoursLabel => '默认禁言时长';

  @override
  String get moderationSettingsDefinitionsDefaultMuteHoursDescription =>
      '用户禁言操作默认持续的小时数。';

  @override
  String get sentimentTitle => '情感分析';

  @override
  String get sentimentPredict => '分析';

  @override
  String get sentimentActionsPredict => 'AI 情感分析';

  @override
  String get sentimentActionsRetryPredict => '重新分析';

  @override
  String get sentimentIntro => '使用 SentimentFlow 模型分析文本的情感倾向。';

  @override
  String get sentimentDisabled => '此服务器未启用 SentimentFlow。';

  @override
  String get sentimentPredictionTitle => 'AI 情感分析';

  @override
  String get sentimentPredictionLoading => '正在分析文本...';

  @override
  String get sentimentPredictionIntegrationDisabled =>
      'SentimentFlow 服务未启用或未配置。';

  @override
  String get sentimentPredictionEmptyText => '请输入需要分析的内容。';

  @override
  String get sentimentPredictionFailed => '情感分析失败';

  @override
  String get sentimentPredictionDisabledTitle => '账户未启用 AI 情感分析';

  @override
  String get sentimentPredictionDisabledDescription =>
      '请先在账户设置中开启 SentimentFlow 偏好。';

  @override
  String get sentimentPredictionPrimaryLabel => '主要情绪';

  @override
  String get sentimentPredictionConfidence => '置信度';

  @override
  String get sentimentPredictionModel => '模型';

  @override
  String get sentimentPredictionTiming => '耗时';

  @override
  String get sentimentModel => '模型';

  @override
  String get sentimentTextToAnalyze => '待分析文本';

  @override
  String get sentimentTextHint => '输入你想要分析的内容…';

  @override
  String get sentimentReturnProbs => '返回概率';

  @override
  String get sentimentReturnProbsHint => '展示每个类别的概率分布。';

  @override
  String get sentimentIncludeMetadata => '包含元数据';

  @override
  String get sentimentIncludeMetadataHint => '附加模型推理细节。';

  @override
  String get sentimentResult => '分析结果';

  @override
  String get sentimentConfidence => '置信度';

  @override
  String get sentimentProbabilities => '概率分布';

  @override
  String get sentimentMetadata => '元数据';

  @override
  String get endpointTitle => '服务器端点';

  @override
  String get endpointCurrent => '当前端点';

  @override
  String get endpointPresets => '预设端点';

  @override
  String get endpointCustomSection => '自定义端点';

  @override
  String get endpointCustom => '自定义';

  @override
  String get endpointApplyCustom => '保存自定义';

  @override
  String get endpointUseSameOrigin => '实时连接和文件使用同一地址';

  @override
  String get endpointFollowsApi => '跟随 API 地址';

  @override
  String get endpointMixedTransport =>
      '当前页面使用 HTTPS。请为远端 API 和媒体使用 HTTPS，并为实时服务使用 WSS。';

  @override
  String get endpointInvalidAddresses =>
      'API 和媒体需使用 HTTP 或 HTTPS，实时连接需使用 WS 或 WSS。地址不得包含凭据、查询参数或片段。';

  @override
  String get endpointSaveFailed => '无法保存端点，请重试。';

  @override
  String get endpointCheckReadiness => '检查 API 和媒体';

  @override
  String get endpointReadinessChecking => '正在检查 API 和媒体…';

  @override
  String get endpointReadinessReady => 'API 已就绪。';

  @override
  String get endpointReadinessUnavailable => '服务有响应，后端尚未就绪。';

  @override
  String get endpointReadinessUnsupported => '此地址未返回兼容的就绪结果，请检查 API 基址和代理前缀。';

  @override
  String get endpointReadinessUnreachable => '无法读取后端就绪状态，请检查地址和网络。';

  @override
  String get endpointMediaReadinessReady => '公开媒体可访问。';

  @override
  String get endpointMediaReadinessUnavailable => '媒体服务暂不可用。';

  @override
  String get endpointMediaReadinessUnsupported => '此媒体地址未返回兼容的默认头像。';

  @override
  String get endpointMediaReadinessUnreachable => '无法读取公开媒体，请检查地址、网络或跨域设置。';

  @override
  String get endpointReset => '恢复默认';

  @override
  String get endpointHint =>
      '切换端点会立即重建网络层；如果切换前后属于不同后端环境，可能需要重新登录。所有 URL 均由 assets/config/app_config.json 与 SharedPreferences 共同管理，源码中不含任何硬编码。';

  @override
  String get b13MediaModeS3 => 'S3 直传';

  @override
  String get b13MediaModeLocal => '本地上传';

  @override
  String get b13MediaStageHashing => '正在计算 SHA-256…';

  @override
  String get b13MediaStageInitializing => '正在申请分片计划…';

  @override
  String get b13MediaStageUploadingLocal => '正在本地直传媒体…';

  @override
  String b13MediaStageUploadingParts({
    required String current,
    required String total,
  }) {
    return '正在上传分片 $current / $total…';
  }

  @override
  String get b13MediaStageCompleting => '正在校验并生成预览…';

  @override
  String get b13MediaStageCompleted => '上传已完成';

  @override
  String get b13MediaStageFailed => '上传中断';

  @override
  String get b13MediaStageCancelled => '已取消上传';

  @override
  String get b13MediaCancelUpload => '取消上传';

  @override
  String get b13MediaRetryUpload => '重试上传';

  @override
  String get b13MediaSheetTitle => '媒体分片上传进度';

  @override
  String get b31CommonUnavailable => '当前环境暂未启用此 B3.1 功能。';

  @override
  String get b31SectionTitle => 'B3.1 推送、列表与导出';

  @override
  String get b31PushTitle => '推送订阅与通知偏好';

  @override
  String get b31PushChannelPush => '社区实时提醒';

  @override
  String get b31PushCategories => '分类提醒';

  @override
  String get b31PushScope => '关闭提醒仍保留站内通知和私信。登录提醒由安全设置控制。起止时间相同表示全天免打扰。';

  @override
  String get b31PushMentions => '提及我的';

  @override
  String get b31PushReplies => '评论与回复';

  @override
  String get b31PushLikes => '点赞';

  @override
  String get b31PushFollows => '新关注';

  @override
  String get b31PushDirectMessages => '私信';

  @override
  String get b31PushGroupEvents => '群组动态';

  @override
  String get b31PushQuietHours => '免打扰时段';

  @override
  String get b31PushQuietStart => '开始 (HH:MM)';

  @override
  String get b31PushQuietEnd => '结束 (HH:MM)';

  @override
  String get b31PushTimezone => 'IANA 时区';

  @override
  String get b31PushSubscriptions => '已登记的设备和浏览器';

  @override
  String get b31PushBrowserHint => '请在网页版添加浏览器。移除登记不会关闭系统或浏览器的通知权限。';

  @override
  String get b31PushNativeRegistering => '正在为此设备开启推送…';

  @override
  String get b31PushNativeRegistered => '此设备已开启推送。';

  @override
  String get b31PushNativeDenied => '未授予通知权限。请在系统设置中允许通知，再重新开启提醒。';

  @override
  String get b31PushNativeUnsupported => '此设备暂不支持原生推送，仍可查看站内通知。';

  @override
  String get b31PushNativeFailed => '此设备的推送登记失败，请稍后重试。';

  @override
  String get b31PushNativeFcm => 'Android 设备';

  @override
  String get b31PushNativeApns => 'Apple 设备';

  @override
  String get b31PushRemove => '移除此账号的登记';

  @override
  String get b31PushUnknownProvider => '未知推送服务';

  @override
  String get b31PushSessionChanged => '账号已切换，请重新打开设置。';

  @override
  String get b31PushLoadFailed => '加载推送配置失败。';

  @override
  String get b31PushSaveFailed => '保存推送设置失败。';

  @override
  String get b31PushDeleteFailed => '删除订阅失败。';

  @override
  String get b31ListsTitle => '自定义用户列表';

  @override
  String get b31ListsNameLabel => '列表名称';

  @override
  String get b31ListsPrivate => '私密';

  @override
  String get b31ListsPublic => '公开';

  @override
  String get b31ListsCreate => '创建列表';

  @override
  String get b31ListsSearchHint => '搜索昵称或用户名';

  @override
  String get b31ListsNoResults => '没有找到匹配的用户。';

  @override
  String get b31ListsSearchFailed => '搜索用户失败，请重试。';

  @override
  String get b31ListsRemoveMember => '移除成员';

  @override
  String get b31ListsEmptyTimeline => '该列表暂无可见动态。';

  @override
  String get b31ListsOpenPost => '查看帖子';

  @override
  String get b31ListsAddMember => '添加成员';

  @override
  String get b31ListsLoadFailed => '加载列表失败。';

  @override
  String get b31ListsSaveFailed => '更新列表失败。';

  @override
  String get b31ThreadComposeAction => '发布帖子串联';

  @override
  String get b31ThreadComposeTitle => '创建帖子串联';

  @override
  String get b31ThreadViewAction => '查看完整串联';

  @override
  String get b31ThreadViewTitle => '帖子串联';

  @override
  String get b31ThreadFollowers => '关注者';

  @override
  String get b31ThreadPublish => '发布串联';

  @override
  String get b31ThreadCreated => '帖子串联已发布';

  @override
  String get b31ThreadCreateFailed => '发布串联失败。';

  @override
  String get b31ThreadLoadFailed => '加载帖子串联失败。';

  @override
  String get b31ExportsTitle => '异步数据导出';

  @override
  String get b31ExportsStart => '发起导出';

  @override
  String get b31ExportsRecover => '找回最近导出';

  @override
  String get b31ExportsNone => '没有可找回的导出任务。';

  @override
  String get b31ExportsStatusPending => '排队中';

  @override
  String get b31ExportsStatusRunning => '生成中';

  @override
  String get b31ExportsStatusReady => '已就绪';

  @override
  String get b31ExportsStatusExpired => '已过期';

  @override
  String get b31ExportsStatusFailed => '导出失败';

  @override
  String get b31ExportsAgain => '重新导出';

  @override
  String get b31ExportsFailedAt => '失败时间';

  @override
  String get b31ExportsFailure => '导出文件生成失败，可立即重新导出。';

  @override
  String get b31ExportsDownload => '下载归档';

  @override
  String get b31ExportsConflict => '已有活跃导出任务（409）。';

  @override
  String get b31ExportsNotReady => '导出档案尚未就绪。';

  @override
  String get b31ExportsExpired => '导出链接已过期并清理（410）。';

  @override
  String get b31ExportsCreateFailed => '发起导出失败。';

  @override
  String get b31ExportsDownloadFailed => '下载导出失败。';

  @override
  String get b31ExportsRefreshFailed => '刷新导出状态失败，请重试。';

  @override
  String get b31ExportsSaveFailed => '文件保存失败，请检查保存位置和可用空间。';

  @override
  String get b31ExportsSaved => '导出文件已保存。';

  @override
  String get b31ExportsRequested => '已发起下载，请在浏览器中查看进度。';

  @override
  String get b31ExportsCancelled => '已取消保存。';

  @override
  String get b21CollectionsTitle => '书签收藏夹';

  @override
  String get b21CollectionsAll => '全部收藏';

  @override
  String get b21CollectionsUnassigned => '未分类';

  @override
  String get b21CollectionsCreate => '新建收藏夹';

  @override
  String get b21CollectionsRefresh => '刷新收藏夹';

  @override
  String get b21CollectionsCreateTitle => '创建书签收藏夹';

  @override
  String get b21CollectionsEditTitle => '编辑书签收藏夹';

  @override
  String get b21CollectionsNameLabel => '名称';

  @override
  String get b21CollectionsDescriptionLabel => '简介（可选）';

  @override
  String get b21CollectionsDeleteTitle => '删除收藏夹？';

  @override
  String get b21CollectionsDeleteDescription => '仅删除收藏夹分组，不会取消帖子本身的收藏。';

  @override
  String get b21CollectionsDeleted => '收藏夹已删除';

  @override
  String get b21CollectionsConflict => '已存在同名收藏夹或已达 50 个上限。';

  @override
  String get b21CollectionsUnavailable => '书签收藏夹服务暂未就绪。';

  @override
  String get b21CollectionsPickerButton => '收藏夹';

  @override
  String get b21CollectionsPickerTitle => '管理所属收藏夹';

  @override
  String get b21CollectionsEmpty => '暂无收藏夹，点击新建即可创建。';

  @override
  String get b21CollectionsValidationNameRequired => '请输入收藏夹名称。';

  @override
  String get b21CollectionsValidationNameTooLong => '收藏夹名称最多 40 个字符。';

  @override
  String get b21CollectionsValidationDescriptionTooLong => '简介最多 160 个字符。';

  @override
  String get b21CollectionsValidationControlChars => '不能包含控制字符。';

  @override
  String get b21CollectionsValidationInvalid => '请检查收藏夹输入格式。';

  @override
  String get b21RevisionsButton => '编辑历史';

  @override
  String get b21RevisionsTitle => '帖子编辑历史';

  @override
  String get b21RevisionsDescription => '查看近 90 天内归档的历史正文版本。';

  @override
  String get b21RevisionsEmpty => '该帖子暂无归档历史版本。';

  @override
  String get b21RevisionsNotFound => '该帖子不存在或当前不可查看。';

  @override
  String get b21RevisionsUnavailable => '编辑历史服务暂未就绪。';

  @override
  String get b21RevisionsLoadOlder => '加载更早版本';

  @override
  String get b21RevisionsNoText => '（该版本无纯文本内容）';

  @override
  String get b22CommonUnavailable => '当前环境暂未启用此聊天发现能力。';

  @override
  String get b22CommonLoadMore => '加载更多';

  @override
  String get b22SearchOpenAction => '全局消息搜索';

  @override
  String get b22SearchTitle => '全局消息搜索';

  @override
  String get b22SearchPlaceholder => '输入消息关键词...';

  @override
  String get b22SearchSubmit => '搜索';

  @override
  String get b22SearchInitialHint => '输入关键词开始检索频道与私聊消息。';

  @override
  String get b22SearchEmpty => '未找到匹配的聊天消息。';

  @override
  String get b22SearchNonTextHit => '[非文本消息]';

  @override
  String get b22SearchValidationEmpty => '请输入搜索关键词。';

  @override
  String get b22SearchValidationTooLong => '搜索关键词长度不能超过 400 字节。';

  @override
  String get b22SearchLoadFailed => '搜索失败，请稍后重试。';

  @override
  String get b22SearchJumpNotice => '请先在列表加载对应频道或私聊。';

  @override
  String get b22SearchScopeAll => '全部';

  @override
  String get b22SearchScopeChannel => '频道';

  @override
  String get b22SearchScopeDirect => '私聊';

  @override
  String get b22ThreadOpenAction => '查看讨论串';

  @override
  String get b22ThreadTitle => '消息讨论串';

  @override
  String get b22ThreadEmptyReplies => '暂无线程回复。';

  @override
  String get b22ThreadReplyPlaceholder => '输入讨论串回复...';

  @override
  String get b22ThreadSendReply => '发送回复';

  @override
  String get b22ThreadLoadFailed => '加载讨论串失败。';

  @override
  String get b22ThreadReplyFailed => '发送讨论串回复失败。';

  @override
  String get b22CallHistoryOpenAction => '通话记录';

  @override
  String get b22CallHistoryTitle => '我的通话记录';

  @override
  String get b22CallHistoryEmpty => '暂无通话记录。';

  @override
  String get b22CallHistoryLoadFailed => '加载通话记录失败。';

  @override
  String get b22CallHistoryDirectionIncoming => '呼入';

  @override
  String get b22CallHistoryDirectionOutgoing => '呼出';

  @override
  String get b22CallHistoryModeVoice => '语音';

  @override
  String get b22CallHistoryModeVideo => '视频';

  @override
  String get b22CallHistoryOutcomeCompleted => '已完成';

  @override
  String get b22CallHistoryOutcomeDeclined => '已拒接';

  @override
  String get b22CallHistoryOutcomeCanceled => '已取消';

  @override
  String get b22CallHistoryOutcomeMissed => '未接听';

  @override
  String get b22CallHistoryOutcomeDisconnected => '已断开';

  @override
  String get b23CommonUnavailable => '当前环境暂未启用此 AI 阅读能力。';

  @override
  String get b23TranslateButton => 'AI 翻译';

  @override
  String get b23TranslateTitle => '内容翻译';

  @override
  String get b23TranslateTargetLabel => '目标语言';

  @override
  String get b23TranslateRun => '翻译';

  @override
  String get b23TranslateFailed => '翻译失败，请稍后重试。';

  @override
  String get b23PostSummaryButton => '结构化摘要';

  @override
  String get b23PostSummaryTitle => 'AI 内容摘要';

  @override
  String get b23PostSummaryIncludeComments => '同时汇总评论讨论';

  @override
  String get b23PostSummaryEmpty => '暂无可用于生成摘要的内容。';

  @override
  String get b23PostSummaryFailed => '生成摘要失败，请稍后重试。';

  @override
  String get b23ChannelDigestButton => '频道摘要';

  @override
  String get b23ChannelDigestTitle => '频道消息摘要';

  @override
  String get b23ChannelDigestEmpty => '该窗口内暂无可摘要的消息。';

  @override
  String get b23ChannelDigestFailed => '生成频道摘要失败。';

  @override
  String get b23KnowledgeOpenAction => '知识库文档';

  @override
  String get b23KnowledgeTitle => '群组知识文档';

  @override
  String get b23KnowledgeNewDoc => '新建';

  @override
  String get b23KnowledgeEmpty => '暂无群组知识文档。';

  @override
  String get b23KnowledgeLoadMore => '加载更多';

  @override
  String get b23KnowledgeLoadFailed => '加载知识文档失败。';

  @override
  String get b23KnowledgeSaveFailed => '保存知识文档失败。';

  @override
  String get b23KnowledgeDeleteFailed => '删除知识文档失败。';

  @override
  String get b23KnowledgeConflict => '文档版本冲突（409），请重新加载最新版。';

  @override
  String get b23KnowledgeReload => '重新加载';

  @override
  String get b23KnowledgeTitleLabel => '文档标题';

  @override
  String get b23KnowledgeContentLabel => '文档正文';

  @override
  String get discoverRecommendedGroups => '推荐群组';

  @override
  String get commandPaletteHint => '搜索或跳转到页面';

  @override
  String get billingSandboxTitle => '订阅沙箱';

  @override
  String get billingSandboxNotice => '仅用于模拟，不会扣款，也不会改变实际用量。';

  @override
  String billingSandboxComparison({required String seconds}) {
    return '每 $seconds 秒的请求上限';
  }

  @override
  String billingSandboxCycle({required String days}) {
    return '周期为 $days 天';
  }

  @override
  String get billingSandboxInvoices => '模拟发票';

  @override
  String get billingSandboxEmpty => '暂无发票';

  @override
  String get billingSandboxCancel => '取消自动续费';

  @override
  String get billingSandboxRefresh => '刷新订阅状态';

  @override
  String get billingSandboxNone => '未订阅';

  @override
  String get billingSandboxActive => '生效中';

  @override
  String get billingSandboxPendingPayment => '等待模拟支付';

  @override
  String get billingSandboxPastDue => '已逾期';

  @override
  String get billingSandboxCancelAtPeriodEnd => '已关闭续费，到期结束';

  @override
  String get billingSandboxCanceled => '已取消';

  @override
  String get billingSandboxExpired => '已到期';

  @override
  String get socialVnext2ProfileCover => '个人封面';

  @override
  String get socialVnext2Status => '用户状态';

  @override
  String get socialVnext2AddReaction => '添加回应';

  @override
  String get socialVnext2UndoReaction => '撤销回应';
}
