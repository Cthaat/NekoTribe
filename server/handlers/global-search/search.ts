// 全局跨类型搜索路由处理器（GET /api/v2/search）。
// 职责：经 `defineV2Handler` 托管 Oracle 连接与 `searchEntry` 校验签名密钥和错误收敛后，
// 委托 `search` 在只读事务快照中聚合帖子/用户/群组/标签命中，并处理首页历史落库与响应后异步热搜上报。
import { defineV2Handler } from '../../utils/v2';
import { searchEntry, search } from '../../services/v2/global-search/http';

export default defineV2Handler(searchEntry(search));
