# 站内产品反馈

POST /api/v2/feedback 只为会话用户创建反馈，成功返回新记录，初始状态 open。category 为 bug、feature、ux 或 other，缺省 other。client_platform 为 web、flutter 或 api，缺省 web。subject 清除换行和制表符并去除首尾空白后为 1–120 个 Unicode 码点，message 去除首尾空白后为 5–2000 个码点。可选 page_path 去除控制字符后有 255 的长度上限，跨端计量单位及连续空白归一化仍待统一。

GET /api/v2/users/me/feedback 仅按当前用户查询，按 created_at、feedback_id 双降序分页。无认证返回 40101，输入非法返回 40001，创建时找不到账号返回 40401，结构不就绪返回 50301。失败不能留下半条记录。

验收需用两个账号分别在 Web 和 Flutter 提交并换后端读取，核验身份隔离、Unicode 边界、分页和失败重试。此接口与推荐反馈、AI 审核评分相互独立。
