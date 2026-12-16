// ai_skill_maintenance.go 实现 AI 技能配置表（n_ai_skill_config）的运维命令行操作，
// 支持离线预演（plan）、在线只读状态查询（status）以及基于期望代次（expected_generation）的
// 乐观并发发布（publish），并通过内嵌契约严格约束最大代次与 SQL 语句。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// skillWriteContract 映射内嵌的技能配置发布契约，包含最大允许代次以及插入/更新 SQL 模板。
type skillWriteContract struct {
	MaxGeneration int64 `json:"maxGeneration"`
	Queries       struct {
		Insert string `json:"insert"`
		Update string `json:"update"`
	} `json:"queries"`
}

// skillWrite 在包初始化阶段解析并校验技能发布契约，非法契约将直接触发 panic 防止错误运维写入。
var skillWrite = func() skillWriteContract {
	var spec skillWriteContract
	if json.Unmarshal(contracts.AISkillConfigWrite, &spec) != nil || spec.MaxGeneration < 1 ||
		spec.Queries.Insert == "" || spec.Queries.Update == "" {
		panic("invalid skill publication contract")
	}
	return spec
}()

// 技能运维命令参数解析、并发版本冲突、写入失败与提交结果不确定时的错误码哨兵。
var (
	errSkillArguments = errors.New("INVALID_ARGUMENTS")
	errSkillConflict  = errors.New("SKILL_CONFIG_CONFLICT")
	errSkillWrite     = errors.New("SKILL_CONFIG_WRITE_FAILED")
	errSkillCommit    = errors.New("SKILL_CONFIG_COMMIT_UNCERTAIN")
)

// skillCommand 保存解析后的技能运维命令模式、CAS 期望代次及已排序的启用技能列表。
type skillCommand struct {
	mode     string
	expected *int64
	enabled  []string
}

// parseSkillCommand 解析并严格校验命令行参数：
// 拒绝重复标志、非规范十进制代次、超长 JSON 或未知/重复技能 ID，并按模式检查参数组合合法性。
func parseSkillCommand(args []string) (skillCommand, error) {
	cmd := skillCommand{}
	for i := 0; i < len(args); i++ {
		arg := args[i]
		switch arg {
		case "--plan", "--status", "--publish":
			if cmd.mode != "" {
				return cmd, errSkillArguments
			}
			cmd.mode = arg[2:]
		case "--expected":
			i++
			if i == len(args) || cmd.expected != nil {
				return cmd, errSkillArguments
			}
			n, err := strconv.ParseInt(args[i], 10, 64)
			// 要求 --expected 为严格规范的非负十进制整数（无前导零/正号）且严格小于最大代次以便自增。
			if err != nil || n < 0 || n >= skillWrite.MaxGeneration || strconv.FormatInt(n, 10) != args[i] {
				return cmd, errSkillArguments
			}
			cmd.expected = &n
		case "--enabled-json":
			i++
			if i == len(args) || cmd.enabled != nil || len(args[i]) > 512 ||
				json.Unmarshal([]byte(args[i]), &cmd.enabled) != nil {
				return cmd, errSkillArguments
			}
			// 借用技能注册表构造逻辑校验每个技能 ID 均合法且无重复项。
			if _, err := newSkillRegistry(cmd.enabled); err != nil {
				return cmd, errors.New("SKILL_CONFIG_INVALID_INPUT")
			}
		default:
			return cmd, errSkillArguments
		}
	}
	// 未显式指定模式时默认进入离线 plan 模式。
	if cmd.mode == "" {
		cmd.mode = "plan"
	}
	switch cmd.mode {
	case "plan":
		if cmd.expected != nil {
			return cmd, errSkillArguments
		}
		if cmd.enabled == nil {
			cmd.enabled = []string{}
		}
	case "status":
		if cmd.expected != nil || cmd.enabled != nil {
			return cmd, errSkillArguments
		}
	case "publish":
		if cmd.expected == nil || cmd.enabled == nil {
			return cmd, errSkillArguments
		}
	}
	slices.Sort(cmd.enabled)
	return cmd, nil
}

// skillOracleConfig 从环境变量构造供运维命令使用的单连接 Oracle 配置（PoolMax=1），
// 并过滤主机名和服务名中的 TNS 连接串注入字符。
func skillOracleConfig(lookup func(string) (string, bool)) (Config, error) {
	get := func(key string) string { return sharedNativeEnv(lookup, key) }
	c := Config{
		OracleHost: get("ORACLE_HOST"), OracleService: get("ORACLE_SERVICE_NAME"),
		OracleUser: get("ORACLE_USER"), OraclePassword: get("ORACLE_PASSWORD"),
		PoolMin: 0, PoolMax: 1,
	}
	port, err := configInt(get("ORACLE_PORT"), 1521, 1, 65535)
	if err != nil || strings.ContainsAny(c.OracleHost+c.OracleService, "()/= \t\r\n") {
		return Config{}, errConfig
	}
	for _, value := range []string{c.OracleHost, c.OracleService, c.OracleUser, c.OraclePassword} {
		if strings.TrimSpace(value) == "" {
			return Config{}, errConfig
		}
	}
	c.OraclePort = port
	return c, nil
}

// RunSkillMaintenance 执行技能配置运维命令：plan 模式离线返回预期列表；
// status/publish 模式建立独占数据库连接，分别完成配置状态读取或基于期望代次的事务发布。
// RunSkillMaintenance uses a dedicated connection only in explicit connected modes.
func RunSkillMaintenance(ctx context.Context, args []string, lookup func(string) (string, bool)) (result map[string]any, err error) {
	cmd, err := parseSkillCommand(args)
	if err != nil {
		return nil, err
	}
	if cmd.mode == "plan" {
		return map[string]any{"mode": "plan", "enabled": cmd.enabled, "connected": false}, nil
	}
	config, err := skillOracleConfig(lookup)
	if err != nil {
		return nil, errors.New("SKILL_CONFIG_CONFIGURATION_INVALID")
	}
	// 加载 B23 schema 组合配置并注入上下文，供后续 feature schema 校验使用。
	scope, _ := lookup("NEKO_B23_SCHEMA_COMBINATION")
	catalogFile, _ := lookup("NEKO_B23_SCHEMA_CATALOG_FILE")
	config.Refresh.b23Schema, err = loadB23SchemaChoice(scope, catalogFile)
	if err != nil {
		return nil, errors.New("SKILL_CONFIG_CONFIGURATION_INVALID")
	}
	ctx = config.Refresh.WithSchemaCatalog(ctx)
	db, err := OpenOracle(config)
	if err != nil {
		return nil, errors.New("SKILL_CONFIG_OPERATION_FAILED")
	}
	defer func() {
		if CloseOracle(db) != nil {
			result, err = nil, errors.New("SKILL_CONFIG_CONNECTION_CLOSE_FAILED")
		}
	}()
	conn, err := db.Conn(ctx)
	if err != nil {
		return nil, errors.New("SKILL_CONFIG_OPERATION_FAILED")
	}
	defer func() {
		if conn.Close() != nil {
			result, err = nil, errors.New("SKILL_CONFIG_CONNECTION_CLOSE_FAILED")
		}
	}()
	if cmd.mode == "status" {
		config, err := readSkillConfig(ctx, conn, false)
		if err != nil {
			return nil, errors.New("SKILL_CONFIG_OPERATION_FAILED")
		}
		if config.Generation == 0 {
			return map[string]any{"mode": "status", "initialized": false}, nil
		}
		return map[string]any{"mode": "status", "generation": config.Generation, "enabled": config.Enabled}, nil
	}
	if err := verifySkillConfigSchema(ctx, conn); err != nil {
		return nil, errSkillWrite
	}
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return nil, errSkillWrite
	}
	if err := publishSkillConfig(ctx, tx, *cmd.expected, cmd.enabled); err != nil {
		return nil, err
	}
	return map[string]any{"generation": *cmd.expected + 1, "enabled": cmd.enabled}, nil
}

// publishSkillConfig 在事务内提交技能配置变更：
// expected==0 执行首次插入（唯一键冲突 ORA-00001 映射为冲突）；expected>0 执行条件更新（影响 0 行映射为冲突）；
// 若 Commit 阶段报错则返回 errSkillCommit 提示调用方重新查询状态确认。
func publishSkillConfig(ctx context.Context, tx *sql.Tx, expected int64, enabled []string) error {
	encoded, err := json.Marshal(enabled)
	if err != nil {
		_ = tx.Rollback()
		return errSkillWrite
	}
	query, binds := skillWrite.Queries.Insert, []any{sql.Named("enabled_ids", string(encoded))}
	if expected > 0 {
		query = skillWrite.Queries.Update
		binds = append(binds, sql.Named("expected_generation", expected))
	}
	written, err := tx.ExecContext(ctx, query, binds...)
	if err != nil {
		var unique interface{ ErrorCode() string }
		rolledBack := tx.Rollback() == nil
		if rolledBack && expected == 0 && errors.As(err, &unique) && unique.ErrorCode() == "ORA-00001" {
			return errSkillConflict
		}
		return errSkillWrite
	}
	count, countErr := written.RowsAffected()
	if countErr != nil || count != 1 {
		// 更新影响行数为 0 说明数据库中实际代次已变化，回滚后向调用方报告乐观锁冲突。
		if tx.Rollback() == nil && countErr == nil && count == 0 {
			return errSkillConflict
		}
		return errSkillWrite
	}
	if tx.Commit() != nil {
		return errSkillCommit
	}
	return nil
}
