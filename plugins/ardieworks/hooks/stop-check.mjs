#!/usr/bin/env node
// ArdieWorks stop check — a Claude Code Stop hook.
//
// Before Claude may say it's done, run the app's own checks: typecheck, lint,
// test and build (whichever the app's package.json has). If one fails, Claude
// is sent back with the error to fix it. A Flutter app (pubspec.yaml, no
// package.json) gets only `flutter analyze`: its tests and build are slow
// and CI runs them on every PR. Fail-soft by design:
//   - no package.json, no scripts, or no node_modules -> nothing to check
//   - Flutter app without flutter on PATH            -> nothing to check
//   - nothing changed since this session started, or since the last
//     passing check                                   -> skipped (fast)
//   - after 3 failed rounds in a row Claude may stop, with a visible warning
//     (Claude Code's own cap is 8 blocks in a row; we give up sooner)
//
// Per-app tuning, in .claude/ardieworks.json (committed, app-owned):
//   { "stopCheck": { "scripts": ["typecheck", "build"], "enabled": true } }
//
// Canonical copy: ardieworks/plugins/ardieworks/hooks/stop-check.mjs.

import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_SCRIPTS = ['typecheck', 'lint', 'test', 'build'];
const MAX_ROUNDS = 3;
const PER_SCRIPT_TIMEOUT_MS = 4 * 60 * 1000;

// Is an executable with this name on PATH? (No spawn: `flutter --version` is slow.)
function onPath(cmd) {
  const exts = process.platform === 'win32' ? ['.bat', '.cmd', '.exe', ''] : [''];
  return (process.env.PATH || '').split(path.delimiter).some((d) => d && exts.some((e) => existsSync(path.join(d, cmd + e))));
}

function readStdin() {
  return new Promise((resolve) => {
    let d = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { d += c; });
    process.stdin.on('end', () => resolve(d));
    process.stdin.on('error', () => resolve(d));
  });
}

const git = (dir, args) => {
  try {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000, maxBuffer: 64 * 1024 * 1024 });
  } catch { return null; }
};

// What the working tree looks like right now, as one hash.
function fingerprint(dir) {
  const head = git(dir, ['rev-parse', 'HEAD']);
  if (head === null) return null;
  const status = git(dir, ['status', '--porcelain', '--untracked-files=all']) || '';
  const diff = git(dir, ['diff', 'HEAD']) || '';
  return createHash('sha256').update(head).update(status).update(diff).digest('hex');
}

function stateFile(dir) {
  const gitDir = git(dir, ['rev-parse', '--absolute-git-dir']);
  const base = gitDir ? gitDir.trim() : path.join(os.tmpdir(), 'ardieworks');
  mkdirSync(base, { recursive: true });
  return path.join(base, 'ardieworks-stop-check.json');
}

const load = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return {}; } };
const save = (f, s) => { try { writeFileSync(f, JSON.stringify(s)); } catch { /* best effort */ } };

function runner(dir) {
  if (existsSync(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(path.join(dir, 'yarn.lock'))) return 'yarn';
  if (existsSync(path.join(dir, 'bun.lockb')) || existsSync(path.join(dir, 'bun.lock'))) return 'bun';
  return 'npm';
}

const tail = (s, n = 40) => s.split('\n').slice(-n).join('\n').trim();

export function pickScripts(pkg, config) {
  const wanted = config?.stopCheck?.scripts || DEFAULT_SCRIPTS;
  const scripts = pkg?.scripts || {};
  return wanted.filter((name) => {
    const body = scripts[name];
    if (!body) return false;
    if (name === 'test' && /no test specified/.test(body)) return false;
    return true;
  });
}

// The commands to run, in order: the app's package.json scripts, or for a
// Flutter app (pubspec.yaml, no package.json) just `flutter analyze`.
export function checksFor(dir, config = {}) {
  let pkg = null;
  try { pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { /* none */ }
  if (!pkg) {
    if (!existsSync(path.join(dir, 'pubspec.yaml')) || !onPath('flutter')) return [];
    return [{ cmd: 'flutter', args: ['analyze'] }];
  }
  if (!existsSync(path.join(dir, 'node_modules'))) return []; // not installed here; CI still builds
  const pm = runner(dir);
  return pickScripts(pkg, config).map((name) => ({ cmd: pm, args: ['run', name] }));
}

async function main() {
  const dir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  if (process.argv.includes('--plugin')) {
    // Plugin copy: defer to the repo's synced copy, and only run in
    // ArdieWorks portfolio repos (their CLAUDE.md names ArdieWorks).
    if (existsSync(path.join(dir, '.claude', 'hooks', 'stop-check.mjs'))) return;
    let md = '';
    try { md = readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'); } catch { return; }
    if (!/ardieworks/i.test(md)) return;
  }
  const input = JSON.parse((await readStdin()) || '{}');
  const sf = stateFile(dir);
  const state = load(sf);
  const sid = String(input.session_id || 'default');

  if (process.argv.includes('--session-start')) {
    // Remember what the tree looked like when the session began, so a
    // session that only answered questions never pays for a build.
    const baselines = Object.fromEntries(Object.entries(state.baselines || {}).slice(-20));
    baselines[sid] = fingerprint(dir);
    save(sf, { ...state, baselines });
    return;
  }

  let config = {}; try { config = JSON.parse(readFileSync(path.join(dir, '.claude', 'ardieworks.json'), 'utf8')); } catch { /* defaults */ }
  if (config?.stopCheck?.enabled === false) return;
  const checks = checksFor(dir, config);
  if (!checks.length) return;

  const fp = fingerprint(dir);
  if (fp && (state.passed === fp || state.baselines?.[sid] === fp)) return;

  for (const { cmd, args } of checks) {
    const label = [cmd, ...args].join(' ');
    const r = spawnSync(cmd, args, {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
      timeout: PER_SCRIPT_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (r.status === 0) continue;
    const why = r.error?.code === 'ETIMEDOUT' ? `timed out after ${PER_SCRIPT_TIMEOUT_MS / 60000} minutes` : `failed (exit ${r.status})`;
    const out = tail(`${r.stdout || ''}\n${r.stderr || ''}`);
    // stop_hook_active = Claude is already retrying because a stop hook blocked it.
    const rounds = (input.stop_hook_active ? state.rounds || 0 : 0) + 1;
    save(sf, { ...state, rounds });
    if (rounds > MAX_ROUNDS) {
      process.stdout.write(JSON.stringify({
        systemMessage: `ArdieWorks stop check: \`${label}\` still ${why} after ${MAX_ROUNDS} tries. Stopping anyway; this change is NOT ready to preview.`,
      }));
      return;
    }
    process.stdout.write(JSON.stringify({
      decision: 'block',
      reason: `ArdieWorks stop check: \`${label}\` ${why}. Fix it before finishing (or, if this failure has nothing to do with your change, say so plainly to Ardie). Last lines:\n${out}`,
    }));
    return;
  }
  save(sf, { ...state, passed: fp, rounds: 0 });
}

if (process.argv[1]?.endsWith('stop-check.mjs')) {
  main().catch((e) => { process.stderr.write(`ardieworks stop check error (letting Claude stop): ${e?.message}\n`); });
}
