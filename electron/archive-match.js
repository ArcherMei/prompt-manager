import path from 'node:path';
import { modelKey } from './library-match.js';

const generic = new Set('a an and the of by for in on with ai lo ra lora loha lycoris model style anime illustrious illust pony sdxl xl il noob stable diffusion civitai red patreon genshin impact honkai star rail zenless zone zero zzz mihoyo hoyoai tier version outfit animagine 上的'.split(' '));
const archiveStem = (fileName = '') => fileName.replace(/\.html?$/i, '').normalize('NFKC').toLowerCase();
const saveTimestamp = /\s+\(\d{1,2}[_/-]\d{1,2}[_/-]\d{2,4}[^)]*\)$/;

function version(value) {
  const found = value.normalize('NFKC').match(/v(?:er(?:sion)?)?[\s_-]*(\d{1,3})(?:[._](\d{1,3}))?(?!\d)/i);
  return found ? `${Number(found[1])}.${Number(found[2] || 0)}` : null;
}

function words(value) {
  const pieces = value.normalize('NFKC')
    .replace(saveTimestamp, '')
    .replace(/\b(?:ho[_ -]?yo[_ -]?ai|lora|lycoris|loha)\b/gi, ' ')
    .replace(/(?:HoYoAI|HoyoAI|LoRA|LoHa|LyCORIS)/g, ' ')
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .toLowerCase().match(/[\p{Script=Latin}]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu) || [];
  return [...new Set(pieces.filter(word => word.length > 1 && !generic.has(word)))];
}

function archiveNames(archive) {
  return [archive.fileName.replace(/\.html?$/i, ''), archive.title].flatMap(value => {
    const cleaned = value.normalize('NFKC').replace(saveTimestamp, '').replace(/^(?:\[[^\]]*\]\s*)+/, '');
    return [cleaned, ...cleaned.split(/\s+[-|｜]\s+/)];
  }).map(words).filter(tokens => tokens.length);
}

function fuzzyMatch(names, file, counts, archiveVersion) {
  let score = 0;
  let reason;
  for (const a of names) for (const b of file.names) {
    const overlap = a.filter(word => b.includes(word));
    const distinct = overlap.filter(word => counts.get(word) <= 5);
    let value = 0;
    let evidence;
    if (a.join('') === b.join('') && a.join('').length >= 4) {
      value = 94;
      evidence = '网页标题与模型名称相近';
    } else if (overlap.length >= 2 || distinct.some(word => word.length >= 4 || /\p{Script=Han}/u.test(word))) {
      value = Math.round(54 + 20 * overlap.length / a.length + 16 * overlap.length / b.length);
      evidence = `共同关键词：${overlap.join('、')}`;
    } else {
      const prefix = [a.join(''), b.join('')].sort((x, y) => x.length - y.length);
      if (prefix[0].length >= 6 && prefix[1].startsWith(prefix[0])) {
        value = 72;
        evidence = `名称开头相同：${prefix[0]}`;
      }
    }
    if (value > score) { score = value; reason = evidence; }
  }
  if (score && archiveVersion && file.version) {
    if (archiveVersion === file.version) { score = Math.min(97, score + 12); reason += ` · 版本 ${file.version} 一致`; }
    else { score -= 12; reason += ` · 版本不同（${archiveVersion} / ${file.version}）`; }
  }
  return score >= 63 ? { score, reason } : null;
}

export function matchArchives(archives, models) {
  const files = models.filter(model => !model.missing).map(model => ({
    model,
    stem: modelKey(model.fileName),
    version: version(model.fileName),
    names: [path.parse(model.fileName).name, model.name, ...(model.aliases || [])].map(words).filter(tokens => tokens.length),
  }));
  const counts = new Map();
  for (const file of files) {
    for (const word of new Set(file.names.flat())) counts.set(word, (counts.get(word) || 0) + 1);
  }
  const liveIds = new Set(files.map(file => file.model.id));
  return archives.map(archive => {
    if (archive.missing) return { ...archive, matchStatus: 'missing', candidates: [] };
    const sameStem = files.filter(file => file.stem === archiveStem(archive.fileName));
    const sameFolder = sameStem.filter(file => path.dirname(file.model.path) === path.dirname(archive.path));
    const exact = sameFolder.length ? sameFolder : sameStem;
    const names = archiveNames(archive);
    const archiveVersion = version(archive.title) || version(archive.fileName);
    const candidates = files.flatMap(file => {
      const identical = sameStem.includes(file);
      const local = sameFolder.includes(file);
      const match = identical ? { score: local ? 100 : 98, reason: local ? '同目录、文件同名' : '文件同名' } : fuzzyMatch(names, file, counts, archiveVersion);
      return match ? [{ modelId: file.model.id, ...match }] : [];
    }).sort((a, b) => b.score - a.score);
    const withCandidates = { ...archive, candidates: candidates.slice(0, 5) };
    if (archive.linkMode === 'manual' || archive.modelId) {
      const matchStatus = !archive.modelId ? 'unlinked' : !liveIds.has(archive.modelId) ? 'missing-model' : archive.linkMode === 'manual' ? 'manual' : 'saved';
      return { ...withCandidates, matchStatus };
    }
    if (exact.length === 1) {
      const match = candidates.find(candidate => candidate.modelId === exact[0].model.id);
      return { ...withCandidates, modelId: match.modelId, matchStatus: 'auto', matchScore: match.score, matchReason: match.reason };
    }
    return { ...withCandidates, matchStatus: candidates.length ? 'review' : 'unmatched' };
  });
}
