#!/usr/bin/env node
// ArdieWorks guard — a Claude Code PreToolUse hook.
//
// Claude Code pipes the pending tool call to this script as JSON on stdin.
// The script prints a decision (deny / ask) or nothing (normal permission
// flow). A "deny" from a hook holds even in bypassPermissions mode.
//
// What it stops, in plain words:
//   - recursive deletes (rm -r, rm -fr, find -delete ...) aimed outside the
//     project, at the project root itself, at .git, or at a path it can't read
//   - force pushes (-f, --force, --force-with-lease, +refspec, --mirror) and
//     any push that lands on main/master, or pushes every branch at once
//   - deleting a repo, or making one public (repos are private by policy)
//   - GitHub MCP writes straight to main
//   - Supabase MCP writes (apply_migration, execute_sql, deploy_edge_function)
//     against a production project — asks first, or refuses with nobody there
// What it asks about (one tap): git reset --hard, gh pr merge, HTTP DELETE via
// gh api, merging a PR via the GitHub MCP, and anything that changes what's
// live on Vercel without a merge: `vercel --prod` / `deploy --prod` /
// `--target production` (however it's launched: npx, pnpm dlx, bunx, yarn,
// npm exec, vc), `vercel promote`, `rollback`, `alias set`, and the Vercel
// MCP's production deploy / promote / rollback. Preview deploys pass.
// PREVIEW_APPROVED=1 in front of a command does not skip this ask: the tap is
// the sign-off, because Claude can type the variable itself.
//
// Production Supabase projects: every project counts as production unless its
// ref is listed as safe in ~/.claude/ardieworks-guard.json (never in a repo):
//   { "supabase": { "safeProjectRefs": ["<staging-ref>", "<branch-ref>"] } }
//
// Canonical copy: ardieworks/plugins/ardieworks/hooks/guard.mjs.
// App repos get a synced copy in .claude/hooks/ — edit it in ardieworks.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PROTECTED_BRANCHES = new Set(['main', 'master']);
const GUARD_CONFIG = 'ardieworks-guard.json';

// ---------- entry ----------

async function main() {
  // When the plugin copy runs in a repo that ships its own synced copy, let
  // the repo's copy decide (avoids running the same check twice).
  if (process.argv.includes('--plugin')) {
    const proj = process.env.CLAUDE_PROJECT_DIR;
    if (proj && existsSync(path.join(proj, '.claude', 'hooks', 'guard.mjs'))) return;
  }
  const raw = await readStdin();
  let input;
  try { input = JSON.parse(raw); } catch { return; }
  const result = decide(input);
  if (result) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: result.decision,
        permissionDecisionReason: `ArdieWorks guard: ${result.reason}`,
      },
    }));
  }
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

export function decide(input, env = process.env) {
  const tool = String(input.tool_name || '');
  const ti = input.tool_input || {};
  const ctx = {
    cwd: input.cwd || env.CLAUDE_PROJECT_DIR || process.cwd(),
    project: env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd(),
    home: env.HOME || os.homedir(),
    mode: input.permission_mode || '',
    env,
  };

  if (tool === 'Bash') return checkBash(String(ti.command || ''), ctx);
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
    const p = String(ti.file_path || ti.notebook_path || '');
    if (path.basename(p) === GUARD_CONFIG) {
      return deny(`${GUARD_CONFIG} decides which databases count as production. Only Ardie edits it, by hand.`);
    }
    return null;
  }
  if (/^mcp__.*supabase.*__(apply_migration|execute_sql|deploy_edge_function)$/i.test(tool)) {
    return checkSupabase(tool, ti, ctx);
  }
  if (/^mcp__.*github.*__(push_files|create_or_update_file|delete_file)$/i.test(tool)) {
    const branch = String(ti.branch || '').replace(/^refs\/heads\//, '');
    if (!branch || PROTECTED_BRANCHES.has(branch)) {
      return deny(`that GitHub write would land on ${branch || 'the default branch'}. Write to a feature branch and open a PR instead (branch -> PR -> preview -> merge).`);
    }
    return null;
  }
  if (/^mcp__.*vercel.*__(request_promote|request_rollback)$/i.test(tool) ||
      (/^mcp__.*vercel.*__create_deployment$/i.test(tool) && /^prod/i.test(String(ti.target || '')))) {
    return askOrDeny(ctx, PROD_DEPLOY);
  }
  if (/^mcp__.*github.*__merge_pull_request$/i.test(tool)) {
    return askOrDeny(ctx, 'merging a PR ships it to production. Confirm Ardie approved this PR.');
  }
  return null;
}

const deny = (reason) => ({ decision: 'deny', reason });
// "ask" needs a person at the screen; with permission checks switched off
// there is nobody to ask, so refuse instead.
const askOrDeny = (ctx, reason) =>
  ctx.mode === 'bypassPermissions'
    ? deny(`${reason} Permission prompts are off in this session, so it is refused; Ardie can do it himself or rerun with prompts on.`)
    : { decision: 'ask', reason };

// ---------- Supabase ----------

function loadGuardConfig(ctx) {
  const file = path.join(ctx.home, '.claude', GUARD_CONFIG);
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; }
}

export function isReadOnlySql(sql) {
  const s = String(sql)
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .trim()
    .replace(/;\s*$/, '');
  if (!s || s.includes(';')) return false; // one statement only
  if (!/^(select|with|show|table|values|explain)\b/i.test(s)) return false;
  if (/^explain\s+(\(.*\banalyze\b|analyze)/i.test(s)) return false; // ANALYZE runs it
  const writes = /\b(insert|update|delete|merge|upsert|drop|alter|create|truncate|grant|revoke|copy|call|do|vacuum|reindex|cluster|refresh|comment|lock|set|reset|notify|listen|security\s+definer|into)\b/i;
  if (writes.test(s)) return false;
  if (/\bpg_(terminate|cancel)_backend\b|\bset_config\b|\bnextval\b|\bsetval\b/i.test(s)) return false;
  return true;
}

function checkSupabase(tool, ti, ctx) {
  const action = tool.split('__').pop();
  if (action === 'execute_sql' && isReadOnlySql(ti.query)) return null;
  const ref = String(ti.project_id || ti.project_ref || '');
  const safe = loadGuardConfig(ctx)?.supabase?.safeProjectRefs || [];
  if (ref && safe.includes(ref)) return null;
  const what = action === 'deploy_edge_function' ? 'deploys an edge function to' : 'writes to';
  const where = ref ? `Supabase project ${ref}` : 'a Supabase project the guard cannot identify';
  return askOrDeny(ctx,
    `this ${what} ${where}, which counts as LIVE production data (not listed as safe in ~/.claude/${GUARD_CONFIG}). ` +
    'Prefer a Supabase branch or staging project; otherwise make sure Ardie said yes to this exact change.');
}

// ---------- Bash ----------

// Split a command line into simple commands. Handles quotes, escapes,
// ; && || | & newlines, ( ) subshells, and pulls out $( ) / `` ` `` bodies.
export function splitCommands(cmd) {
  const segments = [];
  const nested = [];
  let tokens = [];
  let cur = '';
  let has = false;
  let quote = null;
  const pushTok = () => { if (has) tokens.push(cur); cur = ''; has = false; };
  const pushSeg = () => { pushTok(); if (tokens.length) segments.push(tokens); tokens = []; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote === "'") { if (c === "'") quote = null; else cur += c; continue; }
    if (c === '\\' && i + 1 < cmd.length) {
      if (cmd[i + 1] === '\n') { i++; continue; }
      cur += cmd[++i]; has = true; continue;
    }
    if (c === '$' && cmd[i + 1] === '(' || c === '`') {
      // command substitution: capture its body and check it separately
      let depth = 0; let j = c === '`' ? i + 1 : i + 2; const start = j;
      if (c === '`') { while (j < cmd.length && cmd[j] !== '`') j++; }
      else {
        for (; j < cmd.length; j++) {
          if (cmd[j] === '(') depth++;
          else if (cmd[j] === ')') { if (depth === 0) break; depth--; }
        }
      }
      nested.push(cmd.slice(start, j));
      cur += '$__SUBST__'; has = true; i = j; continue;
    }
    if (quote === '"') { if (c === '"') quote = null; else cur += c; continue; }
    if (c === "'" || c === '"') { quote = c; has = true; continue; }
    if (c === ' ' || c === '\t') { pushTok(); continue; }
    if (';&|\n()'.includes(c)) { pushSeg(); continue; }
    if ((c === '>' || c === '<')) { pushTok(); continue; } // redirections end a word
    cur += c; has = true;
  }
  pushSeg();
  for (const n of nested) segments.push(...splitCommands(n));
  return segments;
}

const WRAPPERS = new Set(['sudo', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'ionice', 'env', 'doas', 'caffeinate', 'stdbuf']);

function unwrap(tokens) {
  let t = tokens.slice();
  for (;;) {
    while (t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0])) t.shift(); // FOO=bar
    if (!t.length) return t;
    const b = path.basename(t[0]);
    if (WRAPPERS.has(b)) {
      t.shift();
      while (t.length && t[0].startsWith('-')) {
        const f = t.shift();
        if (['-u', '-C', '-g', '-n'].includes(f) && t.length) t.shift();
      }
      continue;
    }
    if (b === 'timeout') { t.shift(); while (t.length && t[0].startsWith('-')) t.shift(); t.shift(); continue; }
    if (b === 'xargs') {
      t.shift();
      while (t.length && t[0].startsWith('-')) {
        const f = t.shift();
        if (/^-[IEdLnPs]$/.test(f) && t.length) t.shift();
      }
      if (t.length) t.push('$__XARGS__');
      continue;
    }
    return t;
  }
}

export function checkBash(command, ctx) {
  let cwd = ctx.cwd;
  let ask = null;
  for (const raw of splitCommands(command)) {
    const t = unwrap(raw);
    if (!t.length) continue;
    const name = path.basename(t[0]);
    let r = null;
    if (name === 'cd') { cwd = resolvePath(t[1] || '~', { ...ctx, cwd }) || cwd; continue; }
    if (['bash', 'sh', 'zsh', 'dash'].includes(name)) {
      const ci = t.indexOf('-c');
      if (ci > 0 && t[ci + 1]) r = checkBash(t[ci + 1], { ...ctx, cwd });
    } else if (name === 'eval') {
      r = checkBash(t.slice(1).join(' '), { ...ctx, cwd });
    } else if (name === 'rm') r = checkRm(t, { ...ctx, cwd });
    else if (name === 'find') r = checkFind(t, { ...ctx, cwd });
    else if (name === 'git') r = checkGit(t, { ...ctx, cwd });
    else if (name === 'gh') r = checkGh(t, ctx);
    else {
      const v = vercelArgs(t);
      if (v) r = checkVercel(v, ctx);
    }
    if (!r && t.some((x) => x.includes(GUARD_CONFIG)) && !['cat', 'less', 'head', 'tail', 'jq', 'grep'].includes(name)) {
      r = deny(`${GUARD_CONFIG} decides which databases count as production. Only Ardie edits it, by hand.`);
    }
    if (r?.decision === 'deny') return r;
    if (r?.decision === 'ask' && !ask) ask = r;
  }
  return ask;
}

function resolvePath(p, ctx) {
  let s = p;
  const vars = {
    HOME: ctx.home,
    PWD: ctx.cwd,
    CLAUDE_PROJECT_DIR: ctx.project,
    TMPDIR: ctx.env.TMPDIR || os.tmpdir(),
  };
  if (s === '~' || s.startsWith('~/')) s = ctx.home + s.slice(1);
  else if (s.startsWith('~')) return null; // ~otheruser
  s = s.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m, v) => (v in vars ? vars[v] : '\u0000'));
  if (s.includes('\u0000') || s.includes('$__')) return null; // unknown variable / substitution
  return path.resolve(ctx.cwd, s);
}

function real(p) {
  // Resolve symlinks on the longest existing prefix, so /tmp vs /private/tmp
  // and symlinked project dirs compare correctly.
  let cur = p; const rest = [];
  while (cur && cur !== path.dirname(cur)) {
    try { return path.join(realpathSync(cur), ...rest.reverse()); } catch { /* keep climbing */ }
    rest.push(path.basename(cur)); cur = path.dirname(cur);
  }
  return p;
}

const inside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

function deleteTargetProblem(target, ctx) {
  const resolved = resolvePath(target, ctx);
  if (!resolved) return `it can't tell where "${target}" points (a variable or substitution). Spell the path out.`;
  // A glob deletes everything its parent folder matches; judge the folder.
  const globAt = resolved.search(/[*?[]/);
  const base = globAt === -1 ? resolved : path.dirname(resolved.slice(0, globAt + 1));
  const abs = real(base);
  const project = real(path.resolve(ctx.project));
  const temps = [os.tmpdir(), '/tmp', '/private/tmp', '/var/tmp', ctx.env.TMPDIR].filter(Boolean).map((d) => real(path.resolve(d)));
  if (abs.split(path.sep).includes('.git')) return `"${target}" is inside .git (the repo's history).`;
  if (globAt !== -1 && abs === project) return `"${target}" would empty the whole project.`;
  if (abs === project || inside(project, abs)) return `"${target}" is the project folder or a folder above it.`;
  if (inside(abs, project)) return null;
  if (temps.some((tdir) => inside(abs, tdir) || (globAt !== -1 && abs === tdir))) return null;
  return `"${target}" is outside this project (${project}).`;
}

function checkRm(t, ctx) {
  let recursive = false; const targets = []; let endOpts = false;
  for (const a of t.slice(1)) {
    if (!endOpts && a === '--') { endOpts = true; continue; }
    if (!endOpts && a.startsWith('--')) { if (a === '--recursive') recursive = true; continue; }
    if (!endOpts && a.startsWith('-') && a.length > 1) { if (/[rR]/.test(a)) recursive = true; continue; }
    targets.push(a);
  }
  if (!recursive) return null;
  if (!targets.length || targets.includes('$__XARGS__')) return deny("a recursive delete whose targets come from somewhere it can't see (xargs or no path). List the paths explicitly.");
  for (const x of targets) {
    const p = deleteTargetProblem(x, ctx);
    if (p) return deny(`blocked a recursive delete: ${p} Recursive deletes are only allowed inside the project or a temp folder.`);
  }
  return null;
}

function checkFind(t, ctx) {
  const args = t.slice(1);
  const deletes = args.includes('-delete') || args.some((a, i) => ['-exec', '-execdir', '-ok'].includes(a) && path.basename(args[i + 1] || '') === 'rm');
  if (!deletes) return null;
  const roots = [];
  for (const a of args) { if (a.startsWith('-') || a === '!' || a === '(') break; roots.push(a); }
  for (const x of roots.length ? roots : ['.']) {
    const p = deleteTargetProblem(x, ctx);
    if (p) return deny(`blocked a find that deletes files: ${p}`);
  }
  return null;
}

function currentBranch(cwd) {
  try {
    return execFileSync('git', ['-C', cwd, 'symbolic-ref', '--short', '-q', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
  } catch { return ''; }
}

function checkGit(t, ctx) {
  let i = 1; let cwd = ctx.cwd;
  while (i < t.length && t[i].startsWith('-')) {
    const f = t[i++];
    if (f === '-C' && t[i]) cwd = resolvePath(t[i++], { ...ctx, cwd }) || cwd;
    else if (['-c', '--git-dir', '--work-tree', '--namespace'].includes(f)) i++;
  }
  const sub = t[i]; const args = t.slice(i + 1);
  if (sub === 'push') return checkPush(args, { ...ctx, cwd });
  if (sub === 'reset' && args.includes('--hard')) {
    return askOrDeny(ctx, 'git reset --hard throws away uncommitted work. Confirm nothing unsaved is lost.');
  }
  return null;
}

function checkPush(args, ctx) {
  let force = false; let del = false; const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--mirror') return deny('git push --mirror rewrites every branch on the remote, main included.');
    if (a === '--all' || a === '--branches') return deny('pushing every branch at once would push main too. Push your feature branch by name.');
    if (/^--force(-with-lease|-if-includes)?(=.*)?$/.test(a)) { force = true; continue; }
    if (a === '--delete') { del = true; continue; }
    if (['--repo', '--receive-pack', '--exec', '--push-option'].includes(a)) { i++; continue; }
    if (a.startsWith('--')) continue;
    if (a.startsWith('-') && a.length > 1) {
      if (a.includes('f')) force = true;
      if (a.includes('d')) del = true;
      if (a.endsWith('o')) i++; // -o <option>
      continue;
    }
    pos.push(a);
  }
  if (force) return deny('force pushes are off. They overwrite history on GitHub. Merge or rebase onto the remote branch, then push normally (or ask Ardie to do it himself).');
  const refspecs = pos.slice(1);
  if (refspecs.some((r) => r.startsWith('+'))) return deny('a "+" refspec is a force push in disguise. Push normally.');
  const dsts = refspecs.length
    ? refspecs.map((r) => {
      const [src, dst] = r.includes(':') ? r.split(':') : [r, r];
      const d = (dst === 'HEAD' || src === 'HEAD' && !r.includes(':')) ? currentBranch(ctx.cwd) : dst;
      return d.replace(/^refs\/heads\//, '');
    })
    : [currentBranch(ctx.cwd)];
  const hit = dsts.find((d) => PROTECTED_BRANCHES.has(d));
  if (hit) {
    return deny(del
      ? `that would delete ${hit} on GitHub.`
      : `that push lands on ${hit}, which is production. Push a feature branch and open a PR (branch -> PR -> preview -> merge).`);
  }
  return null;
}

function checkGh(t, ctx) {
  const [group, action] = [t[1], t[2]];
  const rest = t.slice(3);
  if (group === 'repo' && action === 'delete') return deny('deleting a GitHub repo cannot be undone. Ardie does this himself.');
  if (group === 'repo' && (action === 'create' || action === 'edit')) {
    if (rest.includes('--public') || rest.some((a, i) => a === '--visibility' && rest[i + 1] === 'public') || rest.includes('--visibility=public')) {
      return deny('app repos are private by policy (the code is Ardie\'s IP). Making one public is Ardie\'s decision, done by hand.');
    }
  }
  if (group === 'pr' && action === 'merge') return askOrDeny(ctx, 'merging a PR ships it to production. Confirm Ardie approved this PR.');
  if (group === 'api') {
    const m = t.findIndex((a) => a === '-X' || a === '--method');
    const method = m > 0 ? t[m + 1] : (t.find((a) => /^(-X|--method=)/.test(a)) || '').replace(/^(-X|--method=)/, '');
    if (/^delete$/i.test(method || '')) return askOrDeny(ctx, 'this GitHub API call deletes something.');
  }
  return null;
}

// ---------- Vercel ----------

const PROD_DEPLOY = 'this puts a build live on production without going through a PR. ' +
  'The normal path is branch -> PR -> preview -> merge; go direct only if Ardie said "ship it" or production is broken.';

// Returns the vercel CLI's own arguments if this command runs it, however it
// is launched (vercel, vc, npx, bunx, pnpm/yarn dlx or exec, npm exec/x, yarn).
function vercelArgs(t) {
  const isVercel = (x) => /^(vercel|vc)(@.*)?$/.test(path.basename(x || ''));
  if (isVercel(t[0])) return t.slice(1);
  const name = path.basename(t[0]);
  let i = 1;
  if (['pnpm', 'yarn', 'npm', 'bun'].includes(name)) {
    if (['dlx', 'exec', 'x'].includes(t[1])) i = 2;
    else if (name !== 'yarn' && name !== 'pnpm') return null;
  } else if (!['npx', 'bunx', 'pnpx'].includes(name)) return null;
  while (i < t.length && t[i].startsWith('-') && !isVercel(t[i])) {
    const f = t[i++];
    if (['-p', '--package', '-c', '--call'].includes(f)) i++;
    if (f === '--') break;
  }
  return isVercel(t[i]) ? t.slice(i + 1) : null;
}

// Subcommands that never put anything live (`vercel build --prod` only builds
// locally; `pull`/`env` read settings).
const VERCEL_SAFE = new Set(['build', 'pull', 'env', 'logs', 'inspect', 'ls', 'list', 'dev', 'link', 'login', 'logout',
  'whoami', 'help', 'open', 'projects', 'project', 'teams', 'domains', 'certs', 'dns', 'git', 'bisect', 'switch']);

function checkVercel(args, ctx) {
  const pos = []; let prod = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--prod' || a === '--production' || /^--target=prod/i.test(a)) prod = true;
    else if (a === '--target') { if (/^prod/i.test(args[i + 1] || '')) prod = true; i++; }
    else if (['--scope', '--token', '-t', '--cwd', '--local-config', '-A', '--global-config', '-Q', '--team', '-S'].includes(a)) i++;
    else if (!a.startsWith('-')) pos.push(a);
  }
  const [sub, next] = pos;
  if (prod && !VERCEL_SAFE.has(sub)) return askOrDeny(ctx, PROD_DEPLOY);
  if ((sub === 'promote' || sub === 'rollback') && next !== 'status') return askOrDeny(ctx, PROD_DEPLOY);
  if (sub === 'alias' && next && !['ls', 'list', 'rm', 'remove', 'help'].includes(next)) {
    return askOrDeny(ctx, 'pointing a domain at a deployment changes what the live site shows. Confirm Ardie wants this.');
  }
  return null;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('guard.mjs')) {
  main().catch((e) => { process.stderr.write(`ardieworks guard error (allowing the call): ${e?.message}\n`); });
}
