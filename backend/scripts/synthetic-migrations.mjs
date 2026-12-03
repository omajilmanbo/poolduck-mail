import { readFile, readdir } from 'node:fs/promises';

// Apply a historical schema (or its upgrade) inside a caller-owned temporary DB.
export async function applySyntheticMigrations(client, { after = '', through } = {}) {
  const root = new URL('../prisma/migrations/', import.meta.url);
  const entries = await readdir(root, { withFileTypes: true });
  const names = entries.filter(e => e.isDirectory()).map(e => e.name).sort();
  if (through && !names.includes(through)) throw new Error('Unknown migration boundary');
  for (const name of names) {
    if (name > after && (!through || name <= through)) {
      await client.query(await readFile(new URL(name + '/migration.sql', root), 'utf8'));
    }
  }
}
