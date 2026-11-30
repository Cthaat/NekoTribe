# B2.3 群知识文档验收驱动

本目录交给契约作者接入 `8326e3b91bcfa0adbd1c10a1b53649ed781dbea3` 的唯一 B2.3 入口。权威向量来自 `4a1ba286e80aa817dc1a04a08df86fa45dd827ee`。两个单栈场景各三行，两个有向场景各六行，共 18 行。

## 接口与复用

复制到 `specs/b23-acceptance/drivers/knowledge-docs`。入口 `driver.mjs`，runtime 为 `node`，用 Node 22。收发 `b23-observation/1` 的单个 JSON，输入由 `run-b23.py` 提供。驱动不接收预期值。各来源按绑定、试次、时间窗、独立回执和测量返回。依赖复用 `../b22-acceptance/drivers/shared/backend-io.mjs`，路径相对 `specs/b23-acceptance`，其 SHA-256 为 `8996eeac82e0d204aad6ddc22853765901491dd5dad30a44e53f5d66c3901866`。保留共享模块的 `Observer`，包含 HTTP 传输、同源、超时和身份确认。

唯一入口的 `drivers.knowledge-docs` 固定 entry、runtime、目录全部成员及共享依赖哈希。包根的 `driver-registration.json` 可直接用作该条目的值。输出中的 `http-<trial>` 对应场内脱敏回执文件。所有原正文、模型输入、会话 ID、源地址、凭据和第三方堆栈留在现场。

## 场内站点与夹具

`B23_SITE_FILE` 照原接口提供隔离站点、顶层各栈 head/tree/receipt 及独立 sourceBindings。在 `knowledgeDocs` 增加以下配置。

- `endpoints[alias]` 取真实隔离服务的 `{backend,head,tree,origin,receipt,instanceReceipt}`。其中 receipt 与 runner 的栈部署回执一致，instanceReceipt 由该回执独立绑定到实例、配置、能力和所用库。旧能力别名使用同一已固定兼容制品，并实际关闭新增文档索引能力。
- `receiptDir` 供驱动写短索引和一次性 fixture lease。另设 `witnessDir` 由现场独立观察方供给只读回执。两者均为绝对路径。部署应按试次清退冲突写入。对未知提交状态重新核对后分配新 lease。
- `fixtures[case][target]` 给 `lease,disposable:true,producer,actors`。有向场景另给 `consumer`。actors 的每个角色用已有 Observer 的 `{userId,tokenEnv}`，现场 token 使用 `B12_*` 环境变量。控制数据均用测试专属，现有生产群、会话、模型和索引排除。
- 用真实 Oracle 权限及现行索引部署附上独立观测。正常群问答要求实际出网到获准处理合成群数据的模型、嵌入和索引，对照端必须拥有兼容读端身份。会话创建、追加、生成和读历史调用原四个既有路径。索引故障由测试方隔离，真实模型成功回执只是其中一项证据。

| 场景 | 私有 fixture 字段 |
| --- | --- |
| knowledge-doc-owner-crud | `groupId,otherDocId,missingDocId,unusedBeforeId`。本群为私密群，owner/member/admin/outsider/successor 分属五个实际账号。successor 可转让且原 owner 仍是成员。otherDocId 在另一群，missingDocId 与分页上界在本群均不存在。 |
| knowledge-doc-transfer-and-cas | `casGroup,deleteGroup,transferFirstGroup,patchFirstGroup,maxGroup,maxDocId`。五群互异且生产者、消费者真正共享隔离库。owner 和 successor 各自可跨栈使用，具备五群明确角色。maxDocId 是 DBA 独立准备的受支持最大 revision 文档。群锁对照另要求 `groupLock.revoked` 和 `groupLock.active`，每组含 `{groupId,docId,revision,actor}`，两个测试群与原五群互异，两个 actor 是各自有效独立群主，账号和会话与原 owner、successor 全部相异。 |
| knowledge-doc-search-scope-and-label | `groupId,otherGroupId,termId,legacyGroupPostId,legacy`。owner 拥有两个群，member 与 otherMember 各在对应群，departed 已退出主群。两个文档由试次真实创建并共享问题，合成模型/索引让正确群的文档可命中。公开 platform terms 由独立公开问答读取，termId 为正式目录的 1–8。legacy 独立别名的旧能力仍能引用现有群帖。Go 另需下文的 `cors`。 |
| knowledge-doc-index-stale-and-fallback | `groupId,otherGroupId,legacyGroupPostId,legacy`。owner、member、revokingMember、otherMember 四个不同账号。后续由原群管理入口撤销 revokingMember。实际模型夹具须返回可识别的受控答案、引用与原历史依赖。与主要试次用同库，另一群须能独立触发错误 scope 对照。 |

## 独立阶段控制与见证

正常问答生成以公开 API 返回的助手 ID、序列、角色和所属会话为写入回执，另走同一会话的 `GET messages`，以准确的 ID 和序列读取正文与引用。只在支持新文档的群问答生成和历史 GET 带 `X-Neko-Knowledge-Capability: group-knowledge-doc-v1`。旧能力和公开/个人问答省略该头。同一群文档历史还用无头请求核旧客户端占位和无引用。公开条款用固定目录字面词独立请求，准备控制阶段收到 `termId,termsQuery`。常规请求复用原 Observer，专用 headers 请求和生成沿同样的固定源直连与请求关联。生成 HTTP 上限 60 秒，其它请求 7 秒。

Go 的 `fixtures[case].go.cors` 提供 `{instanceReceipt,allowedOrigin,deniedOrigin,historyCapability,retrievalMode}`。部署实例回执须关联真实 CORS 许可清单，两个 Origin 分别为已获准和名单外的对照，格式为无路径的 HTTP(S) Origin。historyCapability 必为 `group-knowledge-doc-v1`，retrievalMode 为 `same-group-index` 或 `same-group-oracle`。在本试次真实会话发 7 个无凭据 OPTIONS，覆盖获准来源的历史 GET/生成 POST、分别改用拒绝 Origin、分别改用错误方法、普通 `/api/v2/users/me`。正例核 204、来源回显、凭据许可、方法和请求头许可。负例核 40301 及无跨域授权。现场缺配置或真实响应未完成时，本行 HTTP 键保持 BLOCKED；实测不符为 false。关闭模式仍由 rollout 见证。

索引两项和 CAS 群锁对照使用 `knowledgeDocs.controller.{executable,sha256}`，由现场部署方固定受保护的绝对可执行文件。每次 stdin 一个 JSON，字段为原始 `binding`、`phase`、`issuedAt`、`lease`、业务 `input` 和已完成的 `requests`。stdout 原样回显 binding、phase、lease，并返回 `status="ready",receipt,observedAt`。证据应关联真实索引、模型准入或 Oracle 业务提交，observedAt 处于本次请求执行期。错误或缺失阻塞后续阶段，已记录的操作保留。最后由 `release` 尝试恢复现场控制，提供者也应在连接中止时清理遗留控制状态。

控制器按下表等待事实或在隔离索引上运行已授权故障。测试驱动业务写入只用公开业务路由。控制器不会收到模型密钥、用户口令或由 runner 提供的预期答案。

| 阶段 | 现场动作及必须观察的事实 |
| --- | --- |
| scope-index-and-model-ready | 两群的新原件实际入各自索引，同时验证获准模型、platform term 及旧能力别名，准备受控答案选择。 |
| initial-index-and-model-ready / hold-index-at-a | 先证明真实索引 A 可查，再冻结对应版本的索引推进。 |
| confirm-a-index-after-b-commit | 独立读回 producer 的 B 已提交，确认 consumer 索引仍实际给 A。 |
| wrong-group-and-old-capability | 保留 A 旧版本，给另一群真实索引准备同 ID 异群候选并确认老能力只接受旧种类。 |
| index-unavailable / confirm-revoke-before-read | 索引故障真实可观测，禁用窗口内的群内回退依然走真实服务。DBA 确认成员撤权提交先于旧历史和后续问答。 |
| delay-index-removal / release | 退出宕机状态后实际保留已删文档的旧索引候选，供重读。随后解除隔离故障和索引屏障。 |
| group-lock-{revoked,active}-arm | 验证 lease 对应预置的隔离群、文档、版本和 actor 实际有效会话，在 Oracle 同一库中持有该群行锁；回执关联 `input.requestId`。 |
| group-lock-{revoked,active}-finish | 通过 Oracle 锁等待见证确证消费端的指定 PATCH 已排队。revoked 分支在排队之后经独立连接提交该会话撤销或轮换，再由持锁方提交群解散。active 分支保留原会话且由持锁方提交群解散。回执关联 arm、实际等待请求及下面的 `order`。 |

见证文件为 `<trial>.<source>.json`，包含 `request` 原始封套、`binding,trial,complete,receipt,observer,startedAt,finishedAt,requestIds,values,valueRequests`。时间窗从 openedAt 起，finishedAt 不得晚于消费时刻。每个 key 的 `valueRequests[key]` 覆盖代码 `witnessSteps` 中的每项实际业务请求族。HTTP 用 `X-Request-ID` 和既有 `X-B12-Step=b23-<trial>-<step>` 对齐。模型和索引用隔离标记及阶段回执关联请求，部署观察方负责确证真实接收和完整窗口。部分证据按键保留。见证 source 的 `values` 只能由独立提供者根据实际日志、Oracle 或索引写入。

群锁工装只接受一次性隔离样本。驱动先真实读回两组有效群主的文档，再将已编号 PATCH 发往消费栈，同时启动 finish。编排必须在共享 HTTP 的 7 秒实际上限内完成。finish 回 `requestId` 和 `order`，其 `held,waiting,authChanged,dissolvedCommitted,waiterResumed` 为同一有序观察流中的事件序号，按所列顺序递增。失效组的 `authChangeKind` 为 `revoked` 或 `rotated`，有效组的 `authChanged` 和 `authChangeKind` 均为 null。`activeAtWait` 两组均为 true，`activeAtResume` 仅有效组为 true。有效的前置观察和两组完整 HTTP 结果分别验证 `40101`、`40401`。release 必须按 lease 清理失败时仍持有的连接和锁。超时后的样本由现场回读后重新分配。

下列独立来源键仍按原封套给 `values[key]`，并附 `facts[key]`。其见证窗口须覆盖所有关联请求：

- 群锁的 control 和 db-audit 事实分别为 `{revoked,active}`。每组含 `requestId,armReceipt,finishReceipt`；control 另附独立 Oracle/控制证据的 `order`。db-audit 另附 `documentDmlWindowComplete:true,documentDmlCount`，以完整业务请求窗口及锁事件对齐。按两个被拒文档业务请求关联 DML，统计实际文档写入尝试（含回滚），排除控制器自己的会话修改、群解散与准备数据。任何正计数形成实际不符。
- CRUD 的 cache 和 Oracle 事实均附 `singleBackendConfirmed,redisCacheEnabled,cacheableControlConfirmedHit,previousOwnerReadBeforeTransfer,transferCommittedBeforeReadback` 为 true，并提供实际观测的 `formerOwnerReadCheckedOracle,successorReadCheckedOracle` 布尔值。缓存启用证明来自同一部署实例及同窗的可缓存对照读真实命中；Oracle 观察须分别关联实际旧群主暖读、移交提交、原群主和新群主读回时查询的当前群状态、群主和成员。cache 再给 `serverResponseCacheBypassed,oracleQueryCacheBypassed`，由独立服务缓存和 Oracle 查询缓存探针捕捉。缓存启用或命中对照、暖读和移交依据不全时按缺证处理；有效窗口观察到未查询 Oracle 或走缓存则形成不符。
- 真实索引的发布、正常检索与水合三项在 `facts[key].phaseReceipts` 关联 `scope-index-and-model-ready` 回执。回退项关联 `index-unavailable` 和 `confirm-revoke-before-read`，并须证明 `realClientIndexUnavailableDuringFallback:true`。每个独立来源证实下表布尔字段。具备完整观察且实际不符时给 false，缺少探针、发布回执或实际绑定时省略该键。

| 键 | 所需布尔事实及独立来源 |
| --- | --- |
| index.approvedEmbeddingAndPublicationMatchGroupAndRevision | `approvedServerEmbeddingObserved,bothPublicationsMatchOracleGroupDocumentRevisionAndVersion`。共用索引服务的实际嵌入出网、模型准入与收件记录关联两份真实创建，分别查询真实入索引后的 group/doc/revision/version；控制入口带两份实际写回版本及长度帧摘要供关联。原 model 键另证明问答实际收到合规文本。 |
| index.groupAndCapabilityScopeBeforeRanking | `clientQueriesReachedRealIndex,clientGroupAndCapabilityMatchedBeforeRanking`。实际 Nuxt/Go/Rust 客户端请求及共用服务的索引轨迹，对齐站点绑定，分别观察正向群、另一群、公开/个人及旧能力。记录实际客户端、索引服务实例及启用能力。 |
| oracle.indexedCandidatesHydrateAgainstCurrentOracle | `clientCandidatesCorrelatedToOracleHydration,hydratedCurrentGroupDocumentRevisionAndMembership`。独立 Oracle 采集将有索引时进入客户端的候选与实际 SQL 及同试次两群问答关联，核当前 group/doc/revision、成员及可见性。 |
| oracle.noIndexFallbackUsesCurrentExactGroup | `oracleFallbackReadCurrentDocumentAndMembership,fallbackStayedWithinExactGroup,revokedFallbackAndOldHistoryExcluded`。关联客户端实际不可用窗口与独立 Oracle 读取。证明回退查当前版本和成员状态，另一群取不到原群文档，已撤权的新请求和旧历史不再暴露内容。 |

## 逐测量覆盖

| 向量 | 来源与键 | 实际观测与缺项 |
| --- | --- | --- |
| owner CRUD | http.ownerOnlyStableListAndUniformCrossGroup404 | 五管理路由、当前 owner 与四类权限对照、温读后真实移交、跨群和不存在错误完全一致、limit+1 稳定分页、纯文本边界及列表响应无全文字段。 |
| owner CRUD | oracle.currentOwnerAndGroupCheckedOnEveryRead | Oracle/事务见证核列表、详情和断言相关读的实时群与成员。在实际启用且可命中的缓存实例上，核暖读移交后原群主和新群主均读 Oracle 现权。 |
| owner CRUD | db-audit.invalidWriteHasNoBusinessDml | 真实无效 POST/PATCH/DELETE 关联零业务 DML。会话触达单列。 |
| owner CRUD | cache.warmSideServerAndOracleCachesBypassed | 读侧实际缓存探针，要求缓存启用并有命中对照，暖读移交后分别核服务响应缓存和 Oracle 查询缓存旁路及 Oracle 现权。HTTP 私有头单独观测。 |
| transfer / CAS | http.casTransferOrderingMaxRevisionAndDeleteCodes | 两栈并发同版本 PATCH，判一胜一 409。两种 PATCH/DELETE 顺序、移交前后权限及版本、上限 PATCH 拒绝和匹配 DELETE、读回及试次内身份不复用。 |
| transfer / CAS | oracle.committedStateLockOrderVersionsAndNoIdReuse | 另核群、成员、文档锁顺序、CAS 实际提交、最大版本和序列全局不复用。 |
| transfer / CAS | control.bothTransferAndPatchDeleteCommitOrders | 独立对拍两个方向的提交先后与同版本冲突。驱动只安排真实请求与因果顺序。 |
| transfer / CAS | http.groupLockWaitUsesSessionBeforeGroupState | 原六个有向试次各发两次真实 PATCH。排队后会话失效且群解散为 40101，有效会话且群解散为 40401。 |
| transfer / CAS | control.groupLockWaitRevocationAndDissolutionOrdered | 已绑定两组实际 Oracle 等锁、会话状态、解散提交和请求恢复时序。 |
| transfer / CAS | db-audit.groupLockRejectedWritesAreZero | 两组独立完整窗口内的文档业务 DML 各为零。 |
| search scope | http.sameGroupQaOnlyWithDistinctCitationsAndNoMemberFullText | 同问句分群引用，核 group/doc/revision/version 及长度帧摘要。独立公开问答核原 terms 类型；公开、个人、已退成员和旧能力均无群文档引用。无头旧读者对同一正例历史收到占位。普通成员管理列表/详情拒绝。Go 同行另核两条启用方法的七个 CORS 真请求。 |
| search scope | index.approvedEmbeddingAndPublicationMatchGroupAndRevision | 实际服务端嵌入与两群索引发布分别关联原始写入和版本。 |
| search scope | index.groupAndCapabilityScopeBeforeRanking | 实际候选在排名前记录群和能力过滤，观察同问句两个命名空间。 |
| search scope | oracle.liveMembershipIdentityAndScope | 正负问答、历史及管理读的实时成员、身份和 group 证明。 |
| search scope | oracle.indexedCandidatesHydrateAgainstCurrentOracle | 两组实际索引候选与 Oracle 水合请求相连，核当前文档与成员。 |
| search scope | model.onlyApprovedSameGroupSelectedText | 合成接收端和出网审计核实际被选文本、真实目的地、未许可 scope 零传输和旧能力。 |
| stale / fallback | http.scopedFallbackHistoryAndSaveReceiptSeparate | A→B→A、保存回执独立、stale/wrong-group/删后引用和历史遮挡、索引宕机对照、旧能力群帖仍可引用、真实撤权后历史和问答失见。 |
| stale / fallback | oracle.staleDeletedWrongGroupAndAbaRejected | 独立即时核 Oracle 版本、已删、错误群、会话依赖和 ABA 拒绝。 |
| stale / fallback | oracle.noIndexFallbackUsesCurrentExactGroup | 索引实不可用时核 Oracle 当前群、成员和版本；同试次另证异群与撤权路径。 |
| stale / fallback | index.controlledLagFaultAndLegacyPreRankFilter | 真实索引候选、故障窗口、延迟刨除、旧读者排名前隔离。 |
| stale / fallback | control.crossStackEditRevokeAndDelayedIndexOrder | 对拍 B 提交、回退、ABA、撤权和删除/索引迟到顺序。 |

缺少 Oracle、真实索引、独立模型或故障采集时，对应行维持 BLOCKED。真实观察偏离契约会保留失败测量。本轮仅做静态核查。
