import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/utils/json_utils.dart';

class V2UiPreferences {
  const V2UiPreferences({
    required this.userId,
    required this.themeMode,
    required this.fontSize,
    required this.compactMode,
    required this.motionFeel,
    required this.glassIntensity,
    required this.updatedAt,
  });

  final int userId;
  final String themeMode;
  final String fontSize;
  final bool compactMode;
  final String motionFeel;
  final String glassIntensity;
  final String updatedAt;

  factory V2UiPreferences.fromJson(Map<String, dynamic> json) {
    return V2UiPreferences(
      userId: toInt(json['user_id']) ?? 0,
      themeMode: toStr(json['theme_mode'], defaultValue: 'system'),
      fontSize: toStr(json['font_size'], defaultValue: 'normal'),
      compactMode: toBool(json['compact_mode']),
      motionFeel: toStr(json['motion_feel'], defaultValue: 'silky'),
      glassIntensity: toStr(json['glass_intensity'], defaultValue: 'standard'),
      updatedAt: toStr(json['updated_at']),
    );
  }
}

class UiPreferencesApi {
  UiPreferencesApi(this._client);

  final ApiClient _client;

  Future<V2UiPreferences> getPreferences() {
    return _client.requestData<V2UiPreferences>(
      ApiPaths.usersMeUiPreferences,
      method: 'GET',
      decode: (data) => V2UiPreferences.fromJson(toMap(data)),
    );
  }

  Future<V2UiPreferences> patchPreferences(Map<String, dynamic> payload) {
    return _client.requestData<V2UiPreferences>(
      ApiPaths.usersMeUiPreferences,
      method: 'PATCH',
      data: payload,
      decode: (data) => V2UiPreferences.fromJson(toMap(data)),
    );
  }
}
