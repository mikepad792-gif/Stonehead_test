// A small stand-in for the supabase-js query builder and rpc(), backed by PGlite, so the memory
// writers in lib/ can run end to end against the real migrations in tests. It covers only what
// lib/segmentMemory.js, lib/dreamMemory.js, lib/userFacts.js and lib/sessionMemory.js use.

const SETOF = new Set(["open_segment", "threads_to_summarize", "match_memories", "users_to_dream"]);

function lit(v) {
  // Arrays of scalars go in as Postgres array literals; arrays of objects (jsonb, as
  // supabase-js sends them) and objects as JSON.
  if (Array.isArray(v) && v.some((x) => x && typeof x === "object")) return JSON.stringify(v);
  if (Array.isArray(v)) {
    return "{" + v.map((x) => (x === null ? "NULL" : '"' + String(x).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"')).join(",") + "}";
  }
  if (v && typeof v === "object" && !(v instanceof Date)) return JSON.stringify(v);
  return v;
}

// supabase-js hands back timestamps as ISO strings, not Dates.
function plain(rows) {
  return rows.map((r) => {
    const o = {};
    for (const [k, v] of Object.entries(r)) o[k] = v instanceof Date ? v.toISOString() : v;
    return o;
  });
}

export function pgliteSupabase(db) {
  function from(table) {
    let op = "select", cols = "*", payload = null, returning = null, countHead = false;
    const where = [], params = [], orders = [];
    let limit = null, single = false;
    const p = (v) => { params.push(lit(v)); return `$${params.length}`; };
    const run = async () => {
      let sql;
      const w = where.length ? ` where ${where.join(" and ")}` : "";
      if (op === "select") {
        sql = countHead ? `select count(*)::int as n from public.${table}${w}`
          : `select ${cols} from public.${table}${w}` +
            (orders.length ? ` order by ${orders.join(", ")}` : "") + (limit !== null ? ` limit ${limit}` : "");
      } else if (op === "insert") {
        const rows = Array.isArray(payload) ? payload : [payload];
        const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
        const values = rows.map((r) => `(${keys.map((k) => (k in r ? p(r[k]) : "default")).join(", ")})`).join(", ");
        sql = `insert into public.${table} (${keys.join(", ")}) values ${values} returning ${returning || "*"}`;
      } else if (op === "update") {
        const sets = Object.entries(payload).map(([k, v]) => `${k} = ${p(v)}`).join(", ");
        sql = `update public.${table} set ${sets}${w} returning *`;
      } else if (op === "delete") {
        sql = `delete from public.${table}${w}`;
      }
      try {
        const res = await db.query(sql, params);
        if (countHead) return { data: null, count: res.rows[0].n, error: null };
        const data = op === "delete" ? null : plain(res.rows);
        if (single) return { data: data?.[0] || null, error: data?.[0] ? null : { message: "no rows" } };
        return { data, error: null, count: data?.length ?? null };
      } catch (e) {
        return { data: null, error: { message: e.message } };
      }
    };
    const b = {
      select(c = "*", opts = {}) {
        if (op === "insert") { returning = c; return b; }
        cols = c; if (opts.head && opts.count) countHead = true; return b;
      },
      insert(v) { op = "insert"; payload = v; return b; },
      update(v) { op = "update"; payload = v; return b; },
      delete() { op = "delete"; return b; },
      eq(c, v) { where.push(`${c} = ${p(v)}`); return b; },
      neq(c, v) { where.push(`${c} <> ${p(v)}`); return b; },
      gt(c, v) { where.push(`${c} > ${p(v)}`); return b; },
      gte(c, v) { where.push(`${c} >= ${p(v)}`); return b; },
      lt(c, v) { where.push(`${c} < ${p(v)}`); return b; },
      lte(c, v) { where.push(`${c} <= ${p(v)}`); return b; },
      is(c, v) { where.push(v === null ? `${c} is null` : `${c} is ${v}`); return b; },
      in(c, vs) { where.push(`${c} = any(${p(vs)})`); return b; },
      order(c, o = {}) { orders.push(`${c} ${o.ascending === false ? "desc" : "asc"}`); return b; },
      limit(n) { limit = n; return b; },
      single() { single = true; return run(); },
      maybeSingle() { single = true; return run().then((r) => ({ ...r, error: null })); },
      then(res, rej) { return run().then(res, rej); },
    };
    return b;
  }

  async function rpc(fn, args = {}) {
    const params = [];
    const named = Object.entries(args).map(([k, v]) => { params.push(lit(v)); return `${k} => $${params.length}`; });
    const call = `public.${fn}(${named.join(", ")})`;
    try {
      if (SETOF.has(fn)) return { data: plain((await db.query(`select * from ${call}`, params)).rows), error: null };
      return { data: plain((await db.query(`select ${call} as v`, params)).rows)[0].v, error: null };
    } catch (e) {
      return { data: null, error: { message: e.message } };
    }
  }

  return { from, rpc };
}
