/**
 * embedding RAG（本地中文 embedding，3 轮）与主实验 DeepSeek 3 轮
 * BM25 RAG / isolated / shared 的配对比较。
 *
 * 配对单位是故事；每个故事先在 3 轮内取平均，再跨故事做配对 t 检验。
 */
import { readdirSync, readFileSync, writeFileSync } from 'fs';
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
const EMBED_PREFIX = 'branch_isolation_n30_embedrag30_';
const OUT_FILE = 'embedrag_deepseek_compare.md';

const rounds = ROUND_FILES.map(
  file => JSON.parse(readFileSync(join(outDir, file), 'utf-8')) as Rec[],
);
const embedFiles = readdirSync(outDir)
  .filter(f => f.startsWith(EMBED_PREFIX) && f.endsWith('.json'))
  .sort();
if (embedFiles.length !== 3) {
  throw new Error(`embedding RAG 应有 3 轮文件，实际 ${embedFiles.length} 个：${embedFiles.join(', ')}`);
}
const embedRounds = embedFiles.map(
  file => JSON.parse(readFileSync(join(outDir, file), 'utf-8')) as Rec[],
);
for (const [index, records] of embedRounds.entries()) {
  if (records.length !== 30 || records.some(r => r.isolation !== 'rag' || r.ragRetriever !== 'embedding')) {
    throw new Error(`embedding RAG 第 ${index + 1} 轮不是 30 条纯 embedding 记录`);
  }
}

const stories = embedRounds[0].map(r => r.story);
const mean = (xs: number[]) => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);

const embedByStory = new Map(stories.map(story => [
  story,
  mean(embedRounds.map(round => round.find(r => r.story === story)!.judgeContaminationRate)),
]));
const mainByStory = (arm: Arm) => new Map(stories.map(story => [
  story,
  mean(rounds.map(round => round.find(r => r.story === story && r.isolation === arm)!.judgeContaminationRate)),
]));

function compare(other: Map<string, number>, label: string) {
  const embRates = stories.map(s => embedByStory.get(s)!);
  const otherRates = stories.map(s => other.get(s)!);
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
  compare(mainByStory('rag'), '同三轮 BM25 RAG'),
  compare(mainByStory('isolated'), '同三轮分支隔离'),
  compare(mainByStory('shared'), '同三轮单线结构化记忆'),
];
const embeddingJudge = mean([...embedByStory.values()]);
const embeddingKeyword = mean(embedRounds.flat().map(r => r.keywordContaminationRate));
const mainBm25 = mean([...mainByStory('rag').values()]);
const mainIsolated = mean([...mainByStory('isolated').values()]);
const mainShared = mean([...mainByStory('shared').values()]);

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const pp = (x: number) => `${(x * 100).toFixed(1)}pp`;
const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : 'NaN');
const fP = (x: number) => (Number.isFinite(x) ? x.toExponential(2) : 'NaN');
const signedPp = (x: number) => `${x >= 0 ? '+' : ''}${pp(x)}`;

const L: string[] = [];
L.push('# embedding RAG 对照：DeepSeek 30 组三轮实验');
L.push('');
L.push('> 检索模型：`BAAI/bge-small-zh-v1.5`（512 维，本地 CPU 推理，top-3，余弦相似度）。');
L.push('> 生成与 Judge 与主实验一致：`deepseek-chat`，`temperature=0` 用于 Judge。');
L.push('> embedding RAG 为 30 组 × 1 档 × 5 段 × 3 轮，共 450 段；主实验为同批 30 组 × 3 档 × 5 段 × 3 轮。');
L.push(`> 纳入 3 个 embedding 文件：${embedFiles.map(f => `\`${f}\``).join('、')}。`);
L.push('> 所有 90 条记录的 `ragRetriever` 均为 `embedding`。');
L.push('> 本地依赖：`pip install fastembed flask`；首次下载模型可设 `HF_ENDPOINT=https://hf-mirror.com`。');
L.push('');
L.push('## 一、三轮均值与配对比较（n = 30 组，配对单位 = 故事）');
L.push('');
L.push('| 对照档 | embedding RAG | 对照档 | 差值（embedding − 对照） | t | p | 逐故事（更低者计胜） |');
L.push('|---|---:|---:|---:|---:|---:|---|');
for (const c of comparisons) {
  L.push(
    `| ${c.label} | ${pct(c.emb)} | ${pct(c.other)} | ${signedPp(c.diff)} | `
    + `${f2(c.t)} | ${fP(c.p)} | ${c.wins} 胜 ${c.ties} 平 ${c.losses} 负 |`,
  );
}
L.push('');
L.push('## 二、描述性汇总');
L.push('');
L.push(`- embedding RAG 三轮 Judge 污染率 **${pct(embeddingJudge)}**，关键词法 **${pct(embeddingKeyword)}**。`);
L.push(`- 主实验三轮均值：分支隔离 **${pct(mainIsolated)}**，BM25 RAG **${pct(mainBm25)}**，单线结构化记忆 **${pct(mainShared)}**。`);
L.push(`- 三轮配对：embedding RAG 相对分支隔离 ${signedPp(comparisons[1].diff)}（p = ${fP(comparisons[1].p)}）；相对 BM25 RAG ${signedPp(comparisons[0].diff)}（p = ${fP(comparisons[0].p)}）；相对单线 ${signedPp(comparisons[2].diff)}（p = ${fP(comparisons[2].p)}）。`);
L.push('');
L.push('## 三、结论边界');
L.push('');
L.push('- 表中逐故事胜负以 embedding RAG 相对对照档计，污染率更低者胜。');
L.push('- embedding RAG 是否优于 BM25、是否追平分支隔离，应以上表配对差值和 p 值为准，不只看四舍五入后的绝对污染率。');
L.push('- 三轮结果支持将 embedding RAG 作为外部检索基线的完整对照；但它不是本文的 branch-aware 方法，也不能替代隔离与单线档的主比较。');
L.push('');
L.push('复现命令（需先启动 `scripts/local-embedding-server.py`，端口 18010）：');
L.push('');
L.push('```bash');
L.push('python scripts/local-embedding-server.py');
L.push('npx tsx tests/ab_branch_isolation.ts --stories=30 --segments=5 --rounds=3 \\');
L.push('  --arms=rag --generator-model=primary --rag-top-k=3 --require-embedding \\');
L.push('  --tag=embedrag30 --out=branch_embedrag_deepseek_n30_report.md');
L.push('npx tsx tests/ab_embedrag_compare.ts');
L.push('```');

writeFileSync(join(outDir, OUT_FILE), L.join('\n'), 'utf-8');
console.log(join(outDir, OUT_FILE));
