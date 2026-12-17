// 全局搜索个人历史删除路由处理器（DELETE /api/v2/users/me/search-history）。
// 职责：通过 `defineV2Handler` 托管 Oracle 连接并经 `searchEntry` 校验搜索签名密钥与归一化异常，
// 委托 `removeHistory` 执行登录用户单条历史（`?q=`）或全量历史（`?clear=true`）互斥删除。
import { defineV2Handler } from '../../utils/v2';
import { searchEntry, removeHistory } from '../../services/v2/global-search/http';

export default defineV2Handler(searchEntry(removeHistory));
