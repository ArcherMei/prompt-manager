import fs from 'node:fs/promises';
import { scanModels } from './inventory.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { Buffer } from 'node:buffer';
import { hashFile, inside, copyHtml, compareFolders, copyCompared, exportWarehouse } from './folder-tools.js';
import { matchArchives } from './archive-match.js';

const modelExtensions = new Set(['.safetensors', '.ckpt', '.pt', '.pth', '.bin', '.gguf']);
const htmlEntities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

async function readArchiveTitle(file) {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(128 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const title = buffer.toString('utf8', 0, bytesRead).match(/<title\b[^>]*>([^<]{1,2000})<\/title\s*>/i)?.[1];
    return title?.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, value) => {
      if (!value.startsWith('#')) return htmlEntities[value.toLowerCase()] ?? entity;
      const hexadecimal = value[1].toLowerCase() === 'x';
      const code = Number.parseInt(value.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }).replace(/\s+/g, ' ').trim();
  } finally {
    await handle.close();
  }
}

export class Library {
  constructor(root) {
    this.root = root;
    this.dbPath = path.join(root, 'library.json');
    this.archiveTitles = new Map();
    this.data = { models: [], archives: [], inventoryLinks: {}, inventoryDirectory: null, storageDirectory: path.join(root, 'files'), deploymentDirectory: null };
  }

  async load() {
    await fs.mkdir(this.root, { recursive: true });
    try {
      const data = JSON.parse(await fs.readFile(this.dbPath, 'utf8'));
      if (!Array.isArray(data.models) || !Array.isArray(data.archives)) throw new Error('仓库数据格式错误');
      this.data = { ...this.data, ...data };
      if (!this.data.deploymentDirectory && data.inventoryDirectory) this.data.deploymentDirectory = data.inventoryDirectory;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  async commit(data) {
    const temp = `${this.dbPath}.tmp`;
    await fs.writeFile(temp, JSON.stringify(data, null, 2));
    await fs.rename(temp, this.dbPath);
    this.data = data;
  }

  model(id) {
    const model = this.data.models.find(item => item.id === id);
    if (!model) throw new Error('找不到 LoRA 记录');
    return model;
  }

  async list() {
    const root = this.data.storageDirectory;
    const models = await Promise.all(this.data.models.filter(model => inside(root, model.path)).map(async model => ({
      ...model,
      fileName: model.fileName || path.basename(model.path),
      name: model.name || path.parse(model.path).name,
      relativePath: path.relative(root, model.path),
      missing: !(await fs.lstat(model.path).catch(() => null))?.isFile(),
    })));
    models.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }) || a.relativePath.localeCompare(b.relativePath));
    const archives = await Promise.all(this.data.archives.filter(archive => inside(root, archive.path || this.archivePath(archive.id))).map(async archive => {
      const file = archive.path || this.archivePath(archive.id);
      const stat = await fs.lstat(file).catch(() => null);
      const record = { ...archive, title: archive.title || path.parse(file).name, path: file, relativePath: path.relative(root, file), missing: !stat?.isFile() };
      if (record.missing) return record;
      const stamp = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      let cached = this.archiveTitles.get(file);
      if (cached?.stamp !== stamp) {
        cached = { stamp, title: await readArchiveTitle(file).catch(() => null) };
        this.archiveTitles.set(file, cached);
      }
      return { ...record, title: cached.title || record.title };
    }));
    return {
      ...this.data,
      models,
      archives: matchArchives(archives, models).sort((a, b) => a.title.localeCompare(b.title, 'zh-CN', { numeric: true }) || a.relativePath.localeCompare(b.relativePath)),
    };
  }

  async setDirectory(kind, directory) {
    if (!['storage', 'deployment'].includes(kind)) throw new Error('无效的目录类型');
    const real = await fs.realpath(directory);
    if (!(await fs.stat(real)).isDirectory()) throw new Error('请选择文件夹');
    await fs.access(real, constants.R_OK | constants.W_OK);
    if (kind === 'deployment') {
      if (inside(real, this.data.storageDirectory) || inside(this.data.storageDirectory, real)) throw new Error('ComfyUI 模型文件夹与 LoRA 仓库文件夹不能相同或互相包含。');
      await this.commit({ ...this.data, deploymentDirectory: real });
      this.comparison = null;
      return;
    }
    const other = this.data.deploymentDirectory;
    if (other && (inside(real, other) || inside(other, real))) throw new Error('LoRA 仓库文件夹与 ComfyUI 模型文件夹不能相同或互相包含。');
    // Selecting an existing repository indexes it in place; it never migrates files.
    await this.commit({ ...this.data, storageDirectory: real });
    this.comparison = null;
    await this.refreshRepository();
  }

  async refreshRepository() {
    await fs.mkdir(this.data.storageDirectory, { recursive: true });
    const inventory = await scanModels(this.data.storageDirectory);
    const models = [...this.data.models];
    const archives = [...this.data.archives];
    const modelPaths = new Set(models.map(model => model.path));
    const archivePaths = new Set(archives.map(archive => archive.path || this.archivePath(archive.id)));
    for (const file of inventory.files) {
      if (!modelPaths.has(file.path)) models.push({ ...file, id: randomUUID(), aliases: [], createdAt: new Date().toISOString() });
    }
    async function visit(folder) {
      for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) await visit(file);
        else if (entry.isFile() && /\.html?$/i.test(entry.name) && !archivePaths.has(file)) {
          archives.push({ id: randomUUID(), path: file, fileName: entry.name, title: path.parse(entry.name).name, modelId: null, createdAt: new Date().toISOString() });
        }
      }
    }
    await visit(inventory.directory);
    if (models.length !== this.data.models.length || archives.length !== this.data.archives.length) await this.commit({ ...this.data, models, archives });
  }

  async compare() {
    this.comparison = await compareFolders(this.data.storageDirectory, this.data.deploymentDirectory);
    return this.comparison;
  }

  async copyMissing(ids, side, directory) {
    const results = await copyCompared(this.comparison, ids, side, directory);
    await this.refreshRepository();
    this.comparison = null;
    return results;
  }

  async exportZip(output, prompts) {
    return exportWarehouse(this.data.storageDirectory, output, { library: this.data, prompts });
  }

  async scanInventory(side = 'deployment') {
    if (!['storage', 'deployment'].includes(side)) throw new Error('请选择 LoRA 仓库或 ComfyUI 文件夹');
    const directory = side === 'storage' ? this.data.storageDirectory : this.data.deploymentDirectory;
    if (!directory) return { files: [], directory: '', warnings: [], side };
    await this.refreshRepository();
    const inventory = await scanModels(directory);
    inventory.files = inventory.files.map(file => {
      const managed = this.data.models.find(model => model.path === file.path || model.sourcePath === file.path);
      return managed ? { ...file, name: managed.name, aliases: managed.aliases } : file;
    });
    inventory.side = side;
    if (side === 'storage') {
      const { models, archives } = await this.list();
      const ids = new Map(models.map(model => [model.path, model.id]));
      inventory.files = inventory.files.map(file => ({
        ...file,
        htmlPaths: archives.filter(archive => !archive.missing && archive.modelId === ids.get(file.path)).map(archive => archive.path),
      }));
    }
    this.inventory = inventory;
    return inventory;
  }

  async linkPrompt(fileId, promptId, mode) {
    if (typeof promptId !== 'string' || !promptId || !['link', 'unlink', 'auto'].includes(mode)) throw new Error('无效的匹配操作');
    const file = this.inventory?.files.find(item => item.id === fileId);
    if (!file) throw new Error('文件列表已变化，请重新扫描后匹配');
    await fs.access(file.path);
    const links = { ...this.data.inventoryLinks };
    const previous = links[file.path] || {};
    const promptIds = new Set(previous.promptIds || []);
    const excluded = new Set(previous.excluded || []);
    promptIds.delete(promptId); excluded.delete(promptId);
    if (mode === 'link') promptIds.add(promptId);
    if (mode === 'unlink') excluded.add(promptId);
    links[file.path] = { promptIds: [...promptIds], excluded: [...excluded] };
    await this.commit({ ...this.data, inventoryLinks: links });
  }

  async deploy(id) {
    const model = this.model(id);
    if (!this.data.deploymentDirectory) throw new Error('请先选择本地 AI 的 LoRA 目录');
    const destination = path.join(this.data.deploymentDirectory, model.fileName);
    try {
      await fs.access(destination);
      const sourceHash = await hashFile(model.path);
      if (sourceHash === await hashFile(destination)) return { copied: false, destination };
      throw new Error(`目标目录已有不同内容的同名文件：${model.fileName}。请先在文件管理器中处理，软件不会覆盖它。`);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    // Exclusive creation prevents overwriting a file that appears after checking.
    await fs.copyFile(model.path, destination, constants.COPYFILE_EXCL);
    return { copied: true, destination };
  }

  async importModels(selected) {
    const models = [...this.data.models];
    const known = new Set(models.flatMap(item => [item.path, item.sourcePath].filter(Boolean)));
    const warnings = [];
    let added = 0;
    const storageDirectory = this.data.storageDirectory;
    await fs.mkdir(storageDirectory, { recursive: true });
    const realStorage = await fs.realpath(storageDirectory);
    const created = [];
    async function visit(file) {
      try {
        const stat = await fs.lstat(file);
        if (stat.isSymbolicLink()) return;
        if (stat.isDirectory()) {
          for (const name of await fs.readdir(file)) await visit(path.join(file, name));
        } else if (stat.isFile() && modelExtensions.has(path.extname(file).toLowerCase())) {
          const real = await fs.realpath(file);
          if (known.has(real)) return;
          const fileName = path.basename(real);
          const id = randomUUID();
          const target = inside(realStorage, real) ? real : path.join(storageDirectory, fileName);
          if (target !== real) { await fs.copyFile(real, target, constants.COPYFILE_EXCL); created.push(target); }
          known.add(real);
          models.push({ id, name: path.parse(fileName).name, fileName, path: target, sourcePath: real, size: stat.size, aliases: [], createdAt: new Date().toISOString() });
          added++;
        }
      } catch (error) { warnings.push(`${file}: ${error.message}`); }
    }
    for (const selectedPath of selected) await visit(selectedPath);
    try { await this.commit({ ...this.data, models }); }
    catch (error) {
      for (const folder of created) await fs.rm(folder, { recursive: true, force: true });
      throw error;
    }
    return { added, warnings };
  }

  async rename(id, name) {
    const model = this.model(id);
    if (typeof name !== 'string' || !name.trim() || name.length > 200) throw new Error('请输入 1–200 字的名称');
    const updated = { ...model, name: name.trim(), aliases: [...new Set([...model.aliases, model.name])] };
    await this.commit({ ...this.data, models: this.data.models.map(item => item.id === id ? updated : item) });
  }

  async importArchive(source, modelId = null) {
    if (!/\.html?$/i.test(source) || !(await fs.lstat(source)).isFile()) throw new Error('请选择 HTML 文件');
    if (modelId) await this.checkArchiveModel(modelId);
    const root = this.data.storageDirectory;
    const real = await fs.realpath(source);
    const { target, created } = inside(root, real) ? { target: real, created: [] } : await copyHtml(real, root);
    try {
      const existing = this.data.archives.find(a => (a.path || this.archivePath(a.id)) === target);
      if (existing && !modelId) return;
      const archive = { id: existing?.id || randomUUID(), title: path.parse(target).name, fileName: path.basename(target), path: target, modelId, createdAt: existing?.createdAt || new Date().toISOString() };
      if (modelId) archive.linkMode = 'manual';
      await this.commit({ ...this.data, archives: [...this.data.archives.filter(a => a.id !== archive.id), archive] });
    } catch (error) {
      for (const item of created.reverse()) await fs.rm(item, { recursive: true, force: true });
      throw error;
    }
  }

  async checkArchiveModel(modelId) {
    const file = this.model(modelId).path;
    if (!inside(this.data.storageDirectory, file) || !(await fs.lstat(file).catch(() => null))?.isFile()) throw new Error('请从当前 LoRA 仓库选择仍在磁盘上的模型');
  }

  async linkArchive(id, modelId, mode = 'manual') {
    if (!['manual', 'auto'].includes(mode) || (mode === 'auto' && modelId)) throw new Error('无效的网页配对操作');
    if (modelId) await this.checkArchiveModel(modelId);
    const file = this.archivePath(id);
    if (!inside(this.data.storageDirectory, file) || !(await fs.lstat(file).catch(() => null))?.isFile()) throw new Error('找不到当前仓库中的网页文件');
    const archives = this.data.archives.map(archive => archive.id === id ? { ...archive, modelId: modelId || null, linkMode: mode } : archive);
    await this.commit({ ...this.data, archives });
  }

  async cleanupPreview() {
    const root = this.data.storageDirectory;
    const items = [];
    for (const model of this.data.models) {
      if (path.dirname(model.path) === path.join(root, model.id) && (await fs.lstat(model.path).catch(() => null))?.isFile()) items.push({ kind: 'model', id: model.id, source: model.path, target: path.join(root, model.fileName) });
    }
    for (const archive of this.data.archives) {
      const source = this.archivePath(archive.id);
      if (inside(root, source) && path.basename(path.dirname(source)).startsWith(`html-${archive.id}`) && (await fs.lstat(source).catch(() => null))?.isFile()) {
        const model = this.data.models.find(m => m.id === archive.modelId);
        const planned = items.find(i => i.id === model?.id);
        const directory = planned ? root : model ? path.dirname(model.path) : root;
        items.push({ kind: 'html', id: archive.id, source, target: path.join(directory, archive.fileName) });
      }
    }
    const seen = new Set();
    for (const item of items) {
      const targets = [item.target];
      if (item.kind === 'html') for (const suffix of ['_files', '.files']) {
        const source = path.join(path.dirname(item.source), path.parse(item.source).name + suffix);
        if (await fs.lstat(source).catch(() => null)) targets.push(path.join(path.dirname(item.target), path.basename(source)));
      }
      item.conflict = false;
      for (const target of targets) {
        const key = target.normalize('NFKC').toLowerCase();
        if (seen.has(key) || await fs.lstat(target).catch(() => null)) item.conflict = true;
        seen.add(key);
      }
    }
    this.cleanupPlan = items;
    return items;
  }

  async cleanupLegacy() {
    const previous = JSON.stringify(this.cleanupPlan);
    const items = await this.cleanupPreview();
    if (previous !== JSON.stringify(items)) throw new Error('整理内容已变化，请重新预览。');
    if (items.some(i => i.conflict)) throw new Error('存在同名文件或网页资源冲突，请先处理后重新预览。');
    const created = [];
    try {
      for (const item of items) {
        if (item.kind === 'html') created.push(...(await copyHtml(item.source, path.dirname(item.target))).created);
        else { await fs.copyFile(item.source, item.target, constants.COPYFILE_EXCL); created.push(item.target); if (await hashFile(item.source) !== await hashFile(item.target)) throw new Error(`模型复制校验失败：${item.source}`); }
      }
      const links = { ...this.data.inventoryLinks };
      for (const item of items.filter(i => i.kind === 'model')) if (links[item.source]) links[item.target] = links[item.source];
      const relocate = list => list.map(record => { const item = items.find(i => i.id === record.id); return item ? { ...record, path: item.target } : record; });
      await this.commit({ ...this.data, models: relocate(this.data.models), archives: relocate(this.data.archives), inventoryLinks: links });
    } catch (error) { for (const item of created.reverse()) await fs.rm(item, { recursive: true, force: true }); throw error; }
    const warnings = [];
    for (const item of items) {
      try {
        await fs.unlink(item.source);
        if (item.kind === 'html') for (const suffix of ['_files', '.files']) await fs.rm(path.join(path.dirname(item.source), path.parse(item.source).name + suffix), { recursive: true, force: true });
      } catch (error) { warnings.push(`${item.source}: ${error.message}`); }
    }
    for (const item of [...items].reverse()) await fs.rmdir(path.dirname(item.source)).catch(() => {});
    this.cleanupPlan = null;
    return { count: items.length, warnings };
  }

  archivePath(id) {
    const archive = this.data.archives.find(item => item.id === id);
    if (!archive || !/^[\w-]+$/.test(archive.id) || path.basename(archive.fileName) !== archive.fileName) throw new Error('无效的网页存档');
    return archive.path || path.join(this.root, 'archives', archive.id, archive.fileName);
  }
}

