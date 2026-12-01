import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Library } from '../electron/library.js';

async function setup(t, files) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'lora-catalog-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const directory = path.join(temporary, 'library');
  await fs.mkdir(directory);
  for (const [relative, contents] of Object.entries(files)) {
    const file = path.join(directory, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, contents);
  }
  const library = new Library(path.join(temporary, 'settings'));
  await library.load();
  await library.setDirectory('storage', directory);
  return { library, directory: await fs.realpath(directory) };
}

test('catalog reads saved HTML titles and scores name variants without linking them', async t => {
  const { library, directory } = await setup(t, {
    'models/Cyrene_V2-IL.safetensors': 'v2',
    'models/Cyrene_V1-IL.safetensors': 'v1',
    'models/MiniMax_H3_Combat_LoRA.safetensors': 'unrelated',
    'models/Castorice.safetensors': 'model',
    'guides/Cyrene notes.html': '<title>Cyrene &#26132;&#28063; &amp; presets - v2.0 | LoRA | Civitai</title>',
    'guides/castorice.htm': '<title>Castorice reference</title>',
  });
  const before = (await fs.readdir(directory, { recursive: true })).sort();
  const { archives, models } = await library.list();
  const exact = archives.find(archive => archive.fileName === 'castorice.htm');
  const review = archives.find(archive => archive.fileName === 'Cyrene notes.html');
  assert.equal(exact.matchStatus, 'auto');
  assert.equal(exact.modelId, models.find(model => model.fileName === 'Castorice.safetensors').id);
  assert.equal(review.title, 'Cyrene 昔涟 & presets - v2.0 | LoRA | Civitai');
  assert.equal(review.matchStatus, 'review');
  assert.equal(review.modelId, null);
  assert.equal(review.candidates.length, 2);
  assert.equal(review.candidates[0].modelId, models.find(model => model.fileName === 'Cyrene_V2-IL.safetensors').id);
  assert.ok(review.candidates.every(candidate => candidate.score < 100 && candidate.reason));
  assert.deepEqual((await fs.readdir(directory, { recursive: true })).sort(), before);
});

test('same-folder exact name wins; duplicate models in other folders require a decision', async t => {
  const { library } = await setup(t, {
    'first/Vivian.safetensors': 'one', 'second/Vivian.safetensors': 'two',
    'first/Vivian.html': '<title>Local guide</title>', 'third/Vivian.html': '<title>Other guide</title>',
  });
  const { archives, models } = await library.list();
  assert.equal(archives.find(item => item.title === 'Local guide').modelId, models.find(item => item.relativePath === path.join('first', 'Vivian.safetensors')).id);
  const ambiguous = archives.find(item => item.title === 'Other guide');
  assert.equal(ambiguous.matchStatus, 'review');
  assert.equal(ambiguous.candidates.length, 2);
});

test('relink, unlink, and restore change only metadata and retain the original archive path', async t => {
  const { library, directory } = await setup(t, {
    'Hero.safetensors': 'original-model', 'models/HeroAlternate.safetensors': 'other-model',
    'guides/Hero.html': '<title>Hero</title><img src="Hero_files/image.png">',
    'guides/Hero_files/image.png': 'sample',
  });
  const before = (await fs.readdir(directory, { recursive: true })).sort();
  const { models, archives: [original] } = await library.list();
  assert.equal(original.matchStatus, 'auto');
  const other = models.find(item => item.id !== original.modelId);
  await library.linkArchive(original.id, other.id);
  const reopened = new Library(library.root);
  await reopened.load();
  assert.equal((await reopened.list()).archives[0].modelId, other.id);
  assert.equal((await reopened.list()).archives[0].matchStatus, 'manual');
  assert.equal(reopened.archivePath(original.id), original.path);
  await reopened.linkArchive(original.id, null);
  await reopened.refreshRepository();
  assert.equal((await reopened.list()).archives[0].matchStatus, 'unlinked');
  await reopened.linkArchive(original.id, null, 'auto');
  assert.equal((await reopened.list()).archives[0].modelId, original.modelId);
  assert.deepEqual((await fs.readdir(directory, { recursive: true })).sort(), before);
  assert.equal(await fs.readFile(path.join(directory, 'guides/Hero_files/image.png'), 'utf8'), 'sample');
});

test('deleted legacy paths are marked missing and do not block matching remaining files', async t => {
  const { library, directory } = await setup(t, { 'Hero.safetensors': 'model', 'Hero.html': '<title>Hero</title>' });
  const staleModel = { id: 'old-model', name: 'Hero', fileName: 'Hero.safetensors', path: path.join(directory, 'old-model', 'Hero.safetensors') };
  const staleArchive = { id: 'old-archive', title: 'Hero', fileName: 'Hero.html', path: path.join(directory, 'html-old-archive', 'Hero.html') };
  await library.commit({ ...library.data, models: [...library.data.models, staleModel], archives: [...library.data.archives, staleArchive] });
  const { models, archives } = await library.list();
  assert.equal(models.find(item => item.id === staleModel.id).missing, true);
  assert.equal(archives.find(item => item.id === staleArchive.id).matchStatus, 'missing');
  assert.equal(archives.find(item => item.id !== staleArchive.id).matchStatus, 'auto');
  assert.deepEqual(await library.cleanupPreview(), []);
});
