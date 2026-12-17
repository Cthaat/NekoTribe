import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/utils/json_utils.dart';

class V2UserFeedbackRecord {
  const V2UserFeedbackRecord({
    required this.feedbackId,
    required this.userId,
    required this.category,
    required this.subject,
    required this.message,
    required this.pagePath,
    required this.clientPlatform,
    required this.status,
    required this.createdAt,
  });

  final int feedbackId;
  final int userId;
  final String category;
  final String subject;
  final String message;
  final String? pagePath;
  final String clientPlatform;
  final String status;
  final String createdAt;

  factory V2UserFeedbackRecord.fromJson(Map<String, dynamic> json) {
    final rawPage = json['page_path'];
    final page = rawPage == null ? null : toStr(rawPage).trim();
    return V2UserFeedbackRecord(
      feedbackId: toInt(json['feedback_id']) ?? 0,
      userId: toInt(json['user_id']) ?? 0,
      category: toStr(json['category'], defaultValue: 'other'),
      subject: toStr(json['subject']),
      message: toStr(json['message']),
      pagePath: (page == null || page.isEmpty) ? null : page,
      clientPlatform: toStr(json['client_platform'], defaultValue: 'flutter'),
      status: toStr(json['status'], defaultValue: 'open'),
      createdAt: toStr(json['created_at']),
    );
  }
}

class UserFeedbackApi {
  UserFeedbackApi(this._client);

  final ApiClient _client;

  Future<V2UserFeedbackRecord> createFeedback({
    required String category,
    required String subject,
    required String message,
    String? pagePath,
  }) {
    return _client.requestData<V2UserFeedbackRecord>(
      ApiPaths.feedback,
      method: 'POST',
      data: <String, dynamic>{
        'category': category,
        'subject': subject,
        'message': message,
        if (pagePath != null && pagePath.trim().isNotEmpty)
          'page_path': pagePath.trim(),
        'client_platform': 'flutter',
      },
      decode: (data) => V2UserFeedbackRecord.fromJson(toMap(data)),
    );
  }

  Future<List<V2UserFeedbackRecord>> listMyFeedback({
    int page = 1,
    int pageSize = 20,
  }) {
    return _client.requestData<List<V2UserFeedbackRecord>>(
      ApiPaths.usersMeFeedback,
      method: 'GET',
      query: <String, dynamic>{'page': page, 'page_size': pageSize},
      decode: (data) =>
          toList(data, (item) => V2UserFeedbackRecord.fromJson(toMap(item))),
    );
  }
}
