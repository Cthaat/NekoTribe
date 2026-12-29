# 当前账号的界面偏好

GET 和 PATCH /api/v2/users/me/ui-preferences 只使用已验证会话的用户 ID。检查 ui-preferences 结构并确认用户存在后，按用户补建缺省行，返回本人的最终值。禁止读取或覆盖其他账号的偏好。

PATCH 只更新显式提供的受支持字段。theme_mode 取 light、dark 或 system，font_size 取 small、normal 或 large，motion_feel 取 crisp、silky 或 springy，glass_intensity 取 standard 或 subtle。compact_mode 按 v2 布尔规则转换。枚举去掉首尾空白再校验，错误返回 40001，不能部分提交。缺省枚举依次为 system、normal、silky、standard。未认证返回 40101，用户或应返回的行不存在返回 40401，结构未就绪返回 50301。

验收需在隔离 Oracle 中轮换三个后端读写，检查未提供的字段保持原值。Web 与 Flutter 从服务端初始化时不能回写旧值，切换账号后不得应用上个账号的迟到响应。
