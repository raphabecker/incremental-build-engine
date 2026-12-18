import { mkdir, readFile, writeFile } from 'node:fs/promises';

const [operation] = process.argv.slice(2);
await mkdir('dist', { recursive: true });

async function readJson(filename) {
  return JSON.parse(await readFile(filename, 'utf8'));
}

async function writeJson(filename, value) {
  await writeFile(filename, `${JSON.stringify(value, null, 2)}\n`);
}

if (operation === 'sales') {
  const sales = await readJson('data/sales.json');
  const units = sales.reduce((total, sale) => total + sale.quantity, 0);
  const revenueCents = sales.reduce((total, sale) => total + sale.quantity * sale.unitPriceCents, 0);
  await writeJson('dist/sales.json', { units, revenueCents });
} else if (operation === 'stock') {
  const stock = await readJson('data/stock.json');
  const units = stock.reduce((total, item) => total + item.quantity, 0);
  await writeJson('dist/stock.json', { products: stock.length, units });
} else if (operation === 'report') {
  const sales = await readJson('dist/sales.json');
  const stock = await readJson('dist/stock.json');
  const report = [
    '# Sales and inventory report',
    '',
    `- Units sold: ${sales.units}`,
    `- Revenue: $${(sales.revenueCents / 100).toFixed(2)}`,
    `- Products in inventory: ${stock.products}`,
    `- Units in inventory: ${stock.units}`,
    '',
  ].join('\n');
  await writeFile('dist/report.md', report);
} else {
  throw new Error(`Unknown operation ${JSON.stringify(operation)}`);
}
