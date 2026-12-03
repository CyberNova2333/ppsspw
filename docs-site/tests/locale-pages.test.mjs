// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));
async function pages(directory, prefix = '') {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) result.push(...await pages(path.join(directory, entry.name), relative));
    else if (entry.isFile() && entry.name.endsWith('.md')) result.push(relative);
  }
  return result;
}

test('published Chinese and English routes retain complete corresponding pages', async () => {
  const routes = async language => [
    'index.md',
    ...await pages(path.join(root, language, 'docs'), 'docs'),
    ...await pages(path.join(root, language, 'api-reference'), 'api-reference'),
  ].sort();
  const chinese = await routes('');
  const english = await routes('en');
  assert.deepEqual(english, chinese, 'Missing translations disable corresponding-page language navigation during publication');
});
