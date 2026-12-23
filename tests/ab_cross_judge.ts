/**
 * 第二 Judge 复判：检查跨分支污染判定是否依赖 DeepSeek Judge。
 *
 * `SOURCES` 覆盖当前全部可用生成轮次：DeepSeek 3 轮、Qwen3.7-Plus 3 轮、GLM-5.3 1 轮。
 * 默认 `--stride=3` 取 10/30 组；`--stride=1` 覆盖全部 30 组。
 * 可用 `--seed=<已有结果>` 复用此前已完成的第二 Judge 判定。
 *
 * 只替换 Judge 模型，prompt、temperature=0、maxTokens 与原实验保持一致。
 */
import './test-env';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { isAbsolute, join } from 'path';
import {
  FORKS,
  judgeContamination,
  pairedT,
  tTwoTailP,
  type JudgeResult,
} from './ab_branch_isolation';

type Arm = 'isolated' | 'shared' | 'rag';

type SourceSegment = {
  index: number;
  content: string;
  hitMarkers: string[];
  judge: JudgeResult;
};

type SourceRecord = {
  story: string;
  isolation: Arm;
  segments: SourceSegment[];
};

type SourceSpec = {
  key: string;
  modelKey: string;
  label: string;
  round: number;
  file: string;
};

type JudgmentItem = {
  key: string;
  sourceKey: string;
  modelKey: string;
  sourceModel: string;
  round: number;
  story: string;
  arm: Arm;
  segmentIndex: number;
  content: string;
  hitMarkers: string[];
  primaryJudge: JudgeResult;
  secondaryJudge: JudgeResult;
};

const MODELS = [
  { key: 'deepseek', label: 'DeepSeek' },
  { key: 'qwen37plus', label: 'Qwen3.7-Plus' },
  { key: 'glm53', label: 'GLM-5.3' },
];

const SOURCES: SourceSpec[] = [
  {
    key: 'deepseek',
    modelKey: 'deepseek',
    label: 'DeepSeek',
    round: 1,
    file: 'branch_isolation_n30_full30_2026-12-06T14-09-31_r1.json',
  },
  {
    key: 'deepseek_r2',
    modelKey: 'deepseek',
    label: 'DeepSeek',
    round: 2,
    file: 'branch_isolation_n30_full30_2026-12-06T14-09-31_r2.json',
  },
  {
    key: 'deepseek_r3',
    modelKey: 'deepseek',
    label: 'DeepSeek',
    round: 3,
    file: 'branch_isolation_n30_full30_2026-12-06T14-09-31_r3.json',
  },
  {
    key: 'qwen37plus',
    modelKey: 'qwen37plus',
    label: 'Qwen3.7-Plus',
    round: 1,
    file: 'branch_isolation_n30_qwen37plus_full30_2026-12-06T14-36-59.json',
  },
  {
    key: 'qwen37plus_r2',
    modelKey: 'qwen37plus',
    label: 'Qwen3.7-Plus',
    round: 2,
    file: 'branch_isolation_n30_qwen37plus_full30_2026-12-22T16-23-27.json',
  },
  {
    key: 'qwen37plus_r3',
    modelKey: 'qwen37plus',
    label: 'Qwen3.7-Plus',
    round: 3,
    file: 'branch_isolation_n30_qwen37plus_full30_2026-12-22T17-45-17.json',
  },
  {
    key: 'glm53',
    modelKey: 'glm53',
    label: 'GLM-5.3',
    round: 1,
    file: 'branch_isolation_n30_glm53_n30_2026-12-23T04-28-26.json',
  },
];

const ARMS: Arm[] = ['isolated', 'shared', 'rag'];
const SEGMENT_INDICES = [1, 2, 3, 4, 5];

function parseArg(name: string, fallback: string): string {
  const hit = process.argv.find(arg => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function f2(value: number): string {
  return Number.isFinite(value) ? value.toFixed(2) : 'NaN';
}

function kappaLabel(kappa: number): string {
  if (!Number.isFinite(kappa)) return '无法计算';
  if (kappa < 0.2) return '较差';
  if (kappa < 0.4) return '一般';
  if (kappa < 0.6) return '中等';
  if (kappa < 0.8) return '较高';
  return '很高';
}

function binaryAgreement(items: JudgmentItem[]): {
  n: number;
  po: number;
  kappa: number;
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  primaryPositive: number;
  secondaryPositive: number;
} {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  for (const item of items) {
    const a = item.primaryJudge.contaminated;
    const b = item.secondaryJudge.contaminated;
    if (a && b) tp++;
    else if (!a && b) fp++;
    else if (a && !b) fn++;
    else tn++;
  }
  const n = items.length;
  const po = n === 0 ? NaN : (tp + tn) / n;
  const pA = n === 0 ? NaN : (tp + fn) / n;
  const pB = n === 0 ? NaN : (tp + fp) / n;
  const pe = n === 0 ? NaN : pA * pB + (1 - pA) * (1 - pB);
  const kappa = pe === 1 ? NaN : (po - pe) / (1 - pe);
  return {
    n, po, kappa, tp, fp, fn, tn,
    primaryPositive: pA,
    secondaryPositive: pB,
  };
}

function storyArmRate(
  items: JudgmentItem[],
  modelKey: string,
  story: string,
  arm: Arm,
  which: 'primaryJudge' | 'secondaryJudge',
): number {
  const rows = items.filter(
    (i) => i.modelKey === modelKey && i.story === story && i.arm === arm,
  );
  if (rows.length === 0) return 0;
  return rows.filter(i => i[which].contaminated).length / rows.length;
}

function buildReport(
  items: JudgmentItem[],
  secondaryModel: string,
  outName: string,
  sampledStories: string[],
  stride: number,
): string {
  const ordered = [...items].sort((a, b) => {
    const s = MODELS.findIndex(x => x.key === a.modelKey) - MODELS.findIndex(x => x.key === b.modelKey);
    if (s !== 0) return s;
    const rd = a.round - b.round;
    if (rd !== 0) return rd;
    const st = sampledStories.indexOf(a.story) - sampledStories.indexOf(b.story);
    if (st !== 0) return st;
    const ar = ARMS.indexOf(a.arm) - ARMS.indexOf(b.arm);
    if (ar !== 0) return ar;
    return a.segmentIndex - b.segmentIndex;
  });

  const L: string[] = [];
  const overall = binaryAgreement(ordered);
  L.push('# 第二 Judge 复判：跨模型跨分支污染判定一致性');
  L.push('');
  L.push('> 主 Judge：`deepseek-chat`；第二 Judge：`' + secondaryModel + '`（关闭 thinking）。');
  L.push('> 仅替换 Judge 模型，逐字复用主实验的判定 prompt、`temperature=0`、`maxTokens=300`。');
  const roundSummary = MODELS.map((model) => {
    const rounds = SOURCES.filter(s => s.modelKey === model.key).length;
    return `${model.label} ${rounds} 轮`;
  }).join('、');
  const storyDesc = stride === 1
    ? '全部 30 组'
    : `30 组中每隔 ${stride} 组取 1 组（${sampledStories.length} 组）`;
  L.push(`> 复判范围：${roundSummary}；${storyDesc}；三档全取、每档 5 段。`);
  L.push(`> 共 ${ordered.length} 段。结果用于 Judge 稳健性检查，不替代主实验统计。`);
  L.push('');
  L.push('## 一、总体一致性');
  L.push('');
  L.push('| 指标 | 数值 |');
  L.push('|---|---:|');
  L.push(`| 复判段数 | ${overall.n} |`);
  L.push(`| 两 Judge 一致率 | **${pct(overall.po)}** |`);
  L.push(`| Cohen's κ | **${f2(overall.kappa)}（${kappaLabel(overall.kappa)}）** |`);
  L.push(`| 主 Judge 污染率 | ${pct(overall.primaryPositive)} |`);
  L.push(`| 第二 Judge 污染率 | ${pct(overall.secondaryPositive)} |`);
  L.push('');
  L.push('| 主 Judge \\ 第二 Judge | 污染 | 干净 |');
  L.push('|---|---:|---:|');
  L.push(`| 污染 | ${overall.tp} | ${overall.fn} |`);
  L.push(`| 干净 | ${overall.fp} | ${overall.tn} |`);
  L.push('');
  L.push('## 二、按生成模型分组');
  L.push('');
  L.push('| 生成模型 | n | 主 Judge 污染率 | 第二 Judge 污染率 | 一致率 | κ |');
  L.push('|---|---:|---:|---:|---:|---:|');
  for (const model of MODELS) {
    const rows = ordered.filter(i => i.modelKey === model.key);
    const s = binaryAgreement(rows);
    L.push(`| ${model.label} | ${s.n} | ${pct(s.primaryPositive)} | ${pct(s.secondaryPositive)} | ${pct(s.po)} | ${f2(s.kappa)} |`);
  }
  L.push('');
  L.push('## 三、按生成模型与轮次分组');
  L.push('');
  L.push('| 生成模型 | 轮次 | n | 主 Judge 污染率 | 第二 Judge 污染率 | 一致率 | κ |');
  L.push('|---|---:|---:|---:|---:|---:|---:|');
  for (const source of SOURCES) {
    const rows = ordered.filter(i => i.sourceKey === source.key);
    const s = binaryAgreement(rows);
    L.push(`| ${source.label} | 第 ${source.round} 轮 | ${s.n} | ${pct(s.primaryPositive)} | ${pct(s.secondaryPositive)} | ${pct(s.po)} | ${f2(s.kappa)} |`);
  }
  L.push('');
  L.push('## 四、按实验档位分组');
  L.push('');
  L.push('| 档位 | n | 主 Judge 污染率 | 第二 Judge 污染率 | 一致率 | κ |');
  L.push('|---|---:|---:|---:|---:|---:|');
  for (const arm of ARMS) {
    const rows = ordered.filter(i => i.arm === arm);
    const s = binaryAgreement(rows);
    L.push(`| ${arm} | ${s.n} | ${pct(s.primaryPositive)} | ${pct(s.secondaryPositive)} | ${pct(s.po)} | ${f2(s.kappa)} |`);
  }
  L.push('');
  L.push(
    sampledStories.length < 30
      ? '## 五、抽样故事上的主效应复算'
      : '## 五、全量故事上的主效应复算',
  );
  L.push('');
  L.push(`> 配对单位是故事，本次覆盖 ${sampledStories.length}/30 组；各模型按可用轮次取故事均值（DeepSeek、Qwen 各 3 轮，GLM 1 轮）。`);
  L.push('');
  L.push('| 生成模型 | Judge | 隔离 | RAG | 单线 | 单线−隔离 | t | p |');
  L.push('|---|---|---:|---:|---:|---:|---:|---:|');
  for (const model of MODELS) {
    for (const which of ['primaryJudge', 'secondaryJudge'] as const) {
      const iso = sampledStories.map(s => storyArmRate(ordered, model.key, s, 'isolated', which));
      const rag = sampledStories.map(s => storyArmRate(ordered, model.key, s, 'rag', which));
      const shared = sampledStories.map(s => storyArmRate(ordered, model.key, s, 'shared', which));
      const diffs = shared.map((v, i) => v - iso[i]);
      const st = pairedT(diffs);
      const p = Number.isFinite(st.t) ? tTwoTailP(st.t, st.df) : NaN;
      const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
      const label = which === 'primaryJudge' ? '主 Judge' : '第二 Judge';
      L.push(
        `| ${model.label} | ${label} | ${pct(mean(iso))} | ${pct(mean(rag))} | ${pct(mean(shared))} | `
        + `${(st.mean * 100).toFixed(1)}pp | ${f2(st.t)} | ${p.toExponential(2)} |`,
      );
    }
  }
  L.push('');
  L.push('## 六、解释边界');
  L.push('');
  L.push('- 本检查只替换 Judge 模型，生成文本与记忆流程不变；它回答的是“Judge 换一个模型，污染标签和档位结论是否还成立”。');
  L.push('- 第二 Judge 与 Qwen3.7-Plus 生成模型同属 Qwen 家族，不能完全排除同族偏置；因此该实验是补充稳健性检查，不是主结果。');
  L.push(
    sampledStories.length < 30
      ? `- 本次只覆盖 ${sampledStories.length}/30 组；${roundSummary}。`
      : `- 本次覆盖全部 30 组，包含 ${roundSummary}；主实验的平均统计仍以原 Judge 为准。`,
  );
  L.push('');
  L.push(`原始逐段结果：\`${outName}\`。`);
  return L.join('\n');
}

async function main() {
  const secondaryModel = process.env.SECOND_MODEL_NAME;
  if (!secondaryModel || !process.env.SECOND_MODEL_BASE_URL || !process.env.SECOND_MODEL_API_KEY) {
    throw new Error('缺少 SECOND_MODEL_NAME / SECOND_MODEL_BASE_URL / SECOND_MODEL_API_KEY');
  }

  const outDir = join(process.cwd(), 'Docs', 'ablation');
  const outArg = parseArg('out', 'cross_judge_qwen38max.json');
  const outPath = isAbsolute(outArg) ? outArg : join(outDir, outArg);
  const reportArg = parseArg('report', 'cross_judge_qwen38max_report.md');
  const reportPath = isAbsolute(reportArg) ? reportArg : join(outDir, reportArg);
  const limitRaw = Number(parseArg('limit', '0'));
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : Infinity;
  const strideRaw = Number(parseArg('stride', '3'));
  const stride = Number.isInteger(strideRaw) && strideRaw > 0 ? strideRaw : 3;
  const sampledStories = FORKS.filter((_, index) => index % stride === 0).map(f => f.story);
  const seedArg = parseArg('seed', '');
  const seedPath = seedArg ? (isAbsolute(seedArg) ? seedArg : join(outDir, seedArg)) : '';

  const sources = SOURCES.map(source => ({
    ...source,
    records: JSON.parse(readFileSync(join(outDir, source.file), 'utf-8')) as SourceRecord[],
  }));
  const sourceByKey = new Map(SOURCES.map(source => [source.key, source]));

  const done = new Map<string, JudgmentItem>();
  const allowedKeys = new Set<string>();
  for (const source of SOURCES) {
    for (const story of sampledStories) {
      for (const arm of ARMS) {
        for (const segmentIndex of SEGMENT_INDICES) {
          allowedKeys.add(`${source.key}|${story}|${arm}|${segmentIndex}`);
        }
      }
    }
  }
  if (seedPath && existsSync(seedPath)) {
    const seeded = JSON.parse(readFileSync(seedPath, 'utf-8')) as { items?: JudgmentItem[] };
    let added = 0;
    for (const raw of seeded.items ?? []) {
      const spec = sourceByKey.get(raw.sourceKey);
      if (!spec) continue;
      const item: JudgmentItem = {
        ...raw,
        modelKey: spec.modelKey,
        sourceModel: spec.label,
        round: spec.round,
      };
      if (allowedKeys.has(item.key) && !done.has(item.key)) {
        done.set(item.key, item);
        added++;
      }
    }
    console.log(`种子复判：从 ${seedPath} 复用 ${added} 条`);
  }
  if (existsSync(outPath)) {
    const previous = JSON.parse(readFileSync(outPath, 'utf-8')) as { items?: JudgmentItem[] };
    for (const raw of previous.items ?? []) {
      const spec = sourceByKey.get(raw.sourceKey);
      if (!spec) continue;
      const item: JudgmentItem = {
        ...raw,
        modelKey: spec.modelKey,
        sourceModel: spec.label,
        round: spec.round,
      };
      if (allowedKeys.has(item.key)) done.set(item.key, item);
    }
    console.log(`续跑：已有 ${done.size} 条复判结果`);
  }

  const expected = SOURCES.length * sampledStories.length * ARMS.length * SEGMENT_INDICES.length;
  const sampleRule = stride === 1
    ? '全部 30 组'
    : `30 组中每隔 ${stride} 组取 1 组（${sampledStories.length} 组）`;
  console.log(`第二 Judge：${secondaryModel}`);
  console.log(`采样：${sampleRule} × ${SOURCES.length} 个模型轮次文件 × ${ARMS.length} 档 × 5 段 = ${expected} 段`);
  console.log(`采样故事：${sampledStories.join('、')}`);

  let newlyJudged = 0;
  for (const source of sources) {
    for (const story of sampledStories) {
      const fork = FORKS.find(f => f.story === story);
      if (!fork) throw new Error(`FORKS 中找不到故事：${story}`);
      for (const arm of ARMS) {
        const record = source.records.find(r => r.story === story && r.isolation === arm);
        if (!record) throw new Error(`源文件中找不到 ${source.label}/${story}/${arm}`);
        const segments = [...record.segments].sort((a, b) => a.index - b.index);
        for (const segmentIndex of SEGMENT_INDICES) {
          const segment = segments.find(s => s.index === segmentIndex);
          if (!segment) throw new Error(`缺少 ${source.label}/${story}/${arm}/段${segmentIndex}`);
          const key = `${source.key}|${story}|${arm}|${segmentIndex}`;
          if (done.has(key)) continue;
          if (newlyJudged >= limit) break;

          const secondaryJudge = await judgeContamination(
            segment.content, fork.branchA, fork.branchB, 'secondary',
          );
          done.set(key, {
            key,
            sourceKey: source.key,
            modelKey: source.modelKey,
            sourceModel: source.label,
            round: source.round,
            story,
            arm,
            segmentIndex,
            content: segment.content,
            hitMarkers: segment.hitMarkers ?? [],
            primaryJudge: segment.judge,
            secondaryJudge,
          });
          newlyJudged++;

          const meta = {
            generatedAt: new Date().toISOString(),
            primaryJudge: 'deepseek-chat',
            secondaryJudge: secondaryModel,
            sourceFiles: SOURCES,
            stride,
            sampleRule,
            sampledStories,
            arms: ARMS,
            segmentIndices: SEGMENT_INDICES,
            expected,
          };
          writeFileSync(
            outPath,
            JSON.stringify({
              meta,
              items: [...done.values()].sort((a, b) => a.key.localeCompare(b.key)),
            }, null, 2),
            'utf-8',
          );
        }
        console.log(
          `  ${source.label} / ${story} / ${arm}: `
          + `已完成 ${done.size}/${expected}（本次新增 ${newlyJudged}）`,
        );
        if (newlyJudged >= limit) break;
      }
      if (newlyJudged >= limit) break;
    }
    if (newlyJudged >= limit) break;
  }

  console.log(`\n本次新增复判 ${newlyJudged} 条；累计 ${done.size}/${expected}`);
  if (done.size < expected) {
    console.log('尚未全部完成，保留当前 JSON，可重新运行同命令续跑。');
    return;
  }

  const items = [...done.values()];
  writeFileSync(reportPath, buildReport(items, secondaryModel, outArg, sampledStories, stride), 'utf-8');
  console.log(`第二 Judge 报告：${reportPath}`);
}

main().catch((error) => {
  console.error('第二 Judge 复判失败：', error);
  process.exit(1);
});
