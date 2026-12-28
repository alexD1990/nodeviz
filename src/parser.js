'use strict';

/**
 * Reads dependencies out of dbt model files (.sql and .py) without running dbt.
 * Handles ref('m'), ref('pkg', 'm'), ref('m', v=2), source('s', 't'),
 * dbt.ref("m") / dbt.source("s", "t") in Python models, and config(materialized=...).
 */

/**
 * Removes Jinja comments, SQL block comments and SQL `--` line comments, while
 * leaving `--`, `/*` and `{#` inside quoted SQL string literals alone.
 */
function stripComments(text) {
  const s = String(text || '');
  let out = '';
  let i = 0;
  const n = s.length;
  while (i < n) {
    const c = s[i];
    const d = s[i + 1];
    if (c === '{' && d === '#') {
      const end = s.indexOf('#}', i + 2);
      out += ' ';
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (c === '/' && d === '*') {
      const end = s.indexOf('*/', i + 2);
      out += ' ';
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (c === '-' && d === '-') {
      let j = i + 2;
      while (j < n && s[j] !== '\n' && s[j] !== '\r') j++;
      out += ' ';
      i = j;
      continue;
    }
    if (c === "'" || c === '"') {
      const q = c;
      out += c;
      i++;
      while (i < n) {
        const ch = s[i];
        if (ch === '\\' && i + 1 < n) {
          out += ch + s[i + 1];
          i += 2;
          continue;
        }
        if (ch === q) {
          if (s[i + 1] === q) {
            out += q + q;
            i += 2;
            continue;
          }
          out += ch;
          i++;
          break;
        }
        out += ch;
        i++;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const REF_RE = /\bref\s*\(\s*(['"])([^'"]+)\1\s*(?:,\s*(['"])([^'"]+)\3)?/g;
const SOURCE_RE = /\bsource\s*\(\s*(['"])([^'"]+)\1\s*,\s*(['"])([^'"]+)\3/g;
const MATERIALIZED_RE = /materialized\s*=\s*(['"])(\w+)\1/;
const SNAPSHOT_RE = /\{%-?\s*snapshot\s+(\w+)\s*-?%\}/g;

/** Collects ref(source) and source() calls from comment-free SQL/Jinja text. */
function collectDeps(clean) {
  const refs = new Set();
  const sources = new Set();
  const packageRefs = [];
  const seenPackages = new Set();
  let m;
  REF_RE.lastIndex = 0;
  while ((m = REF_RE.exec(clean))) {
    // Two positional strings means ref('package', 'model').
    const name = m[4] ? m[4] : m[2];
    refs.add(name);
    if (m[4] && !seenPackages.has(m[2] + '\u0000' + m[4])) {
      seenPackages.add(m[2] + '\u0000' + m[4]);
      packageRefs.push({ package: m[2], name: m[4] });
    }
  }
  SOURCE_RE.lastIndex = 0;
  while ((m = SOURCE_RE.exec(clean))) sources.add(m[2] + '.' + m[4]);
  return { refs: [...refs], sources: [...sources], packageRefs };
}

const JINJA_LIST_ITEM = /(['"])((?:\\.|(?!\1)[\s\S])*?)\1/g;

/** Extracts string items from a Jinja list literal such as ['a', "b"]. */
function listItems(expr) {
  const m = /^\s*[\[(]([\s\S]*)[\])]\s*$/.exec(expr);
  if (!m) return null;
  const items = [];
  JINJA_LIST_ITEM.lastIndex = 0;
  let hit;
  while ((hit = JINJA_LIST_ITEM.exec(m[1]))) items.push(hit[2].replace(/\\(['"\\])/g, '$1'));
  return items.length ? items : null;
}

/** Replaces a bare loop variable inside ref()/source() arguments with a string item. */
function expandLoopBody(body, varName, item) {
  const lit = `'${String(item).replace(/'/g, "''")}'`;
  return body.replace(/\b(ref|source)\s*\(([^)]*)\)/gi, (_, fn, args) => {
    let out = '';
    let i = 0;
    while (i < args.length) {
      const ch = args[i];
      if (ch === "'" || ch === '"') {
        const q = ch;
        out += ch;
        i++;
        while (i < args.length) {
          out += args[i];
          if (args[i] === '\\' && i + 1 < args.length) {
            i++;
            out += args[i];
            i++;
            continue;
          }
          if (args[i] === q) {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(args.slice(i));
      if (id) {
        out += id[0] === varName ? lit : id[0];
        i += id[0].length;
        continue;
      }
      out += ch;
      i++;
    }
    return `${fn}(${out})`;
  });
}

/**
 * Expands simple Jinja for-loops over list literals (or lists assigned with
 * `{% set %}'), so `{% for t in ['a', 'b'] %}{{ ref(t) }}{% endfor %}` becomes
 * static ref('a') / ref('b') calls for the dependency scanner.
 */
function expandJinjaLoops(text) {
  let out = String(text || '');
  const sets = new Map();
  const SET_RE = /\{%-?\s*set\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\[[^\]]*\]|\([^)]*\))\s*-?%\}/g;
  let sm;
  while ((sm = SET_RE.exec(out))) {
    const items = listItems(sm[2]);
    if (items) sets.set(sm[1], items);
  }
  const FOR_RE = /\{%-?\s*for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([A-Za-z_][A-Za-z0-9_]*|\[[^\]]*\]|\([^)]*\))\s*-?%\}([\s\S]*?)\{%-?\s*endfor\s*-?%\}/g;
  for (let pass = 0; pass < 10; pass++) {
    let changed = false;
    out = out.replace(FOR_RE, (whole, varName, expr, body) => {
      const items = /^[A-Za-z_]/.test(expr.trim()) ? sets.get(expr.trim()) : listItems(expr);
      if (!items || !items.length) return whole;
      changed = true;
      return items.map((item) => expandLoopBody(body, varName, item)).join('\n');
    });
    if (!changed) break;
  }
  return out;
}

function parseModel(text, isPython = false) {
  const clean = isPython ? String(text || '').replace(/#[^\n]*/g, ' ') : stripComments(text);
  const deps = collectDeps(isPython ? clean : expandJinjaLoops(clean));
  const mat = MATERIALIZED_RE.exec(clean);
  return {
    ...deps,
    materialized: mat ? mat[2] : null,
  };
}

function parseSnapshots(text) {
  const out = [];
  const clean = stripComments(text);
  let m;
  SNAPSHOT_RE.lastIndex = 0;
  while ((m = SNAPSHOT_RE.exec(clean))) out.push(m[1]);
  return out;
}

/** Splits a snapshot file into named blocks so each snapshot gets its own refs. */
function parseSnapshotBlocks(text) {
  const blocks = [];
  const re = /\{%-?\s*snapshot\s+(\w+)\s*-?%\}([\s\S]*?)\{%-?\s*endsnapshot\s*-?%\}/g;
  let m;
  while ((m = re.exec(text))) {
    blocks.push({ name: m[1], ...parseModel(m[2]) });
  }
  return blocks;
}

/** Minimal YAML reader for a top-level list key such as model-paths. */
function readPathList(yml, key) {
  const inline = new RegExp('^' + key + '\\s*:\\s*\\[([^\\]]*)\\]', 'm').exec(yml);
  if (inline) {
    return inline[1]
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
  }
  const block = new RegExp('^' + key + '\\s*:[ \\t]*\\r?\\n((?:[ \\t]+-[^\\n]*\\r?\\n?)+)', 'm').exec(yml);
  if (block) {
    return block[1]
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*-\s*/, '').replace(/#.*$/, '').trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
  }
  return null;
}

/**
 * Reads `models:` entries in a schema .yml that declare `versions:`, e.g.
 *
 *   models:
 *     - name: orders
 *       versions:
 *         - v: 1
 *         - v: 2
 *
 * Returns a Map of model name → version strings (an empty list when the entry
 * has versions: but no readable version numbers).
 */
function readYamlModelVersions(yml) {
  const lines = String(yml || '').split(/\r?\n/);
  const out = new Map();
  let inModels = false;
  let current = null;
  let currentIndent = -1;
  for (const raw of lines) {
    const line = raw.replace(/\s+#.*$/, '');
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.length - line.trimStart().length;
    const trim = line.trim();
    if (indent === 0) {
      inModels = /^models\s*:\s*$/.test(trim);
      current = null;
      currentIndent = -1;
      continue;
    }
    if (!inModels) continue;
    const item = /^(\s*)-\s*(.*)$/.exec(line);
    if (item) {
      const itemIndent = item[1].length;
      const content = item[2].trim();
      const nm = /^name\s*:\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/.exec(content);
      if (nm) {
        current = nm[1];
        currentIndent = itemIndent;
        if (!out.has(current)) out.set(current, []);
        continue;
      }
      if (current && itemIndent > currentIndent) {
        const vv = /^v\s*:\s*['"]?([0-9]+)['"]?/.exec(content);
        if (vv) out.get(current).push(vv[1]);
      }
      continue;
    }
    const kv = /^(\s*)['"]?([^'":#][^':#]*?)['"]?\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const keyIndent = kv[1].length;
    const key = kv[2].trim();
    const value = kv[3].trim();
    if (key === 'versions' && current && keyIndent > currentIndent) {
      const inline = /^\[([^\]]*)\]/.exec(value);
      if (inline) {
        for (const v of inline[1].split(',')) {
          const t = v.trim().replace(/^['"]|['"]$/g, '');
          if (/^[0-9]+$/.test(t)) out.get(current).push(t);
        }
      }
    }
  }
  return out;
}

/**
 * Reads snapshot names defined in a schema .yml:
 *
 *   snapshots:
 *     - name: orders_snapshot
 *
 * Also understands the mapping form `snapshots:\n  orders_snapshot: ...`.
 */
function readYamlSnapshotNames(yml) {
  const lines = String(yml || '').split(/\r?\n/);
  const out = [];
  let inSnapshots = false;
  let firstIndent = -1;
  for (const raw of lines) {
    const line = raw.replace(/\s+#.*$/, '');
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.length - line.trimStart().length;
    const trim = line.trim();
    if (indent === 0) {
      inSnapshots = /^snapshots\s*:\s*$/.test(trim);
      firstIndent = -1;
      continue;
    }
    if (!inSnapshots) continue;
    if (firstIndent < 0) firstIndent = indent;
    const listed = /^\s*-\s*name\s*:\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/.exec(line);
    if (listed) {
      out.push(listed[1]);
      continue;
    }
    if (indent === firstIndent && !/^\s*-/.test(line)) {
      const mapped = /^\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*:/.exec(line);
      if (mapped) out.push(mapped[1]);
    }
  }
  return out;
}

/** Reads ref()/source() calls from a YAML snapshot definition (e.g. relation: ref('orders')). */
function parseYamlSnapshot(yml) {
  const text = String(yml || '')
    .split(/\r?\n/)
    .filter((l) => !/^\s*#/.test(l))
    .map((l) => l.replace(/\s+#.*$/, ''))
    .join('\n');
  return collectDeps(text);
}

/**
 * Folder defaults for `materialized` from the `models:` block of dbt_project.yml:
 *
 *   models:
 *     shop:                     # the project's own name
 *       +materialized: view     # → { path: [], materialized: 'view' }
 *       marts:
 *         +materialized: table  # → { path: ['marts'], materialized: 'table' }
 *
 * `materialized:` without the + counts too. Keys under other names (packages)
 * are skipped, as are settings nested under other config keys (+meta: ...).
 * Paths are folders inside the model path. Minimal, indentation-based YAML.
 */
function readModelMaterializations(yml, projectName) {
  const lines = String(yml || '').split(/\r?\n/);
  const start = lines.findIndex((l) => /^models\s*:\s*(#.*)?$/.test(l));
  if (start < 0) return [];
  const out = [];
  const stack = []; // { indent, key, folder }
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i].replace(/\s+#.*$/, '');
    if (!line.trim() || /^\s*#/.test(line) || /^\s*-/.test(line)) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) break; // the next top-level key
    const m = /^\s*(['"]?)([^'":#][^:]*?)\1\s*:\s*(.*)$/.exec(line);
    if (!m) continue; // list items and anything else this reader does not need
    const key = m[2].trim();
    const value = m[3].trim().replace(/^['"]|['"]$/g, '');
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    if (!value) {
      stack.push({ indent, key, folder: !key.startsWith('+') && key !== 'config' });
      continue;
    }
    const plain = /^\w+$/.test(value); // skips Jinja such as "{{ 'table' if ... }}"
    if ((key === '+materialized' || key === 'materialized') && plain && stack.length && stack.every((s) => s.folder)) {
      if (stack[0].key !== projectName) continue;
      out.push({ path: stack.slice(1).map((s) => s.key), materialized: value });
    }
  }
  return out;
}

module.exports = {
  parseModel,
  parseSnapshots,
  parseSnapshotBlocks,
  readPathList,
  readModelMaterializations,
  readYamlModelVersions,
  readYamlSnapshotNames,
  parseYamlSnapshot,
  stripComments,
  expandJinjaLoops,
};
