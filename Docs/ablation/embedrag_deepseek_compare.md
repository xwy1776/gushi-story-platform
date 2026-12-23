# embedding RAG 对照：DeepSeek 30 组三轮实验

> 检索模型：`BAAI/bge-small-zh-v1.5`（512 维，本地 CPU 推理，top-3，余弦相似度）。
> 生成与 Judge 与主实验一致：`deepseek-chat`，`temperature=0` 用于 Judge。
> embedding RAG 为 30 组 × 1 档 × 5 段 × 3 轮，共 450 段；主实验为同批 30 组 × 3 档 × 5 段 × 3 轮。
> 纳入 3 个 embedding 文件：`branch_isolation_n30_embedrag30_2026-12-23T05-04-48.json`、`branch_isolation_n30_embedrag30_2026-12-23T05-46-50.json`、`branch_isolation_n30_embedrag30_2026-12-23T06-01-52.json`。
> 所有 90 条记录的 `ragRetriever` 均为 `embedding`。
> 本地依赖：`pip install fastembed flask`；首次下载模型可设 `HF_ENDPOINT=https://hf-mirror.com`。

## 一、三轮均值与配对比较（n = 30 组，配对单位 = 故事）

| 对照档 | embedding RAG | 对照档 | 差值（embedding − 对照） | t | p | 逐故事（更低者计胜） |
|---|---:|---:|---:|---:|---:|---|
| 同三轮 BM25 RAG | 19.8% | 16.4% | +3.3pp | 0.90 | 3.76e-1 | 7 胜 12 平 11 负 |
| 同三轮分支隔离 | 19.8% | 4.4% | +15.3pp | 4.59 | 7.88e-5 | 1 胜 12 平 17 负 |
| 同三轮单线结构化记忆 | 19.8% | 50.2% | -30.4pp | -4.58 | 8.16e-5 | 23 胜 2 平 5 负 |

## 二、描述性汇总

- embedding RAG 三轮 Judge 污染率 **19.8%**，关键词法 **33.1%**。
- 主实验三轮均值：分支隔离 **4.4%**，BM25 RAG **16.4%**，单线结构化记忆 **50.2%**。
- 三轮配对：embedding RAG 相对分支隔离 +15.3pp（p = 7.88e-5）；相对 BM25 RAG +3.3pp（p = 3.76e-1）；相对单线 -30.4pp（p = 8.16e-5）。

## 三、结论边界

- 表中逐故事胜负以 embedding RAG 相对对照档计，污染率更低者胜。
- embedding RAG 是否优于 BM25、是否追平分支隔离，应以上表配对差值和 p 值为准，不只看四舍五入后的绝对污染率。
- 三轮结果支持将 embedding RAG 作为外部检索基线的完整对照；但它不是本文的 branch-aware 方法，也不能替代隔离与单线档的主比较。

复现命令（需先启动 `scripts/local-embedding-server.py`，端口 18010）：

```bash
python scripts/local-embedding-server.py
npx tsx tests/ab_branch_isolation.ts --stories=30 --segments=5 --rounds=3 \
  --arms=rag --generator-model=primary --rag-top-k=3 --require-embedding \
  --tag=embedrag30 --out=branch_embedrag_deepseek_n30_report.md
npx tsx tests/ab_embedrag_compare.ts
```