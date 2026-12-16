// 帖子投票领域模型：定义创建投票请求载荷 `V2CreatePostPoll`、服务端投票聚合实体
// `V2PostPoll` 及选项统计项 `V2PostPollOption`，并在本地校验与反序列化阶段强制执行
// 选项数量（2–6）、去重、字节上限、截止时间与选项编号连续性（1..N）不变量。

import 'dart:convert';

import '../../../core/utils/json_utils.dart';

/// 发帖或保存草稿时附带的投票创建载荷。
class V2CreatePostPoll {
  const V2CreatePostPoll({
    required this.options,
    required this.multiple,
    required this.closesAt,
  });

  /// 投票允许的最少选项数。
  static const minOptions = 2;
  /// 投票允许的最多选项数。
  static const maxOptions = 6;
  /// 单个选项去空白后的最大 UTF-8 字节数。
  static const maxOptionBytes = 240;

  final List<String> options;
  /// 是否允许多选。
  final bool multiple;
  /// 投票截止时间（序列化时转为 UTC ISO-8601）。
  final DateTime closesAt;

  /// 校验选项本身合法性（用于保存草稿）：数量在 `[2, 6]`、去首尾空白后互不重复、非空且不超字节上限。
  bool get hasValidOptions {
    final texts = options.map((option) => option.trim()).toList();
    return texts.length >= minOptions &&
        texts.length <= maxOptions &&
        texts.toSet().length == texts.length &&
        texts.every(
          (text) =>
              text.isNotEmpty && utf8.encode(text).length <= maxOptionBytes,
        );
  }

  /// 校验发布合法性：除选项合法外，截止时间必须严格晚于当前时刻。
  bool get isValid => hasValidOptions && closesAt.isAfter(DateTime.now());

  /// 序列化为发帖/草稿接口格式：自动裁剪选项首尾空白并将截止时间归一化为 UTC。
  Map<String, Object> toJson() => {
    'options': options.map((option) => option.trim()).toList(),
    'multiple': multiple,
    'closes_at': closesAt.toUtc().toIso8601String(),
  };
}

/// 服务端返回的帖子投票状态与统计快照。
class V2PostPoll {
  const V2PostPoll({
    required this.pollId,
    required this.multiple,
    required this.closesAt,
    required this.closed,
    required this.totalBallots,
    required this.myOptionIds,
    required this.options,
  });

  final int pollId;
  final bool multiple;
  final DateTime closesAt;
  final bool closed;
  /// 已提交的总选票人次（多选投票中单人一次投票计 1 票）。
  final int totalBallots;
  /// 当前登录用户已投的选项编号列表（1-based，不可变）。
  final List<int> myOptionIds;
  /// 按 `option_id` 从 1 递增排列的不可变选项统计列表。
  final List<V2PostPollOption> options;

  /// 解析可空投票字段（帖子未附带投票时返回 `null`）。
  static V2PostPoll? optional(Object? value) =>
      value == null ? null : V2PostPoll.fromJson(toMap(value));

  /// 严格反序列化投票响应，校验 ID 安全范围、选项数量边界、单选约束及已选 ID 不越界/无重复。
  factory V2PostPoll.fromJson(Map<String, dynamic> json) {
    final id = json['poll_id'];
    final multiple = json['multiple'];
    final closesAt = toDateTime(json['closes_at']);
    final closed = json['closed'];
    final total = json['total_ballots'];
    final options = json['options'];
    final choices = json['my_option_ids'];
    // 交叉验证单/多选规则与当前用户已选项索引边界，防止脏数据引发 UI 渲染越界。
    if (id is! int ||
        id < 1 ||
        id > 9007199254740991 ||
        multiple is! bool ||
        closesAt == null ||
        closed is! bool ||
        total is! int ||
        total < 0 ||
        options is! List ||
        options.length < V2CreatePostPoll.minOptions ||
        options.length > V2CreatePostPoll.maxOptions ||
        choices is! List ||
        (!multiple && choices.length > 1) ||
        choices.toSet().length != choices.length ||
        choices.any((id) => id is! int || id < 1 || id > options.length)) {
      throw const FormatException('Invalid post poll response');
    }
    return V2PostPoll(
      pollId: id,
      multiple: multiple,
      closesAt: closesAt,
      closed: closed,
      totalBallots: total,
      myOptionIds: List<int>.unmodifiable(choices.cast<int>()),
      options: List<V2PostPollOption>.unmodifiable(
        List.generate(
          options.length,
          // 强制选项 `option_id` 与 1-based 顺序位置逐一对应。
          (index) =>
              V2PostPollOption.fromJson(toMap(options[index]), index + 1),
        ),
      ),
    );
  }
}

/// 投票中的单个选项及其得票统计。
class V2PostPollOption {
  const V2PostPollOption({
    required this.optionId,
    required this.text,
    required this.votesCount,
    required this.percent,
  });

  final int optionId;
  final String text;
  final int votesCount;
  /// 该选项得票百分比（有效区间 `[0, 100]`）。
  final double percent;

  /// 解析单个选项并校验其 `option_id` 精确等于期望序数 `expectedId`、票数非负且百分比有限在 `[0, 100]`。
  factory V2PostPollOption.fromJson(Map<String, dynamic> json, int expectedId) {
    final id = json['option_id'];
    final text = json['text'];
    final votes = json['votes_count'];
    final percent = json['percent'];
    if (id is! int ||
        id != expectedId ||
        text is! String ||
        text.isEmpty ||
        votes is! int ||
        votes < 0 ||
        percent is! num ||
        !percent.isFinite ||
        percent < 0 ||
        percent > 100) {
      throw const FormatException('Invalid post poll option');
    }
    return V2PostPollOption(
      optionId: id,
      text: text,
      votesCount: votes,
      percent: percent.toDouble(),
    );
  }
}
