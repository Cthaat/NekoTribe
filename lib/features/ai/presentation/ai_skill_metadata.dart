// AI 技能元信息展示组件。
// 负责在 AI 审核建议等交互面板中呈现当前技能的名称、版本号、启用状态以及全局模型配置修订号，
// 仅做无状态展示，由调用方传入从 `AiWritingApi` 获取的可用性快照。

import 'package:flutter/material.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../data/ai_writing_api.dart';

/// 展示单个 AI 技能元数据及模型配置修订号的紧凑文本块。
class AiSkillMetadata extends StatelessWidget {
  const AiSkillMetadata({super.key, this.skill, this.modelConfigRevision});

  /// 当前关联技能的可用性元数据；为空时不渲染技能行。
  final AiSkillAvailability? skill;

  /// 后端模型配置的版本修订号；为空时不渲染版本行。
  final int? modelConfigRevision;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final style = Theme.of(context).textTheme.bodySmall;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        // 将技能标识、版本号与启停状态注入本地化模板。
        if (skill case final info?)
          Text(
            l10n
                .t('ai.skill.metadata')
                .replaceAll('{name}', l10n.t('ai.skill.${info.id}'))
                .replaceAll('{version}', info.version.toString())
                .replaceAll(
                  '{status}',
                  l10n.t(
                    info.enabled ? 'ai.skill.enabled' : 'ai.skill.disabled',
                  ),
                ),
            style: style,
          ),
        // 仅在服务端返回有效配置修订号时展示追踪版本。
        if (modelConfigRevision case final revision?)
          Text(
            l10n
                .t('ai.availability.model_config_revision')
                .replaceAll('{revision}', revision.toString()),
            style: style,
          ),
      ],
    );
  }
}
