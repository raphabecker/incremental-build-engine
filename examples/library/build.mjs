import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';

const [operation, source, destination] = process.argv.slice(2);
await mkdir('dist', { recursive: true });

if (operation === 'copy') {
  await copyFile(source, destination);
} else if (operation === 'package') {
  const exports = { './labels': './labels.mjs', './math': './math.mjs' };
  const checksums = {};
  for (const filename of ['labels.mjs', 'math.mjs']) {
    const content = await readFile(`dist/${filename}`);
    checksums[filename] = createHash('sha256').update(content).digest('hex');
  }
  const manifest = { name: 'example-utils', version: '1.0.0', type: 'module', exports };
  await writeFile('dist/package.json', `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile('dist/checksums.json', `${JSON.stringify(checksums, null, 2)}\n`);
} else {
  throw new Error(`Unknown operation ${JSON.stringify(operation)}`);
}
