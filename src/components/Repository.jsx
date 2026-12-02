import { useEffect, useMemo, useState } from 'react';
import { inventoryMatches, matchPrompt } from '../../electron/library-match.js';
import './Repository.css';

const empty = { models: [], archives: [] };
const sizeLabel = bytes => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
const archiveLabels = {
  auto: '同名配对', saved: '已有配对', manual: '已确认', review: '待确认', unmatched: '未配对', unlinked: '已取消配对', 'missing-model': '原模型已失联', missing: '网页已失联',
};
const isLinked = archive => ['auto', 'manual', 'saved'].includes(archive.matchStatus);
const needsReview = archive => archive.matchStatus === 'review' || archive.matchStatus === 'missing-model';
const normalize = value => value.normalize('NFKC').toLowerCase().trim();
const modelText = model => [model.name, model.fileName, model.relativePath, ...(model.aliases || [])].join(' ');
const includesQuery = (text, query) => normalize(query).split(/\s+/).every(word => normalize(text).includes(word));

function ArchiveStatus({ archive }) {
  const color = isLinked(archive) ? 'matched' : needsReview(archive) ? 'review' : archive.missing ? 'missing' : '';
  return <span className={`match-badge ${color}`}>{archiveLabels[archive.matchStatus]}</span>;
}

function ArchivePicker({ models, linkedId, busy, onLink }) {
  const [query, setQuery] = useState('');
  const options = query.trim() ? models.filter(model => model.id !== linkedId && includesQuery(modelText(model), query)) : [];
  return <details className="catalog-picker">
    <summary>搜索并选择模型</summary>
    <input aria-label="搜索可配对的模型" placeholder="输入模型名称或文件名" value={query} onChange={event => setQuery(event.target.value)} />
    {options.slice(0, 12).map(model => <button key={model.id} disabled={busy} onClick={() => onLink(model.id)} className="catalog-option">
      <strong>{model.name}</strong><small>{model.relativePath}</small>
    </button>)}
    {query.trim() && !options.length && <p className="detail-hint">没有找到符合条件的模型。</p>}
    {options.length > 12 && <p className="detail-hint">找到 {options.length} 个模型。继续输入可缩小范围。</p>}
  </details>;
}

export default function Repository({ view, prompts, categories, onOpenPrompt, onToggleSelection, selectedPrompts, onManage, onBrowse }) {
  const api = window.api?.library;
  const [library, setLibrary] = useState(empty);
  const [busy, setBusy] = useState(Boolean(api));
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [modelQuery, setModelQuery] = useState('');
  const [archiveQuery, setArchiveQuery] = useState('');
  const [modelFilter, setModelFilter] = useState('all');
  const [archiveFilter, setArchiveFilter] = useState('all');
  const [selectedModelId, setSelectedModelId] = useState(null);
  const [selectedArchiveId, setSelectedArchiveId] = useState(null);
  const [editing, setEditing] = useState(null);
  const [name, setName] = useState('');
  const isModels = view === 'repository';

  useEffect(() => {
    let active = true;
    if (api) api.list().then(result => {
      if (!active) return;
      if (result.success) setLibrary(result.data);
      else setError(result.error);
    }).catch(error => { if (active) setError(error.message); }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [api]);

  async function run(action, successMessage = '') {
    if (busy || !api) return false;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await action();
      if (!result.success) throw new Error(result.error);
      if (result.data) setLibrary(result.data);
      if (result.canceled) return false;
      if (result.copied !== undefined) successMessage = `${result.copied ? '已复制模型' : '目标已有相同模型'} · ${result.destination}`;
      if (result.added !== undefined) successMessage = `已新增 ${result.added} 个模型`;
      setMessage(successMessage);
      if (result.warnings?.length) setError(result.warnings.join('\n'));
      return true;
    } catch (error) { setError(error.message); }
    finally { setBusy(false); }
    return false;
  }

  const liveModels = useMemo(() => library.models.filter(model => !model.missing), [library.models]);
  const modelsById = useMemo(() => new Map(library.models.map(model => [model.id, model])), [library.models]);
  const matchedFiles = useMemo(() => inventoryMatches(liveModels, prompts, library.inventoryLinks || {}), [liveModels, prompts, library.inventoryLinks]);
  const models = useMemo(() => [...matchedFiles, ...library.models.filter(model => model.missing).map(model => ({ ...model, matches: [] }))].map(model => ({
    ...model,
    guides: library.archives.filter(archive => isLinked(archive) && archive.modelId === model.id),
    suggestions: library.archives.flatMap(archive => {
      if (!needsReview(archive)) return [];
      const candidate = archive.candidates.find(candidate => candidate.modelId === model.id);
      return candidate ? [{ archive, ...candidate }] : [];
    }).sort((a, b) => b.score - a.score),
  })), [matchedFiles, library.models, library.archives]);
  const archiveCount = library.archives.filter(archive => !archive.missing).length;
  const reviewCount = library.archives.filter(needsReview).length;

  const visibleModels = models.filter(model => {
    if (modelFilter === 'missing' ? !model.missing : model.missing) return false;
    if (modelFilter === 'with-guide' && !model.guides.length) return false;
    if (modelFilter === 'without-guide' && model.guides.length) return false;
    if (modelFilter === 'matched' && !model.matches.length) return false;
    if (modelFilter === 'unmatched' && model.matches.length) return false;
    const related = [...model.guides, ...model.suggestions.map(item => item.archive)];
    return includesQuery([modelText(model), ...related.flatMap(archive => [archive.title, archive.fileName]), ...model.matches.map(p => `${p.text} ${p.note || ''} ${p.extraTag || ''}`)].join(' '), modelQuery);
  });
  const visibleArchives = library.archives.filter(archive => {
    if (archiveFilter === 'missing' ? !archive.missing : archive.missing) return false;
    if (archiveFilter === 'linked' && !isLinked(archive)) return false;
    if (archiveFilter === 'review' && !needsReview(archive)) return false;
    if (archiveFilter === 'unlinked' && (isLinked(archive) || needsReview(archive))) return false;
    const related = [archive.modelId, ...archive.candidates.map(candidate => candidate.modelId)].map(id => modelsById.get(id)).filter(Boolean);
    return includesQuery([archive.title, archive.fileName, archive.relativePath, ...related.map(modelText)].join(' '), archiveQuery);
  });
  const model = visibleModels.find(model => model.id === selectedModelId) || visibleModels[0];
  const archive = visibleArchives.find(archive => archive.id === selectedArchiveId) || visibleArchives[0];
  const pairedModel = archive && isLinked(archive) ? modelsById.get(archive.modelId) : null;
  const unmatchedTags = isModels ? prompts.filter(prompt => /<(?:lora|lyco):/i.test(`${prompt.text} ${prompt.extraTag || ''}`) && !liveModels.some(model => matchPrompt(prompt, model))) : [];

  function openModel(id) {
    setModelQuery('');
    setModelFilter('all');
    setSelectedModelId(id);
    setEditing(null);
    onBrowse('repository');
  }

  function openArchive(id) {
    setArchiveQuery('');
    setArchiveFilter('all');
    setSelectedArchiveId(id);
    onBrowse('archives');
  }

  function setArchiveLink(archiveId, modelId, mode) {
    const success = mode === 'auto' ? '已恢复自动配对' : modelId ? '已保存网页与模型的配对' : '已取消配对';
    return run(() => api.linkArchive(archiveId, modelId, mode), success);
  }

  function guideCard(guide, suggestion) {
    return <article className="catalog-card" key={guide.id}>
      <div className="catalog-card-heading"><strong>{guide.title}</strong>{suggestion ? <span className="match-badge review">{suggestion.score}/100</span> : <ArchiveStatus archive={guide} />}</div>
      <small>{suggestion?.reason || guide.matchReason || guide.relativePath}</small>
      <div className="catalog-actions">
        <button className="btn-secondary" disabled={busy} onClick={() => run(() => api.preview(guide.id))}>查看 HTML</button>
        {suggestion && <button className="btn-primary" disabled={busy} onClick={() => setArchiveLink(guide.id, model.id)}>确认配对</button>}
        <button disabled={busy} onClick={() => openArchive(guide.id)}>{suggestion ? '查看其他候选' : '配对详情'}</button>
      </div>
    </article>;
  }

  return <section className="repository lora-catalog">
    <header className="repository-header">
      <div><h1>LoRA 仓库</h1><div className="catalog-location"><p title={library.storageDirectory}>{library.storageDirectory}</p><button className="catalog-text-button" disabled={busy || !api} onClick={() => run(() => api.setDirectory('storage'), '已读取所选 LoRA 仓库')}>选择仓库文件夹</button></div></div>
      <div className="repository-actions">
        <button className="btn-secondary" onClick={onManage}>文件夹管理</button>
        {isModels ? <>
          <button className="btn-secondary" disabled={busy || !api} onClick={() => run(() => api.importModels(true))}>添加文件夹</button>
          <button className="btn-primary" disabled={busy || !api} onClick={() => run(() => api.importModels(false))}>添加 LoRA</button>
        </> : <button className="btn-primary" disabled={busy || !api} onClick={() => run(() => api.importArchive(null), '已保存 HTML')}>添加 HTML</button>}
      </div>
    </header>
    <nav className="catalog-tabs" aria-label="浏览 LoRA 仓库">
      <button aria-current={isModels ? 'page' : undefined} onClick={() => onBrowse('repository')}>模型 <span>{liveModels.length}</span></button>
      <button aria-current={!isModels && archiveFilter !== 'review' ? 'page' : undefined} onClick={() => { setArchiveFilter('all'); onBrowse('archives'); }}>HTML 说明 <span>{archiveCount}</span></button>
      {reviewCount > 0 && <button aria-current={!isModels && archiveFilter === 'review' ? 'page' : undefined} className="catalog-review-link" onClick={() => { setArchiveFilter('review'); setArchiveQuery(''); onBrowse('archives'); }}>待确认配对 <span>{reviewCount}</span></button>}
    </nav>
    {!api && <p className="repository-notice">请在桌面版打开本地 LoRA 仓库。</p>}
    {error && <p className="repository-error" role="alert">{error}</p>}
    <p className="repository-status" role="status">{busy ? '正在读取仓库…' : message}</p>
    <div className="repository-toolbar">
      <input aria-label="搜索 LoRA 仓库" placeholder="搜索模型名称、文件名或网页标题" value={isModels ? modelQuery : archiveQuery} onChange={event => (isModels ? setModelQuery : setArchiveQuery)(event.target.value)} />
      {isModels ? <select aria-label="筛选模型状态" value={modelFilter} onChange={event => setModelFilter(event.target.value)}>
        <option value="all">全部模型</option><option value="with-guide">有 HTML 说明</option><option value="without-guide">没有 HTML 说明</option><option value="matched">已关联 Prompt</option><option value="unmatched">未关联 Prompt</option><option value="missing">已失联</option>
      </select> : <select aria-label="筛选网页配对状态" value={archiveFilter} onChange={event => setArchiveFilter(event.target.value)}>
        <option value="all">全部网页</option><option value="linked">已配对</option><option value="review">待确认</option><option value="unlinked">未配对</option><option value="missing">已失联</option>
      </select>}
      <button className="btn-secondary" disabled={busy || !api} onClick={() => run(() => api.list(), '已刷新仓库')}>重新扫描</button>
    </div>

    <div className="repository-workspace">
      <div className="model-list" aria-label={isModels ? '模型列表' : 'HTML 说明列表'}>
        <div className="catalog-list-count">{isModels ? `${visibleModels.length} 个模型` : `${visibleArchives.length} 份说明`}</div>
        {isModels ? visibleModels.map(item => <button key={item.id} aria-pressed={model?.id === item.id} className={`model-row ${model?.id === item.id ? 'active' : ''}`} onClick={() => { setSelectedModelId(item.id); setEditing(null); }}>
          <div className="model-row-heading"><strong>{item.name}</strong>
            {item.missing ? <span className="match-badge missing">已失联</span> : item.guides.length ? <span className="match-badge matched">{item.guides.length} 份 HTML</span> : item.suggestions.length ? <span className="match-badge review">有候选</span> : null}
          </div>
          <small title={item.path}>{item.relativePath}</small>
        </button>) : visibleArchives.map(item => <button key={item.id} aria-pressed={archive?.id === item.id} className={`model-row ${archive?.id === item.id ? 'active' : ''}`} onClick={() => setSelectedArchiveId(item.id)}>
          <div className="model-row-heading"><strong>{item.title}</strong><ArchiveStatus archive={item} /></div>
          <small title={item.path}>{isLinked(item) ? modelsById.get(item.modelId)?.fileName : item.relativePath}</small>
        </button>)}
        {!(isModels ? visibleModels.length : visibleArchives.length) && !busy && <div className="repository-empty"><p>{isModels ? '没有符合条件的模型' : '没有符合条件的 HTML 说明'}</p></div>}
      </div>

      {isModels && model && <aside className="model-detail" key={model.id}>
        <div className="catalog-detail-heading"><h2>{model.name}</h2><button className="catalog-text-button" disabled={busy} onClick={() => { setName(model.name); setEditing(model.id); }}>修改显示名称</button></div>
        {editing === model.id && <form className="rename-form" onSubmit={async event => { event.preventDefault(); if (await run(() => api.rename(model.id, name), '已更新显示名称')) setEditing(null); }}>
          <label>显示名称<input autoFocus maxLength={200} required value={name} onChange={event => setName(event.target.value)} /></label>
          <div><button className="btn-primary" disabled={busy}>保存</button><button type="button" className="btn-secondary" onClick={() => setEditing(null)}>取消</button></div>
        </form>}
        <p className="detail-path" title={model.path}>{model.relativePath} · {sizeLabel(model.size)}</p>
        <div className="catalog-actions">
          <button className="btn-secondary" disabled={busy || model.missing} onClick={() => run(() => api.reveal('model', model.id))}>定位模型文件</button>
          <button className="btn-secondary" disabled={busy || model.missing || !library.deploymentDirectory} onClick={() => run(() => api.deploy(model.id))}>复制到 ComfyUI</button>
        </div>
        <div className="detail-section-heading"><h3>HTML 说明</h3><button disabled={busy || model.missing} onClick={() => run(() => api.importArchive(model.id), '已保存并配对 HTML')}>添加说明</button></div>
        {model.guides.length ? model.guides.map(guide => guideCard(guide)) : <p className="detail-hint">这个模型还没有配对的 HTML 说明。</p>}
        {model.suggestions.length > 0 && <><div className="detail-section-heading"><h3>候选说明</h3></div>{model.suggestions.map(item => guideCard(item.archive, item))}</>}
        <div className="detail-section-heading"><h3>已关联的 Prompt / Tag</h3><span>{model.matches.length}</span></div>
        {model.matches.map(prompt => <div className="matched-prompt" key={prompt.id}><strong>{prompt.note || prompt.extraTag || prompt.text}</strong><code>{prompt.text}</code><small>Main Note · {prompt.note || '（未填写）'}</small><small>Complex LoRA Tag · {prompt.extraTag || '（未填写）'}</small><small>{categories.find(category => category.id === prompt.categoryId)?.name || '未分类'} · {prompt.reason}</small><div><button onClick={() => onOpenPrompt(prompt)}>前往分类</button><button onClick={() => onToggleSelection(prompt)}>{selectedPrompts.some(item => item.id === prompt.id) ? '移出 Builder' : '加入 Builder'}</button></div></div>)}
      </aside>}

      {!isModels && archive && <aside className="model-detail" key={archive.id}>
        <div className="catalog-detail-heading"><h2>{archive.title}</h2><ArchiveStatus archive={archive} /></div>
        <p className="detail-path" title={archive.path}>{archive.relativePath}</p>
        <div className="catalog-actions">
          <button className="btn-primary" disabled={busy || archive.missing} onClick={() => run(() => api.preview(archive.id))}>查看 HTML</button>
          <button className="btn-secondary" disabled={busy || archive.missing} onClick={() => run(() => api.reveal('archive', archive.id))}>定位 HTML 文件</button>
        </div>
        {!archive.missing && <>
          <div className="detail-section-heading"><h3>配对模型</h3></div>
          {pairedModel ? <article className="catalog-card">
            <div className="catalog-card-heading"><strong>{pairedModel.name}</strong>{archive.matchScore && <span className="match-badge matched">{archive.matchScore}/100</span>}</div>
            <small>{pairedModel.relativePath}{archive.matchReason && ` · ${archive.matchReason}`}</small>
            <div className="catalog-actions"><button className="btn-secondary" disabled={busy} onClick={() => openModel(pairedModel.id)}>查看模型</button><button disabled={busy} onClick={() => setArchiveLink(archive.id, null)}>取消配对</button></div>
          </article> : <p className="detail-hint">{archive.matchStatus === 'missing-model' ? '原来配对的模型文件已失联。' : '尚未配对模型。'}</p>}
          {!pairedModel && archive.candidates.length > 0 && <>
            <div className="detail-section-heading"><h3>候选模型</h3></div>
            {archive.candidates.map(candidate => {
              const item = modelsById.get(candidate.modelId);
              return <article className="catalog-card" key={item.id}>
                <div className="catalog-card-heading"><strong>{item.name}</strong><span className="match-badge review">{candidate.score}/100</span></div>
                <small>{item.relativePath} · {candidate.reason}</small>
                <div className="catalog-actions"><button className="btn-secondary" onClick={() => openModel(item.id)}>查看模型</button><button className="btn-primary" disabled={busy} onClick={() => setArchiveLink(archive.id, item.id)}>确认配对</button></div>
              </article>;
            })}
          </>}
          <ArchivePicker models={liveModels} linkedId={pairedModel?.id} busy={busy} onLink={id => setArchiveLink(archive.id, id)} />
          {['unlinked', 'manual', 'saved', 'missing-model'].includes(archive.matchStatus) && <button className="catalog-text-button" disabled={busy} onClick={() => setArchiveLink(archive.id, null, 'auto')}>恢复自动配对</button>}
        </>}
      </aside>}
    </div>
    {unmatchedTags.length > 0 && <details className="unmatched-tags"><summary>{unmatchedTags.length} 条 LoRA Prompt 尚未匹配仓库文件</summary>{unmatchedTags.map(prompt => <button key={prompt.id} onClick={() => onOpenPrompt(prompt)}>{prompt.text}</button>)}</details>}
  </section>;
}
