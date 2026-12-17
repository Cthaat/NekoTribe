// 跨后端一致性回放（parity replay）专用的只读 Oracle 状态断言器。
// 通过带硬超时控制的只读查询核验各后端克隆库中的会话、帖子与点赞持久化副作用，
// 并提供发帖网络失败后的按内容反查能力（findPost），以便清理阶段可靠回收测试数据。
import { createHash } from 'node:crypto';

// 公共 WHERE 条件片段：按 user_id + session_id + device_info（唯一会话标记）精确定位本次回放产生的数据库行
const session = 'user_id = :user_id AND session_id = :session_id AND device_info = :device_info';
const active = `${session} AND revoked_at IS NULL
  AND access_token_expires_at > LOCALTIMESTAMP AND refresh_token_expires_at > LOCALTIMESTAMP
  AND access_jti = :access_jti AND refresh_token_hash = :refresh_hash`;
const post = 'post_id = :post_id AND author_id = :user_id AND DBMS_LOB.COMPARE(content, TO_CLOB(:content)) = 0';
const likes = 'SELECT COUNT(*) FROM n_post_likes WHERE post_id = :post_id AND user_id = :user_id';

// 预定义的七类只读状态探针 SQL（除 likeAbsent 期望计数值 0 外，其余探针均期望精确命中 1 行）
const statements = Object.freeze({
  sessionActive: `SELECT COUNT(*) FROM n_auth_sessions WHERE ${active}`,
  sessionRotated: `SELECT COUNT(*) FROM n_auth_sessions WHERE ${active}
    AND refresh_token_hash <> :original_hash AND access_jti <> :original_jti`,
  sessionRevoked: `SELECT COUNT(*) FROM n_auth_sessions WHERE ${session} AND revoked_at IS NOT NULL`,
  postCreated: `SELECT COUNT(*) FROM n_posts WHERE ${post}
    AND is_deleted = 0 AND post_type = 'post' AND visibility = 'public'`,
  postDeleted: `SELECT COUNT(*) FROM n_posts WHERE ${post} AND is_deleted = 1`,
  likePresent: likes,
  likeAbsent: likes,
});
// 仅取最多 2 行用于判重：若命中超过 1 行则视为内容不唯一并拒绝自动清理
const recoverStatement = `SELECT post_id FROM n_posts WHERE author_id = :user_id AND is_deleted = 0
  AND DBMS_LOB.COMPARE(content, TO_CLOB(:content)) = 0 FETCH FIRST 2 ROWS ONLY`;

/** 判断值是否为正安全整数 ID */
export const positiveId = value => Number.isSafeInteger(value) && value > 0;

/**
 * 轻量解析 JWT Payload 声明（仅做结构校验与 Base64URL 解码，不验签）。
 * 限制总长度 ≤ 8192、严格三段 Base64URL 格式，并要求包含合法 jti 字符串用于数据库会话核对。
 */
export function readTokenClaims(token) {
  if (typeof token !== 'string' || token.length > 8192) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/u.test(part))) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (typeof claims.jti !== 'string' || !claims.jti || claims.jti.length > 128) return null;
    return claims;
  } catch {
    return null;
  }
}

/** 计算刷新令牌的 SHA-256 十六进制摘要，与数据库 n_auth_sessions.refresh_token_hash 存储格式对齐 */
function hash(token) {
  return typeof token === 'string' && token.length > 0
    ? createHash('sha256').update(token).digest('hex')
    : null;
}

/**
 * 根据探针名称从回放上下文夹具构造绑定变量对象；缺少必要证明字段时返回 null 以阻止误查。
 * sessionRotated 会同时绑定新旧 access_jti 与 refresh_token_hash 以确认刷新已真正轮转凭据。
 */
function condition(name, fixture) {
  if (!positiveId(fixture.userId) || !Object.hasOwn(statements, name)) return null;
  const binds = { user_id: fixture.userId };
  if (name.startsWith('session')) {
    if (typeof fixture.sessionId !== 'string' || !fixture.sessionId || fixture.sessionId.length > 128 ||
        typeof fixture.sessionMarker !== 'string' || !fixture.sessionMarker) return null;
    binds.session_id = fixture.sessionId;
    binds.device_info = fixture.sessionMarker;
    if (name !== 'sessionRevoked') {
      const claims = readTokenClaims(fixture.accessToken);
      const refreshHash = hash(name === 'sessionActive' ? fixture.refreshToken : fixture.rotatedRefreshToken);
      if (!claims || !refreshHash) return null;
      binds.access_jti = claims.jti;
      binds.refresh_hash = refreshHash;
      if (name === 'sessionRotated') {
        const previous = readTokenClaims(fixture.originalAccessToken);
        const originalHash = hash(fixture.refreshToken);
        if (!previous || !originalHash) return null;
        binds.original_jti = previous.jti;
        binds.original_hash = originalHash;
      }
    }
  } else {
    if (!positiveId(fixture.postId)) return null;
    binds.post_id = fixture.postId;
    if (name.startsWith('post')) {
      if (typeof fixture.postContent !== 'string' || !fixture.postContent) return null;
      binds.content = fixture.postContent;
    }
  }
  return binds;
}

/** 为任意异步数据库操作附加墙钟超时守卫，超时后立即 reject 并清理定时器 */
function bounded(operation, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('oracle-timeout')), timeoutMs);
  });
  return Promise.race([operation, timeout]).finally(() => clearTimeout(timer));
}

/**
 * 打开只读 Oracle 状态断言连接并返回 `{ assert, findPost, close }` 句柄（支持注入测试 driver）。
 * 所有连接、查询与关闭操作均受 timeoutMs 约束，并将原始驱动错误统一折叠为脱敏短错误码。
 */
export async function openOracleState(config, { timeoutMs }, { driver } = {}) {
  if (!config || ![config.user, config.password, config.connectString].every(value => typeof value === 'string' && value)) {
    throw new Error('oracle-configuration-missing');
  }
  let connection;
  try {
    const db = driver ?? (await import('oracledb')).default;
    const opening = Promise.resolve().then(() => db.getConnection({
      user: config.user,
      password: config.password,
      connectString: config.connectString,
      connectTimeout: Math.max(1, Math.ceil(timeoutMs / 1000)),
    }));
    try {
      connection = await bounded(opening, timeoutMs);
    } catch {
      // A connector that completes just after the deadline must release its connection.
      void opening.then(conn => conn.close()).catch(() => {});
      throw new Error('oracle-connect-failed');
    }
    connection.callTimeout = timeoutMs;
    // 统一查询封装：限制最多返回 2 行、使用数组格式并屏蔽原始驱动诊断文本
    const execute = async (sql, binds) => {
      try {
        const result = await bounded(Promise.resolve().then(() =>
          connection.execute(sql, binds, { outFormat: db.OUT_FORMAT_ARRAY, maxRows: 2 })), timeoutMs);
        if (!Array.isArray(result?.rows)) throw new Error('oracle-invalid-rows');
        return result.rows;
      } catch {
        throw new Error('oracle-select-failed');
      }
    };
    return {
      // 执行命名状态探针：likeAbsent 断言计数值为 0，其他探针均断言精确等于 1
      async assert(name, fixture) {
        const binds = condition(name, fixture);
        if (!binds) throw new Error('oracle-bindings-missing');
        const rows = await execute(statements[name], binds);
        return rows.length === 1 && rows[0]?.[0] === (name === 'likeAbsent' ? 0 : 1);
      },
      // 在发帖请求传输超时/中断时通过唯一内容反查是否已落库，仅当精确命中 1 条记录时返回 post_id
      async findPost(fixture) {
        if (!positiveId(fixture.userId) || typeof fixture.postContent !== 'string' || !fixture.postContent) return null;
        const rows = await execute(recoverStatement, { user_id: fixture.userId, content: fixture.postContent });
        if (rows.length === 0) return null;
        if (rows.length !== 1 || !positiveId(rows[0]?.[0])) throw new Error('oracle-post-ambiguous');
        return rows[0][0];
      },
      async close() {
        try {
          await bounded(Promise.resolve().then(() => connection.close()), timeoutMs);
        } catch {
          throw new Error('oracle-close-failed');
        }
      },
    };
  } catch {
    if (connection) void Promise.resolve().then(() => connection.close()).catch(() => {});
    throw new Error('oracle-open-failed');
  }
}
