/**
 * 图像盲评映射恢复：把匿名评分表接上 IMG → story / segment_index / condition 映射，
 * 生成正式一致性报告所需的输入表。
 *
 * 用法：
 *   npx tsx scripts/image-map-restore.ts --input <输入目录> --out <输出目录>
 *   npx tsx scripts/image-map-restore.ts --a=<评分表_第一.csv> --b=<评分表_第二.csv> --mapping=<映射.csv|json> --ai=<scores_images.csv> --out=<输出目录>
 *   npx tsx scripts/image-map-restore.ts --selftest
 *
 * 输入目录自动识别：
 *   - A：评分表_第一.csv / scores_images_human.csv
 *   - B：评分表_第二.csv / scores_images_human_rater2.csv
 *   - 映射：文件名含「映射 / mapping / key」的 .csv 或 .json
 *   - AI：scores_images.csv
 *
 * 输出目录：
 *   - scores_images_human.csv          （A，恢复映射）
 *   - scores_images_human_rater2.csv   （B，恢复映射）
 *   - scores_images.csv                （AI，原样复制）
 *   - 映射_还原后.csv                   （IMG → story/segment/condition，审计用）
 *
 * 原始匿名 CSV 不改；脚本只读取、只写输出目录。
 */
import fs from 'fs';
import path from 'path';
import os from 'os';

const ITEM_COLUMNS = ['char_present', 'age_sex', 'face', 'hair', 'build', 'outfit', 'prop'] as const;

// ── 基础工具 ──────────────────────────────────────────────────────────

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cur += '"';
          i++;
        } else inQ = false;
      } else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') {
      row.push(cur);
      cur = '';
    } else if (ch === '\n') {
      row.push(cur);
      rows.push(row);
      row = [];
      cur = '';
    } else if (ch !== '\r') cur += ch;
  }
  if (cur !== '' || row.length > 0) {
    row.push(cur);
    rows.push(row);
  }
  return rows.filter(r => r.some(c => c.trim() !== ''));
}

interface CsvTable {
  header: string[];
  rows: Record<string, string>[];
}

function readCsv(file: string): CsvTable {
  const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  const table = parseCsv(text);
  if (table.length === 0) throw new Error(`CSV 为空：${file}`);
  const header = table[0].map(h => h.trim());
  const rows = table.slice(1).map(cols => {
    const obj: Record<string, string> = {};
    header.forEach((h, i) => {
      obj[h] = (cols[i] ?? '').trim();
    });
    return obj;
  });
  return { header, rows };
}

function csvEscape(v: string): string {
  return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

function writeCsv(file: string, header: string[], rows: Record<string, string>[]): void {
  const lines = [header.map(csvEscape).join(',')];
  for (const r of rows) lines.push(header.map(h => csvEscape(r[h] ?? '')).join(','));
  fs.writeFileSync(file, '﻿' + lines.join('\n') + '\n', 'utf8');
}

const pick = (row: Record<string, string>, candidates: string[]): string | undefined => {
  for (const c of candidates) {
    const hit = Object.keys(row).find(k => k.toLowerCase() === c.toLowerCase());
    if (hit && row[hit] !== undefined && row[hit].trim() !== '') return row[hit].trim();
  }
  return undefined;
};

function normalizeId(v: string): string {
  const base = path.basename(v.trim());
  return base.replace(/\.(png|jpg|jpeg|webp)$/i, '');
}

function normalizeCondition(v: string): 'before' | 'after' | null {
  const s = v.trim().toLowerCase();
  if (['before', 'pre', '前', '优化前', '前组', 'before（前）', '优化前(before)'].includes(s)) return 'before';
  if (['after', 'post', '后', '优化后', '后组', 'after（后）', '优化后(after)'].includes(s)) return 'after';
  if (s.includes('前') || s.includes('before')) return 'before';
  if (s.includes('后') || s.includes('after')) return 'after';
  return null;
}

const ID_KEYS = ['anonymized_id', 'anonymous_id', 'id', '匿名编号', '编号', 'image_id', 'img', 'image_file', '图片', '图片文件'];
const STORY_KEYS = ['story', '故事', '故事名', '故事名称'];
const SEG_KEYS = ['segment_index', 'segment', 'seg', '段', '段号', '段索引', '段编号'];
const COND_KEYS = ['condition', '条件', '档位', '前后', '分组', '组别', 'before_after'];

interface MappingEntry {
  story: string;
  segmentIndex: number;
  condition: 'before' | 'after';
}

function parseMappingRows(rows: Record<string, string>[], label: string): Map<string, MappingEntry> {
  const map = new Map<string, MappingEntry>();
  for (const row of rows) {
    const idRaw = pick(row, ID_KEYS);
    const story = pick(row, STORY_KEYS);
    const segRaw = pick(row, SEG_KEYS);
    const condRaw = pick(row, COND_KEYS);
    if (!idRaw || !story || segRaw === undefined || !condRaw) {
      throw new Error(`${label} 缺字段（需要 IMG 编号、故事、段号、condition）：${JSON.stringify(row)}`);
    }
    const id = normalizeId(idRaw);
    const segmentIndex = Number(segRaw);
    if (!Number.isFinite(segmentIndex)) throw new Error(`${label} 段号不是数字：${id} -> ${segRaw}`);
    const condition = normalizeCondition(condRaw);
    if (!condition) throw new Error(`${label} 无法识别 condition：${id} -> ${condRaw}`);
    if (map.has(id)) throw new Error(`${label} IMG 编号重复：${id}`);
    map.set(id, { story, segmentIndex, condition });
  }
  return map;
}

function loadMapping(file: string): Map<string, MappingEntry> {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.json') {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    let rows: Record<string, string>[] = [];
    if (Array.isArray(raw)) {
      rows = raw.map((r: any) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, String(v)])));
    } else if (raw && typeof raw === 'object') {
      rows = Object.entries(raw).map(([k, v]: [string, any]) => {
        if (v && typeof v === 'object') {
          return Object.fromEntries([['id', k], ...Object.entries(v).map(([kk, vv]) => [kk, String(vv)])]);
        }
        return { id: k, value: String(v) };
      });
    }
    return parseMappingRows(rows, path.basename(file));
  }
  const table = readCsv(file);
  return parseMappingRows(table.rows, path.basename(file));
}

function findFile(dir: string, names: string[], fallback?: (name: string) => boolean): string | undefined {
  for (const n of names) {
    const p = path.join(dir, n);
    if (fs.existsSync(p)) return p;
  }
  if (fallback) {
    const hit = fs.readdirSync(dir).find(fallback);
    if (hit) return path.join(dir, hit);
  }
  return undefined;
}

function restoreTable(rawFile: string, mapping: Map<string, MappingEntry>, label: string): { rows: Record<string, string>[]; missing: string[] } {
  const table = readCsv(rawFile);
  const idCol = table.header.find(h => ID_KEYS.map(k => k.toLowerCase()).includes(h.toLowerCase()));
  const imgCol = table.header.find(h => ['image_file', '图片文件', 'image'].includes(h.toLowerCase()));
  if (!idCol && !imgCol) throw new Error(`${label} 找不到编号列（anonymized_id / image_file）`);
  const out: Record<string, string>[] = [];
  const missing: string[] = [];
  for (const r of table.rows) {
    const rawId = (idCol ? r[idCol] : r[imgCol!]) ?? '';
    const id = normalizeId(rawId);
    const m = mapping.get(id);
    if (!m) {
      missing.push(id);
      continue;
    }
    const row: Record<string, string> = {
      story: m.story,
      segment_index: String(m.segmentIndex),
      condition: m.condition,
    };
    for (const c of ITEM_COLUMNS) row[c] = r[c] ?? '';
    row.notes = r.notes ?? '';
    row.scored_by = r.scored_by ?? '';
    row.anonymized_id = id;
    row.image_file = imgCol ? r[imgCol] : '';
    out.push(row);
  }
  return { rows: out, missing };
}

// ── 自检 ──────────────────────────────────────────────────────────────

function selftest(): void {
  const assert = (cond: boolean, msg: string) => {
    if (!cond) throw new Error(`SELFTEST FAILED: ${msg}`);
  };
  assert(normalizeId('images/IMG_001.png') === 'IMG_001', 'normalizeId');
  assert(normalizeCondition('优化前') === 'before' && normalizeCondition('优化后') === 'after', 'condition 中文');
  assert(normalizeCondition('BEFORE') === 'before' && normalizeCondition('after') === 'after', 'condition 英文');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gushi-map-selftest-'));
  try {
    const rawA = path.join(tmp, '评分表_第一.csv');
    const mapFile = path.join(tmp, '映射.csv');
    fs.writeFileSync(
      rawA,
      [
        'anonymized_id,image_file,char_present,age_sex,face,hair,build,outfit,prop,notes,scored_by',
        'IMG_001,images/IMG_001.png,1,1,0.5,1,1,0,1,ok,甲',
        'IMG_002,images/IMG_002.png,0,,,,,,,,甲',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      mapFile,
      ['匿名编号,故事,段号,档位', 'IMG_001,完璧归赵,2,后', 'IMG_002,完璧归赵,3,前'].join('\n'),
      'utf8',
    );
    const mapping = loadMapping(mapFile);
    assert(mapping.size === 2, '映射条数');
    const restored = restoreTable(rawA, mapping, 'A');
    assert(restored.missing.length === 0, '不应缺映射');
    assert(restored.rows[0].story === '完璧归赵' && restored.rows[0].segment_index === '2' && restored.rows[0].condition === 'after', '第一行映射');
    assert(restored.rows[1].condition === 'before', '中文前→before');
    assert(restored.rows[0].face === '0.5' && restored.rows[0].char_present === '1', '评分项保留');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('SELFTEST PASS：编号归一化、condition 中英文、映射恢复均符合预期。');
}

// ── 主流程 ────────────────────────────────────────────────────────────

function main(): void {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    selftest();
    return;
  }
  const get = (name: string): string | undefined => {
    const pref = `--${name}=`;
    const eq = args.find(a => a.startsWith(pref));
    if (eq) return eq.slice(pref.length);
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : undefined;
  };

  const inputDir = get('input');
  const outDir = get('out');
  if (!outDir) {
    console.error(
      [
        '用法：',
        '  npx tsx scripts/image-map-restore.ts --input <输入目录> --out <输出目录>',
        '  npx tsx scripts/image-map-restore.ts --a=<A表> --b=<B表> --mapping=<映射> --ai=<AI表> --out=<输出目录>',
        '  自检：npx tsx scripts/image-map-restore.ts --selftest',
      ].join('\n'),
    );
    process.exit(1);
  }

  const aPath = get('a') ?? (inputDir ? findFile(inputDir, ['评分表_第一.csv', 'scores_images_human.csv']) : undefined);
  const bPath = get('b') ?? (inputDir ? findFile(inputDir, ['评分表_第二.csv', 'scores_images_human_rater2.csv']) : undefined);
  const mappingPath =
    get('mapping') ??
    (inputDir
      ? findFile(inputDir, [], n => /(映射|mapping|key|secret).*\.(csv|json)$/i.test(n) && !/sha256/i.test(n))
      : undefined);
  const aiPath = get('ai') ?? (inputDir ? findFile(inputDir, ['scores_images.csv']) : undefined);

  if (!aPath || !fs.existsSync(aPath)) throw new Error(`找不到评分者 A 的表：${aPath ?? '(未指定)'}`);
  if (!bPath || !fs.existsSync(bPath)) throw new Error(`找不到评分者 B 的表：${bPath ?? '(未指定)'}`);
  if (!mappingPath || !fs.existsSync(mappingPath)) throw new Error(`找不到映射文件：${mappingPath ?? '(未指定)'}`);
  if (!aiPath || !fs.existsSync(aiPath)) throw new Error(`找不到 AI 评分表 scores_images.csv：${aiPath ?? '(未指定)'}`);

  const mapping = loadMapping(mappingPath);
  console.log(`映射条数：${mapping.size}`);

  const a = restoreTable(aPath, mapping, 'A');
  const b = restoreTable(bPath, mapping, 'B');
  if (a.missing.length || b.missing.length) {
    throw new Error(
      `有 IMG 编号在映射里找不到：A 缺 ${a.missing.length} 条 [${a.missing.join(', ')}]；B 缺 ${b.missing.length} 条 [${b.missing.join(', ')}]`,
    );
  }

  fs.mkdirSync(outDir, { recursive: true });
  const header = ['story', 'segment_index', 'condition', ...ITEM_COLUMNS, 'notes', 'scored_by', 'anonymized_id', 'image_file'];
  writeCsv(path.join(outDir, 'scores_images_human.csv'), header, a.rows);
  writeCsv(path.join(outDir, 'scores_images_human_rater2.csv'), header, b.rows);
  fs.copyFileSync(aiPath, path.join(outDir, 'scores_images.csv'));

  const mapRows = [...mapping.entries()]
    .sort(([x], [y]) => x.localeCompare(y))
    .map(([id, m]) => ({
      anonymized_id: id,
      story: m.story,
      segment_index: String(m.segmentIndex),
      condition: m.condition,
    }));
  writeCsv(path.join(outDir, '映射_还原后.csv'), ['anonymized_id', 'story', 'segment_index', 'condition'], mapRows);

  // 核对 AI 表与映射的键是否对得上
  const aiTable = readCsv(aiPath);
  const need = ['story', 'segment_index', 'condition'];
  const missingCols = need.filter(c => !aiTable.header.includes(c));
  if (missingCols.length) {
    throw new Error(`AI 表 ${path.basename(aiPath)} 缺少列：${missingCols.join(', ')}`);
  }
  const aiKeys = new Set(
    aiTable.rows.map(r => `${r.story}|${Number(r.segment_index)}|${(r.condition || '').toLowerCase()}`),
  );
  const mapKeys = new Set([...mapping.values()].map(m => `${m.story}|${m.segmentIndex}|${m.condition}`));
  const overlap = [...mapKeys].filter(k => aiKeys.has(k)).length;
  console.log(`A 恢复 ${a.rows.length} 行，B 恢复 ${b.rows.length} 行；AI 表 ${aiTable.rows.length} 行；键重叠 ${overlap}/${mapKeys.size}`);
  if (overlap === 0) {
    console.warn('⚠ AI 表与映射没有任何重叠键，请检查 story/segment_index/condition 的口径是否一致。');
  }

  console.log(`输出目录：${outDir}`);
  console.log('下一步：');
  console.log(`  npx tsx scripts/image-human-interrater.ts --dir "${outDir}"`);
}

main();
