// 全局搜索个人历史分页查询路由处理器（GET /api/v2/users/me/search-history）。
// 职责：通过 `defineV2Handler` 托管 Oracle 连接并经 `searchEntry` 校验搜索游标密钥与收敛异常，
// 委托 `history` 按最近时间倒序分页返回当前登录用户的历史检索词条及 HMAC 签名游标。
import { defineV2Handler } from '../../utils/v2';
import { searchEntry, history } from '../../services/v2/global-search/http';

export default defineV2Handler(searchEntry(history));
