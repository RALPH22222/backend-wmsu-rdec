#!/usr/bin/env node
/**
 * Fails if a route under src/routes/** has no recognized auth guard
 * (requireAuth, requireAuthWithoutCallWindow, requireRole, requireRpduHead)
 * applied to it and isn't listed in scripts/public-routes-allowlist.json.
 *
 * This exists so a newly added route can't silently ship unauthenticated:
 * CI fails instead of relying on someone remembering to write a test for it.
 */
const fs = require('fs');
const path = require('path');
const acorn = require('acorn');
const walk = require('acorn-walk');

const ROUTES_DIR = path.join(__dirname, '..', 'src', 'routes');
const ALLOWLIST_PATH = path.join(__dirname, 'public-routes-allowlist.json');
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all']);
const GUARD_NAMES = new Set(['requireAuth', 'requireAuthWithoutCallWindow', 'requireRole', 'requireRpduHead']);

function listRouteFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listRouteFiles(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function isRouterCallee(node, routerNames) {
  return node.type === 'MemberExpression'
    && node.object.type === 'Identifier'
    && routerNames.has(node.object.name);
}

// Resolves whether a single call argument is (or references) a known auth guard.
function argHasGuard(arg, arrayVars) {
  if (!arg) return false;
  if (arg.type === 'Identifier') {
    if (GUARD_NAMES.has(arg.name)) return true;
    const arr = arrayVars.get(arg.name);
    return arr ? arr.some((el) => argHasGuard(el, arrayVars)) : false;
  }
  if (arg.type === 'CallExpression' && arg.callee.type === 'Identifier') {
    return GUARD_NAMES.has(arg.callee.name);
  }
  if (arg.type === 'SpreadElement') {
    return argHasGuard(arg.argument, arrayVars);
  }
  return false;
}

function checkFile(file) {
  const source = fs.readFileSync(file, 'utf8');
  let ast;
  try {
    ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
  } catch (err) {
    return [{ file, method: '?', route: '?', reason: `Parse error: ${err.message}` }];
  }

  // Any identifier bound to `express.Router()` (or similar) is treated as a router.
  const routerNames = new Set(['router']);
  // Top-level `const NAME = [ ... ]` arrays, so `...guardArray` spreads can be resolved.
  const arrayVars = new Map();

  walk.simple(ast, {
    VariableDeclarator(node) {
      if (node.id.type === 'Identifier' && node.init) {
        if (node.init.type === 'CallExpression') routerNames.add(node.id.name === 'router' ? node.id.name : node.id.name);
        if (node.init.type === 'ArrayExpression') arrayVars.set(node.id.name, node.init.elements);
      }
    },
  });

  // Walk top-level statements in source order so `router.use(guard)` scoping is linear.
  const findings = [];
  let fileGuardActive = false;

  walk.simple(ast, {
    CallExpression(node) {
      const callee = node.callee;
      if (callee.type !== 'MemberExpression' || !isRouterCallee(callee, routerNames)) return;
      const prop = callee.property.name;

      if (prop === 'use') {
        if (node.arguments.some((a) => argHasGuard(a, arrayVars))) fileGuardActive = true;
        return;
      }

      if (!HTTP_METHODS.has(prop)) return;

      const [first, ...rest] = node.arguments;
      const routePath = first && first.type === 'Literal' ? first.value : `<dynamic:${node.loc.start.line}>`;
      const inlineGuarded = rest.some((a) => argHasGuard(a, arrayVars));
      const guarded = fileGuardActive || inlineGuarded;

      if (!guarded) {
        findings.push({
          file: path.relative(process.cwd(), file),
          method: prop.toUpperCase(),
          route: routePath,
          line: node.loc.start.line,
        });
      }
    },
  });

  return findings;
}

function loadAllowlist() {
  if (!fs.existsSync(ALLOWLIST_PATH)) return [];
  return JSON.parse(fs.readFileSync(ALLOWLIST_PATH, 'utf8'));
}

function main() {
  const allowlist = loadAllowlist();
  const allowed = new Set(allowlist.map((e) => `${e.file}|${e.method}|${e.route}`));

  const files = listRouteFiles(ROUTES_DIR);
  const allFindings = files.flatMap(checkFile);
  const unexplained = allFindings.filter((f) => !allowed.has(`${f.file}|${f.method}|${f.route}`));

  if (unexplained.length === 0) {
    console.log(`Route auth check passed (${files.length} route files scanned).`);
    return;
  }

  console.error('The following routes have no recognized auth guard (requireAuth / requireAuthWithoutCallWindow / requireRole / requireRpduHead) and are not in scripts/public-routes-allowlist.json:\n');
  for (const f of unexplained) {
    console.error(`  ${f.file}:${f.line ?? '?'}  ${f.method} ${f.route}`);
  }
  console.error('\nIf this route is meant to be unauthenticated, add it to scripts/public-routes-allowlist.json with a "reason" field. Otherwise, add requireAuth/requireRole to it.');
  process.exitCode = 1;
}

main();
