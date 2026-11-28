import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pickScripts } from '../plugins/ardieworks/hooks/stop-check.mjs';

const STOP = new URL('../plugins/ardieworks/hooks/stop-check.mjs', import.meta.url).pathname;

function makeApp(scripts) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aw-app-'));
  execFileSync('git', ['init', '-q', '-b', 'feature/x', dir]);
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts }));
  mkdirSync(path.join(dir, 'node_modules'));
  writeFileSync(path.join(dir, '.gitignore'), 'node_modules\n');
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
  return dir;
}
const run = (dir, payload = {}, args = []) => {
  const r = spawnSync('node', [STOP, ...args], { input: JSON.stringify({ session_id: 's1', ...payload }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
  return r.stdout ? JSON.parse(r.stdout) : null;
};

test('picks only scripts the app has, skips the npm placeholder test', () => {
  assert.deepEqual(pickScripts({ scripts: { build: 'vite build', test: 'echo "Error: no test specified" && exit 1', lint: 'eslint .' } }), ['lint', 'build']);
  assert.deepEqual(pickScripts({ scripts: { build: 'x', lint: 'y' } }, { stopCheck: { scripts: ['build'] } }), ['build']);
  assert.deepEqual(pickScripts({}), []);
});

test('a failing build blocks Claude from stopping, with the error', () => {
  const dir = makeApp({ build: 'node -e "console.error(\'TS2322 bad type\'); process.exit(1)"' });
  run(dir, {}, ['--session-start']);
  writeFileSync(path.join(dir, 'App.tsx'), 'changed');
  const out = run(dir);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /run build/);
  assert.match(out.reason, /TS2322/);
});

test('passing checks let Claude stop, and are not re-run when nothing changed', () => {
  const dir = makeApp({ build: 'node -e "require(\'fs\').appendFileSync(\'runs.txt\',\'x\')"' });
  run(dir, {}, ['--session-start']);
  writeFileSync(path.join(dir, 'App.tsx'), 'changed');
  assert.equal(run(dir), null);
  // runs.txt is now an extra change, so ignore it to test "nothing changed"
  writeFileSync(path.join(dir, '.gitignore'), 'node_modules\nruns.txt\n');
  assert.equal(run(dir), null);
  const before = execFileSync('cat', [path.join(dir, 'runs.txt')], { encoding: 'utf8' });
  assert.equal(run(dir), null);
  assert.equal(execFileSync('cat', [path.join(dir, 'runs.txt')], { encoding: 'utf8' }), before, 'skipped the second time');
});

test('a session that changed nothing never runs the build', () => {
  const dir = makeApp({ build: 'node -e "process.exit(1)"' });
  run(dir, {}, ['--session-start']);
  assert.equal(run(dir), null);
});

test('gives up after 3 failed rounds with a warning instead of looping', () => {
  const dir = makeApp({ build: 'node -e "process.exit(1)"' });
  run(dir, {}, ['--session-start']);
  writeFileSync(path.join(dir, 'App.tsx'), 'changed');
  assert.equal(run(dir).decision, 'block');
  assert.equal(run(dir, { stop_hook_active: true }).decision, 'block');
  assert.equal(run(dir, { stop_hook_active: true }).decision, 'block');
  const last = run(dir, { stop_hook_active: true });
  assert.equal(last.decision, undefined);
  assert.match(last.systemMessage, /NOT ready/);
});

test('fail-soft: static apps, no node_modules, opted out', () => {
  const stat = mkdtempSync(path.join(os.tmpdir(), 'aw-static-'));
  assert.equal(run(stat), null);
  const dir = makeApp({ build: 'node -e "process.exit(1)"' });
  writeFileSync(path.join(dir, 'App.tsx'), 'changed');
  mkdirSync(path.join(dir, '.claude'));
  writeFileSync(path.join(dir, '.claude', 'ardieworks.json'), JSON.stringify({ stopCheck: { enabled: false } }));
  assert.equal(run(dir), null);
});

test('plugin copy stays out of non-ArdieWorks projects', () => {
  const dir = makeApp({ build: 'node -e "process.exit(1)"' });
  writeFileSync(path.join(dir, 'App.tsx'), 'changed');
  assert.equal(run(dir, {}, ['--plugin']), null);
});
