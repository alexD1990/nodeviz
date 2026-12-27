'use strict';

const path = require('path');
const {
  parseModel,
  parseSnapshotBlocks,
  readPathList,
  readModelMaterializations,
  readYamlModelVersions,
  readYamlSnapshotNames,
  parseYamlSnapshot,
} = require('./parser');

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.venv', 'venv', 'env', 'dbt_packages', 'dbt_modules',
  'target', 'logs', '__pycache__', '.idea', '.vscode',
]);

const toPosix = (p) => p.split(path.sep).join('/');

/**
 * Finds every dbt_project.yml under the given workspace roots (max depth 3).
 * Returns absolute project root paths, shallowest first.
 */
function findProjectRoots(workspaceRoots, io, maxDepth = 3) {
  const found = [];
  for (const wsRoot of workspaceRoots) {
    const queue = [{ dir: wsRoot, depth: 0 }];
    while (queue.length) {
      const { dir, depth } = queue.shift();
      if (io.exists(path.join(dir, 'dbt_project.yml'))) {
        found.push(dir);
        continue; // nested projects inside a project are packages, not roots
      }
      if (depth >= maxDepth) continue;
      for (const e of io.listDir(dir)) {
        if (e.isDir && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) {
          queue.push({ dir: path.join(dir, e.name), depth: depth + 1 });
        }
      }
    }
  }
  return found;
}

/**
 * Resolves a configured folder name against what is really on disk.
 * Forgiving about case and about "model" vs "models" (and "seed" vs "seeds").
 */
function resolveFolder(root, name, io) {
  const direct = path.join(root, name);
  if (io.isDir(direct)) return { rel: toPosix(name), abs: direct, exists: true };

  const lower = name.toLowerCase().replace(/\/+$/, '');
  const variants = new Set([lower]);
  if (lower.endsWith('s')) variants.add(lower.slice(0, -1));
  else variants.add(lower + 's');

  const parent = path.dirname(direct);
  const entries = io.listDir(parent).filter((e) => e.isDir);
  for (const v of variants) {
    const hit = entries.find((e) => e.name.toLowerCase() === path.basename(v));
    if (hit) {
      const abs = path.join(parent, hit.name);
      return { rel: toPosix(path.relative(root, abs)), abs, exists: true };
    }
  }
  return { rel: toPosix(name), abs: direct, exists: false };
}

function readConfig(root, io) {
  const ymlPath = path.join(root, 'dbt_project.yml');
  const yml = io.readText(ymlPath);
  const hasProject = yml !== null;
  const text = yml || '';
  const nameMatch = /^name\s*:\s*['"]?([\w-]+)/m.exec(text);
  const modelNames = readPathList(text, 'model-paths') || readPathList(text, 'source-paths') || ['models'];
  const seedNames = readPathList(text, 'seed-paths') || readPathList(text, 'data-paths') || ['seeds'];
  const snapshotNames = readPathList(text, 'snapshot-paths') || ['snapshots'];
  const projectName = nameMatch ? nameMatch[1] : path.basename(root);
  return {
    root,
    hasProject,
    projectName,
    modelDirs: modelNames.map((n) => resolveFolder(root, n, io)),
    seedDirs: seedNames.map((n) => resolveFolder(root, n, io)),
    snapshotDirs: snapshotNames.map((n) => resolveFolder(root, n, io)),
    materializations: readModelMaterializations(text, projectName),
  };
}

/**
 * The materialization dbt_project.yml gives a model in `folder` (e.g. 'marts/finance',
 * relative to its model path): the deepest matching folder setting wins. Null when
 * the project sets none. A config() in the file itself wins over this.
 */
function folderMaterialization(cfg, folder) {
  const parts = folder ? folder.split('/') : [];
  let best = null;
  for (const m of (cfg && cfg.materializations) || []) {
    if (m.path.length > parts.length || !m.path.every((p, i) => p === parts[i])) continue;
    if (!best || m.path.length >= best.path.length) best = m;
  }
  return best ? best.materialized : null;
}

/**
 * Reads target/manifest.json when it exists and is readable. It lists models,
 * snapshots and seeds dbt knows about, including package models and versioned
 * models that are not obvious from the files on disk. Returns null otherwise.
 */
function readManifest(root, io) {
  const raw = io.readText(path.join(root, 'target', 'manifest.json'));
  if (!raw) return null;
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const names = new Set();
  const snapshots = new Set();
  const nodes = data.nodes && typeof data.nodes === 'object' && !Array.isArray(data.nodes) ? data.nodes : {};
  for (const node of Object.values(nodes)) {
    if (!node || typeof node !== 'object') continue;
    const rt = node.resource_type;
    if (rt !== 'model' && rt !== 'snapshot' && rt !== 'seed') continue;
    const name = typeof node.name === 'string' ? node.name : null;
    if (!name) continue;
    names.add(name);
    if (rt === 'snapshot') snapshots.add(name);
  }
  return { names, snapshots };
}

function walk(dir, io, onFile, onDir, relBase = '') {
  for (const e of io.listDir(dir)) {
    if (e.name.startsWith('.')) continue;
    const abs = path.join(dir, e.name);
    const rel = relBase ? relBase + '/' + e.name : e.name;
    if (e.isDir) {
      if (SKIP_DIRS.has(e.name)) continue;
      if (onDir) onDir(rel);
      walk(abs, io, onFile, onDir, rel);
    } else {
      onFile(abs, rel, e.name);
    }
  }
}

/** Scans models, seeds and snapshots. Pure apart from io reads. */
function scanProject(cfg, io) {
  const models = new Map();
  const duplicates = [];
  const folders = new Set();
  const aliases = new Map();
  const versionedBases = new Set();
  const yamlSnapshotDefs = [];
  const manifest = readManifest(cfg.root, io);
  const manifestNames = manifest ? manifest.names : new Set();

  const modelFiles = [];
  for (const md of cfg.modelDirs) {
    if (!md.exists) continue;
    walk(md.abs, io, (abs, rel, name) => {
      const ext = path.extname(name).toLowerCase();
      if (ext === '.yml' || ext === '.yaml') {
        const text = io.readText(abs) || '';
        for (const [base, versions] of readYamlModelVersions(text)) {
          if (versions.length) versionedBases.add(base);
        }
        for (const snap of readYamlSnapshotNames(text)) yamlSnapshotDefs.push({ name: snap, abs, rel, text });
        return;
      }
      if (ext !== '.sql' && ext !== '.py') return;
      modelFiles.push({ abs, rel, name, md });
    }, (relDir) => folders.add(md.rel + '\u0000' + relDir));
  }

  const rawModelNames = new Set(modelFiles.map((f) => f.name.slice(0, -path.extname(f.name).length)));
  const chosenVersion = new Map();
  for (const f of modelFiles) {
    const ext = path.extname(f.name).toLowerCase();
    const rawName = f.name.slice(0, -ext.length);
    const vm = /^(.+)_v([0-9]+)$/.exec(rawName);
    let modelName = rawName;
    let version = null;
    if (vm) {
      const base = vm[1];
      // A file such as orders_v1.sql is a versioned model unless an unversioned
      // orders.sql exists beside it without a YAML versions: declaration.
      if (versionedBases.has(base) || !rawModelNames.has(base)) {
        modelName = base;
        version = Number(vm[2]);
      }
    }
    const text = io.readText(f.abs) || '';
    const parsed = parseModel(text, ext === '.py');
    const folder = f.rel.includes('/') ? f.rel.slice(0, f.rel.lastIndexOf('/')) : '';
    const entry = {
      name: modelName,
      kind: 'model',
      abs: f.abs,
      rel: toPosix(path.relative(cfg.root, f.abs)),
      modelDir: f.md.rel,
      folder,
      group: folder ? folder.split('/')[0] : '',
      language: ext === '.py' ? 'python' : 'sql',
      ...parsed,
    };
    // config() in the file wins; otherwise the folder default from dbt_project.yml.
    entry.materializedFrom = entry.materialized ? 'file' : null;
    if (!entry.materialized) {
      entry.materialized = folderMaterialization(cfg, folder);
      if (entry.materialized) entry.materializedFrom = 'project';
    }
    if (version !== null) aliases.set(rawName, modelName);
    if (models.has(modelName)) {
      const prev = chosenVersion.get(modelName);
      if (version !== null && typeof prev === 'number') {
        if (version <= prev) continue;
        models.set(modelName, entry);
        chosenVersion.set(modelName, version);
        continue;
      }
      duplicates.push(entry.rel);
      continue;
    }
    models.set(modelName, entry);
    if (version !== null) chosenVersion.set(modelName, version);
  }

  const seeds = new Map();
  for (const sd of cfg.seedDirs) {
    if (!sd.exists) continue;
    walk(sd.abs, io, (abs, rel, name) => {
      if (!name.toLowerCase().endsWith('.csv')) return;
      const seedName = name.slice(0, -4);
      if (!seeds.has(seedName)) {
        seeds.set(seedName, { name: seedName, kind: 'seed', abs, rel: toPosix(path.relative(cfg.root, abs)) });
      }
    });
  }

  const snapshots = new Map();
  for (const sd of cfg.snapshotDirs) {
    if (!sd.exists) continue;
    walk(sd.abs, io, (abs, rel, name) => {
      const lower = name.toLowerCase();
      if (lower.endsWith('.yml') || lower.endsWith('.yaml')) {
        const text = io.readText(abs) || '';
        for (const snap of readYamlSnapshotNames(text)) yamlSnapshotDefs.push({ name: snap, abs, rel, text });
        return;
      }
      if (!lower.endsWith('.sql')) return;
      for (const block of parseSnapshotBlocks(io.readText(abs) || '')) {
        if (!snapshots.has(block.name)) {
          snapshots.set(block.name, {
            ...block, kind: 'snapshot', abs, rel: toPosix(path.relative(cfg.root, abs)),
          });
        }
      }
    });
  }
  for (const def of yamlSnapshotDefs) {
    if (snapshots.has(def.name)) continue;
    snapshots.set(def.name, {
      name: def.name,
      kind: 'snapshot',
      abs: def.abs,
      rel: toPosix(path.relative(cfg.root, def.abs)),
      ...parseYamlSnapshot(def.text),
    });
  }

  const folderList = [...folders].sort().map((key) => {
    const [modelDir, folder] = key.split('\u0000');
    return { modelDir, folder };
  });
  return { models, seeds, snapshots, duplicates, folders: folderList, aliases, manifestNames };
}

module.exports = { findProjectRoots, resolveFolder, readConfig, scanProject, folderMaterialization, toPosix };
