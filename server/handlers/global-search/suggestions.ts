// 全局搜索联想建议路由处理器（GET /api/v2/search/suggestions）。
// 职责：通过 `defineV2Handler` 托管 Oracle 连接并经 `searchEntry` 校验签名密钥与归一化异常，
// 委托 `suggestions` 在只读事务快照中按前缀匹配返回当前查看者可见的全类型搜索补全建议。
import { defineV2Handler } from '../../utils/v2';
import { searchEntry, suggestions } from '../../services/v2/global-search/http';

export default defineV2Handler(searchEntry(suggestions));
