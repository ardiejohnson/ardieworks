import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyHarness, isPinnedText, mergeClaudeMd, mergeSettings } from '../scripts/lib/apply-harness.mjs';

test('settings: replaces only the hooks key and retired rules, keeps app permissions', () => {
  const app = JSON.stringify({
    permissions: { allow: ['Bash(npm:*)', 'Bash(security find-internet-password:*)', 'Bash(supabase:*)'], deny: ['Bash(sudo:*)'] },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'old' }] }] },
    env: { APP_ONLY: '1' },
  });
  const out = JSON.parse(mergeSettings(app, { permissions: { allow: ['x'] }, hooks: { PreToolUse: [] } }));
  assert.deepEqual(out.permissions.allow, ['Bash(npm:*)', 'Bash(supabase:*)']);
  assert.deepEqual(out.permissions.deny, ['Bash(sudo:*)']);
  assert.deepEqual(out.hooks, { PreToolUse: [] });
  assert.deepEqual(out.env, { APP_ONLY: '1' });
});

test('CLAUDE.md: swaps marked blocks, appends missing ones, keeps app notes', () => {
  const hq = 'intro\n<!-- ardieworks:ownership -->\nNEW\n<!-- /ardieworks:ownership -->\n<!-- ardieworks:guardrails -->\nG\n<!-- /ardieworks:guardrails -->\n';
  const app = '# My app\nApp notes $1 stay.\n<!-- ardieworks:ownership -->\nOLD\n<!-- /ardieworks:ownership -->\nMore app notes.\n';
  const out = mergeClaudeMd(app, hq);
  assert.match(out, /App notes \$1 stay\./);
  assert.match(out, /More app notes\./);
  assert.match(out, /NEW/);
  assert.doesNotMatch(out, /OLD/);
  assert.match(out, /<!-- ardieworks:guardrails -->\nG/);
  assert.doesNotMatch(out, /intro/);
});

test('full apply on a fake app repo: adds harness, leaves app files and pinned files alone', () => {
  const app = mkdtempSync(path.join(os.tmpdir(), 'aw-sync-'));
  mkdirSync(path.join(app, '.claude', 'agents'), { recursive: true });
  writeFileSync(path.join(app, '.claude', 'agents', 'reviewer.md'), 'custom\nardieworks-sync: skip\n');
  writeFileSync(path.join(app, '.claude', 'agents', 'app-only.md'), 'mine');
  writeFileSync(path.join(app, 'CLAUDE.md'), '# App\nkeep me\n');
  writeFileSync(path.join(app, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(npm:*)'] } }));
  const log = applyHarness(app);
  assert.ok(log.some((l) => l.includes('pinned') && l.includes('reviewer.md')));
  assert.equal(readFileSync(path.join(app, '.claude', 'agents', 'reviewer.md'), 'utf8'), 'custom\nardieworks-sync: skip\n');
  assert.equal(readFileSync(path.join(app, '.claude', 'agents', 'app-only.md'), 'utf8'), 'mine');
  assert.ok(existsSync(path.join(app, '.claude', 'agents', 'preview.md')));
  assert.ok(existsSync(path.join(app, '.claude', 'hooks', 'guard.mjs')));
  assert.ok(existsSync(path.join(app, '.claude', 'skills', 'app-design', 'references', 'typography.md')));
  const s = JSON.parse(readFileSync(path.join(app, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(s.permissions.allow, ['Bash(npm:*)']);
  assert.ok(s.hooks.PreToolUse && s.hooks.Stop);
  const md = readFileSync(path.join(app, 'CLAUDE.md'), 'utf8');
  assert.match(md, /keep me/);
  assert.match(md, /ardieworks:ownership/);
  assert.deepEqual(applyHarness(app).filter((l) => !l.startsWith('pinned')), [], 'second run changes nothing');
});

test('pin marker counts only on a line of its own, not in prose that mentions it', () => {
  assert.equal(isPinnedText('custom\nardieworks-sync: skip\n'), true);
  assert.equal(isPinnedText('<!-- ardieworks-sync: skip -->\n# Notes'), true);
  assert.equal(isPinnedText('// ardieworks-sync: skip'), true);
  assert.equal(isPinnedText('  # ardieworks-sync: skip  '), true);
  assert.equal(isPinnedText('/* ardieworks-sync: skip */'), true);
  assert.equal(isPinnedText('Two escape hatches: put `ardieworks-sync: skip` in a file to pin it'), false);
  assert.equal(isPinnedText('(To pin a file here, put `ardieworks-sync: skip` in it.)'), false);
  assert.equal(isPinnedText(''), false);
  assert.equal(isPinnedText(null), false);
});

test('an app CLAUDE.md that only documents the pin phrase still gets HQ blocks', () => {
  const app = mkdtempSync(path.join(os.tmpdir(), 'aw-sync-'));
  mkdirSync(path.join(app, '.claude', 'agents'), { recursive: true });
  writeFileSync(path.join(app, 'CLAUDE.md'), '# App\nTo pin a file, put `ardieworks-sync: skip` in it.\n');
  const log = applyHarness(app);
  assert.ok(!log.some((l) => l.includes('pinned') && l.includes('CLAUDE.md')));
  const md = readFileSync(path.join(app, 'CLAUDE.md'), 'utf8');
  assert.match(md, /To pin a file, put `ardieworks-sync: skip` in it\./);
  assert.match(md, /<!-- ardieworks:token-budget -->/);
});
