// In-memory stand-in for the PostgREST query builder: enough of select/insert/update/delete and the
// filters the budget controllers chain. Every write is appended to `log` so tests can assert on it.
const { randomUUID } = require('node:crypto');

// Embedded selects the controllers use: `<alias>:<table>(...)` or `<table>(...)` on the parent table.
const RELATIONS = {
  detailed_proposals: { concept_proposals: 'concept_proposal_id' },
  users: { departments: 'department_id' },
};

const createFakeDb = (seed = {}) => {
  const tables = structuredClone(seed);
  const log = [];
  const hooks = { beforeUpdate: null };
  const rowsOf = (table) => (tables[table] ||= []);

  const embed = (table, columns, row) => {
    const out = { ...row };
    for (const [, alias, name] of String(columns || '').matchAll(/(?:(\w+):)?(\w+)\(/g)) {
      // `<table>(...)` names the related table; `<alias>:<fk column>(...)` names the foreign key instead.
      const relations = Object.entries(RELATIONS[table] || {});
      const [target, fk] = relations.find(([t]) => t === name) || relations.find(([, column]) => column === name) || [];
      if (fk) out[alias || name] = rowsOf(target).find((r) => r.id === row[fk]) || null;
    }
    return out;
  };

  const from = (table) => {
    const state = { op: 'select', filters: [], columns: '*', returning: false, order: null, limit: null, payload: null };
    const matches = (row) => state.filters.every((f) => f(row));
    const run = () => {
      const matched = rowsOf(table).filter(matches);
      if (state.op === 'insert') {
        const now = new Date().toISOString();
        const inserted = [].concat(state.payload).map((r) => ({ id: randomUUID(), created_at: now, ...r }));
        rowsOf(table).push(...inserted);
        log.push({ op: 'insert', table, rows: inserted });
        return state.returning ? inserted.map((r) => ({ ...r })) : null;
      }
      if (state.op === 'update') {
        if (hooks.beforeUpdate) hooks.beforeUpdate(table, tables);
        const hit = rowsOf(table).filter(matches);
        hit.forEach((r) => Object.assign(r, state.payload));
        log.push({ op: 'update', table, patch: state.payload, count: hit.length });
        return state.returning ? hit.map((r) => ({ ...r })) : null;
      }
      if (state.op === 'delete') {
        tables[table] = rowsOf(table).filter((r) => !matches(r));
        log.push({ op: 'delete', table, count: matched.length });
        return null;
      }
      let rows = matched.map((r) => embed(table, state.columns, r));
      if (state.order) {
        const { column, ascending } = state.order;
        rows.sort((a, b) => (a[column] > b[column] ? 1 : a[column] < b[column] ? -1 : 0) * (ascending ? 1 : -1));
      }
      if (state.limit !== null) rows = rows.slice(0, state.limit);
      return rows;
    };
    const many = () => ({ data: run(), error: null });
    const query = {
      select: (columns = '*') => { if (state.op === 'select') state.columns = columns; else state.returning = true; return query; },
      insert: (payload) => { state.op = 'insert'; state.payload = payload; return query; },
      update: (payload) => { state.op = 'update'; state.payload = payload; return query; },
      delete: () => { state.op = 'delete'; return query; },
      eq: (c, v) => { state.filters.push((r) => r[c] === v); return query; },
      neq: (c, v) => { state.filters.push((r) => r[c] !== v); return query; },
      is: (c, v) => { state.filters.push((r) => (r[c] ?? null) === v); return query; },
      in: (c, vs) => { state.filters.push((r) => vs.includes(r[c])); return query; },
      ilike: (c, v) => { state.filters.push((r) => String(r[c]).toLowerCase() === String(v).toLowerCase()); return query; },
      order: (column, { ascending = true } = {}) => { state.order = { column, ascending }; return query; },
      limit: (n) => { state.limit = n; return query; },
      maybeSingle: async () => {
        const data = run();
        if (Array.isArray(data) && data.length > 1) return { data: null, error: { message: `${table}: multiple rows for maybeSingle` } };
        return { data: Array.isArray(data) ? data[0] ?? null : data, error: null };
      },
      single: async () => {
        const data = run();
        if (!Array.isArray(data) || data.length !== 1) return { data: null, error: { message: `${table}: single expected one row` } };
        return { data: data[0], error: null };
      },
      then: (resolve, reject) => Promise.resolve().then(many).then(resolve, reject),
    };
    return query;
  };

  return { from, tables, log, hooks };
};

module.exports = { createFakeDb };
