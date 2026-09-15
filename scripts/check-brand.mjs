import { readFile, readdir } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import process from 'node:process';

const root = process.cwd();
const ignoredDirs = new Set(['.git', 'node_modules', 'dist', '.next', 'coverage', '.turbo', '.cache']);
const textExt = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.md', '.yaml', '.yml', '.prisma']);
const forbidden = ['@' + 'mm/', 'mm' + '-platform'];
const hits = [];

async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && ignoredDirs.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(path);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!textExt.has(extname(entry.name)) && !['AGENTS.md', 'CLAUDE.md', 'README.md', 'Note.md'].includes(entry.name)) continue;
    const text = await readFile(path, 'utf8');
    for (const token of forbidden) {
      if (text.includes(token)) hits.push(`${relative(root, path)}: forbidden legacy token ${JSON.stringify(token)}`);
    }
  }
}

await walk(root);
if (hits.length) {
  console.error(hits.join('\n'));
  process.exit(1);
}
console.log('Brand check passed: Xcrossify naming is consistent.');
