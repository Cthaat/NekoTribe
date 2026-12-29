# 灾备恢复演练与紧急回滚

**状态：待隔离服务器人工实演，尚无实演结论。** 以下命令供获准的值班人员在核准环境逐步执行。线上紧急回滚仅使用末节检查单。不要将演练的停库、恢复、清空或 RESETLOGS 操作带到生产。

## 进入条件与停止条件

- 指定指挥、DBA、索引维护人和独立复核人，记录工单、UTC 时间、目标 RPO（可接受数据损失时间）和 RTO（可接受恢复时长）。目标值须由业务方确认。
- 使用隔离 Oracle 19c 测试库、独立磁盘与备份区、专用 Qdrant 实例、合成数据和本地批准的向量端点。禁用外网、生产路由、定时任务、真实通知、推送、媒体物理删除和自动清理。限制敏感备份访问，证据只存标识、计数、摘要和脱敏结果。
- 双人比对 DBID、DB_UNIQUE_NAME、主机、服务名、容器、数据文件及归档路径、集合名、profile 和凭据归属。任何一项指向生产、目录共享可写、归档有缺口、备份不可读、密钥或权限不清时停止。保留现场，禁止跳过校验强行打开。

## Oracle 全量备份与 PITR

本轮场景为同一隔离演练库整库恢复，保留当前控制文件与 SPFILE，CDB 从 root 操作，业务标记在目标 PDB 记录。仅有单个 PDB 受损时先由 DBA 另定恢复范围。空机丢失控制文件的恢复需要单独演练，不能直接套用下列 MOUNT 步骤。

1. DBA 使用隔离主机上的 OS 认证，确认运行于 ARCHIVELOG 模式。留存参数、控制文件位置、备份通道、可用空间及加密钱包的独立恢复方案。通过 SQL*Plus 记录起点。

   ```sql
   SELECT dbid, name, db_unique_name, log_mode, open_mode, current_scn FROM v$database;
   SELECT instance_name, host_name FROM v$instance;
   SELECT name FROM v$datafile;
   ```

2. 在 `rman target /` 中检查 `SHOW ALL`，确认备份目标位于隔离备份区且未启用会清理所需归档的作业。以 SPFILE 启动的演练库执行以下[全库与归档备份](https://docs.oracle.com/en/database/oracle/oracle-database/19/bradv/backing-up-database.html)。保存备份片句柄、校验结果和异机受保护副本。

   ```text
   BACKUP DATABASE PLUS ARCHIVELOG;
   BACKUP SPFILE;
   BACKUP CURRENT CONTROLFILE;
   LIST BACKUP SUMMARY;
   RESTORE DATABASE VALIDATE;
   ```

3. 通过测试账号提交唯一合成标记 A，记录提交后 SCN。等待 SCN 前进后读取 `SELECT current_scn FROM v$database;` 作为边界 S。再提交标记 B，记录时间。确保 A 的提交 SCN 小于 S，B 在 S 之后。按 [RMAN untilClause](https://docs.oracle.com/en/database/oracle/oracle-database/19/rcmrf/untilClause.html)，`UNTIL SCN` 不包含 S 本身。记录与 S 对应的 UTC 时间，避免依赖客户端时区。
4. SQL*Plus 执行 `ALTER SYSTEM ARCHIVE LOG CURRENT;`，RMAN 执行 `BACKUP ARCHIVELOG ALL;`、`LIST BACKUP OF ARCHIVELOG ALL;`、`BACKUP CURRENT CONTROLFILE;`。逐线程核对从备份检查点至 S 的连续归档，按实际备份集编号执行 `VALIDATE BACKUPSET <编号>;`。确认副本可读，暂停业务和所有写入，记录恢复计时起点。
5. 再次核对目标。以下为 [Oracle 19c DBPITR](https://docs.oracle.com/en/database/oracle/oracle-database/19/bradv/rman-performing-flashback-dbpitr.html) 模板，先将 `<S>` 换成复核过的十进制 SCN。每步检查 RMAN 输出及告警日志。错误、缺档或目标不符立即停下。

   ```text
   SHUTDOWN IMMEDIATE;
   STARTUP MOUNT;
   RUN {
     SET UNTIL SCN <S>;
     RESTORE DATABASE;
     RECOVER DATABASE;
   }
   ```

6. DBA 确认恢复到指定边界且无待处理文件后，另行执行 `ALTER DATABASE OPEN RESETLOGS;`，按需打开目标 PDB。记录新 incarnation、打开模式与时间。验证 A 存在、B 不存在，核对迁移账本、约束、关键业务记录及待处理任务。失败时保留恢复日志，禁止对外放流。通过后立即创建新全备，保留旧恢复链。
7. 用与恢复点匹配的应用包执行 `node scripts/migrate-db.mjs --check --dotenv .env.dr`。先排除残留环境变量覆盖。隔离或重建 Redis 缓存与会话，按业务键核对对象存储和出箱，防止重发通知或误删媒体。Oracle 核对通过后才允许重建索引。

## Qdrant 清空与全量 rebuild

1. 停止 `watch`、同步消费者与自动 prune，关闭对外检索。保存原 profile、模型及修订、维度、索引水位、源记录数和集合快照，确认快照可恢复。在隔离控制台仅清空本次批准的合成测试集合，核实点数为零或集合已不存在，记录故障表现。不得批量匹配集合名。
2. 从已恢复 Oracle 只读账号读取数据，使用隔离 Qdrant 写凭据及获准嵌入配置。`AI_INDEX_ACTIVE_PROFILE` 指向演练目录的激活文件，候选 `profiles/dr-public.json` 从已审核公共 profile 复制，使用未占用的新集合名（如 `neko_knowledge_dr_001`），不得复用被清空的集合。核实进程环境与 `.env.dr-index` 不含生产配置，冻结源数据。
3. [现有 CLI](../../scripts/knowledge-index/cli.mjs) 将公共索引全量 rebuild 拆为 `build → verify → activate`，没有裸 `rebuild` 子命令。逐条执行，每步退出码须为 0。校验候选点数、模型探针、完整性标记及源数据范围后再激活。分块可能使点数与源记录数不同。

   ```sh
   node --env-file=.env.dr-index scripts/knowledge-index/cli.mjs check-sources
   node --env-file=.env.dr-index scripts/knowledge-index/cli.mjs build profiles/dr-public.json
   node --env-file=.env.dr-index scripts/knowledge-index/cli.mjs verify profiles/dr-public.json
   node --env-file=.env.dr-index scripts/knowledge-index/cli.mjs activate profiles/dr-public.json
   node --env-file=.env.dr-index scripts/knowledge-index/cli.mjs verify
   ```

4. 仅在范围与嵌入审批有效时重建群数据。分别配置独立的 `AI_INDEX_GROUP_ACTIVE_PROFILE` 和绝对路径 `AI_B23_KNOWLEDGE_DOC_ACTIVE_PROFILE`，候选不能覆盖激活文件。群来源用 `scope=group` 和新 `neko_group_knowledge_*` 集合，群文档用 `scope=group-document` 和新 `neko_group_doc_*` 集合。核对审批文件及授权群清单后按需执行，命令会自行激活。未获审批的范围保持关闭。

   ```sh
   node --env-file=.env.dr-index scripts/knowledge-index/cli.mjs rebuild-group profiles/dr-group.json
   node --env-file=.env.dr-index scripts/knowledge-index/cli.mjs rebuild-group-docs profiles/dr-docs.json
   ```

5. 在已启动的隔离检索进程所在主机使用对应只读配置执行 `node --env-file=.env.dr-retrieval scripts/knowledge-index/cli.mjs health`。验证公共合成样本命中、已删除和 B 标记数据不回流、合法群成员仅见授权群、退群或跨群访问无结果。核实 Oracle 当前权限与引用版本。仅健康探针通过不能放行。
6. 仅恢复一个更新者。检查 `sync`、`watch-status`、水位追平及死信。未接线指标改查更新进程状态与源表。失败则保持检索关闭或同范围授权降级，保留失败集合和日志。只允许恢复经重新验证且与 PITR 数据一致的快照或旧集合，禁止回切已清空或含未来数据的索引。

## 线上紧急回滚检查单

- [ ] 冻结发布，记录影响范围、版本摘要、故障起点、最近正常 SCN 和告警。暂停高风险写入及相关 Worker，保护备份、出箱与审计记录。
- [ ] 按[版本矩阵](release-compatibility-matrix.md)关新能力、撤灰度流量、回退应用与配置。保留旧客户端兼容入口，检查未消费消息格式和幂等键。
- [ ] **Oracle DDL 存在隐式提交**。失败步骤可能已留下部分结构，`ROLLBACK` 无法撤销已完成的 DDL。只读比对 `N_SCHEMA_MIGRATIONS` 的 `step_id/checksum/applied_at`、实际列、索引和约束、原计划及候选计划。禁止改写账本、删除业务对象、复位序列或重放初始化 SQL。
- [ ] 优先保留向后兼容增量。确认缺失步骤可重入后，由唯一迁移者按审核计划在会话锁下续跑，再执行 `--check`。不兼容时保持写保护，由 DBA 审批向前修复或补偿迁移。若有不可逆数据损坏，另行评估 PITR 的全库损失、旁路恢复与差异回补，需单独授权。
- [ ] 逐实例验证 `/api/health`、`/api/ready`、权限、关键读写、队列幂等及[告警](../observability/README.md)。先小流量，再恢复消费和写入。记录恢复时间、残留损失及责任人。

## 待隔离服务器人工实演核验项

| 待办 | 必须留存的脱敏证据 |
| --- | --- |
| ☐ 全备、归档及异机读取 | 备份集 ID、连续 SCN 范围、校验结果、恢复凭据可用性 |
| ☐ 整库 PITR 与重新备份 | S、A/B 断言、incarnation、PDB 打开状态、迁移检查、新备份 |
| ☐ Qdrant 清空与重建 | 快照 ID、清空证据、新集合、源数及点数、verify、负向权限样本、追平时间 |
| ☐ 半完成 DDL 与版本回退 | 账本与实际对象差异、续跑或补偿结果、四端混合版本验证、无重复投递 |
| ☐ 告警、恢复与复盘 | 实测 RPO（故障时刻减最后恢复的数据时间）、RTO（中断至验收恢复）、目标差异、操作人、复核人及整改期限 |

所有项目初始均未验证。缺证据、越权、数据不一致或超出目标均不得签署通过。
