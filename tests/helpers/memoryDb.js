/** A tiny in-memory stand-in for the Supabase client: real filters, updates and inserts, so tests assert on stored rows. */
const memoryDb = (tables) => {
  const removed = [];
  const uploads = [];
  const from = (name) => {
    tables[name] ||= [];
    const filters = [];
    let op = 'select';
    let value = null;
    let max = Infinity;
    const run = () => {
      if (op === 'insert') {
        const rows = (Array.isArray(value) ? value : [value]).map((row) => ({ id: `${name}-${tables[name].length + 1}`, ...row }));
        tables[name].push(...rows);
        return rows;
      }
      const hits = tables[name].filter((row) => filters.every((match) => match(row)));
      if (op === 'update') hits.forEach((row) => Object.assign(row, value));
      if (op === 'delete') tables[name] = tables[name].filter((row) => !hits.includes(row));
      return hits.slice(0, max).map((row) => structuredClone(row));
    };
    const query = {
      select: () => query, order: () => query,
      limit: (n) => { max = n; return query; },
      eq: (column, expected) => { filters.push((row) => row[column] === expected); return query; },
      is: (column, expected) => { filters.push((row) => (row[column] ?? null) === expected); return query; },
      not: (column, _operator, expected) => { filters.push((row) => (row[column] ?? null) !== expected); return query; },
      in: (column, list) => { filters.push((row) => list.includes(row[column])); return query; },
      insert: (row) => { op = 'insert'; value = row; return query; },
      update: (patch) => { op = 'update'; value = patch; return query; },
      delete: () => { op = 'delete'; return query; },
      maybeSingle: async () => ({ data: run()[0] || null, error: null }),
      single: async () => ({ data: run()[0] || null, error: null }),
      then: (resolve, reject) => Promise.resolve().then(() => ({ data: run(), error: null })).then(resolve, reject),
    };
    return query;
  };
  const storage = { from: (bucket) => ({
    async upload(path) { uploads.push(path); return { error: null }; },
    async createSignedUrl(path) { return { data: { signedUrl: `https://example.supabase.co/storage/v1/object/sign/${bucket}/${path}?token=t` }, error: null }; },
    async remove(paths) { removed.push(...paths); return { error: null }; },
  }) };
  return { from, storage, tables, removed, uploads };
};

module.exports = { memoryDb };
