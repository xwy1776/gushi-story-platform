# embedding RAG 对照：DeepSeek 30 组单轮探索性实验

> 检索模型：`BAAI/bge-small-zh-v1.5`（512 维，本地 CPU 推理，top-3，余弦相似度）。
> 生成与 Judge 与主实验一致：`deepseek-chat`，`temperature=0` 用于 Judge。
> 本轮只跑 RAG 档，1 轮 × 30 组 × 5 段 = 150 段；所有 30 条记录的 `ragRetriever` 均为 `embedding`。
> 本地依赖：`pip install fastembed flask`；首次下载模型可设 `HF_ENDPOINT=https://hf-mirror.com`。

## 一、同轮配对比较（n = 30 组，配对单位 = 故事）

| 对照 | embedding RAG | 对照档 | 差值（embedding − 对照） | t | p | 逐故事（更低者计胜） |
|---|---:|---:|---:|---:|---:|---|
| 同轮 BM25 RAG（第 1 轮） | 16.0% | 20.7% | -4.7pp | -0.69 | 4.95e-1 | 6 胜 18 平 6 负 |
| 同轮分支隔离 | 16.0% | 3.3% | 12.7pp | 2.85 | 7.97e-3 | 1 胜 20 平 9 负 |
| 同轮单线结构化记忆 | 16.0% | 56.0% | -40.0pp | -4.45 | 1.18e-4 | 18 胜 7 平 5 负 |

## 二、与主实验 3 轮结果的关系

| 口径 | 隔离 | BM25 RAG | 单线结构化记忆 |
|---|---:|---:|---:|
| DeepSeek 主实验 3 轮均值 | 4.4% | 16.4% | 50.2% |
| embedding RAG 第 1 轮（同轮对照见上表） | 3.3% | 16.0% | 56.0% |

## 三、结论边界

- embedding RAG 的 Judge 污染率为 **16.0%**，关键词法为 **32.0%**；同轮 BM25 RAG 的 Judge 污染率为 **20.7%**，主实验 3 轮 BM25 均值为 **16.4%**。
- 因此，embedding RAG 没有改变“分支隔离优于 RAG、单线结构化记忆泄漏最高”的档位结论；也不能据此声称 dense RAG 在三个模型或三轮稳健性上优于 BM25。
- 这是一轮探索性补强，原因是 embedding 先走本地离线服务验证可行性；补充 3 轮需要额外 DeepSeek 预算。

复现命令（需先启动 `scripts/local-embedding-server.py`，端口 18010）：

```bash
python scripts/local-embedding-server.py
npx tsx tests/ab_branch_isolation.ts --stories=30 --segments=5 --rounds=1 \
  --arms=rag --generator-model=primary --rag-top-k=3 --require-embedding \
  --tag=embedrag30 --out=branch_embedrag_deepseek_n30_report.md
npx tsx tests/ab_embedrag_compare.ts
```