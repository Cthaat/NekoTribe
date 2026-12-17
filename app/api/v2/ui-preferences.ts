import { v2RequestData } from '@/api/v2/client';
import type { MotionFeel } from '@/lib/motion/spring';
import type { FontSize, GlassIntensity, ThemeMode } from '@/stores/type';

export interface V2UserUiPreferences {
  user_id: number;
  theme_mode: ThemeMode;
  font_size: FontSize;
  compact_mode: boolean;
  motion_feel: MotionFeel;
  glass_intensity: GlassIntensity;
  updated_at: string;
}

export interface V2PatchUiPreferencesPayload {
  theme_mode?: ThemeMode;
  font_size?: FontSize;
  compact_mode?: boolean;
  motion_feel?: MotionFeel;
  glass_intensity?: GlassIntensity;
}

export async function v2GetUiPreferences(
  signal?: AbortSignal
): Promise<V2UserUiPreferences> {
  return await v2RequestData<V2UserUiPreferences>('/api/v2/users/me/ui-preferences', {
    method: 'GET',
    signal
  });
}

export async function v2PatchUiPreferences(
  payload: V2PatchUiPreferencesPayload,
  signal?: AbortSignal
): Promise<V2UserUiPreferences> {
  return await v2RequestData<V2UserUiPreferences, V2PatchUiPreferencesPayload>(
    '/api/v2/users/me/ui-preferences',
    {
      method: 'PATCH',
      body: payload,
      signal
    }
  );
}
