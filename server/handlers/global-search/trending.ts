// 全局搜索热搜词榜单路由处理器（GET /api/v2/search/trending）。
// 职责：通过 `defineV2Handler` 托管 Oracle 连接并经 `searchEntry` 校验签名密钥与归一化异常，
// 委托 `trending` 在只读事务快照中按 24h/7d 时间窗口查询并按当前查看者可见公开命中复核热搜榜。
import { defineV2Handler } from '../../utils/v2';
import { searchEntry, trending } from '../../services/v2/global-search/http';

export default defineV2Handler(searchEntry(trending));
