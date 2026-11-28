#!/usr/bin/env node
// Apply the ArdieWorks harness to ONE app-repo checkout, in place.
// Used by scripts/sync-agents.sh; safe to run by hand on a local checkout.
//
//   node scripts/lib/apply-harness.mjs <app-checkout-dir>
//
// It only touches what HQ owns, and never app-specific content:
//   .claude/agents/<canonical>.md   replaced (extra app agents untouched)
//   .claude/skills/<canonical>/     replaced (extra app skills untouched)
//   .claude/hooks/*.mjs             replaced
//   .claude/settings.json           ONLY the "hooks" key, plus removal of
//                                   allow rules HQ itself retired; every other
//                                   permission stays as the repo has it
//   CLAUDE.md                       ONLY the <!-- ardieworks:NAME --> blocks;
//                                   a block the app lacks is appended at the end
// A file with "ardieworks-sync: skip" on a line of its own is left exactly as
// it is. Comment marks around it are fine (<!-- -->, #, //, /* */); prose that
// only mentions the phrase, like CLAUDE.md's own docs, does not pin a file.
// Prints one line per change; prints nothing else.

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HQ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKIP = 'ardieworks-sync: skip';
// Allow rules HQ used to ship and has since withdrawn.
export const RETIRED_ALLOW = ['Bash(security find-internet-password:*)'];

const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };
// Strip comment wrappers and spaces from a line; what's left must be the marker.
const COMMENT_WRAP = /^\s*(?:<!--|\/\*+|\/\/+|#+|\*)?\s*|\s*(?:-->|\*+\/)?\s*$/g;
export const isPinnedText = (text) =>
  (text || '').split(/\r?\n/).some((line) => line.replace(COMMENT_WRAP, '') === SKIP);
const pinned = (p) => isPinnedText(read(p));

function writeIfChanged(file, content, log, label) {
  const before = read(file);
  if (before === content) return;
  if (pinned(file)) { log.push(`pinned (left alone): ${label}`); return; }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  log.push(`${before == null ? 'added' : 'updated'}: ${label}`);
}

export function mergeSettings(appText, templateSettings) {
  const app = appText ? JSON.parse(appText) : {};
  const out = { ...app };
  if (templateSettings.hooks) out.hooks = templateSettings.hooks;
  if (out.permissions?.allow) {
    out.permissions = { ...out.permissions, allow: out.permissions.allow.filter((r) => !RETIRED_ALLOW.includes(r)) };
  }
  if (!appText) out.permissions = templateSettings.permissions; // brand-new file: start from the template
  return `${JSON.stringify(out, null, 2)}\n`;
}

const BLOCK = /<!-- ardieworks:([\w-]+) -->[\s\S]*?<!-- \/ardieworks:\1 -->/g;

export function mergeClaudeMd(appText, hqText) {
  if (appText == null) return hqText;
  let out = appText;
  for (const m of hqText.matchAll(BLOCK)) {
    const [whole, name] = m;
    const re = new RegExp(`<!-- ardieworks:${name} -->[\\s\\S]*?<!-- \\/ardieworks:${name} -->`);
    out = re.test(out) ? out.replace(re, () => whole) : `${out.replace(/\s*$/, '')}\n\n${whole}\n`;
  }
  return out;
}

export function applyHarness(app, hq = HQ) {
  const log = [];
  const P = (...p) => path.join(app, ...p);

  for (const f of readdirSync(path.join(hq, 'plugins/ardieworks/agents')).filter((f) => f.endsWith('.md'))) {
    writeIfChanged(P('.claude/agents', f), read(path.join(hq, 'plugins/ardieworks/agents', f)), log, `.claude/agents/${f}`);
  }
  for (const f of readdirSync(path.join(hq, 'plugins/ardieworks/hooks')).filter((f) => f.endsWith('.mjs'))) {
    writeIfChanged(P('.claude/hooks', f), read(path.join(hq, 'plugins/ardieworks/hooks', f)), log, `.claude/hooks/${f}`);
  }
  const skillsDir = path.join(hq, 'plugins/ardieworks/skills');
  for (const name of readdirSync(skillsDir)) {
    const src = path.join(skillsDir, name); const dst = P('.claude/skills', name);
    if (pinned(path.join(dst, 'SKILL.md'))) { log.push(`pinned (left alone): .claude/skills/${name}/`); continue; }
    const before = snapshot(dst);
    rmSync(dst, { recursive: true, force: true });
    cpSync(src, dst, { recursive: true });
    if (before !== snapshot(dst)) log.push(`${before ? 'updated' : 'added'}: .claude/skills/${name}/`);
  }

  const tmpl = JSON.parse(read(path.join(hq, 'template/.claude/settings.json')));
  const settingsPath = P('.claude/settings.json');
  writeIfChanged(settingsPath, mergeSettings(read(settingsPath), tmpl), log, '.claude/settings.json (hooks key + retired rules only)');

  writeIfChanged(P('CLAUDE.md'), mergeClaudeMd(read(P('CLAUDE.md')), read(path.join(hq, 'CLAUDE.md'))), log, 'CLAUDE.md (marked ardieworks blocks only)');
  return log;
}

function snapshot(dir) {
  if (!existsSync(dir)) return '';
  const parts = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else parts.push(`${path.relative(dir, p)}\n${read(p)}`);
    }
  };
  walk(dir);
  return parts.join('\0');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const app = process.argv[2];
  if (!app || !existsSync(app)) { console.error('usage: apply-harness.mjs <app-checkout-dir>'); process.exit(1); }
  for (const line of applyHarness(path.resolve(app))) console.log(`  ${line}`);
}
