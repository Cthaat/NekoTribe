# Go B2.3 群知识文档管理草稿

契约为 #222 R3 `4a1ba286e80aa817dc1a04a08df86fa45dd827ee`，迁移权威为 #230 `992eeb84794f0c9667ceb7d5fe6c1c7b33d25725`。草稿只含群主管理，不把文档加入问答、索引或历史回读。

## 部署次序

1. 选择与实际 Oracle 安装历史一致的 `NEKO_B23_SCHEMA_COMBINATION`（`b21-b22` 83 条或 `b13-b21-b22` 92 条），并在 `NEKO_B23_SCHEMA_CATALOG_FILE` 指向匹配权威目录原字节的绝对路径。Go 同时固定两份 SHA-256、目录身份、修订、步数及记录数。
2. 若部署需要联合账本，保持管理入口关闭，先在所有连该库的旧服务、后台及接库运维中部署能读选定联集的候选并排空旧连接，保留同样兼容的回滚制品。公共旧功能校验继续使用各自的功能定义与既有必需记录，逐项读查整个联集内的账本，拒绝未知 ID 或校验和漂移。
3. 独立服务器执行权威迁移和只读对照。三个新步成功落账及物理对象就绪后才设置 `NEKO_B23_KNOWLEDGE_DOCS=1`。请求中的 readiness 只读，无 DDL、业务 DML 或 NEXTVAL。

## 路由证据

- `internal/server/server.go` 将新入口接到原生服务。仅启用本片新增 `GET/POST /api/v2/groups/{id}/knowledge-docs` 和 `GET/PATCH/DELETE /api/v2/groups/{id}/knowledge-docs/{doc_id}`。列表为排他 doc_id 降序，适用 limit+1，不探测 before_id 是否存在，详情才取全文。
- `b23_knowledge_docs_repository.go` 复用转让/解散的群行及成员行 SQL，写入按群、成员、文档顺序锁定，且在实际 DML 前实查账号和 JTI，群和文档归属先于版本校验。读使用 Oracle READ ONLY。当前群主匹配的最大版本可删除，PATCH 需递增则冲突。DELETE 先成功时后到 PATCH 查无文档，PATCH 先成功时携旧版 DELETE 冲突。
- 整棒待验真实 Oracle 19c/23 Free 的大 CLOB 完整往返、BYTE/TIMESTAMP(6)、索引 DESC 列位和同名对象、双迁移零增量、同版本竞争与锁次序、移交/解散、硬删级联及只读列表。候选代码不执行迁移和索引网络调用。
