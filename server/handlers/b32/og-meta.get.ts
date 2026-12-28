import { defineEventHandler, getQuery, getRequestURL, setResponseHeader, type H3Event } from 'h3';
import {
  b32Enabled,
  B32_PRIVATE_CACHE_CONTROL,
  B32_VARY,
  handleOgMetaEvent,
  parseOgQuery,
  type OgMetaPayload
} from '../../services/b32/og-etag';
import { v2Ok, v2One, v2WithConnection } from '../../utils/v2';

const publicAccount = `u.is_active = 1 AND u.status = 'active'
  AND NOT EXISTS (SELECT 1 FROM n_user_settings s WHERE s.user_id = u.user_id
                  AND (s.profile_visibility IS NULL OR s.profile_visibility <> 'public'))`;
const publicPost = `p.visibility = 'public' AND p.is_deleted = 0 AND ${publicAccount}`;

function toExcerpt(value: unknown, fallback: string): string {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  return clean.length > 160 ? `${clean.slice(0, 159)}…` : clean;
}

async function resolvePublicFromOracle(event: H3Event): Promise<OgMetaPayload | null> {
  const { type, id } = parseOgQuery(getQuery(event) as Record<string, unknown>);
  const origin = getRequestURL(event).origin;
  try {
    const res = await v2WithConnection<OgMetaPayload | null>(event, async connection => {
      if (type === 'post' && /^[1-9]\d*$/.test(id)) {
        const row = await v2One(
          connection,
          `SELECT p.post_id, DBMS_LOB.SUBSTR(p.content, 400, 1) AS content_text,
                  TO_CHAR(p.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_iso,
                  u.display_name, u.username
             FROM n_posts p
             JOIN n_users u ON u.user_id = p.author_id
            WHERE p.post_id = TO_NUMBER(:id) AND ${publicPost}`,
          { id }
        );
        if (!row?.UPDATED_ISO) return v2Ok(null);
        const author = String(row.DISPLAY_NAME || row.USERNAME || 'NekoTribe');
        return v2Ok({
          type: 'post' as const,
          id,
          title: `${author} · NekoTribe`,
          description: toExcerpt(row.CONTENT_TEXT, 'NekoTribe public post'),
          image: null,
          url: `${origin}/tweet/${id}`,
          siteName: 'NekoTribe',
          updatedAt: String(row.UPDATED_ISO)
        });
      }
      if (type === 'user' && /^[1-9]\d*$/.test(id)) {
        const row = await v2One(
          connection,
          `SELECT user_id, username, display_name, bio, avatar_url,
                  TO_CHAR(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_iso
             FROM n_users u
            WHERE u.user_id = TO_NUMBER(:id) AND ${publicAccount}`,
          { id }
        );
        if (!row?.UPDATED_ISO) return v2Ok(null);
        const name = String(row.DISPLAY_NAME || row.USERNAME);
        return v2Ok({
          type: 'user' as const,
          id,
          title: `${name} (@${String(row.USERNAME)}) · NekoTribe`,
          description: toExcerpt(row.BIO, `${name} on NekoTribe`),
          image: row.AVATAR_URL ? String(row.AVATAR_URL) : null,
          url: `${origin}/user/${id}/profile`,
          siteName: 'NekoTribe',
          updatedAt: String(row.UPDATED_ISO)
        });
      }
      if (type === 'group') {
        const isNum = /^[1-9]\d*$/.test(id);
        const row = await v2One(
          connection,
          `SELECT group_id, slug, name, description, avatar_url,
                  TO_CHAR(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_iso
             FROM n_groups
            WHERE ${isNum ? 'group_id = TO_NUMBER(:val)' : 'slug = :val'}
              AND privacy = 'public' AND is_active = 1 AND is_deleted = 0
              AND EXISTS (SELECT 1 FROM n_users u WHERE u.user_id = n_groups.owner_id
                          AND u.is_active = 1 AND u.status = 'active')`,
          { val: id }
        );
        if (!row?.UPDATED_ISO) return v2Ok(null);
        return v2Ok({
          type: 'group' as const,
          id: String(row.SLUG || id),
          title: `${String(row.NAME)} · NekoTribe`,
          description: toExcerpt(row.DESCRIPTION, `NekoTribe group ${String(row.NAME)}`),
          image: row.AVATAR_URL ? String(row.AVATAR_URL) : null,
          url: `${origin}/groups/${encodeURIComponent(String(row.SLUG || id))}`,
          siteName: 'NekoTribe',
          updatedAt: String(row.UPDATED_ISO)
        });
      }
      if (type === 'tag') {
        const row = await v2One(
          connection,
          `SELECT t.name, COUNT(*) AS usage_count,
                  TO_CHAR(MAX(p.updated_at), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_iso
             FROM n_tags t
             JOIN n_post_tags pt ON pt.tag_id = t.tag_id
             JOIN n_posts p ON p.post_id = pt.post_id
             JOIN n_users u ON u.user_id = p.author_id
            WHERE t.name_lower = LOWER(:name) AND ${publicPost}
            GROUP BY t.tag_id, t.name`,
          { name: id }
        );
        if (!row?.UPDATED_ISO) return v2Ok(null);
        const tagName = String(row.NAME);
        return v2Ok({
          type: 'tag' as const,
          id: tagName,
          title: `#${tagName} · NekoTribe`,
          description: `Topic #${tagName} on NekoTribe (${Number(row.USAGE_COUNT ?? 0)} posts).`,
          image: null,
          url: `${origin}/tags/${encodeURIComponent(tagName)}`,
          siteName: 'NekoTribe',
          updatedAt: String(row.UPDATED_ISO)
        });
      }
      return v2Ok(null);
    });
    return res.data;
  } catch {
    return null;
  }
}

export default defineEventHandler(async event => {
  // Validation and visibility failures must never inherit public cache headers.
  setResponseHeader(event, 'Cache-Control', B32_PRIVATE_CACHE_CONTROL);
  setResponseHeader(event, 'Vary', B32_VARY);
  if (!b32Enabled()) return handleOgMetaEvent(event, null);
  const resolved = await resolvePublicFromOracle(event);
  return handleOgMetaEvent(event, resolved);
});
