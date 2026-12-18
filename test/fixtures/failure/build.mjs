import { mkdir, readFile, writeFile } from 'node:fs/promises';

const [operation] = process.argv.slice(2);
await mkdir('dist', { recursive: true });

if (operation === 'compile') {
  const mode = (await readFile('mode.txt', 'utf8')).trim();
  if (mode === 'ok') {
    await writeFile('dist/intermediate.txt', 'compiled');
  } else if (mode === 'fail') {
    await writeFile('dist/intermediate.txt', 'partial');
    process.stderr.write('fixture compilation failed\n');
    process.exitCode = 7;
  } else if (mode === 'wait') {
    await writeFile('dist/intermediate.txt', 'waiting');
    // Bound the fixture lifetime even if an interruption test fails.
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    process.exitCode = 8;
  } else if (mode !== 'omit') {
    throw new Error(`Unknown fixture mode ${JSON.stringify(mode)}`);
  }
} else if (operation === 'package') {
  const content = await readFile('dist/intermediate.txt', 'utf8');
  await writeFile('dist/package.txt', `package(${content})`);
} else if (operation === 'check') {
  await writeFile('dist/check.txt', 'verified');
} else {
  throw new Error(`Unknown fixture operation ${JSON.stringify(operation)}`);
}
