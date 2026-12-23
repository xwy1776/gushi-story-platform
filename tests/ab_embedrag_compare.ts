/**
 * embedding RAG（本地中文 embedding）与同轮 BM25 / isolated / shared 的配对比较。
 *
 * 本轮 embedding RAG 为 1 轮探索性实验；同轮 BM25 取 DeepSeek 主实验第 1 轮。
 * 同时给出主实验 3 轮均值作参照，但不把不同轮数混成同一个配对检验。
 */
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { pairedT, tTwoTailP } from './ab_branch_isolation';

type Arm = 'isolated' | 'shared' | 'rag';
type Rec = {
  story: string;
  isolation: Arm;
  judgeContaminationRate: number;
  keywordContaminationRate: number;
  ragRetriever?: 'embedding' | 'bm25';
};

const outDir = join(process.cwd(), 'Docs', 'ablation');
const ROUND_FILES = [
  'branch_isolation_n30_full30_2026-12-06T14-09-31_r1.json',
  'branch_isolation_n30_full30_2026-12-06T14-09-31_r2.json',
  'branch_isolation_n30_full30_2026-12-06T14-09-31_r3.json',
];
const EMBED_FILE = 'branch_isolation_n30_embedrag30_2026-12-23T05-04-48.json';
const OUT_FILE = 'embedrag_deepseek_compare.md';

const rounds = ROUND_FILES.map(
  file => JSON.parse(readFileSync(join(outDir, file), 'utf-8')) as Rec[],
);
const embed = JSON.parse(readFileSync(join(outDir, EMBED_FILE), 'utf-8')) as Rec[];
const r1 = rounds[0];

if (embed.length !== 30 || embed.some(r => r.ragRetriever !== 'embedding')) {
  throw new Error('embedding RAG 文件不是 30 条纯 embedding 记录');
}

const stories = embed.map(r => r.story);
const byKey = (records: Rec[], arm: Arm) => new Map(
  records.filter(r => r.isolation === arm).map(r => [r.story, r]),
);
const embMap = byKey(embed, 'rag');
const iso1 = byKey(r1, 'isolated');
const shared1 = byKey(r1, 'shared');
const bm251 = byKey(r1, 'rag');

function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

function compare(
  other: Map<string, Rec>,
  label: string,
): {
  label: string;
  emb: number;
  other: number;
  diff: number;
  t: number;
  p: number;
  wins: number;
  ties: number;
  losses: number;
} {
  const embRates = stories.map(s => embMap.get(s)!.judgeContaminationRate);
  const otherRates = stories.map(s => other.get(s)!.judgeContaminationRate);
  const diffs = embRates.map((v, i) => v - otherRates[i]);
  const st = pairedT(diffs);
  return {
    label,
    emb: mean(embRates),
    other: mean(otherRates),
    diff: st.mean,
    t: st.t,
    p: Number.isFinite(st.t) ? tTwoTailP(st.t, st.df) : NaN,
    wins: diffs.filter(x => x < 0).length,
    ties: diffs.filter(x => x === 0).length,
    losses: diffs.filter(x => x > 0).length,
  };
}

const comparisons = [
  compare(bm251, '同轮 BM25 RAG（第 1 轮）'),
  compare(iso1, '同轮分支隔离'),
  compare(shared1, '同轮单线结构化记忆'),
];

const main3 = (arm: Arm) => {
  const perStory = new Map<string, number[]>();
  for (const round of rounds) {
    for (const r of round.filter(x => x.isolation === arm)) {
      if (!perStory.has(r.story)) perStory.set(r.story, []);
      perStory.get(r.story)!.push(r.judgeContaminationRate);
    }
  }
  return mean([...perStory.values()].map(mean));
};

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const pp = (x: number) => `${(x * 100).toFixed(1)}pp`;
const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : 'NaN');
const fP = (x: number) => (Number.isFinite(x) ? x.toExponential(2) : 'NaN');
const embJudge = mean(embed.map(r => r.judgeContaminationRate));
const embKeyword = mean(embed.map(r => r.keywordContaminationRate));
const bm25r1 = mean(stories.map(s => bm251.get(s)!.judgeContaminationRate));
const bm25main = main3('rag');

const L: string[] = [];
L.push('# embedding RAG 对照：DeepSeek 30 组单轮探索性实验');
L.push('');
L.push('> 检索模型：`BAAI/bge-small-zh-v1.5`（512 维，本地 CPU 推理，top-3，余弦相似度）。');
L.push('> 生成与 Judge 与主实验一致：`deepseek-chat`，`temperature=0` 用于 Judge。');
L.push('> 本轮只跑 RAG 档，1 轮 × 30 组 × 5 段 = 150 段；所有 30 条记录的 `ragRetriever` 均为 `embedding`。');
L.push('> 本地依赖：`pip install fastembed flask`；首次下载模型可设 `HF_ENDPOINT=https://hf-mirror.com`。');
L.push('');
L.push('## 一、同轮配对比较（n = 30 组，配对单位 = 故事）');
L.push('');
L.push('| 对照 | embedding RAG | 对照档 | 差值（embedding − 对照） | t | p | 逐故事（更低者计胜） |');
L.push('|---|---:|---:|---:|---:|---:|---|');
for (const c of comparisons) {
  L.push(
    `| ${c.label} | ${pct(c.emb)} | ${pct(c.other)} | ${pp(c.diff)} | `
    + `${f2(c.t)} | ${fP(c.p)} | ${c.wins} 胜 ${c.ties} 平 ${c.losses} 负 |`,
  );
}
L.push('');
L.push('## 二、与主实验 3 轮结果的关系');
L.push('');
L.push('| 口径 | 隔离 | BM25 RAG | 单线结构化记忆 |');
L.push('|---|---:|---:|---:|');
L.push(`| DeepSeek 主实验 3 轮均值 | ${pct(main3('isolated'))} | ${pct(main3('rag'))} | ${pct(main3('shared'))} |`);
L.push(`| embedding RAG 第 1 轮（同轮对照见上表） | ${pct(mean(stories.map(s => iso1.get(s)!.judgeContaminationRate)))} | ${pct(mean(stories.map(s => embMap.get(s)!.judgeContaminationRate)))} | ${pct(mean(stories.map(s => shared1.get(s)!.judgeContaminationRate)))} |`);
L.push('');
L.push('## 三、结论边界');
L.push('');
L.push(`- embedding RAG 的 Judge 污染率为 **${pct(embJudge)}**，关键词法为 **${pct(embKeyword)}**；同轮 BM25 RAG 的 Judge 污染率为 **${pct(bm25r1)}**，主实验 3 轮 BM25 均值为 **${pct(bm25main)}**。`);
L.push('- 因此，embedding RAG 没有改变“分支隔离优于 RAG、单线结构化记忆泄漏最高”的档位结论；也不能据此声称 dense RAG 在三个模型或三轮稳健性上优于 BM25。');
L.push('- 这是一轮探索性补强，原因是 embedding 先走本地离线服务验证可行性；补充 3 轮需要额外 DeepSeek 预算。');
L.push('');
L.push('复现命令（需先启动 `scripts/local-embedding-server.py`，端口 18010）：');
L.push('');
L.push('```bash');
L.push('python scripts/local-embedding-server.py');
L.push('npx tsx tests/ab_branch_isolation.ts --stories=30 --segments=5 --rounds=1 \\');
L.push('  --arms=rag --generator-model=primary --rag-top-k=3 --require-embedding \\');
L.push('  --tag=embedrag30 --out=branch_embedrag_deepseek_n30_report.md');
L.push('npx tsx tests/ab_embedrag_compare.ts');
L.push('```');

writeFileSync(join(outDir, OUT_FILE), L.join('\n'), 'utf-8');
console.log(join(outDir, OUT_FILE));
