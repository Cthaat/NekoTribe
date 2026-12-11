import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describeIndex, describeStep, normalizeExpression, SchemaReadinessError } from '../../../server/database/schema.mjs';

const proposal = JSON.parse(readFileSync(new URL('migration.json', import.meta.url)));
const inputs = JSON.parse(readFileSync(new URL('candidate-inputs.json', import.meta.url)));
const sha256 = value => createHash('sha256').update(value).digest('hex');
const checksum = step => sha256(JSON.stringify(step));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const feature = proposal.id;
const [table, sequence, index] = proposal.steps.map(({ id, ddl: sql, dictionary }, position) => {
  const step = { id, kind: ['table', 'sequence', 'index'][position], name: sql.split(' ')[2].toUpperCase(), sql, requiresRecorded: true };
  if (position === 1) {
    const maxValue = Number(sql.match(/\bINCREMENT BY 1 MAXVALUE (\d+) NOCYCLE\b/)?.[1]);
    if (!Number.isSafeInteger(maxValue) || maxValue !== dictionary.max_value) throw new Error('Sequence DDL and dictionary shape differ.');
    return { ...step, maxValue };
  }
  if (position === 2) {
    const described = describeIndex(step);
    const keys = described.columns.map(column => column.split(' '));
    if (!same(keys, dictionary.columns.map(column => [column.column_name, column.descend]))) throw new Error('Index DDL and dictionary shape differ.');
    return { ...step, table: described.table, columns: keys.map(([column]) => column), directions: keys.map(([, direction]) => direction) };
  }
  const described = describeStep({ ...step, sql: sql.replace('VARCHAR2(256 BYTE)', 'VARCHAR2(256)').replaceAll('TIMESTAMP(6)', 'TIMESTAMP') });
  const columns = described.columns.map(column => {
    if (column.name === 'TITLE') return { ...column, charUsed: 'B' };
    if (column.type === 'TIMESTAMP') return { ...column, type: 'TIMESTAMP(6)' };
    return column;
  });
  return { ...described, sql, columns };
});
const steps = [table, sequence, index];
const ledger = describeStep({ id: 'ledger', kind: 'table', name: 'N_SCHEMA_MIGRATIONS', sql: 'CREATE TABLE N_SCHEMA_MIGRATIONS (step_id VARCHAR2(128) PRIMARY KEY, checksum VARCHAR2(64) NOT NULL, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)' });

export function loadKnowledgeDocsMigrator(scope) {
  if (!Object.hasOwn(inputs.combinations, scope)) throw new Error('Select a fixed historical migration scope.');
  const catalog = JSON.parse(readFileSync(new URL(`knowledge-docs-schema-catalog.${scope}.json`, import.meta.url)));
  const { count, sha256: expectedHash } = inputs.combinations[scope];
  const newIds = new Set(steps.map(step => step.id));
  const entries = Object.entries(catalog.migrationChecksums).filter(([id]) => !newIds.has(id));
  const canonical = entries.map(([id, value]) => `${id}\t${value}\n`).join('');
  if (entries.length !== count || sha256(canonical) !== expectedHash) throw new Error('Candidate historical migration checksums differ.');
  const migrator = createKnowledgeDocsMigrator(scope, Object.fromEntries(entries));
  const { inherited, historicalSha256, ...common } = catalog;
  const sources = inputs.combinations[scope].sources.map(name => {
    const pin = inputs.catalogs[name];
    return [name, { commit: pin.commit, gitBlob: pin.git_blob, count: pin.count }];
  });
  if (!same(common, migrator.catalog) || !same(inherited, Object.fromEntries(sources)) || historicalSha256 !== expectedHash) {
    throw new Error('Candidate migration descriptors differ.');
  }
  return migrator;
}

export function createCatalog(scope, historical) {
  const migrationChecksums = Object.fromEntries(Object.entries(historical).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  for (const step of steps) {
    if (Object.hasOwn(migrationChecksums, step.id)) throw new Error('B2.3 migration ID overlaps the historical catalog.');
    migrationChecksums[step.id] = checksum(step);
  }
  return {
    id: 'B23-GROUP-KNOWLEDGE-DOCS-SCHEMA-CATALOG', revision: 1, scope, ledger,
    migrationChecksums,
    feature: { id: feature, steps },
    sqlSha256: Object.fromEntries(steps.map(step => [step.id, sha256(step.sql)])),
  };
}

async function rows(adapter, sql, binds = {}) {
  const result = await adapter.execute(sql, binds);
  if (!Array.isArray(result?.rows)) throw new Error('Schema adapter must return object rows.');
  return result.rows;
}

async function ownedObject(adapter, name, kind) {
  const bind = { name };
  const local = await rows(adapter, 'SELECT object_type FROM user_objects WHERE object_name = :name AND subobject_name IS NULL', bind);
  const aliases = await rows(adapter, "SELECT synonym_name FROM all_synonyms WHERE owner = 'PUBLIC' AND synonym_name = :name", bind);
  // An index has a separate Oracle namespace. For these dedicated names,
  // a competing object or alias still requires an explicit DBA decision.
  if (aliases.length) return 'incompatible';
  if (!local.length) return 'missing';
  return local.length === 1 && local[0].OBJECT_TYPE === kind ? 'ready' : 'incompatible';
}

async function tableMatches(adapter, step) {
  const bind = { name: step.name };
  const columns = await rows(adapter, `SELECT column_name, data_type, data_length, char_length, char_used, data_precision, data_scale,
    nullable, data_default, default_on_null, identity_column
    FROM user_tab_columns WHERE table_name = :name ORDER BY column_id`, bind);
  if (columns.length !== step.columns.length) return false;
  for (const [position, column] of step.columns.entries()) {
    const row = columns[position];
    if (row.COLUMN_NAME !== column.name || row.NULLABLE !== (column.nullable ? 'Y' : 'N') ||
        row.DEFAULT_ON_NULL !== 'NO' || row.IDENTITY_COLUMN !== 'NO' ||
        normalizeExpression(row.DATA_DEFAULT) !== normalizeExpression(column.default)) return false;
    const number = column.type.match(/^NUMBER\((\d+)\)$/);
    const varchar = column.type.match(/^VARCHAR2\((\d+)\)$/);
    if (number) {
      if (row.DATA_TYPE !== 'NUMBER' || Number(row.DATA_PRECISION) !== Number(number[1]) || row.DATA_SCALE == null || Number(row.DATA_SCALE) !== 0) return false;
    } else if (varchar) {
      const length = column.charUsed === 'B' ? row.DATA_LENGTH : row.CHAR_LENGTH;
      if (row.DATA_TYPE !== 'VARCHAR2' || Number(length) !== Number(varchar[1]) ||
          (column.charUsed && row.CHAR_USED !== column.charUsed)) return false;
    } else if (row.DATA_TYPE !== (column.type === 'TIMESTAMP' ? 'TIMESTAMP(6)' : column.type)) return false;
  }

  const constraints = await rows(adapter, `SELECT c.constraint_name, c.constraint_type, c.status, c.validated, c.deferrable, c.search_condition_vc,
    c.delete_rule, r.table_name AS referenced_table
    FROM user_constraints c LEFT JOIN user_constraints r ON c.r_owner = USER AND r.constraint_name = c.r_constraint_name
    WHERE c.table_name = :name`, bind);
  const keys = await rows(adapter, `SELECT c.constraint_name, c.column_name, r.column_name AS referenced_column
    FROM user_cons_columns c JOIN user_constraints f ON c.constraint_name = f.constraint_name
    LEFT JOIN user_cons_columns r ON f.r_owner = USER AND r.constraint_name = f.r_constraint_name AND r.position = c.position
    WHERE c.table_name = :name ORDER BY c.constraint_name, c.position`, bind);
  const satisfied = new Set();
  for (const row of constraints) {
    const condition = normalizeExpression(row.SEARCH_CONDITION_VC);
    if (row.CONSTRAINT_TYPE === 'C' && step.columns.some(column => !column.nullable && condition === column.name + 'ISNOTNULL')) continue;
    // The historical ledger's inline PK received an Oracle-generated name.
    const expected = step.constraints.find(item => item.type === row.CONSTRAINT_TYPE && (step === ledger || item.name === row.CONSTRAINT_NAME));
    if (!expected || satisfied.has(expected) || row.STATUS !== 'ENABLED' || row.VALIDATED !== 'VALIDATED' || row.DEFERRABLE !== 'NOT DEFERRABLE') return false;
    const key = keys.filter(column => column.CONSTRAINT_NAME === row.CONSTRAINT_NAME);
    if (expected.type === 'C' ? normalizeExpression(expected.expression) !== condition :
      !same(expected.columns, key.map(column => column.COLUMN_NAME))) return false;
    if (expected.type === 'R' && (row.REFERENCED_TABLE !== expected.referencedTable || row.DELETE_RULE !== expected.deleteRule ||
        !same(expected.referencedColumns, key.map(column => column.REFERENCED_COLUMN)))) return false;
    satisfied.add(expected);
  }
  return satisfied.size === step.constraints.length;
}

async function indexMatches(adapter) {
  const bind = { name: index.name };
  const found = await rows(adapter, `SELECT table_owner, table_name, index_type, uniqueness, status, visibility, funcidx_status, USER AS owner_name
    FROM user_indexes WHERE index_name = :name`, bind);
  const [row] = found;
  if (found.length !== 1 || row.TABLE_OWNER !== row.OWNER_NAME || row.TABLE_NAME !== index.table ||
      row.UNIQUENESS !== 'NONUNIQUE' || row.STATUS !== 'VALID' || row.VISIBILITY !== 'VISIBLE' ||
      !['NORMAL', 'FUNCTION-BASED NORMAL'].includes(row.INDEX_TYPE) || row.FUNCIDX_STATUS === 'DISABLED') return false;
  const columns = await rows(adapter, 'SELECT column_position, column_name, descend FROM user_ind_columns WHERE index_name = :name ORDER BY column_position', bind);
  if (columns.length !== index.columns.length) return false;
  for (const [position, name] of index.columns.entries()) {
    const column = columns[position];
    if (Number(column.COLUMN_POSITION) !== position + 1 || column.DESCEND !== index.directions[position]) return false;
    if (column.COLUMN_NAME === name) continue;
    // Oracle represents a descending column using a generated SYS_NC key.
    if (column.DESCEND !== 'DESC' || !/^SYS_NC\d+\$$/.test(column.COLUMN_NAME)) return false;
    const expressions = await rows(adapter, 'SELECT column_expression FROM user_ind_expressions WHERE index_name = :name AND column_position = :position', { ...bind, position: position + 1 });
    const expression = expressions[0]?.COLUMN_EXPRESSION?.trim();
    if (expressions.length !== 1 || (expression !== `"${name}"` && expression !== `SYS_OP_DESCEND("${name}")`)) return false;
  }
  return true;
}

async function inspect(adapter, step) {
  const object = await ownedObject(adapter, step.name, step.kind.toUpperCase());
  if (object !== 'ready') return object;
  if (step.kind === 'table') return await tableMatches(adapter, step) ? 'ready' : 'incompatible';
  if (step.kind === 'index') return await indexMatches(adapter) ? 'ready' : 'incompatible';
  const found = await rows(adapter, 'SELECT increment_by, cycle_flag, max_value FROM user_sequences WHERE sequence_name = :name', { name: step.name });
  return found.length === 1 && Number(found[0].INCREMENT_BY) === 1 && found[0].CYCLE_FLAG === 'N' &&
    Number(found[0].MAX_VALUE) === step.maxValue ? 'ready' : 'incompatible';
}

async function checkOwner(adapter) {
  const [owner] = await rows(adapter, "SELECT USER AS user_name, SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS schema_name FROM dual");
  if (!owner?.USER_NAME || owner.USER_NAME !== owner.SCHEMA_NAME) throw new Error('Connect as the migration schema owner.');
}

async function recorded(adapter, expected) {
  if (await inspect(adapter, ledger) !== 'ready') throw new Error('The historical migration ledger is absent or incompatible.');
  const records = new Map();
  for (const row of await rows(adapter, 'SELECT step_id, checksum FROM n_schema_migrations')) {
    if (!Object.hasOwn(expected, row.STEP_ID) || expected[row.STEP_ID] !== row.CHECKSUM || records.has(row.STEP_ID)) {
      throw new Error('Migration ledger contains an unknown ID or checksum drift.');
    }
    records.set(row.STEP_ID, row.CHECKSUM);
  }
  return records;
}

const lock = "DBMS_UTILITY.GET_HASH_VALUE('NEKOTRIBE_SCHEMA:' || SYS_CONTEXT('USERENV','CURRENT_SCHEMA'), 0, 1073741823)";
export function createKnowledgeDocsMigrator(scope, historical) {
  const catalog = createCatalog(scope, historical);
  const expected = Object.freeze({ ...catalog.migrationChecksums });
  async function checkSchema(adapter) {
    await checkOwner(adapter);
    return checkApplied(adapter);
  }
  async function checkApplied(adapter) {
    const records = await recorded(adapter, expected);
    const result = [];
    for (const step of steps) {
      const physical = await inspect(adapter, step);
      const applied = records.has(step.id);
      result.push({ feature, id: step.id, status: physical === 'ready' && !applied ? 'unrecorded' : physical, recorded: applied });
    }
    return result;
  }
  return {
    catalog,
    planSchema() {
      return [{ feature, steps: steps.map(({ id, kind, name }) => ({ id, kind, name, checksum: expected[id] })) }];
    },
    checkSchema,
    async assertSchemaReady(adapter) {
      if ((await checkSchema(adapter)).some(step => step.status !== 'ready')) throw new SchemaReadinessError();
    },
    async applySchema(adapter) {
      await checkOwner(adapter);
      const binds = { lock_result: { out: 'number' } };
      const acquired = await adapter.execute(`BEGIN :lock_result := DBMS_LOCK.REQUEST(id => ${lock}, lockmode => 6, timeout => 0, release_on_commit => FALSE); END;`, binds);
      if (acquired?.outBinds?.lock_result !== 0) throw new Error('Cannot acquire schema migration session lock.');
      try {
        if (await ownedObject(adapter, 'N_GROUPS', 'TABLE') !== 'ready') throw new Error('The current schema lacks an unambiguous group table.');
        const before = await checkApplied(adapter);
        // Previous successful steps must form a prefix. A DDL/ledger gap or an
        // already existing sequence requires administrator reconciliation.
        let missing = false;
        for (const step of before) {
          if (step.recorded ? missing || step.status !== 'ready' : step.status !== 'missing') {
            throw new Error(`Incompatible B2.3 migration state: ${step.id}`);
          }
          if (!step.recorded) missing = true;
        }
        const applied = [];
        for (const [position, step] of steps.entries()) {
          if (before[position].recorded) continue;
          if (step === sequence) {
            const [result] = await rows(adapter, 'SELECT MAX(doc_id) AS max_id FROM n_group_knowledge_docs');
            // The fixed START WITH 1 is safe only before a document ID exists.
            if (result?.MAX_ID !== null) throw new Error('Existing document IDs require administrator sequence reconciliation.');
          }
          await adapter.execute(step.sql);
          if (await inspect(adapter, step) !== 'ready') throw new Error(`Migration verification failed: ${step.id}`);
          await adapter.execute('INSERT INTO n_schema_migrations (step_id, checksum) VALUES (:step_id, :checksum)', {
            step_id: step.id, checksum: expected[step.id],
          });
          applied.push(step.id);
        }
        return { steps: steps.length, applied };
      } finally {
        const released = await adapter.execute(`BEGIN :lock_result := DBMS_LOCK.RELEASE(id => ${lock}); END;`, binds);
        if (released?.outBinds?.lock_result !== 0) throw new Error('Schema migration session lock release failed.');
      }
    },
  };
}
