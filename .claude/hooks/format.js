// Claude Code runs this after it edits or writes a file. It formats that one file with oxfmt.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');
const file = JSON.parse(fs.readFileSync(0, 'utf8')).tool_input?.file_path;
const inside = file && path.relative(root, path.resolve(root, file));
if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) process.exit(0);
if (!/\.(ts|js|css|json)$/.test(inside)) process.exit(0);

const oxfmt = path.join(root, 'node_modules/oxfmt/bin/oxfmt');
if (!fs.existsSync(oxfmt)) {
  console.error('The file was not formatted: oxfmt is missing. Run npm install.');
  process.exit(1);
}
const r = spawnSync(process.execPath, [oxfmt, '--no-error-on-unmatched-pattern', inside], { cwd: root, encoding: 'utf8' });
if (r.status !== 0) {
  // Exit code 2 shows the message to Claude. It usually means the file has a syntax error.
  console.error(`oxfmt could not format ${inside}:\n${r.stderr || r.stdout || r.error}`);
  process.exit(2);
}
