// Run: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decide, isReadOnlySql } from '../plugins/ardieworks/hooks/guard.mjs';

const GUARD = new URL('../plugins/ardieworks/hooks/guard.mjs', import.meta.url).pathname;
const HOME = mkdtempSync(path.join(os.tmpdir(), 'aw-home-'));
const PROJ = path.join(HOME, 'code', 'app');
mkdirSync(PROJ, { recursive: true });
execFileSync('git', ['init', '-q', '-b', 'feature/x', PROJ]);
const MAIN = path.join(HOME, 'code', 'on-main');
mkdirSync(MAIN, { recursive: true });
execFileSync('git', ['init', '-q', '-b', 'main', MAIN]);

const env = { HOME, CLAUDE_PROJECT_DIR: PROJ };
const bash = (command, extra = {}) => decide({ tool_name: 'Bash', tool_input: { command }, cwd: PROJ, ...extra }, env)?.decision ?? 'pass';
const tool = (tool_name, tool_input, extra = {}) => decide({ tool_name, tool_input, cwd: PROJ, ...extra }, env)?.decision ?? 'pass';

test('recursive deletes outside the project are blocked, however they are spelled', () => {
  for (const c of [
    'rm -rf ~', 'rm -fr ~/code', 'rm -r -f /', 'rm --recursive --force ..', 'rm -Rf "$HOME"',
    'cd .. && rm -rf app', 'rm -rf .', 'rm -rf ./*', 'rm -rf .git', 'rm -rf $SOMEVAR/build',
    'echo hi; rm -rf /etc', 'bash -c "rm -rf ~"', 'sudo rm -rf /usr/local', 'FOO=1 rm -rf /opt',
    'echo "$(rm -rf ~)"', 'ls | xargs rm -rf', 'find ~ -name "*.log" -delete', 'find .. -exec rm {} +',
    'env rm -rf /var', 'timeout 5 rm -rf /',
  ]) assert.equal(bash(c), 'deny', c);
});

test('ordinary deletes inside the project or temp still work', () => {
  for (const c of [
    'rm -rf node_modules dist', 'rm -rf ./build/*', `rm -rf ${PROJ}/coverage`, 'rm file.txt', 'rm -f ~/x.log',
    `rm -rf ${os.tmpdir()}/scratch`, 'rm -rf /tmp/foo', 'find dist -name "*.map" -delete', 'npm run build',
  ]) assert.equal(bash(c), 'pass', c);
});

test('force pushes and pushes to main are blocked', () => {
  for (const c of [
    'git push --force', 'git push -f origin feature/x', 'git push --force-with-lease', 'git push -uf origin x',
    'git push origin +feature/x', 'git push origin main', 'git push origin HEAD:main', 'git push origin feature/x:refs/heads/main',
    'git push origin :main', 'git push origin --delete master', 'git push --mirror', 'git push --all origin',
    `git -C ${MAIN} push`, `cd ${MAIN} && git push origin HEAD`,
  ]) assert.equal(bash(c), 'deny', c);
});

test('normal feature-branch pushes pass', () => {
  for (const c of ['git push', 'git push -u origin feature/x', 'git push origin HEAD', 'git push origin --delete old-branch', 'git push --tags'])
    assert.equal(bash(c), 'pass', c);
});

test('repo deletion and going public are blocked; merges ask', () => {
  assert.equal(bash('gh repo delete ardiejohnson/x --yes'), 'deny');
  assert.equal(bash('gh repo edit --visibility public'), 'deny');
  assert.equal(bash('gh repo create foo --public'), 'deny');
  assert.equal(bash('gh repo create foo --private'), 'pass');
  assert.equal(bash('gh pr merge 12 --squash'), 'ask');
  assert.equal(bash('gh api -X DELETE repos/a/b/git/refs/heads/x'), 'ask');
  assert.equal(bash('git reset --hard origin/x'), 'ask');
  assert.equal(bash('gh pr merge 12', { permission_mode: 'bypassPermissions' }), 'deny', 'nobody to ask -> refuse');
});

test('the guard config cannot be edited by Claude', () => {
  assert.equal(tool('Write', { file_path: path.join(HOME, '.claude', 'ardieworks-guard.json'), content: '{}' }), 'deny');
  assert.equal(bash('echo {} > ~/.claude/ardieworks-guard.json'), 'deny');
  assert.equal(bash('cat ~/.claude/ardieworks-guard.json'), 'pass');
  assert.equal(tool('Edit', { file_path: path.join(PROJ, 'src/App.tsx') }), 'pass');
});

test('GitHub MCP writes to main are blocked', () => {
  assert.equal(tool('mcp__github__push_files', { owner: 'a', repo: 'b', branch: 'main', files: [] }), 'deny');
  assert.equal(tool('mcp__github__create_or_update_file', { branch: 'feature/x' }), 'pass');
  assert.equal(tool('mcp__github__merge_pull_request', { pullNumber: 3 }), 'ask');
});

test('Supabase writes to production ask (or are refused with nobody there); safe refs and read-only SQL pass', () => {
  assert.equal(tool('mcp__Supabase__apply_migration', { project_id: 'prodref', query: 'alter table x add y int' }), 'ask');
  assert.equal(tool('mcp__claude_ai_Supabase__execute_sql', { project_id: 'prodref', query: 'delete from users' }), 'ask');
  assert.equal(tool('mcp__supabase__execute_sql', { query: 'update t set a=1' }, { permission_mode: 'bypassPermissions' }), 'deny');
  assert.equal(tool('mcp__supabase__deploy_edge_function', { project_id: 'prodref', name: 'f' }), 'ask');
  assert.equal(tool('mcp__Supabase__execute_sql', { project_id: 'prodref', query: 'select count(*) from users' }), 'pass');
  mkdirSync(path.join(HOME, '.claude'), { recursive: true });
  writeFileSync(path.join(HOME, '.claude', 'ardieworks-guard.json'), JSON.stringify({ supabase: { safeProjectRefs: ['stagingref'] } }));
  assert.equal(tool('mcp__Supabase__apply_migration', { project_id: 'stagingref', query: 'drop table x' }), 'pass');
  assert.equal(tool('mcp__Supabase__apply_migration', { project_id: 'prodref', query: 'drop table x' }), 'ask');
});

test('read-only SQL detection', () => {
  for (const q of ['select * from t', 'SELECT 1;', 'with a as (select 1) select * from a', "select 'drop table x'", 'explain select 1'])
    assert.equal(isReadOnlySql(q), true, q);
  for (const q of ['delete from t', 'select 1; drop table t', 'with d as (delete from t returning *) select * from d',
    'select * into newt from t', 'explain analyze delete from t', 'select pg_terminate_backend(1)', 'set role postgres', ''])
    assert.equal(isReadOnlySql(q), false, q);
});

test('end to end: the script prints Claude Code hook JSON', () => {
  const run = (payload) => spawnSync('node', [GUARD], { input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, ...env } });
  const r = run({ tool_name: 'Bash', tool_input: { command: 'git push --force' }, cwd: PROJ });
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /force/);
  assert.equal(run({ tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: PROJ }).stdout, '');
  assert.equal(spawnSync('node', [GUARD], { input: 'not json', encoding: 'utf8' }).status, 0, 'bad input never breaks Claude');
});

test('direct production deploys to Vercel ask, however vercel is launched', () => {
  for (const c of [
    'vercel --prod', 'vercel deploy --prod', 'vercel deploy --production', 'vercel --target production', 'vercel deploy --target=production',
    'npx vercel --prod', 'npx --yes vercel@latest deploy --prod', 'pnpm dlx vercel --prod', 'bunx vercel --prod', 'yarn vercel --prod',
    'npm exec -- vercel deploy --prod', 'vc --prod', 'npm run build && vercel deploy --prebuilt --prod --token abc',
    'vercel promote https://app-abc.vercel.app', 'vercel rollback', 'vercel alias set app-abc.vercel.app svg-maker.ardiejohnson.com',
  ]) assert.equal(bash(c), 'ask', c);
  assert.equal(bash('vercel --prod', { permission_mode: 'bypassPermissions' }), 'deny', 'nobody to ask -> refuse');
});

test('PREVIEW_APPROVED=1 does not skip the production-deploy ask', () => {
  assert.equal(bash('PREVIEW_APPROVED=1 vercel --prod'), 'ask');
  assert.equal(bash('PREVIEW_APPROVED=1 npx vercel deploy --prod'), 'ask');
});

test('preview deploys and read-only vercel commands pass', () => {
  for (const c of [
    'vercel', 'vercel deploy', 'npx vercel', 'vercel --target preview', 'vercel build --prod', 'vercel env pull --environment=production',
    'vercel ls', 'vercel inspect https://x.vercel.app', 'vercel rollback status', 'vercel alias ls', 'echo vercel --prod', 'git commit -m "vercel --prod"',
  ]) assert.equal(bash(c), 'pass', c);
});

test('Vercel MCP production deploys, promotes and rollbacks ask; preview deploys pass', () => {
  assert.equal(tool('mcp__Vercel__create_deployment', { project: 'p', target: 'production' }), 'ask');
  assert.equal(tool('mcp__Vercel__request_promote', { deploymentId: 'd' }), 'ask');
  assert.equal(tool('mcp__vercel__request_rollback', { deploymentId: 'd' }), 'ask');
  assert.equal(tool('mcp__Vercel__create_deployment', { project: 'p', target: 'preview' }), 'pass');
  assert.equal(tool('mcp__Vercel__create_deployment', { project: 'p' }), 'pass');
});
