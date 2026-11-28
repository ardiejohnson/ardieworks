import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
const run = (dir, payload = {}, args = [], env = {}) => {
  const r = spawnSync('node', [STOP, ...args], { input: JSON.stringify({ session_id: 's1', ...payload }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir, ...env } });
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

// A Flutter app: pubspec.yaml, no package.json. A stand-in `flutter` on PATH
// records its arguments and exits with the code given.
function makeFlutterApp() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aw-flutter-'));
  execFileSync('git', ['init', '-q', '-b', 'feature/x', dir]);
  writeFileSync(path.join(dir, 'pubspec.yaml'), 'name: x\n');
  writeFileSync(path.join(dir, '.gitignore'), 'flutter-args.txt\n');
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
  return dir;
}
function fakeFlutter(dir, exitCode) {
  const bin = mkdtempSync(path.join(os.tmpdir(), 'aw-bin-'));
  const f = path.join(bin, 'flutter');
  writeFileSync(f, `#!/bin/sh\necho "$@" >> "${path.join(dir, 'flutter-args.txt')}"\necho "error - Undefined name 'foo' - lib/main.dart:3:1"\nexit ${exitCode}\n`);
  chmodSync(f, 0o755);
  return { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
}
// PATH without any real flutter, so "no flutter" holds on any machine.
const pathWithoutFlutter = () => ({
  PATH: (process.env.PATH || '').split(path.delimiter).filter((d) => d && !existsSync(path.join(d, 'flutter'))).join(path.delimiter),
});

test('a Flutter app runs only flutter analyze, and a failure blocks', () => {
  const dir = makeFlutterApp();
  const env = fakeFlutter(dir, 1);
  run(dir, {}, ['--session-start'], env);
  writeFileSync(path.join(dir, 'main.dart'), 'changed');
  const out = run(dir, {}, [], env);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /flutter analyze/);
  assert.match(out.reason, /Undefined name/);
  assert.equal(readFileSync(path.join(dir, 'flutter-args.txt'), 'utf8'), 'analyze\n', 'no test, no build');
});

test('a Flutter app that analyzes clean lets Claude stop', () => {
  const dir = makeFlutterApp();
  const env = fakeFlutter(dir, 0);
  run(dir, {}, ['--session-start'], env);
  writeFileSync(path.join(dir, 'main.dart'), 'changed');
  assert.equal(run(dir, {}, [], env), null);
  assert.equal(readFileSync(path.join(dir, 'flutter-args.txt'), 'utf8'), 'analyze\n');
});

test('a Flutter app with no flutter on PATH is skipped quietly', () => {
  const dir = makeFlutterApp();
  run(dir, {}, ['--session-start'], pathWithoutFlutter());
  writeFileSync(path.join(dir, 'main.dart'), 'changed');
  const r = spawnSync(process.execPath, [STOP], { input: '{"session_id":"s1"}', encoding: 'utf8', env: { ...process.env, ...pathWithoutFlutter(), CLAUDE_PROJECT_DIR: dir } });
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
});

test('a Flutter app that opted out is skipped', () => {
  const dir = makeFlutterApp();
  const env = fakeFlutter(dir, 1);
  writeFileSync(path.join(dir, 'main.dart'), 'changed');
  mkdirSync(path.join(dir, '.claude'));
  writeFileSync(path.join(dir, '.claude', 'ardieworks.json'), JSON.stringify({ stopCheck: { enabled: false } }));
  assert.equal(run(dir, {}, [], env), null);
  assert.equal(existsSync(path.join(dir, 'flutter-args.txt')), false);
});
