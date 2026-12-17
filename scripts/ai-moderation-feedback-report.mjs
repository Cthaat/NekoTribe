// AI 审核反馈聚合报表工具：既可作为模块导出 summarizeModerationFeedback，也可作为 CLI 直接运行。
// 读取 specifications/requirements/ai-moderation-feedback.json 契约，支持 --print-query 打印聚合 SQL，
// 或对数据库导出的反馈聚合 JSON 数组执行严格字段/范围/重复行校验，输出按模型与版本排序的 helpful_rate 汇总。
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const contract = JSON.parse(readFileSync(
  new URL('../specifications/requirements/ai-moderation-feedback.json', import.meta.url),
  'utf8',
));
const fields = ['model_id', 'model_version', 'config_revision', 'rating', 'count'];
const profileId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// 校验 model_version：允许 null，或长度不超过 128 个码点、UTF-16 合法且不含控制字符的非空字符串
function validVersion(value) {
  return value === null || (typeof value === 'string' && value.length > 0 &&
    [...value].length <= 128 && value.isWellFormed() && !/\p{Cc}/u.test(value));
}

/** 判断值是否为 [1, limit] 范围内的安全正整数 */
function positiveInteger(value, limit = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value > 0 && value <= limit;
}

/** 基于 UTF-16 码元顺序的确定性文本比较器，不受运行环境 locale 影响 */
function textOrder(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 将数据库导出的审核反馈聚合行汇总为按 (model_id, config_revision, model_version) 排序的报表。
 * 严格校验每行字段集合、模型档案 ID、配置修订号、枚举评分、无重复评分行及样本总数不溢出安全整数。
 */
export function summarizeModerationFeedback(rows) {
  if (!Array.isArray(rows)) throw new Error('Expected aggregate rows as a JSON array.');
  const byModel = new Map();
  for (const row of rows) {
    // 严格限定键集合与值域，防止上游查询列漂移或脏数据污染统计结果
    if (!row || typeof row !== 'object' || Object.keys(row).length !== fields.length ||
      !fields.every(field => Object.hasOwn(row, field)) ||
      typeof row.model_id !== 'string' || !profileId.test(row.model_id) ||
      !validVersion(row.model_version) || !positiveInteger(row.config_revision, 999999999999999) ||
      !contract.ratings.includes(row.rating) || !positiveInteger(row.count)) {
      throw new Error('Invalid aggregate row.');
    }
    const { model_id, model_version, config_revision, rating, count } = row;
    const key = JSON.stringify([model_id, model_version, config_revision]);
    let entry = byModel.get(key);
    if (!entry) {
      entry = {
        model_id, model_version, config_revision,
        ratings: Object.fromEntries(contract.ratings.map(value => [value, 0])),
        sample_size: 0,
      };
      byModel.set(key, entry);
    }
    // 同一模型版本+配置修订号下每种 rating 仅允许出现一次，并校验累计样本数不超出安全整数上限
    if (entry.ratings[rating] !== 0) throw new Error('Duplicate aggregate row.');
    if (!positiveInteger(entry.sample_size + count)) throw new Error('Aggregate count is too large.');
    entry.ratings[rating] = count;
    entry.sample_size += count;
  }
  const groups = [...byModel.values()].sort((a, b) =>
    textOrder(a.model_id, b.model_id) || a.config_revision - b.config_revision ||
    textOrder(a.model_version ?? '', b.model_version ?? '')
  );
  return {
    revision: contract.revision,
    groups: groups.map(entry => ({ ...entry, helpful_rate: entry.ratings.helpful / entry.sample_size })),
  };
}

// 仅当直接以命令行执行本脚本时触发参数解析与标准输出，作为模块被单测导入时不产生副作用
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const [input, ...rest] = process.argv.slice(2);
    if (!input || rest.length) throw new Error('Use --print-query or provide a single aggregate JSON file.');
    if (input === '--print-query') {
      console.log(contract.queries.aggregate);
    } else {
      let rows;
      try {
        rows = JSON.parse(readFileSync(input, 'utf8'));
      } catch {
        throw new Error('Could not read aggregate JSON.');
      }
      console.log(JSON.stringify(summarizeModerationFeedback(rows), null, 2));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
