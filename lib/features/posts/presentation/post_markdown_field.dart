// 帖子 Markdown 编辑辅助控件：提供纯文本/Markdown 模式切换芯片 `PostMarkdownToggle`
// 与带实时 UTF-8 字节计数器及超限校验的多行输入框 `PostMarkdownField`，供发帖页与编辑页复用。

import 'dart:convert';

import 'package:flutter/material.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/theme/tokens.dart';
import '../domain/post_markdown.dart';

/// 切换帖子是否启用 Markdown 长文模式的胶囊开关芯片。
class PostMarkdownToggle extends StatelessWidget {
  const PostMarkdownToggle({
    super.key,
    required this.selected,
    required this.onChanged,
  });

  final bool selected;
  /// 为 `null` 时芯片处于禁用态（例如正在提交请求期间）。
  final ValueChanged<bool>? onChanged;

  @override
  Widget build(BuildContext context) {
    final social = SocialColors.of(context);
    return Align(
      alignment: AlignmentDirectional.centerStart,
      child: FilterChip(
        key: const Key('post-markdown-toggle'),
        shape: const StadiumBorder(),
        side: BorderSide.none,
        backgroundColor: social.surfaceSubtle,
        selectedColor: social.primarySoft,
        selected: selected,
        onSelected: onChanged,
        label: Text(AppLocalizations.of(context).t('post.markdown.option')),
      ),
    );
  }
}

/// 帖子 Markdown 正文多行输入框：按 UTF-8 字节数（而非字符数）对照 `postMarkdownMaxBytes`
/// 实时展示已用字节与超限错误，并关闭自动纠错和联想以防篡改代码/Markdown 语法符号。
class PostMarkdownField extends StatelessWidget {
  const PostMarkdownField({
    super.key,
    required this.value,
    required this.onChanged,
  });

  final String value;
  /// 为 `null` 时进入只读模式（配合提交中锁定表单）。
  final ValueChanged<String>? onChanged;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    // 服务端按 UTF-8 字节上限校验，因此实时编码计算字节长度确保多字节字符计数准确。
    final length = utf8.encode(value).length;
    return TextFormField(
      key: const Key('post-markdown-field'),
      initialValue: value,
      onChanged: onChanged,
      readOnly: onChanged == null,
      minLines: 5,
      maxLines: 12,
      autocorrect: false,
      enableSuggestions: false,
      keyboardType: TextInputType.multiline,
      decoration: InputDecoration(
        labelText: l10n.t('post.markdown.body'),
        counterText: l10n
            .t('post.markdown.bytes')
            .replaceFirst('{used}', '$length')
            .replaceFirst('{maximum}', '$postMarkdownMaxBytes'),
        errorText: length > postMarkdownMaxBytes
            ? l10n.t('post.markdown.too_long')
            : null,
      ),
    );
  }
}
