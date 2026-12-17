import { setResponseHeader, type H3Event } from 'h3';
import type oracledb from 'oracledb';
import { requireFeatureSchema } from '~/server/database/readiness';
import {
  v2Auth,
  v2BadRequest,
  v2Body,
  v2Boolean,
  v2BoolNumber,
  v2DateString,
  v2Execute,
  v2NotFound,
  v2Number,
  v2Ok,
  v2Rows,
  v2ServerError,
  v2String
} from '~/server/utils/v2';

export type UiThemeMode = 'light' | 'dark' | 'system';
export type UiFontSize = 'small' | 'normal' | 'large';
export type UiMotionFeel = 'crisp' | 'silky' | 'springy';
export type UiGlassIntensity = 'standard' | 'subtle';

export interface V2UserUiPreferences {
  user_id: number;
  theme_mode: UiThemeMode;
  font_size: UiFontSize;
  compact_mode: boolean;
  motion_feel: UiMotionFeel;
  glass_intensity: UiGlassIntensity;
  updated_at: string;
}

const VALID_THEME_MODES = new Set<UiThemeMode>(['light', 'dark', 'system']);
const VALID_FONT_SIZES = new Set<UiFontSize>(['small', 'normal', 'large']);
const VALID_MOTION_FEELS = new Set<UiMotionFeel>(['crisp', 'silky', 'springy']);
const VALID_GLASS_INTENSITIES = new Set<UiGlassIntensity>(['standard', 'subtle']);

export interface UiPreferencesPatch {
  clauses: string[];
  binds: Record<string, string | number>;
}

export function parseUiPreferencesPatch(
  body: Record<string, unknown>,
  userId: number
): UiPreferencesPatch {
  const clauses: string[] = [];
  const binds: Record<string, string | number> = { user_id: userId };

  if (Object.hasOwn(body, 'theme_mode')) {
    const mode = v2String(body.theme_mode).trim() as UiThemeMode;
    if (!VALID_THEME_MODES.has(mode)) {
      v2BadRequest('theme_mode 参数错误');
    }
    clauses.push('theme_mode = :theme_mode');
    binds.theme_mode = mode;
  }

  if (Object.hasOwn(body, 'font_size')) {
    const size = v2String(body.font_size).trim() as UiFontSize;
    if (!VALID_FONT_SIZES.has(size)) {
      v2BadRequest('font_size 参数错误');
    }
    clauses.push('font_size = :font_size');
    binds.font_size = size;
  }

  if (Object.hasOwn(body, 'compact_mode')) {
    clauses.push('compact_mode = :compact_mode');
    binds.compact_mode = v2BoolNumber(body.compact_mode);
  }

  if (Object.hasOwn(body, 'motion_feel')) {
    const feel = v2String(body.motion_feel).trim() as UiMotionFeel;
    if (!VALID_MOTION_FEELS.has(feel)) {
      v2BadRequest('motion_feel 参数错误');
    }
    clauses.push('motion_feel = :motion_feel');
    binds.motion_feel = feel;
  }

  if (Object.hasOwn(body, 'glass_intensity')) {
    const intensity = v2String(body.glass_intensity).trim() as UiGlassIntensity;
    if (!VALID_GLASS_INTENSITIES.has(intensity)) {
      v2BadRequest('glass_intensity 参数错误');
    }
    clauses.push('glass_intensity = :glass_intensity');
    binds.glass_intensity = intensity;
  }

  return { clauses, binds };
}

export function mapUiPreferencesRow(row: Record<string, unknown>): V2UserUiPreferences {
  const themeRaw = v2String(row.THEME_MODE) as UiThemeMode;
  const fontRaw = v2String(row.FONT_SIZE) as UiFontSize;
  const motionRaw = v2String(row.MOTION_FEEL) as UiMotionFeel;
  const glassRaw = v2String(row.GLASS_INTENSITY) as UiGlassIntensity;
  return {
    user_id: v2Number(row.USER_ID),
    theme_mode: VALID_THEME_MODES.has(themeRaw) ? themeRaw : 'system',
    font_size: VALID_FONT_SIZES.has(fontRaw) ? fontRaw : 'normal',
    compact_mode: v2Boolean(row.COMPACT_MODE),
    motion_feel: VALID_MOTION_FEELS.has(motionRaw) ? motionRaw : 'silky',
    glass_intensity: VALID_GLASS_INTENSITIES.has(glassRaw) ? glassRaw : 'standard',
    updated_at: v2DateString(row.UPDATED_AT) || ''
  };
}

async function applyUiPreferences(
  connection: oracledb.Connection,
  userId: number,
  patch?: UiPreferencesPatch
): Promise<V2UserUiPreferences> {
  await requireFeatureSchema(connection, 'ui-preferences');
  try {
    const users = await v2Rows(
      connection,
      'SELECT user_id FROM n_users WHERE user_id = :user_id FOR UPDATE',
      { user_id: userId }
    );
    if (users.length === 0) v2NotFound('用户不存在');
    if (users.length !== 1 || v2Number(users[0]?.USER_ID) !== userId) v2ServerError();

    await v2Execute(
      connection,
      `
      MERGE INTO n_user_ui_preferences p
      USING (SELECT :user_id AS user_id FROM dual) src
      ON (p.user_id = src.user_id)
      WHEN NOT MATCHED THEN
        INSERT (user_id) VALUES (src.user_id)
      `,
      { user_id: userId },
      false
    );

    if (patch && patch.clauses.length > 0) {
      await v2Execute(
        connection,
        `
        UPDATE n_user_ui_preferences
        SET ${patch.clauses.join(', ')}, updated_at = CURRENT_TIMESTAMP
        WHERE user_id = :user_id
        `,
        patch.binds,
        false
      );
    }

    const rows = await v2Rows(
      connection,
      `SELECT user_id, theme_mode, font_size, compact_mode, motion_feel, glass_intensity, updated_at
       FROM n_user_ui_preferences WHERE user_id = :user_id`,
      { user_id: userId }
    );
    if (rows.length === 0) v2NotFound('界面偏好不存在');
    const row = rows[0];
    if (rows.length !== 1 || !row || v2Number(row.USER_ID) !== userId) v2ServerError();
    const mapped = mapUiPreferencesRow(row);
    await connection.commit();
    return mapped;
  } catch (error) {
    try { await connection.rollback(); } catch { v2ServerError(); }
    throw error;
  }
}

export async function v2GetUiPreferences(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<V2UserUiPreferences>> {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const auth = v2Auth(event);
  return v2Ok(await applyUiPreferences(connection, auth.userId));
}

export async function v2PatchUiPreferences(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<V2UserUiPreferences>> {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const auth = v2Auth(event);
  const body = await v2Body(event);
  const patch = parseUiPreferencesPatch(body, auth.userId);
  return v2Ok(await applyUiPreferences(connection, auth.userId, patch));
}
