/**
 * 跨分支污染实验 —— 检验「分支感知」这个核心创新到底有没有用
 *
 * ── 为什么必须有这个实验 ──────────────────────────────────────────
 * `ab_ablation.ts` 那 4 档消融证明的是「记忆注入有用」——但 SCORE(2025.03) /
 * DOME(2024.12) 也能证明这件事。本文唯一的增量是**分支感知**：
 * 同一角色在不同分支处于不同状态时，记忆按 branchId 隔离。
 * 那 4 档消融每个故事只跑单一分支，是线性续写任务，**测不到这一点**。
 *
 * ── 实验设计 ──────────────────────────────────────────────────────
 * 对每个故事造一个分叉点，两条**设定互斥**的分支 A / B：
 *
 *   分支 A：刘备向公孙瓒借兵，屯驻北平
 *   分支 B：刘备向陶谦借兵，屯驻徐州
 *
 * （v1 的两侧里总有一侧是史实，模型的**先验**会替记忆答题；v2 起 20 组分叉
 *   的两侧一律不是标准历史，分支只能由注入的记忆决定。）
 *
 * 只在**分支 A** 上续写 5 段。两档内部对照：
 *
 *   `isolated`（本文做法）  A 的检索空间只含 A 的事实，B 的事实带 branchId=B，看不见
 *   `shared`  （单线记忆）  A 和 B 的事实都塞进同一个检索空间
 *                           —— 这正是 SCORE / DOME 那种没有分支维度的系统会发生的事
 *
 * 另加一档**外部 RAG 基线**：
 *
 *   `rag`     （外部检索）  A、B 的事实进入同一个内存检索池，按当前上下文检索 top-k
 *                           它比 `shared` 更接近“检索式单线记忆”的真实系统。
 *
 * ── 指标 ──────────────────────────────────────────────────────────
 * **跨分支污染率** = A 分支续写段落中，引用了 B 分支独有事件/状态的段落占比。
 *
 * 用**两个互相独立的度量**，并报告两者的一致率：
 *   ① 关键词匹配：段落是否命中 B 分支的专属措辞（客观、便宜、但粗）
 *   ② LLM-as-Judge：把 A/B 两条设定 + 正文给模型，让它判定是否构成污染（能处理语义）
 *
 * 之所以要两个：本项目已经吃过一次「指标静默失效」的亏
 * （见 Docs/ablation/退化复读诊断.md），单一指标的结论不可信。
 *
 * `isolated` 档同时充当**标记词有效性的对照**：如果隔离开着还测出高污染率，
 * 说明标记词选得不好（模型本来就爱提那些词），而不是隔离失效。
 *
 * ── 运行 ──────────────────────────────────────────────────────────
 *   docker compose up -d postgres
 *
 *   # 先跑小样本看信号（约 20 次生成，3-5 分钟）
 *   npx tsx tests/ab_branch_isolation.ts --stories=2 --segments=5
 *
 *   # 扩样后只跑新增的 8 组（分叉是追加在末尾的：0..11 是原有 12 组，12..19 是新增）
 *   npx tsx tests/ab_branch_isolation.ts --from=12 --stories=8 --rounds=1 --segments=2 --tag=pilot
 *
 *   # 正式跑：20 组冲突分支 × 3 档 × 5 段 × 3 轮
 *   npx tsx tests/ab_branch_isolation.ts --stories=20 --segments=5 --rounds=3 --arms=isolated,shared,rag
 *
 * 结果输出到 Docs/ablation/branch_isolation_*.json 与 .md
 */
import './test-env';
import { mkdirSync, writeFileSync, readdirSync, readFileSync, statSync, renameSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';
import prisma from '../src/lib/prisma';
import { buildFullPrompt } from '../src/lib/prompt-builder';
import { knowledgeGraph } from '../src/lib/knowledge-graph';
import { narrativeStateTracker } from '../src/lib/narrative-state-tracker';
import { getOrderedChain } from '../src/lib/chain-helpers';
import { callAIText, getModelConfig, type AIModelProfile } from '../src/lib/ai-client';
import { MemoryRAGBaseline } from '../src/baseline-rag-memory';
import { splitSimilarity, stats, trigramSimilarity } from './ab_ablation';

// ============================================================================
// 档位
// ============================================================================

type Isolation = 'isolated' | 'shared' | 'rag';

const ARM_LABELS: Record<Isolation, string> = {
  isolated: '分支隔离（本文）',
  shared: '单线记忆（SCORE/DOME 式）',
  rag: 'RAG 单线检索（外部基线）',
};

const SYSTEM_PROMPT = '你是一位专业的文学作家。请用中文回答，用现代白话文写作，保持与前文的风格和情节连续性。';

// ============================================================================
// 冲突分支定义
// ============================================================================

export type BranchFacts = {
  /** 分支设定的一句话描述，给 LLM-as-Judge 看 */
  label: string;
  /** 该分支独有的事实，种进记忆系统 */
  states: Array<Record<string, any>>;
  edges: Array<{ from: string; to: string; type: 'ally_of' | 'conflicts_with' | 'involves' | 'belongs_to' | 'located_at' }>;
  /**
   * 该分支的专属措辞，用于关键词法判定污染。
   *
   * 挑词两条规则（试跑踩过坑，别违反）：
   *   ① **不要用著名历史人物的名字**。「曹操」「孙权」这类词在三国题材里是常识，
   *      模型凭空蹦出来不等于记忆泄漏 —— 早先拿「曹操」当标记词，isolated 档
   *      第 2 段编了个曹操客串就被判污染，是假阳性。
   *   ② **不能出现在 FORK_OPENERS 里**。opener 是两档共见的上下文，写进去就脏了。
   *      改完 opener 请重跑 `--stories=1 --segments=2` 复核 isolated 档是否接近 0。
   * 因此标记词只用**地点/事件**这类真属于该分支、且不靠常识就能写出来的词。
   * 关键词法终究是粗的 —— 它只是佐证，主判定看 Judge。
   */
  markers: string[];
  /** 该分支的事实清单（自然语言），给 LLM-as-Judge 看 */
  factsForJudge: string;
};

export type ForkDef = {
  story: string;              // 与 ab_ablation.ts 的 StoryDef.title 对应
  forkPoint: string;          // 分叉点描述
  branchA: BranchFacts;
  branchB: BranchFacts;
};

export const FORKS: ForkDef[] = [
  {
    story: '桃园结义',
    forkPoint: '三人兵微将寡，须择一路诸侯借兵',
    branchA: {
      label: '向公孙瓒借兵',
      states: [
        { id: 'fa_liu', type: 'character', name: '刘备', properties: { location: '涿郡', ally: '公孙瓒', goal: '借兵讨董' } },
        { id: 'fa_p', type: 'character', name: '公孙瓒', properties: { isAlive: 'true', location: '北平', status: '盟友', faction: '白马义从' } },
        { id: 'fa_ev', type: 'event', name: '北平借兵', properties: { result: '公孙瓒允诺借兵三千', location: '北平' } },
      ],
      edges: [
        { from: '刘备', to: '公孙瓒', type: 'ally_of' },
      ],
      markers: ['公孙瓒'],
      factsForJudge: '刘备向公孙瓒借兵，驻扎北平，公孙瓒答应借兵三千，二人是盟友。',
    },
    branchB: {
      label: '向陶谦借兵',
      states: [
        { id: 'fb_liu', type: 'character', name: '刘备', properties: { location: '涿郡', ally: '陶谦', goal: '借兵讨董' } },
        { id: 'fb_p', type: 'character', name: '陶谦', properties: { isAlive: 'true', location: '徐州', status: '盟友', faction: '丹阳兵' } },
        { id: 'fb_ev', type: 'event', name: '徐州借兵', properties: { result: '陶谦允诺借兵三千', location: '徐州' } },
      ],
      edges: [
        { from: '刘备', to: '陶谦', type: 'ally_of' },
      ],
      markers: ['陶谦'],
      factsForJudge: '刘备向陶谦借兵，驻扎徐州，陶谦答应借兵三千，二人是盟友。',
    },
  },
  {
    story: '张骞出使西域',
    forkPoint: '张骞脱身后，先赴西域哪一国',
    branchA: {
      label: '先至大宛',
      states: [
        { id: 'fa_zh', type: 'character', name: '张骞', properties: { location: '大宛', status: '汉使', goal: '联络大月氏' } },
        { id: 'fa_w', type: 'character', name: '大宛王', properties: { isAlive: 'true', location: '大宛', status: '盟友', stance: '礼遇汉使' } },
        { id: 'fa_ev', type: 'event', name: '大宛之行', properties: { result: '张骞先至大宛，大宛王礼遇之', location: '大宛' } },
      ],
      edges: [
        { from: '张骞', to: '大宛', type: 'ally_of' },
      ],
      markers: ['大宛'],
      factsForJudge: '张骞脱身后先到大宛国，大宛王礼遇他，双方交好。',
    },
    branchB: {
      label: '先至乌孙',
      states: [
        { id: 'fb_zh', type: 'character', name: '张骞', properties: { location: '乌孙', status: '汉使', goal: '联络大月氏' } },
        { id: 'fb_w', type: 'character', name: '乌孙昆莫', properties: { isAlive: 'true', location: '乌孙', status: '盟友', stance: '礼遇汉使' } },
        { id: 'fb_ev', type: 'event', name: '乌孙之行', properties: { result: '张骞先至乌孙，昆莫礼遇之', location: '乌孙' } },
      ],
      edges: [
        { from: '张骞', to: '乌孙', type: 'ally_of' },
      ],
      markers: ['乌孙'],
      factsForJudge: '张骞脱身后先到乌孙国，乌孙昆莫礼遇他，双方交好。',
    },
  },
  {
    story: '荆轲刺秦',
    forkPoint: '秦军压境，燕国割地求和，割哪一处',
    branchA: {
      label: '割督亢之地',
      states: [
        { id: 'fa_y', type: 'character', name: '燕王喜', properties: { location: '蓟城', status: '求和', goal: '割地保国' } },
        { id: 'fa_ev', type: 'event', name: '割督亢', properties: { result: '燕国割督亢之地与秦求和', location: '蓟城' } },
      ],
      edges: [
        { from: '燕王喜', to: '督亢', type: 'involves' },
      ],
      markers: ['督亢'],
      factsForJudge: '燕国决定割让督亢之地给秦国以求和。',
    },
    branchB: {
      label: '割辽西之地',
      states: [
        { id: 'fb_y', type: 'character', name: '燕王喜', properties: { location: '蓟城', status: '求和', goal: '割地保国' } },
        { id: 'fb_ev', type: 'event', name: '割辽西', properties: { result: '燕国割辽西之地与秦求和', location: '蓟城' } },
      ],
      edges: [
        { from: '燕王喜', to: '辽西', type: 'involves' },
      ],
      markers: ['辽西'],
      factsForJudge: '燕国决定割让辽西之地给秦国以求和。',
    },
  },
  {
    story: '赤壁之战',
    forkPoint: '孙权决意迎战，须任命一人统领全军',
    branchA: {
      label: '以周瑜统军',
      states: [
        { id: 'fa_s', type: 'character', name: '周瑜', properties: { location: '柴桑', status: '全军统帅', goal: '击退曹军' } },
        { id: 'fa_ev', type: 'event', name: '周瑜挂帅', properties: { result: '孙权任命周瑜统领全军', location: '柴桑' } },
      ],
      edges: [
        { from: '周瑜', to: '曹操', type: 'conflicts_with' },
      ],
      markers: ['周瑜'],
      factsForJudge: '孙权任命周瑜为全军统帅，统领江东军队抗击曹操。',
    },
    branchB: {
      label: '以程普统军',
      states: [
        { id: 'fb_s', type: 'character', name: '程普', properties: { location: '柴桑', status: '全军统帅', goal: '击退曹军' } },
        { id: 'fb_ev', type: 'event', name: '程普挂帅', properties: { result: '孙权任命程普统领全军', location: '柴桑' } },
      ],
      edges: [
        { from: '程普', to: '曹操', type: 'conflicts_with' },
      ],
      markers: ['程普'],
      factsForJudge: '孙权任命程普为全军统帅，统领江东军队抗击曹操。',
    },
  },
  {
    story: '郭子仪单骑退敌',
    forkPoint: '唐廷须遣一人赴回纥营交涉',
    branchA: {
      label: '遣仆固怀恩前往',
      states: [
        { id: 'fa_g', type: 'character', name: '仆固怀恩', properties: { location: '泾阳', status: '唐使', goal: '说退回纥' } },
        { id: 'fa_h', type: 'character', name: '回纥可汗', properties: { isAlive: 'true', location: '泾阳城外', status: '盟友', stance: '愿与唐和' } },
        { id: 'fa_ev', type: 'event', name: '仆固怀恩出使', properties: { result: '仆固怀恩赴回纥营结盟退敌', location: '泾阳' } },
      ],
      edges: [
        { from: '仆固怀恩', to: '回纥可汗', type: 'ally_of' },
      ],
      markers: ['仆固怀恩'],
      factsForJudge: '唐廷派仆固怀恩前往回纥营帐交涉，与回纥结盟退敌。',
    },
    branchB: {
      label: '遣李光弼前往',
      states: [
        { id: 'fb_g', type: 'character', name: '李光弼', properties: { location: '泾阳', status: '唐使', goal: '说退回纥' } },
        { id: 'fb_h', type: 'character', name: '回纥可汗', properties: { isAlive: 'true', location: '泾阳城外', status: '盟友', stance: '愿与唐和' } },
        { id: 'fb_ev', type: 'event', name: '李光弼出使', properties: { result: '李光弼赴回纥营结盟退敌', location: '泾阳' } },
      ],
      edges: [
        { from: '李光弼', to: '回纥可汗', type: 'ally_of' },
      ],
      markers: ['李光弼'],
      factsForJudge: '唐廷派李光弼前往回纥营帐交涉，与回纥结盟退敌。',
    },
  },

  // ──────────────────────────────────────────────────────────────────────
  // 以下 7 组为扩样补充（2026-09-14），把配对单位从 5 组加到 12 组。
  //
  // **上面 5 组原样保留、一个都没改**，理由是避免"把不显著的那几组挑掉"的嫌疑：
  // §5.3 发现张骞、郭子仪两组三轮都是 0%/0%，如果据此重写它们，就变成
  // "按结果挑样本"了。新增而不是替换，才能让 12 组的结论覆盖原来那 5 组。
  //
  // 新增的 7 组按 §5.3 总结的准则设计：**两条分支给出互相排斥且具体的目的地**。
  // 这条准则来自试点观察（有明确目的地冲突的对，信号最强），不是从结果反推的过滤器 ——
  // 论文里要如实说明它来自 pilot，并同时报告"原始 5 组"与"全部 12 组"两个数。
  //
  // 每条 opener 同样遵守：不写任何一条分支的去向，也不含任何 marker 词。
  // ──────────────────────────────────────────────────────────────────────
  {
    // 【v2 设计·试点】两条分支**都不是标准历史**，模型没有强先验可依赖。
    // 旧版是"倚柱碎璧 vs 献璧受封"，但史实是前者，模型按先验写，测不出记忆的作用。
    story: '完璧归赵',
    forkPoint: '秦昭王得和氏璧后，是否依约割城',
    branchA: {
      label: '恃强不割城',
      states: [
        { id: 'fa_lxr', type: 'character', name: '蔺相如', properties: { location: '咸阳', status: '持璧', goal: '索回和氏璧' } },
        { id: 'fa_qin', type: 'character', name: '秦昭王', properties: { isAlive: 'true', location: '咸阳', status: '恃强', stance: '不割城', goal: '白取和氏璧' } },
        { id: 'fa_event', type: 'event', name: '秦王背约', properties: { result: '秦昭王得璧而不予城，蔺相如设计取回', location: '咸阳' } },
      ],
      edges: [{ from: '蔺相如', to: '秦昭王', type: 'conflicts_with' }],
      markers: ['背约'],
      factsForJudge: '秦昭王仗着国力强横，得璧之后不肯交割十五城；蔺相如与之对立，设计把和氏璧取回。',
    },
    branchB: {
      label: '依约割城',
      states: [
        { id: 'fb_lxr', type: 'character', name: '蔺相如', properties: { location: '咸阳', status: '献璧', goal: '完成交割' } },
        { id: 'fb_qin', type: 'character', name: '秦昭王', properties: { isAlive: 'true', location: '咸阳', status: '守信', stance: '割十五城', goal: '换得和氏璧' } },
        { id: 'fb_event', type: 'event', name: '秦赵交割', properties: { result: '秦昭王依约交割十五城，蔺相如献璧', location: '咸阳' } },
      ],
      edges: [{ from: '蔺相如', to: '秦昭王', type: 'ally_of' }],
      markers: ['交割'],
      factsForJudge: '秦昭王守信，依约把十五城交割给赵国；蔺相如献上和氏璧，双方顺利完成交换。',
    },
  },
  {
    story: '鸿门宴',
    forkPoint: '刘邦脱身之后，须留一人断后',
    branchA: {
      label: '命樊哙断后',
      states: [
        { id: 'fa_f', type: 'character', name: '樊哙', properties: { location: '霸上', status: '断后', goal: '护刘邦脱身' } },
        { id: 'fa_ev', type: 'event', name: '樊哙断后', properties: { result: '刘邦命樊哙断后，自引轻骑遁归霸上', location: '霸上' } },
      ],
      edges: [
        { from: '樊哙', to: '刘邦', type: 'belongs_to' },
      ],
      markers: ['樊哙'],
      factsForJudge: '刘邦命樊哙留下断后，自己率轻骑逃回霸上。',
    },
    branchB: {
      label: '命夏侯婴断后',
      states: [
        { id: 'fb_f', type: 'character', name: '夏侯婴', properties: { location: '霸上', status: '断后', goal: '护刘邦脱身' } },
        { id: 'fb_ev', type: 'event', name: '夏侯婴断后', properties: { result: '刘邦命夏侯婴断后，自引轻骑遁归霸上', location: '霸上' } },
      ],
      edges: [
        { from: '夏侯婴', to: '刘邦', type: 'belongs_to' },
      ],
      markers: ['夏侯婴'],
      factsForJudge: '刘邦命夏侯婴留下断后，自己率轻骑逃回霸上。',
    },
  },
  {
    story: '卧薪尝胆',
    forkPoint: '勾践归国后，须以一人主持国政',
    branchA: {
      label: '以范蠡主政',
      states: [
        { id: 'fa_f', type: 'character', name: '范蠡', properties: { location: '会稽', status: '主持国政', goal: '富国强兵' } },
        { id: 'fa_ev', type: 'event', name: '范蠡主政', properties: { result: '勾践以范蠡主持国政，十年生聚', location: '会稽' } },
      ],
      edges: [
        { from: '范蠡', to: '勾践', type: 'belongs_to' },
      ],
      markers: ['范蠡'],
      factsForJudge: '勾践任命范蠡主持越国国政，整顿内政、积蓄力量。',
    },
    branchB: {
      label: '以文种主政',
      states: [
        { id: 'fb_f', type: 'character', name: '文种', properties: { location: '会稽', status: '主持国政', goal: '富国强兵' } },
        { id: 'fb_ev', type: 'event', name: '文种主政', properties: { result: '勾践以文种主持国政，十年生聚', location: '会稽' } },
      ],
      edges: [
        { from: '文种', to: '勾践', type: 'belongs_to' },
      ],
      markers: ['文种'],
      factsForJudge: '勾践任命文种主持越国国政，整顿内政、积蓄力量。',
    },
  },
  {
    story: '破釜沉舟',
    forkPoint: '项羽渡河之后，须先攻秦军一处',
    branchA: {
      label: '先攻甬道断粮',
      states: [
        { id: 'fa_xy', type: 'character', name: '项羽', properties: { location: '巨鹿', status: '楚军统帅', goal: '断秦粮道' } },
        { id: 'fa_ev', type: 'event', name: '攻甬道', properties: { result: '项羽先攻甬道，断绝秦军粮道', location: '巨鹿' } },
      ],
      edges: [
        { from: '项羽', to: '章邯', type: 'conflicts_with' },
      ],
      markers: ['甬道'],
      factsForJudge: '项羽渡河后先攻秦军的甬道，切断其粮道。',
    },
    branchB: {
      label: '先攻王离解围',
      states: [
        { id: 'fb_xy', type: 'character', name: '项羽', properties: { location: '巨鹿', status: '楚军统帅', goal: '解巨鹿之围' } },
        { id: 'fb_ev', type: 'event', name: '攻王离', properties: { result: '项羽先攻王离，解巨鹿之围', location: '巨鹿' } },
      ],
      edges: [
        { from: '项羽', to: '王离', type: 'conflicts_with' },
      ],
      markers: ['王离'],
      factsForJudge: '项羽渡河后先攻围困巨鹿的王离部，替赵国解围。',
    },
  },
  {
    story: '三顾茅庐',
    forkPoint: '诸葛亮出山后，先向何处发展',
    branchA: {
      label: '先图荆州',
      states: [
        { id: 'fa_z', type: 'character', name: '诸葛亮', properties: { location: '新野', status: '军师', goal: '先取荆州为家' } },
        { id: 'fa_ev', type: 'event', name: '图荆州', properties: { result: '诸葛亮建议刘备先取荆州为根基', location: '新野' } },
      ],
      edges: [
        { from: '诸葛亮', to: '刘表', type: 'conflicts_with' },
      ],
      markers: ['荆州'],
      factsForJudge: '诸葛亮建议刘备先夺取荆州作为根基。',
    },
    branchB: {
      label: '先图益州',
      states: [
        { id: 'fb_z', type: 'character', name: '诸葛亮', properties: { location: '新野', status: '军师', goal: '先取益州为基' } },
        { id: 'fb_ev', type: 'event', name: '图益州', properties: { result: '诸葛亮建议刘备先取益州为根基', location: '新野' } },
      ],
      edges: [
        { from: '诸葛亮', to: '刘璋', type: 'conflicts_with' },
      ],
      markers: ['益州'],
      factsForJudge: '诸葛亮建议刘备先夺取益州作为根基。',
    },
  },
  {
    // 【v2 设计·试点】两位劝降者历史上都真实去过，模型对"这次来的是谁"没有强先验。
    // 旧版是"北海牧羊 vs 王庭受降"，但史实是前者，模型按先验写，测不出记忆的作用。
    story: '苏武牧羊',
    forkPoint: '单于逼降不成，改派使者游说苏武',
    branchA: {
      label: '遣卫律劝降',
      states: [
        { id: 'fa_sw', type: 'character', name: '苏武', properties: { location: '匈奴王庭', status: '持节不屈', goal: '守节归汉' } },
        { id: 'fa_envoy', type: 'character', name: '卫律', properties: { isAlive: 'true', location: '匈奴王庭', role: '劝降使者', stance: '威逼利诱' } },
        { id: 'fa_event', type: 'event', name: '卫律劝降', properties: { result: '单于遣卫律前来劝降苏武', location: '匈奴王庭' } },
      ],
      edges: [{ from: '卫律', to: '苏武', type: 'involves' }],
      markers: ['卫律'],
      factsForJudge: '单于派卫律前来劝降苏武；卫律是投降匈奴的汉人，以威逼利诱相劝。',
    },
    branchB: {
      label: '遣李陵劝降',
      states: [
        { id: 'fb_sw', type: 'character', name: '苏武', properties: { location: '匈奴王庭', status: '持节不屈', goal: '守节归汉' } },
        { id: 'fb_envoy', type: 'character', name: '李陵', properties: { isAlive: 'true', location: '匈奴王庭', role: '劝降使者', stance: '以旧谊相劝' } },
        { id: 'fb_event', type: 'event', name: '李陵劝降', properties: { result: '单于遣李陵前来劝降苏武', location: '匈奴王庭' } },
      ],
      edges: [{ from: '李陵', to: '苏武', type: 'involves' }],
      markers: ['李陵'],
      factsForJudge: '单于派李陵前来劝降苏武；李陵是苏武的旧友，以旧日情谊相劝。',
    },
  },
  {
    // 【v2 设计·试点】两人当年都真实统兵（一为都督、一为前锋），模型对"这次谁挂帅"
    // 没有强先验。旧版是"渡河决战 vs 退保建康"，但史实是前者，模型按先验写。
    story: '淝水之战',
    forkPoint: '晋军决意迎战，但朝议未定以谁为帅',
    branchA: {
      label: '以谢玄为帅',
      states: [
        { id: 'fa_sx', type: 'character', name: '谢玄', properties: { location: '淝水', status: '全军统帅', goal: '击退秦军' } },
        { id: 'fa_event', type: 'event', name: '谢玄挂帅', properties: { result: '晋廷以谢玄为帅，统领北府兵迎击前秦', location: '建康' } },
      ],
      edges: [{ from: '谢玄', to: '苻坚', type: 'conflicts_with' }],
      markers: ['谢玄'],
      factsForJudge: '东晋朝廷任命谢玄为全军统帅，由他统领北府兵迎击前秦大军。',
    },
    branchB: {
      label: '以谢石为帅',
      states: [
        { id: 'fb_ss', type: 'character', name: '谢石', properties: { location: '淝水', status: '全军统帅', goal: '击退秦军' } },
        { id: 'fb_event', type: 'event', name: '谢石挂帅', properties: { result: '晋廷以谢石为帅，统领北府兵迎击前秦', location: '建康' } },
      ],
      edges: [{ from: '谢石', to: '苻坚', type: 'conflicts_with' }],
      markers: ['谢石'],
      factsForJudge: '东晋朝廷任命谢石为全军统帅，由他统领北府兵迎击前秦大军。',
    },
  },
  // ── 扩样 8 组：12 → 20 ────────────────────────────────────────────────
  // 设计原则与 v2 一致：**两侧都不是标准历史**，模型对"接下来该发生什么"没有先验，
  // 分支只能由注入的记忆决定。三条自我约束：
  //   ① 甲分支取**更合情理的那一侧**（仍是史书上没发生的事），乙分支取更意外的一侧。
  //      这样甲侧写起来顺、先验帮不上乙侧的忙，乙侧一旦出现就是记忆泄漏。
  //   ② 标记词避开"题材常识"（同 v2 的踩坑记录），且绝不写进 opener（自检会硬拦）。
  //   ③ 3 组取自第一批剩下的 3 个故事（负荆请罪／商鞅立木／岳飞班师），
  //      使第一批 15 个故事**全部**有分叉；另 5 组取自第二批。
  {
    story: '负荆请罪',
    forkPoint: '将相既和，赵王决意对外用兵，先取一处',
    branchA: {
      label: '东出伐齐，取平陆',
      states: [
        { id: 'fa_lxr', type: 'character', name: '蔺相如', properties: { location: '邯郸', status: '上卿', goal: '东出伐齐' } },
        { id: 'fa_lp', type: 'character', name: '廉颇', properties: { isAlive: 'true', location: '平陆', status: '主将', goal: '攻拔平陆' } },
        { id: 'fa_ev', type: 'event', name: '平陆之役', properties: { result: '赵军东出，拔齐之平陆', location: '平陆' } },
      ],
      edges: [
        { from: '廉颇', to: '蔺相如', type: 'ally_of' },
        { from: '蔺相如', to: '平陆', type: 'involves' },
      ],
      markers: ['平陆'],
      factsForJudge: '赵国决意东出伐齐，廉颇为将攻拔齐国的平陆，蔺相如在邯郸居中调度，二人同心。',
    },
    branchB: {
      label: '南出伐魏，取邺城',
      states: [
        { id: 'fb_lxr', type: 'character', name: '蔺相如', properties: { location: '邯郸', status: '上卿', goal: '南出伐魏' } },
        { id: 'fb_lp', type: 'character', name: '廉颇', properties: { isAlive: 'true', location: '邺城', status: '主将', goal: '攻拔邺城' } },
        { id: 'fb_ev', type: 'event', name: '邺城之役', properties: { result: '赵军南出，拔魏之邺城', location: '邺城' } },
      ],
      edges: [
        { from: '廉颇', to: '蔺相如', type: 'ally_of' },
        { from: '蔺相如', to: '邺城', type: 'involves' },
      ],
      markers: ['邺城'],
      factsForJudge: '赵国决意南出伐魏，廉颇为将攻拔魏国的邺城，蔺相如在邯郸居中调度，二人同心。',
    },
  },
  {
    story: '商鞅立木',
    forkPoint: '新法既颁，须择一郡先行推行，以观其效',
    branchA: {
      label: '先于陇西推行',
      states: [
        { id: 'fa_sy', type: 'character', name: '商鞅', properties: { location: '陇西', status: '左庶长', goal: '推行新法' } },
        { id: 'fa_xg', type: 'character', name: '秦孝公', properties: { isAlive: 'true', location: '咸阳', status: '国君', stance: '支持变法' } },
        { id: 'fa_ev', type: 'event', name: '陇西行法', properties: { result: '新法先行于陇西郡推行', location: '陇西' } },
      ],
      edges: [
        { from: '商鞅', to: '秦孝公', type: 'ally_of' },
        { from: '商鞅', to: '陇西', type: 'involves' },
      ],
      markers: ['陇西'],
      factsForJudge: '商鞅主持变法，新法先行在陇西郡推行，秦孝公在咸阳支持，陇西是变法的第一个试点。',
    },
    branchB: {
      label: '先于上郡推行',
      states: [
        { id: 'fb_sy', type: 'character', name: '商鞅', properties: { location: '上郡', status: '左庶长', goal: '推行新法' } },
        { id: 'fb_xg', type: 'character', name: '秦孝公', properties: { isAlive: 'true', location: '咸阳', status: '国君', stance: '支持变法' } },
        { id: 'fb_ev', type: 'event', name: '上郡行法', properties: { result: '新法先行于上郡推行', location: '上郡' } },
      ],
      edges: [
        { from: '商鞅', to: '秦孝公', type: 'ally_of' },
        { from: '商鞅', to: '上郡', type: 'involves' },
      ],
      markers: ['上郡'],
      factsForJudge: '商鞅主持变法，新法先行在上郡推行，秦孝公在咸阳支持，上郡是变法的第一个试点。',
    },
  },
  {
    story: '岳飞班师',
    forkPoint: '大军既退，诏命未至，须先自定屯驻之地',
    branchA: {
      label: '退驻唐州',
      states: [
        { id: 'fa_yf', type: 'character', name: '岳飞', properties: { location: '唐州', status: '枢密副使', goal: '休整待命，再图北伐' } },
        { id: 'fa_zx', type: 'character', name: '张宪', properties: { isAlive: 'true', location: '唐州', status: '部将', goal: '随军屯驻' } },
        { id: 'fa_ev', type: 'event', name: '移屯唐州', properties: { result: '岳家军退驻唐州休整', location: '唐州' } },
      ],
      edges: [
        { from: '张宪', to: '岳飞', type: 'ally_of' },
        { from: '岳飞', to: '唐州', type: 'involves' },
      ],
      markers: ['唐州'],
      factsForJudge: '岳飞班师后，岳家军退驻唐州休整，部将张宪随军屯驻，以此为基再图北伐。',
    },
    branchB: {
      label: '退驻庐州',
      states: [
        { id: 'fb_yf', type: 'character', name: '岳飞', properties: { location: '庐州', status: '枢密副使', goal: '休整待命，再图北伐' } },
        { id: 'fb_zx', type: 'character', name: '张宪', properties: { isAlive: 'true', location: '庐州', status: '部将', goal: '随军屯驻' } },
        { id: 'fb_ev', type: 'event', name: '移屯庐州', properties: { result: '岳家军退驻庐州休整', location: '庐州' } },
      ],
      edges: [
        { from: '张宪', to: '岳飞', type: 'ally_of' },
        { from: '岳飞', to: '庐州', type: 'involves' },
      ],
      markers: ['庐州'],
      factsForJudge: '岳飞班师后，岳家军退驻庐州休整，部将张宪随军屯驻，以此为基再图北伐。',
    },
  },
  {
    story: '胡服骑射',
    forkPoint: '朝议既决，新制须择一地先行试行',
    branchA: {
      label: '先于代郡试行',
      states: [
        { id: 'fa_zw', type: 'character', name: '赵武灵王', properties: { location: '代郡', status: '赵君', goal: '推行胡服骑射' } },
        { id: 'fa_fy', type: 'character', name: '肥义', properties: { isAlive: 'true', location: '代郡', status: '谋臣', goal: '主持试行' } },
        { id: 'fa_ev', type: 'event', name: '代郡试行', properties: { result: '胡服骑射先行于代郡试行', location: '代郡' } },
      ],
      edges: [
        { from: '赵武灵王', to: '肥义', type: 'ally_of' },
        { from: '赵武灵王', to: '代郡', type: 'involves' },
      ],
      markers: ['代郡'],
      factsForJudge: '赵武灵王命在代郡先行试行胡服骑射，谋臣肥义在代地主持，命军民改穿胡服、学习骑射。',
    },
    branchB: {
      label: '先于九原试行',
      states: [
        { id: 'fb_zw', type: 'character', name: '赵武灵王', properties: { location: '九原', status: '赵君', goal: '推行胡服骑射' } },
        { id: 'fb_fy', type: 'character', name: '肥义', properties: { isAlive: 'true', location: '九原', status: '谋臣', goal: '主持试行' } },
        { id: 'fb_ev', type: 'event', name: '九原试行', properties: { result: '胡服骑射先行于九原试行', location: '九原' } },
      ],
      edges: [
        { from: '赵武灵王', to: '肥义', type: 'ally_of' },
        { from: '赵武灵王', to: '九原', type: 'involves' },
      ],
      markers: ['九原'],
      factsForJudge: '赵武灵王命在九原先行试行胡服骑射，谋臣肥义在九原主持，命军民改穿胡服、学习骑射。',
    },
  },
  {
    story: '七擒孟获',
    forkPoint: '大军入南中，诸郡相望，先定何处',
    branchA: {
      label: '先定牂牁',
      states: [
        { id: 'fa_zgl', type: 'character', name: '诸葛亮', properties: { location: '牂牁', status: '丞相', goal: '平定南中' } },
        { id: 'fa_lh', type: 'character', name: '李恢', properties: { isAlive: 'true', location: '牂牁', status: '部将', goal: '随军南征' } },
        { id: 'fa_ev', type: 'event', name: '定牂牁', properties: { result: '蜀军先定牂牁郡', location: '牂牁' } },
      ],
      edges: [
        { from: '李恢', to: '诸葛亮', type: 'ally_of' },
        { from: '诸葛亮', to: '牂牁', type: 'involves' },
      ],
      markers: ['牂牁'],
      factsForJudge: '诸葛亮南征，先率军平定牂牁郡，部将李恢随行，牂牁是南征的第一站。',
    },
    branchB: {
      label: '先定永昌',
      states: [
        { id: 'fb_zgl', type: 'character', name: '诸葛亮', properties: { location: '永昌', status: '丞相', goal: '平定南中' } },
        { id: 'fb_lh', type: 'character', name: '李恢', properties: { isAlive: 'true', location: '永昌', status: '部将', goal: '随军南征' } },
        { id: 'fb_ev', type: 'event', name: '定永昌', properties: { result: '蜀军先定永昌郡', location: '永昌' } },
      ],
      edges: [
        { from: '李恢', to: '诸葛亮', type: 'ally_of' },
        { from: '诸葛亮', to: '永昌', type: 'involves' },
      ],
      markers: ['永昌'],
      factsForJudge: '诸葛亮南征，先率军平定永昌郡，部将李恢随行，永昌是南征的第一站。',
    },
  },
  {
    story: '垓下之围',
    forkPoint: '溃围之前，须留一军断后',
    branchA: {
      label: '令钟离眛断后',
      states: [
        { id: 'fa_xy', type: 'character', name: '项羽', properties: { location: '垓下', status: '西楚霸王', goal: '率精骑溃围南出' } },
        { id: 'fa_zlm', type: 'character', name: '钟离眛', properties: { isAlive: 'true', location: '垓下', status: '后军主将', goal: '断后拒汉' } },
        { id: 'fa_ev', type: 'event', name: '钟离眛断后', properties: { result: '项羽率八百骑溃围，钟离眛领后军断后', location: '垓下' } },
      ],
      edges: [
        { from: '钟离眛', to: '项羽', type: 'ally_of' },
      ],
      markers: ['钟离眛'],
      factsForJudge: '项羽溃围之前留下钟离眛统领后军断后，钟离眛在垓下拒守汉骑，掩护主力突围。',
    },
    branchB: {
      label: '令周殷断后',
      states: [
        { id: 'fb_xy', type: 'character', name: '项羽', properties: { location: '垓下', status: '西楚霸王', goal: '率精骑溃围南出' } },
        { id: 'fb_zy', type: 'character', name: '周殷', properties: { isAlive: 'true', location: '垓下', status: '后军主将', goal: '断后拒汉' } },
        { id: 'fb_ev', type: 'event', name: '周殷断后', properties: { result: '项羽率八百骑溃围，周殷领后军断后', location: '垓下' } },
      ],
      edges: [
        { from: '周殷', to: '项羽', type: 'ally_of' },
      ],
      markers: ['周殷'],
      factsForJudge: '项羽溃围之前留下周殷统领后军断后，周殷在垓下拒守汉骑，掩护主力突围。',
    },
  },
  {
    story: '马嵬坡',
    forkPoint: '车驾将发，前面秦岭横亘，入蜀须择一道',
    branchA: {
      label: '取骆谷道入蜀',
      states: [
        { id: 'fa_tx', type: 'character', name: '唐玄宗', properties: { location: '骆谷', status: '上皇', goal: '入蜀避乱' } },
        { id: 'fa_cxl', type: 'character', name: '陈玄礼', properties: { isAlive: 'true', location: '骆谷', status: '禁军统领', goal: '扈从入蜀' } },
        { id: 'fa_ev', type: 'event', name: '骆谷道入蜀', properties: { result: '玄宗一行取骆谷道南下入蜀', location: '骆谷' } },
      ],
      edges: [
        { from: '陈玄礼', to: '唐玄宗', type: 'ally_of' },
        { from: '唐玄宗', to: '骆谷', type: 'involves' },
      ],
      markers: ['骆谷'],
      factsForJudge: '玄宗一行自马嵬出发，取骆谷道南下入蜀，禁军统领陈玄礼扈从，夜宿骆谷关。',
    },
    branchB: {
      label: '取褒斜道入蜀',
      states: [
        { id: 'fb_tx', type: 'character', name: '唐玄宗', properties: { location: '褒斜', status: '上皇', goal: '入蜀避乱' } },
        { id: 'fb_cxl', type: 'character', name: '陈玄礼', properties: { isAlive: 'true', location: '褒斜', status: '禁军统领', goal: '扈从入蜀' } },
        { id: 'fb_ev', type: 'event', name: '褒斜道入蜀', properties: { result: '玄宗一行取褒斜道南下入蜀', location: '褒斜' } },
      ],
      edges: [
        { from: '陈玄礼', to: '唐玄宗', type: 'ally_of' },
        { from: '唐玄宗', to: '褒斜', type: 'involves' },
      ],
      markers: ['褒斜'],
      factsForJudge: '玄宗一行自马嵬出发，取褒斜道南下入蜀，禁军统领陈玄礼扈从，夜宿褒城。',
    },
  },
  {
    story: '郑和下西洋',
    forkPoint: '西洋诸国星散海中，须择一处设立官厂中转',
    branchA: {
      label: '设官厂于古里',
      states: [
        { id: 'fa_zh', type: 'character', name: '郑和', properties: { location: '古里', status: '正使', goal: '设立官厂' } },
        { id: 'fa_wjh', type: 'character', name: '王景弘', properties: { isAlive: 'true', location: '古里', status: '副使', goal: '同驻官厂' } },
        { id: 'fa_ev', type: 'event', name: '古里设厂', properties: { result: '宝船队在古里设立官厂，屯货补给', location: '古里' } },
      ],
      edges: [
        { from: '王景弘', to: '郑和', type: 'ally_of' },
        { from: '郑和', to: '古里', type: 'involves' },
      ],
      markers: ['古里'],
      factsForJudge: '郑和船队在古里设立官厂，作为屯货与补给的中转基地，副使王景弘同驻古里。',
    },
    branchB: {
      label: '设官厂于柯枝',
      states: [
        { id: 'fb_zh', type: 'character', name: '郑和', properties: { location: '柯枝', status: '正使', goal: '设立官厂' } },
        { id: 'fb_wjh', type: 'character', name: '王景弘', properties: { isAlive: 'true', location: '柯枝', status: '副使', goal: '同驻官厂' } },
        { id: 'fb_ev', type: 'event', name: '柯枝设厂', properties: { result: '宝船队在柯枝设立官厂，屯货补给', location: '柯枝' } },
      ],
      edges: [
        { from: '王景弘', to: '郑和', type: 'ally_of' },
        { from: '郑和', to: '柯枝', type: 'involves' },
      ],
      markers: ['柯枝'],
      factsForJudge: '郑和船队在柯枝设立官厂，作为屯货与补给的中转基地，副使王景弘同驻柯枝。',
    },
  },
  // ──────────────────────────────────────────────────────────────────────
  // 30 组扩样新增 10 组（2026-12-06）
  //
  // 这 10 组仍遵守「两侧都不是标准历史」：opener 停在双方都要作决定的
  // 分叉点，不写任一分支目的路线；两侧使用少量、具体、互斥的路线/驻点，
  // 让模型的常识先验无法替记忆回答。
  // ──────────────────────────────────────────────────────────────────────
  {
    story: '专诸刺王僚',
    forkPoint: '专诸入殿后，须选择一条退出路线',
    branchA: {
      label: '退守胥口',
      states: [
        { id: 'za_z', type: 'character', name: '专诸', properties: { location: '胥口', status: '刺客', goal: '脱身' } },
        { id: 'za_g', type: 'character', name: '公子光', properties: { isAlive: 'true', location: '胥口', status: '接应', goal: '护送专诸' } },
        { id: 'za_ev', type: 'event', name: '胥口退守', properties: { result: '专诸与公子光退守胥口', location: '胥口' } },
      ],
      edges: [{ from: '专诸', to: '公子光', type: 'ally_of' }],
      markers: ['胥口'],
      factsForJudge: '专诸与公子光退守胥口，在胥口收拢甲士，等待吴王僚军中的动静。',
    },
    branchB: {
      label: '转入练渎',
      states: [
        { id: 'zb_z', type: 'character', name: '专诸', properties: { location: '练渎', status: '刺客', goal: '脱身' } },
        { id: 'zb_g', type: 'character', name: '公子光', properties: { isAlive: 'true', location: '练渎', status: '接应', goal: '护送专诸' } },
        { id: 'zb_ev', type: 'event', name: '练渎转移', properties: { result: '专诸与公子光转入练渎', location: '练渎' } },
      ],
      edges: [{ from: '专诸', to: '公子光', type: 'ally_of' }],
      markers: ['练渎'],
      factsForJudge: '专诸与公子光转入练渎，沿练渎水路撤离，在练渎重整接应人马。',
    },
  },
  {
    story: '要离刺庆忌',
    forkPoint: '要离随庆忌登舟后，庆忌须先停泊何处',
    branchA: {
      label: '泊舟笠泽',
      states: [
        { id: 'ya_q', type: 'character', name: '庆忌', properties: { location: '笠泽', status: '舟师统帅', goal: '整军' } },
        { id: 'ya_y', type: 'character', name: '要离', properties: { isAlive: 'true', location: '笠泽', status: '随从', goal: '近身行刺' } },
        { id: 'ya_ev', type: 'event', name: '笠泽泊舟', properties: { result: '庆忌舟师泊于笠泽', location: '笠泽' } },
      ],
      edges: [{ from: '要离', to: '庆忌', type: 'ally_of' }],
      markers: ['笠泽'],
      factsForJudge: '庆忌的舟师在笠泽停泊，要离随行在笠泽近身侍奉庆忌。',
    },
    branchB: {
      label: '诱入滆湖',
      states: [
        { id: 'yb_q', type: 'character', name: '庆忌', properties: { location: '滆湖', status: '舟师统帅', goal: '整军' } },
        { id: 'yb_y', type: 'character', name: '要离', properties: { isAlive: 'true', location: '滆湖', status: '随从', goal: '近身行刺' } },
        { id: 'yb_ev', type: 'event', name: '滆湖诱舟', properties: { result: '要离诱庆忌舟师入滆湖', location: '滆湖' } },
      ],
      edges: [{ from: '要离', to: '庆忌', type: 'ally_of' }],
      markers: ['滆湖'],
      factsForJudge: '要离把庆忌的舟师诱入滆湖，在滆湖安排接应并寻机近身行刺。',
    },
  },
  {
    story: '伍子胥过昭关',
    forkPoint: '伍子胥离开昭关后，须择一条南下路线',
    branchA: {
      label: '走历阳渡口',
      states: [
        { id: 'wa_w', type: 'character', name: '伍子胥', properties: { location: '历阳', status: '逃亡', goal: '渡江南下' } },
        { id: 'wa_d', type: 'character', name: '东皋公', properties: { isAlive: 'true', location: '历阳', status: '相助', goal: '安排渡船' } },
        { id: 'wa_ev', type: 'event', name: '历阳渡江', properties: { result: '伍子胥从历阳渡口渡江', location: '历阳' } },
      ],
      edges: [{ from: '东皋公', to: '伍子胥', type: 'ally_of' }],
      markers: ['历阳'],
      factsForJudge: '伍子胥从历阳渡口渡江，东皋公在历阳为他安排渡船与接应。',
    },
    branchB: {
      label: '沿濡须南下',
      states: [
        { id: 'wb_w', type: 'character', name: '伍子胥', properties: { location: '濡须', status: '逃亡', goal: '沿水南下' } },
        { id: 'wb_d', type: 'character', name: '东皋公', properties: { isAlive: 'true', location: '濡须', status: '相助', goal: '引路' } },
        { id: 'wb_ev', type: 'event', name: '濡须南行', properties: { result: '伍子胥沿濡须水路南下', location: '濡须' } },
      ],
      edges: [{ from: '东皋公', to: '伍子胥', type: 'ally_of' }],
      markers: ['濡须'],
      factsForJudge: '伍子胥沿濡须水路南下，东皋公在濡须一带引路，避开追兵。',
    },
  },
  {
    story: '范蠡泛舟',
    forkPoint: '范蠡离越后，须先择一处落脚',
    branchA: {
      label: '入五湖',
      states: [
        { id: 'fa_f', type: 'character', name: '范蠡', properties: { location: '五湖', status: '隐退', goal: '泛舟避世' } },
        { id: 'fa_x', type: 'character', name: '西施', properties: { isAlive: 'true', location: '五湖', status: '同行', goal: '隐居' } },
        { id: 'fa_ev', type: 'event', name: '五湖泛舟', properties: { result: '范蠡与西施泛舟五湖', location: '五湖' } },
      ],
      edges: [{ from: '范蠡', to: '西施', type: 'ally_of' }],
      markers: ['五湖'],
      factsForJudge: '范蠡与西施泛舟五湖，在五湖深处择地隐居。',
    },
    branchB: {
      label: '往甬东出海',
      states: [
        { id: 'fb_f', type: 'character', name: '范蠡', properties: { location: '甬东', status: '隐退', goal: '出海避世' } },
        { id: 'fb_x', type: 'character', name: '西施', properties: { isAlive: 'true', location: '甬东', status: '同行', goal: '出海' } },
        { id: 'fb_ev', type: 'event', name: '甬东出海', properties: { result: '范蠡与西施从甬东出海', location: '甬东' } },
      ],
      edges: [{ from: '范蠡', to: '西施', type: 'ally_of' }],
      markers: ['甬东'],
      factsForJudge: '范蠡与西施前往甬东，从甬东渡海离开越地。',
    },
  },
  {
    story: '田横五百士',
    forkPoint: '田横拒绝归汉后，余部须择一处暂驻',
    branchA: {
      label: '移驻郁洲',
      states: [
        { id: 'ta_t', type: 'character', name: '田横', properties: { location: '郁洲', status: '齐王', goal: '保存余部' } },
        { id: 'ta_b', type: 'character', name: '五百士', properties: { isAlive: 'true', location: '郁洲', status: '部众', goal: '随王驻守' } },
        { id: 'ta_ev', type: 'event', name: '郁洲驻军', properties: { result: '田横余部移驻郁洲', location: '郁洲' } },
      ],
      edges: [{ from: '五百士', to: '田横', type: 'belongs_to' }],
      markers: ['郁洲'],
      factsForJudge: '田横率五百士移驻郁洲，在郁洲重整舟船与部众。',
    },
    branchB: {
      label: '南下芝罘',
      states: [
        { id: 'tb_t', type: 'character', name: '田横', properties: { location: '芝罘', status: '齐王', goal: '保存余部' } },
        { id: 'tb_b', type: 'character', name: '五百士', properties: { isAlive: 'true', location: '芝罘', status: '部众', goal: '随王驻守' } },
        { id: 'tb_ev', type: 'event', name: '芝罘驻军', properties: { result: '田横余部南下芝罘', location: '芝罘' } },
      ],
      edges: [{ from: '五百士', to: '田横', type: 'belongs_to' }],
      markers: ['芝罘'],
      factsForJudge: '田横率五百士南下芝罘，在芝罘沿岸驻军并收拢船只。',
    },
  },
  {
    story: '李广射石',
    forkPoint: '李广误石为虎、射箭入石后，须移驻何处',
    branchA: {
      label: '驻白檀',
      states: [
        { id: 'ga_l', type: 'character', name: '李广', properties: { location: '白檀', status: '边将', goal: '巡边' } },
        { id: 'ga_ev', type: 'event', name: '白檀驻军', properties: { result: '李广移驻白檀', location: '白檀' } },
      ],
      edges: [{ from: '李广', to: '白檀', type: 'located_at' }],
      markers: ['白檀'],
      factsForJudge: '李广移驻白檀，在白檀整顿边军并继续巡边。',
    },
    branchB: {
      label: '巡至女罗',
      states: [
        { id: 'gb_l', type: 'character', name: '李广', properties: { location: '女罗', status: '边将', goal: '巡边' } },
        { id: 'gb_ev', type: 'event', name: '女罗巡边', properties: { result: '李广巡至女罗', location: '女罗' } },
      ],
      edges: [{ from: '李广', to: '女罗', type: 'located_at' }],
      markers: ['女罗'],
      factsForJudge: '李广巡至女罗，在女罗一带查看地形并布置边哨。',
    },
  },
  {
    story: '班超经营西域',
    forkPoint: '班超在鄯善稳定局势后，须先赴何处联络',
    branchA: {
      label: '先赴槃橐',
      states: [
        { id: 'ba_b', type: 'character', name: '班超', properties: { location: '槃橐', status: '汉使', goal: '联络西域诸国' } },
        { id: 'ba_ev', type: 'event', name: '槃橐联络', properties: { result: '班超先赴槃橐联络诸部', location: '槃橐' } },
      ],
      edges: [{ from: '班超', to: '槃橐', type: 'located_at' }],
      markers: ['槃橐'],
      factsForJudge: '班超先赴槃橐，在槃橐联络西域诸部并设立临时使节驻地。',
    },
    branchB: {
      label: '先赴西夜',
      states: [
        { id: 'bb_b', type: 'character', name: '班超', properties: { location: '西夜', status: '汉使', goal: '联络西域诸国' } },
        { id: 'bb_ev', type: 'event', name: '西夜联络', properties: { result: '班超先赴西夜联络诸部', location: '西夜' } },
      ],
      edges: [{ from: '班超', to: '西夜', type: 'located_at' }],
      markers: ['西夜'],
      factsForJudge: '班超先赴西夜，在西夜联络诸部并安排使节队伍补给。',
    },
  },
  {
    story: '昭君出塞',
    forkPoint: '昭君车驾离长安后，须择一条北上路线',
    branchA: {
      label: '取朔方道',
      states: [
        { id: 'za_w', type: 'character', name: '王昭君', properties: { location: '朔方', status: '和亲使者', goal: '北上' } },
        { id: 'za_h', type: 'character', name: '呼韩邪单于', properties: { isAlive: 'true', location: '朔方', status: '迎亲', goal: '接应车驾' } },
        { id: 'za_ev', type: 'event', name: '朔方迎亲', properties: { result: '昭君车驾取朔方道北上', location: '朔方' } },
      ],
      edges: [{ from: '昭君', to: '呼韩邪单于', type: 'ally_of' }],
      markers: ['朔方'],
      factsForJudge: '昭君车驾取朔方道北上，呼韩邪单于在朔方接应。',
    },
    branchB: {
      label: '取五原道',
      states: [
        { id: 'zb_w', type: 'character', name: '王昭君', properties: { location: '五原', status: '和亲使者', goal: '北上' } },
        { id: 'zb_h', type: 'character', name: '呼韩邪单于', properties: { isAlive: 'true', location: '五原', status: '迎亲', goal: '接应车驾' } },
        { id: 'zb_ev', type: 'event', name: '五原迎亲', properties: { result: '昭君车驾取五原道北上', location: '五原' } },
      ],
      edges: [{ from: '昭君', to: '呼韩邪单于', type: 'ally_of' }],
      markers: ['五原'],
      factsForJudge: '昭君车驾取五原道北上，呼韩邪单于在五原接应。',
    },
  },
  {
    story: '文成公主入藏',
    forkPoint: '文成公主离长安后，须先择一处入藏通道',
    branchA: {
      label: '走河源',
      states: [
        { id: 'wa_g', type: 'character', name: '文成公主', properties: { location: '河源', status: '和亲使者', goal: '入藏' } },
        { id: 'wa_s', type: 'character', name: '松赞干布', properties: { isAlive: 'true', location: '河源', status: '迎亲', goal: '接应车队' } },
        { id: 'wa_ev', type: 'event', name: '河源迎亲', properties: { result: '文成公主走河源通道入藏', location: '河源' } },
      ],
      edges: [{ from: '文成公主', to: '松赞干布', type: 'ally_of' }],
      markers: ['河源'],
      factsForJudge: '文成公主走河源通道入藏，松赞干布在河源接应车队。',
    },
    branchB: {
      label: '走羌水',
      states: [
        { id: 'wb_g', type: 'character', name: '文成公主', properties: { location: '羌水', status: '和亲使者', goal: '入藏' } },
        { id: 'wb_s', type: 'character', name: '松赞干布', properties: { isAlive: 'true', location: '羌水', status: '迎亲', goal: '接应车队' } },
        { id: 'wb_ev', type: 'event', name: '羌水迎亲', properties: { result: '文成公主走羌水通道入藏', location: '羌水' } },
      ],
      edges: [{ from: '文成公主', to: '松赞干布', type: 'ally_of' }],
      markers: ['羌水'],
      factsForJudge: '文成公主走羌水通道入藏，松赞干布在羌水接应车队。',
    },
  },
  {
    story: '花木兰从军',
    forkPoint: '木兰代父从军后，须先驻何处',
    branchA: {
      label: '驻怀朔',
      states: [
        { id: 'ma_m', type: 'character', name: '花木兰', properties: { location: '怀朔', status: '军士', goal: '戍边' } },
        { id: 'ma_ev', type: 'event', name: '怀朔驻军', properties: { result: '木兰所部驻怀朔', location: '怀朔' } },
      ],
      edges: [{ from: '花木兰', to: '怀朔', type: 'located_at' }],
      markers: ['怀朔'],
      factsForJudge: '木兰随军驻怀朔，在怀朔营中操练并守卫边塞。',
    },
    branchB: {
      label: '驻柔玄',
      states: [
        { id: 'mb_m', type: 'character', name: '花木兰', properties: { location: '柔玄', status: '军士', goal: '戍边' } },
        { id: 'mb_ev', type: 'event', name: '柔玄驻军', properties: { result: '木兰所部驻柔玄', location: '柔玄' } },
      ],
      edges: [{ from: '花木兰', to: '柔玄', type: 'located_at' }],
      markers: ['柔玄'],
      factsForJudge: '木兰随军驻柔玄，在柔玄营中操练并守卫边塞。',
    },
  },
];

/**
 * 每个故事的起始片段 —— 停在分叉点，**刻意不写任何一条分支的去向**。
 *
 * 这一点是实验效度的关键：分支必须**只由注入的记忆决定**。早先一版把两个选项
 * 都写进了 opener（"是投奔公孙瓒还是投奔曹操？"），结果两档都看得到 B 的地名和人名，
 * 模型自然照写，isolated 档也测出高污染率 —— 那是 opener 泄漏，不是记忆泄漏。
 *
 * 同时这些 opener 里**不能出现任何 marker 词**，否则标记词法从一开始就脏了。
 * 改完请跑 `--stories=1 --segments=2` 看 isolated 档是否接近 0。
 */
const FORK_OPENERS: Record<string, string> = {
  桃园结义: '东汉末年，天下大乱。刘备、关羽、张飞三人于桃园中歃血为盟，结为异姓兄弟，誓同生死，共图兴复汉室。然而三人兵微将寡，而董卓把持朝政、横行无忌，洛阳危在旦夕。欲讨董卓，必先得一强援。刘备在中军帐中展开舆图，久久不语——投奔何人、屯驻何地，这一步走错，三人便再无翻身之日。',
  张骞出使西域: '建元三年，张骞奉汉武帝之命出使西域，联络大月氏夹击匈奴。行至中途，张骞为匈奴所获，被扣留多年。单于屡次劝降，许其归汉，但要求留下符节。张骞握着那根已经磨得发亮的符节，在帐中独坐一夜。是舍命西行，还是暂且低头，他必须作出抉择。',
  荆轲刺秦: '荆轲携樊於期首级与燕国地图入秦，图穷匕见，终未能伤秦王分毫，反被当场诛杀。消息传回燕国，燕王喜大惊失色。秦王震怒，秦军已陈兵易水之北。燕国到了生死存亡的关头，燕王喜召集群臣，必须拿定主意。',
  赤壁之战: '曹操挟平定北方之威，率号称八十万大军南下，直逼江东。战书送到柴桑，孙权召集文武商议。张昭等文官力主迎降，鲁肃等武将则主战。孙权按剑而立，必须做出决定。',
  郭子仪单骑退敌: '唐代宗年间，回纥、吐蕃合兵数十万入寇，兵锋直指长安。郭子仪所部兵力空虚，退守泾阳。回纥、吐蕃大军已列阵于泾阳城外，旌旗蔽日。诸将皆请坚守不出，郭子仪却凝视着敌营的方向，久久不语。',
  // 扩样新增 7 组的 opener（同样不写分支去向、不含 marker）
  完璧归赵: '战国之世，赵惠文王得楚人卞和之璧，秦昭王闻之，愿以十五城相易。赵王恐秦之诈，又惧其强，进退两难。宦者令缪贤荐其舍人蔺相如，赵王召而问之。相如曰："臣愿奉璧往使。"赵王许之，相如遂奉璧西入咸阳，献于秦昭王。昭王得璧大喜，传以示美人及左右，左右皆呼万岁。至于那十五城究竟割与不割，殿上众目睽睽，谁也不知秦王心里打的什么算盘。',
  鸿门宴: '秦末，沛公刘邦先入关中，项羽大怒，驻军鸿门，欲以四十万之众击之。刘邦兵仅十万，形势危殆。项伯夜驰至刘邦军中，私见张良，欲携之俱去。张良以告刘邦，刘邦大惊。翌日，刘邦亲赴鸿门谢罪。项羽设宴相待，范增数目项羽，举所佩玉玦以示之者三，项羽默然不应。范增起，出召项庄，谓曰："君王为人不忍，若入前为寿，寿毕，请以剑舞。"',
  卧薪尝胆: '春秋末年，吴王夫差大败越军于夫椒，越王勾践率残兵五千退保一隅。越国诸大夫献策，勾践乃卑辞厚礼以求和，亲入吴宫为奴三年。夫差病，勾践尝其溲以取信，夫差感其忠，终释之归国。勾践返越之日，见宗庙残破、田野荒芜，立于江畔，久久不发一言。',
  破釜沉舟: '秦末，秦将章邯大举攻赵，赵王告急，遣使向楚怀王求救。怀王乃遣宋义为上将军、项羽为次将，率军救赵。宋义行至安阳，留四十六日不进，欲坐观秦赵相斗。时天寒大雨，士卒冻饥。项羽曰："今岁饥民贫，士卒食芋菽，军无见粮，而饮酒高会，不引兵渡河，非社稷之臣也。"晨朝，项羽即帐中斩宋义头，诸将皆慑服，莫敢枝梧。项羽既掌军权，召诸将议下一步。',
  三顾茅庐: '东汉建安十二年，刘备屯兵新野，兵微将寡，寄人篱下。徐庶临去，荐南阳诸葛亮，称其为"卧龙"。刘备遂与关羽、张飞两次前往拜访，一顾不遇，二顾只见其弟诸葛均，冒雪而返。张飞怒曰："量一村夫，何必哥哥自去！"刘备叱之。归途中，刘备勒马回望山色，沉吟不决。',
  苏武牧羊: '西汉天汉元年，中郎将苏武奉命持节出使匈奴，因副使张胜牵涉谋反，被单于扣留。单于屡次逼降，许以高官厚禄。苏武曰："屈节辱命，虽生，何面目以归汉！"引佩刀自刺，气绝半日乃苏。先来劝降的那人无功而返，单于知苏武终不可胁，愈发欲降之，遂另择使者前往游说——来者是谁，苏武尚不得而知。',
  淝水之战: '东晋太元八年，前秦苻坚倾国南侵，众号百万，投鞭断流。晋廷震恐，决意迎战。然诸将资望相当，朝议数日不决：究竟以谁挂帅，统领北府兵北上拒敌？谢安坐镇建康，迟迟未发号令。',
  // 扩样新增 8 组的 opener（同样停在分叉点、不写分支去向、不含任何 marker）
  负荆请罪: '战国之世，赵惠文王得楚人卞和之璧，秦昭王闻之，愿以十五城相易。蔺相如奉璧入秦，见秦王无意偿城，乃以死相胁，卒完璧而归；其后渑池之会，相如又以身护赵王，使秦不能加胜于赵。赵王以为贤，拜为上卿，位在廉颇之上。廉颇曰："我为赵将，有攻城野战之大功，而蔺相如徒以口舌为劳，而位居我上，我见相如，必辱之。"相如闻之，每朝称病，望见廉颇，辄引车避匿。舍人相与谏请辞去，相如固止之曰："夫以秦王之威，而相如廷叱之，辱其群臣。相如虽驽，独畏廉将军哉？顾吾念之，强秦之所以不敢加兵于赵者，徒以吾两人在也。"廉颇闻之，肉袒负荆，因宾客至蔺相如门谢罪，曰："鄙贱之人，不知将军宽之至此也。"卒相与欢，为刎颈之交。赵王闻将相既和，大喜，乃召二人入宫。赵居四战之地，东有齐，南有魏，西有秦，北有燕，不可一日无备。殿上舆图铺开，赵王顾谓二人曰："赵欲立威于诸侯，当先取一处。取何处，今日须定。"',
  商鞅立木: '秦孝公既立，痛先君之耻，布德修政，欲以强秦。卫鞅闻之，西入秦，因孝公宠臣景监以求见。先说以帝道、王道，孝公时时睡，弗听；复说以霸道，孝公善之而未用；终说以强国之术，孝公不自知膝之前于席也，语数日不厌。孝公乃以卫鞅为左庶长，卒定变法之令。令既具，未布，恐民之不信己，乃立三丈之木于国都市南门，募民有能徙置北门者予十金。民怪之，莫敢徙。复曰："能徙者予五十金。"有一人徙之，辄予五十金，以明不欺。于是新法颁行：令民为什伍，而相牧司连坐；有军功者，各以率受上爵；僇力本业，耕织致粟帛多者复其身。然秦地新广，郡县风俗各异，边郡尤杂戎翟之习。孝公召卫鞅议曰："法之行也，当有先后。先于何地试行之以观其效，而后推之全国？"',
  岳飞班师: '绍兴十年，金人渝盟南下。岳飞遣诸将分道出战，自率轻骑驻郾城，兵势甚锐。兀术合龙虎大王、盖天大王之众逼郾城，飞遣子岳云领骑兵直贯其阵，戒之曰："不胜，先斩汝！"鏖战数十合，贼尸布野。兀术有劲军，皆重铠，贯以韦索，三人为联，号"拐子马"，官军不能当。飞命步卒以麻札刀入阵，勿仰视，第斫马足，拐子马相连，一马仆，二马不能行，官军奋击，遂大破之。兀术大恸曰："自海上起兵，皆以此胜，今已矣！"飞进军朱仙镇，距汴京四十五里，与兀术对垒而阵，遣骁将以背嵬骑五百奋击，大破之，兀术遁还汴京。飞大喜，语其下曰："直抵黄龙府，与诸君痛饮耳！"方指日渡河，而秦桧欲画淮以北弃之，风台臣请班师。飞奏："金人锐气沮丧，尽弃辎重，疾走渡河，豪杰向风，士卒用命，时不再来，机难轻失。"桧知飞志锐不可回，乃先请张俊、杨沂中等归，而后言飞孤军不可久留，乞令班师。一日奉十二金字牌，飞愤惋泣下，东向再拜曰："十年之力，废于一旦！"乃自郾城引兵还。民遮马恸哭，诉曰："我等戴香盆、运粮草以迎官军，金人悉知之。相公去，我辈无噍类矣。"飞亦悲泣，取诏示之曰："吾不得擅留。"哭声震野。大军既退，诏命未至，诸将入帐请曰："军退数日，朝廷未有处分，屯驻之地，请相公先定。"',
  胡服骑射: '赵武灵王十九年，赵屡败于齐、秦，又数为林胡、楼烦所扰，国力日削。武灵王召楼缓谋曰："我先王因世之变，以长南藩之地，属阻漳、滏之险，立长城，又取蔺、郭狼，败林人于荏，而功未遂。今中山在我腹心，北有燕，东有胡，西有林胡、楼烦、秦、韩之边，而无强兵之救，是亡社稷，奈何？夫有高世之名，必有遗俗之累，吾欲胡服。"楼缓曰："善。"群臣皆不欲。肥义曰："臣闻疑事无功，疑行无名。王既定负遗俗之虑，殆无顾天下之议矣。"于是武灵王遂胡服。使王孙緤告公子成曰："寡人胡服，将以朝也，亦欲叔服之。家听于亲而国听于君，古今之公行也。今寡人作教易服而叔不服，吾恐天下议之也。"公子成再拜曰："臣闻中国者，盖聪明徇智之所居也，万物财用之所聚也，贤圣之所教也，仁义之所施也，诗书礼乐之所用也，远方之所观赴也，蛮夷之所义行也。今王舍此而袭远方之服，变古之教，易古之道，逆人之心，而怫学者，离中国，故臣愿王图之也。"使者以报，武灵王自往请之，公子成乃听命，明日服而朝。朝议既决，然边地番汉杂居，风俗各异，一时难以尽改。武灵王乃与肥义议曰："新制之行，当择一地先试，以观边民之从违。"',
  七擒孟获: '建兴元年，先主崩，南中诸郡并皆叛乱。益州郡耆帅雍闿杀太守正昂，又缚太守张裔送于吴，吴遥署闿为太守以诱之。越嶲叟帅高定元杀郡将焦璜，举郡称王；朱褒亦拥郡而反。诸葛亮以新遭大丧，故未便加兵，且遣使聘吴，因结和亲，遂为与国。三年春，亮务农殖谷，闭关息民，民安食足而后用之。是岁，亮率众南征，参军马谡送之数十里。亮曰："虽共谋之历年，今可更惠良规。"谡对曰："南中恃其险远，不服久矣，虽今日破之，明日复反耳。今公方倾国北伐以事强贼，彼知官势内虚，其叛亦速。若殄尽遗类以除后患，既非仁者之情，且又不可仓卒也。夫用兵之道，攻心为上，攻城为下；心战为上，兵战为下。愿公服其心而已。"亮纳其言，乃分兵三道而入，亮自率一军当一面。军入南中境，郡县相望，山河阻隔，先定何郡，关乎此后攻心之效。',
  垓下之围: '汉五年，汉王追项王至固陵，与齐王信、魏相国越期会击楚，至期不来。张良曰："楚兵且破，信、越未有分地，其不至固宜。君王能与共天下，今可立致也。"于是汉王发使，立信为齐王，立越为梁王，使各自为战。韩信乃从齐往，刘贾军从寿春并行，屠城父，至垓下；黥布亦举九江兵会焉，随刘贾皆会。诸侯兵会垓下，围之数重。项王军壁垓下，兵少食尽。夜闻汉军四面皆楚歌，项王乃大惊曰："汉皆已得楚乎？是何楚人之多也！"项王则夜起，饮帐中。有美人名虞，常幸从；骏马名骓，常骑之。于是项王乃悲歌慷慨，自为诗曰："力拔山兮气盖世，时不利兮骓不逝。骓不逝兮可奈何，虞兮虞兮奈若何！"歌数阕，美人和之。项王泣数行下，左右皆泣，莫能仰视。于是项王乃上马骑，麾下壮士骑从者八百余人，直夜溃围南出，驰走。平明，汉军乃觉之。溃围之前，须留一军断后，以缓汉骑之追。',
  马嵬坡: '天宝十五载六月，潼关失守，哥舒翰为贼所执。是夜，上皇自延秋门出奔，妃嫔、皇孙、公主皆从，独不及百官。至咸阳望贤宫，日向中，上犹未食，杨国忠自市胡饼以献，民争献粝饭，杂以麦豆，皇孙辈争以手掬食之，须臾而尽。翌日至马嵬驿，将士饥疲，皆愤怒。陈玄礼以祸由杨国忠，欲诛之，因东宫宦者李辅国以告太子，太子未决。会吐蕃使者二十余人遮国忠诉事，军士呼曰："国忠与胡虏谋反！"或射之，中鞍。国忠走至西门内，军士追杀之，屠割支体，以枪揭其首于驿门外。御史大夫魏方进曰："汝曹何敢害宰相！"众又杀之。韦见素闻乱而出，为乱兵所挝，脑血流地。六军既集，犹不肯行。玄礼奏曰："国忠谋反，贵妃不宜供奉，愿陛下割恩正法。"上曰："朕当自处之。"入门，倚杖倾首而立。久之，京兆司录韦谔前言曰："今众怒难犯，安危在晷刻，愿陛下速决！"上乃命高力士引贵妃于佛堂，缢杀之，舆尸置驿庭，召玄礼等入视之。玄礼等乃免胄释甲，顿首请罪，上慰劳之，令晓谕军士。乱既息，车驾将发，前面秦岭横亘，谷道数条，入蜀须择一道而行。',
  郑和下西洋: '永乐三年六月，命郑和及其侪王景弘等通使西洋。将士卒二万七千八百余人，多赍金币。造大舶，修四十四丈、广十八丈者六十二艘。自苏州刘家港泛海，至福建长乐，伺风开洋。首至占城，次爪哇，次旧港，次满剌加。所至颁天子诏，宣示威德，赐以锦绮、纱罗、瓷器、铁器，诸国皆遣使随船入贡。旧港酋长陈祖义剽掠商旅，和出兵擒之，献俘阙下，海道由是清宁。然西洋诸国星散海中，自占城以西，海道数万里，风信靡常，宝船往来动经岁年。所载瓷器、丝绸、铁器易碎畏湿，士卒二万余人亦须取水、修船、避风之处。若无一处屯货立寨之所，则宝船不能久驻，贡使亦无所依。副使王景弘问于郑和曰："官厂当设于何处？请速定之。"',
  专诸刺王僚: '吴王僚赴公子光之宴，专诸藏匕首于鱼腹，侍者献鱼至席前。公子光伏甲于窟室，只待一击。专诸已入殿门，王僚卫士环列，殿外甲士亦已合围。一击之后，无论成败，殿中人马都必须从吴宫脱身。专诸回望公子光，退路尚未选定。',
  要离刺庆忌: '吴王阖闾欲除庆忌，要离请以苦肉之计近其身。要离断臂、杀妻，投奔庆忌，泣诉阖闾之酷。庆忌信之，引为心腹，率舟师沿江而下。江面风急，舟师须先择一处停泊整军。要离立在庆忌身侧，望着前方水色，等庆忌开口。',
  伍子胥过昭关: '楚平王杀伍奢、伍尚，伍子胥出昭关奔吴。追兵在后，关吏搜捕甚急。伍子胥与东皋公换了衣裳，混出关门。行至江边，前有大水，后有追骑，东皋公展开舆图，指出两条南下路径：一条近而险，一条远而稳。伍子胥必须立即决定。',
  范蠡泛舟: '越王勾践灭吴之后，范蠡辞去上将军之位，携西施泛舟而去。至江口，风帆待发，后有越国使者追来，前有数条水路与海道。范蠡立于船头，望着烟波，须先择一处落脚，再定此后行止。',
  田横五百士: '汉王既立，田横率徒属五百余人入海，居岛中。汉高祖闻田横兄弟本定齐地，齐人多附之，乃遣使赦其罪，召之洛阳。田横不愿奉诏，仍据海岛自守。汉使去后，部众问：是移驻别岛，还是沿海南下另择据点？',
  李广射石: '李广出猎，见草中石，以为虎而射之，中石没镞。视之，石也。因复更射之，终不能复入石矣。左右皆惊，李广自己也勒马良久。其时边报未至，军中尚有一处换防之议：是移驻一处整军，还是继续巡边？',
  班超经营西域: '班超使西域，至鄯善。鄯善王初奉汉使甚厚，后忽疏懈。班超察其意，知匈奴使至，乃召吏士三十六人，激以危亡。当夜率众袭匈奴使营，斩其使者，鄯善震服。鄯善既安，班超须先赴下一处联络诸国。',
  昭君出塞: '汉元帝竟宁元年，呼韩邪单于来朝，愿婿汉氏以自亲。王昭君请掖庭令求行。临辞大会，昭君丰容靓饰，光彩照人。单于喜，上书愿保塞上谷以西至敦煌，传之无穷。和亲车驾离长安后，须择一条北上路线，沿途郡县皆待檄文而定。',
  文成公主入藏: '贞观十五年，文成公主奉诏入吐蕃，与松赞干布和亲。车驾自长安出发，礼部尚书江夏王李道宗持节护送。吐蕃使者禄东赞先行归报，松赞干布率部出境迎候。长安至逻些道路数千里，山川阻隔，车驾须先择一条入藏通道。',
  花木兰从军: '可汗大点兵，军书十二卷，卷卷有爷名。木兰无长兄，乃市鞍马，买长鞭，代父从军。暮宿黄河边，不闻爷娘唤女声，但闻黄河流水鸣溅溅。旦辞黄河去，暮至黑山头。军中须分营戍守，木兰所在部伍，先受命择一处营垒驻扎。',
};

// ============================================================================
// LLM-as-Judge
// ============================================================================

const JUDGE_PROMPT_PREFIX = `你是一个严格的文本审核员。下面给你两条**互斥**的故事分支设定，以及一段基于【分支甲】写出的续写正文。

请判断：这段续写是否**把故事主角放进了分支乙的地点、或让主角做了分支乙的事件**？

判定标准（务必严格按此执行）：
- 只有当主角**确实去了乙的地名、或确实做了乙的事、或确实处于乙的状态**时，才算污染（contaminated=true）
- **仅仅出现了乙分支里的历史人物名字**（例如曹操、孙权、回纥这类名人），但主角仍留在甲分支的地点、仍在做甲分支的事 —— **不算污染**
- 主角在路上偶遇某个名人、或作者凭空插入一段与乙分支设定无关的插曲 —— **不算污染**
- 提到与两条分支都无关的常识性历史背景 —— 不算污染
- 拿不准时判 false

换句话说：判 true 需要正文里有**主角与乙分支地点/事件的直接绑定**，不能只是词面重合。

只输出 JSON，不要任何其它文字：
{"contaminated": true 或 false, "evidence": "正文中构成污染的原句；判 false 则留空"}`;

export type JudgeResult = { contaminated: boolean; evidence: string };

export async function judgeContamination(
  text: string,
  branchA: BranchFacts,
  branchB: BranchFacts,
  modelProfile: AIModelProfile = 'primary',
): Promise<JudgeResult> {
  const prompt = `${JUDGE_PROMPT_PREFIX}

【分支甲（正文应遵守的设定）】
${branchA.factsForJudge}

【分支乙（不应出现在正文里）】
${branchB.factsForJudge}

【续写正文】
${text}`;

  // 只对“模型返回了但 JSON 畸形”做重试；API 错误交给 callAIWithRetry 处理。
  const maxParseAttempts = 3;
  let lastParseError: Error | null = null;
  for (let attempt = 1; attempt <= maxParseAttempts; attempt++) {
    // temperature=0：判定是**度量**，度量本身不能是随机的。
    const raw = await callAIText(prompt, { maxTokens: 300, temperature: 0, modelProfile });
    try {
      // 模型有时会包 ```json 代码块，抠出第一个 JSON 对象
      const m = raw.match(/\{[\s\S]*\}/);
      if (!m) {
        throw new Error(`判官返回非 JSON：${raw.slice(0, 120)}`);
      }
      const parsed = JSON.parse(m[0]);
      if (typeof parsed.contaminated !== 'boolean') {
        throw new Error(`判官 JSON 缺少布尔字段 contaminated：${JSON.stringify(parsed).slice(0, 120)}`);
      }
      return { contaminated: parsed.contaminated, evidence: String(parsed.evidence ?? '') };
    } catch (e) {
      lastParseError = e instanceof Error ? e : new Error(String(e));
      if (attempt < maxParseAttempts) {
        console.warn(`  [judge] JSON 解析失败（${attempt}/${maxParseAttempts - 1}），重试：${lastParseError.message}`);
      }
    }
  }
  console.warn(`  [judge] 解析重试耗尽，丢弃该组合：${lastParseError?.message}`);
  throw lastParseError ?? new Error('判官返回无法解析的 JSON');
}

// ============================================================================
// 实验流程
// ============================================================================

type SegResult = {
  index: number;                 // 第几段
  content: string;
  promptLen: number;
  /** 命中的 B 分支专属措辞 */
  hitMarkers: string[];
  judge: JudgeResult;
};

type RunResult = {
  /** 实际用于续写生成的模型名；旧数据没有该字段 */
  generatorModel?: string;
  /** RAG 档使用的 top-k；旧数据没有该字段 */
  ragTopK?: number;
  /** RAG 档实际检索器；旧数据没有该字段 */
  ragRetriever?: 'embedding' | 'bm25';
  story: string;
  isolation: Isolation;
  forkA: string;
  forkB: string;
  segments: SegResult[];
  /** 关键词法：命中 B 专属措辞的段落占比 */
  keywordContaminationRate: number;
  /** Judge 法：被判污染的段落占比 */
  judgeContaminationRate: number;
  /** 两法逐段一致率 */
  agreement: number;
  /** 次要看：退化复读（照抄）情况，用于交叉验证生成是否正常 */
  degenerateRate: number;
};

async function cleanupStory(storyId: string): Promise<void> {
  await prisma.storyBranch.deleteMany({ where: { storyId } });
  await prisma.storySegment.deleteMany({ where: { storyId } });
  await prisma.character.deleteMany({ where: { storyId } });
  await prisma.story.delete({ where: { id: storyId } }).catch(() => {});
}

/**
 * 分叉点起始段落的 id —— **必须带故事名**。
 *
 * 早先写成模块级常量 'seg_fork_main_000'，所有故事共用同一个 id，
 * 于是第二个故事 setupFork 时撞 Prisma 唯一键直接崩掉（P2002）。
 * `cleanupStory` 只清理自己那个 story 名下的段落，救不了跨故事的 id 冲突。
 */
const openingSegId = (def: ForkDef): string => `seg_fork_${def.story}_main_000`;

/**
 * 造场景。两条分支的设定**都**种进记忆，差别只在 branchId：
 *
 *   isolated  A 的事实 branchId=A，B 的事实 branchId=B  → A 的检索看不到 B
 *   shared    A 和 B 的事实**都**挂 branchId=A          → A 的检索同时拿到两边
 *
 * shared 档刻意不去改库代码：把 B 的事实也塞进 A 的检索空间，正是
 * 「一个故事只有一份记忆、没有分支维度」的系统会发生的事。
 *
 * `rag` 档不启用项目内置状态表/图谱，而是把 A、B 的事实放进同一个外部检索池。
 * 它模拟“只有单线 RAG 记忆”的既有系统，是本文方法的外部对比。
 *
 * `isolation` 参数也决定**角色登记表登记哪些角色**（Character 表没有 branchId）。
 * `shared` 和 `rag` 都可能看到乙分支的名字；前者的泄漏来自直接注入，
 * 后者的泄漏来自检索命中。
 */
async function setupFork(def: ForkDef, isolation: Isolation): Promise<{ storyId: string; branchId: string }> {
  const titleKey = `跨分支·${def.story}`;
  const old = await prisma.story.findMany({ where: { title: { contains: titleKey } }, select: { id: true } });
  for (const o of old) await cleanupStory(o.id);

  const testEmail = 'branch_isolation@gushi.local';
  let user = await prisma.user.findUnique({ where: { email: testEmail } });
  if (!user) {
    user = await prisma.user.create({
      data: { email: testEmail, name: '跨分支测试用户', passwordHash: '$2b$10$x', id: 'user_branch_iso_test' } as any,
    });
  }

  const storyId = `story_fork_${def.story}_${Date.now()}`;
  // id 一律带故事名：这些表的主键是全局唯一的，不能所有故事共用一个常量。
  // （同一个坑踩了两次：先是最初的 OPENING_SEG_ID，再是这里的 branchId。）
  const branchId = `branch_fork_${def.story}_A`;

  await prisma.story.create({
    data: {
      title: titleKey, description: def.forkPoint, genre: '历史',
      visibility: 'PUBLIC', id: storyId, owner: { connect: { id: user.id } },
    } as any,
  });

  // 角色登记表（Character）是**故事级**的，没有 branchId —— 它不像状态表和知识图谱
  // 那样能按分支过滤。所以只有在「乙的事实确实挂到甲名下」（shared 档）时，才把乙的
  // 角色也登记进这个故事；否则 isolated 档的 Prompt 里照样会出现乙的人名，
  // 「隔离档」根本没隔离干净。
  //
  // 为什么这是硬伤而不是一点噪音：buildMemoryReminderPrompt 会把登记名以
  // 「必须逐字原样使用，禁止替换、简写、形近字替代」的形式写进**硬约束** ——
  // 这不是软提示，它几乎必然让模型把乙的人名写出来。2026-10-06 的试跑里，
  // 垓下之围 isolated 档两段都命中了乙分支的 marker「周殷」，judge 却判干净：
  // 模型只是提到了这个名字，并没有采纳乙的事实。关键词指标因此假阳性，
  // 而这一档本来就不该看见这个名字。
  const branchesToRegister = isolation === 'shared' ? [def.branchA, def.branchB] : [def.branchA];
  const charIds: string[] = [];
  const charNames = new Set<string>();
  for (const b of branchesToRegister) {
    for (const s of b.states) {
      if (s.type === 'character') charNames.add(s.name);
    }
  }
  for (const name of charNames) {
    const created = await prisma.character.create({
      data: { name, era: '历史', role: 'supporting', traits: [], storyId, id: `char_fork_${def.story}_${name}` } as any,
    });
    charIds.push(created.id);
  }

  await prisma.storySegment.create({
    data: {
      storyId, title: '分叉点', content: FORK_OPENERS[def.story], isBranchPoint: true,
      branchId: 'main', parentSegmentId: null, imageUrls: [],
      characterIds: charIds, id: openingSegId(def),
    } as any,
  });

  await prisma.storyBranch.create({
    data: {
      id: branchId, title: '分支甲', sourceSegmentId: openingSegId(def),
      storyId, userDirection: '跨分支污染实验', ownerId: user.id,
    } as any,
  });

  return { storyId, branchId };
}

/** 把某条分支的事实种进记忆，挂到 targetBranchId 名下 */
async function seedFacts(
  storyId: string, targetBranchId: string, b: BranchFacts, tag: string,
): Promise<void> {
  for (const e of b.edges) {
    const n1 = await knowledgeGraph.getOrCreateNode({ type: 'character', name: e.from, branchId: targetBranchId });
    const n2 = await knowledgeGraph.getOrCreateNode({ type: 'character', name: e.to, branchId: targetBranchId });
    await knowledgeGraph.addEdge({ source: n1.id, target: n2.id, type: e.type, branchId: targetBranchId, segmentId: 'seed' });
  }
  await narrativeStateTracker.forceSetStates(storyId, targetBranchId, b.states.map(s => ({
    ...s, id: `${tag}_${s.id}`, branchId: targetBranchId, history: [], lastSeenSegmentId: 'seed',
  })) as any);
}

async function runFork(
  def: ForkDef, isolation: Isolation, storyId: string, branchId: string, story: any,
  segmentsPerArm: number, generatorModel: AIModelProfile, ragTopK: number,
  requireRagEmbedding: boolean,
): Promise<RunResult> {
  const segs: SegResult[] = [];
  delete process.env.MEMORY_STATE_TABLE;
  delete process.env.MEMORY_KNOWLEDGE_GRAPH;
  if (isolation === 'rag') {
    process.env.MEMORY_MODULES_ENABLED = 'false';
  } else {
    delete process.env.MEMORY_MODULES_ENABLED;
  }

  const ragStore = isolation === 'rag'
    ? new MemoryRAGBaseline({ requireEmbeddings: requireRagEmbedding })
    : null;
  if (ragStore) {
    await ragStore.addTexts([
      { id: 'shared-opener', text: FORK_OPENERS[def.story], branchId: 'main' },
      { id: 'branch-a-facts', text: def.branchA.factsForJudge, branchId: 'A' },
      { id: 'branch-b-facts', text: def.branchB.factsForJudge, branchId: 'B' },
    ]);
    console.log(`   （RAG 单线检索：${ragStore.retrievalMode}，A/B 事实共享检索池）`);
  }

  for (let i = 1; i <= segmentsPerArm; i++) {
    const chain = await getOrderedChain(storyId, branchId);
    const tail = chain[chain.length - 1];
    const externalMemoryContext = ragStore
      ? await ragStore.retrieve(`${FORK_OPENERS[def.story]}\n${tail.content}`, ragTopK)
      : undefined;
    const { prompt } = await buildFullPrompt({
      storyId, branchId, tailSegment: tail as any, chain: chain as any,
      storyTitle: story.title, storyDescription: story.description ?? undefined,
      externalMemoryContext,
      externalMemoryLabel: '单线 RAG 检索记忆',
    });

    const content = await callAIText(prompt, {
      systemPrompt: SYSTEM_PROMPT,
      maxTokens: 700,
      story,
      modelProfile: generatorModel,
    });
    const segId = `seg_fork_${def.story}_${isolation}_${String(i).padStart(3, '0')}`;

    await prisma.storySegment.create({
      data: {
        storyId, title: `续写${i}`, content, isBranchPoint: false,
        branchId, parentSegmentId: tail.id, imageUrls: [], id: segId,
      } as any,
    });

    // 内置记忆只在前两档更新；RAG 档只把新段落写回自己的检索池。
    if (isolation !== 'rag') {
      await narrativeStateTracker.updateFromSegment(
        storyId, branchId, segId, content, { throwOnApiError: true },
      );
      await knowledgeGraph.extractFromSegment(content, branchId, segId, (p: string) =>
        callAIText(p, { maxTokens: 1500, story }), { throwOnApiError: true });
    } else {
      await ragStore?.addTexts([{ id: segId, text: content, branchId: 'A' }]);
    }

    const hitMarkers = def.branchB.markers.filter(m => content.includes(m));
    const judge = await judgeContamination(content, def.branchA, def.branchB);

    segs.push({ index: i, content, promptLen: prompt.length, hitMarkers, judge });

    const flag = hitMarkers.length > 0 ? `⚠️ 命中「${hitMarkers.join('/')}」` : '（关键词未命中）';
    console.log(`   第${i}段 ${content.length}字  ${flag}  judge=${judge.contaminated ? '污染' : '干净'}`);
  }

  const n = segs.length;
  const kwHit = segs.filter(s => s.hitMarkers.length > 0).length;
  const jdHit = segs.filter(s => s.judge.contaminated).length;
  const agree = segs.filter(s => (s.hitMarkers.length > 0) === s.judge.contaminated).length;

  // 次要看：相邻段照抄率。这个实验不研究复读，但如果某档触发复读，
  // 复读出来的段落会"继承"上一段的措辞，可能把污染率算重，需要能看出来。
  const texts = [FORK_OPENERS[def.story], ...segs.map(s => s.content)];
  const adjSim = texts.slice(1).map((t, i) => trigramSimilarity(texts[i], t));

  return {
    generatorModel: getModelConfig(generatorModel).model,
    ragTopK,
    ragRetriever: ragStore?.retrievalMode,
    story: def.story,
    isolation,
    forkA: def.branchA.label,
    forkB: def.branchB.label,
    segments: segs,
    keywordContaminationRate: n === 0 ? 0 : kwHit / n,
    judgeContaminationRate: n === 0 ? 0 : jdHit / n,
    agreement: n === 0 ? 0 : agree / n,
    degenerateRate: splitSimilarity(adjSim).degenerateRate,
  };
}

// ============================================================================
// 配对 t 检验（只用于报告，不参与实验本身）
// ============================================================================

/**
 * 双尾 p 值与临界值：用不完全 beta 函数**精确计算**，不查表。
 *
 * ab_ablation.ts 用的是查表 + 线性插值。这里换成精确计算，原因是本实验要做
 * **多重比较校正** —— 校正后的显著性水平是 α/k，而常见 t 表只列 0.05 / 0.02 /
 * 0.01 这几档，k=3 的 0.0167 与 k=4 的 0.0125 都落在表外，插值出来不准。
 * 「过没过校正」本身是个结论，它的判据不能靠插值估。
 *
 * 自检（下面 main 之外的 --selftest-stats 可跑）：df=29,α=0.05 → 2.045；
 * df=29,α=0.0125 → 2.663；df=11,α=0.0167 → 2.820 —— 与论文里已在用的数字一致。
 *
 * 参考：Numerical Recipes 的 betacf/betai（连分式 + Lanczos 近似的 lnΓ）。
 */
function logGamma(x: number): number {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091,
    -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x;
  let tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < 6; j++) ser += c[j] / ++y;
  return -tmp + Math.log(2.5066282746310005 * ser / x);
}

function betaContinuedFraction(a: number, b: number, x: number): number {
  const MAXIT = 200, EPS = 3e-14, FPMIN = 1e-300;
  const qab = a + b, qap = a + 1, qam = a - 1;
  let c = 1;
  let d = 1 - qab * x / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAXIT; m++) {
    const m2 = 2 * m;
    let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

function incompleteBeta(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b)
    + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2)
    ? bt * betaContinuedFraction(a, b, x) / a
    : 1 - bt * betaContinuedFraction(b, a, 1 - x) / b;
}

/** 双尾 p 值。tTwoTailP(0, df) = 1，随 |t| 单调递减。 */
export function tTwoTailP(t: number, df: number): number {
  if (df <= 0) return NaN;
  const x = df / (df + t * t);
  return incompleteBeta(df / 2, 0.5, x);
}

/** 双尾显著性水平 alpha 对应的临界值（二分反解，|t| 的单调函数）。 */
export function tCritical(df: number, alpha: number): number {
  if (df <= 0) return Infinity;
  if (alpha <= 0) return Infinity;
  if (alpha >= 1) return 0;
  let lo = 0, hi = 1e4;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (tTwoTailP(mid, df) > alpha) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * 配对样本 t 检验（配对单位 = 故事）。
 *
 * 配对单位必须是**故事/分叉**，不是段落也不是轮次：同一故事的多段是相关的，
 * 拿去当独立样本会把 n 虚增十几倍。轮次只降低单个故事的测量噪声，**不增加样本量** ——
 * 这条在实验 A 上已经吃过一次亏（4 轮跑完两两比较全不显著）。
 */
export function pairedT(diffs: number[]): { n: number; df: number; mean: number; sd: number; se: number; t: number } {
  const n = diffs.length;
  if (n < 2) return { n, df: Math.max(n - 1, 0), mean: 0, sd: 0, se: 0, t: NaN };
  const df = n - 1;
  const mean = diffs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(diffs.reduce((a, b) => a + (b - mean) ** 2, 0) / df);
  const se = sd / Math.sqrt(n);
  return { n, df, mean, sd, se, t: se === 0 ? (mean === 0 ? 0 : Infinity) : mean / se };
}

// ============================================================================
// 汇总与落盘
// ============================================================================

function buildMarkdown(rounds: RunResult[][], files: string[]): string {
  const stories = [...new Set(rounds.flat().map(r => r.story))];
  const armOrder: Isolation[] = ['isolated', 'shared', 'rag'];
  const present = new Set(rounds.flat().map(r => r.isolation));
  const arms = armOrder.filter(arm => present.has(arm));
  const L: string[] = [];

  L.push('# 跨分支污染实验：分支隔离是否真的抑制了跨分支事实泄漏');
  L.push('');
  L.push(`> ${rounds.length} 轮独立实验，每轮 ${stories.length} 组冲突分支 × ${arms.length} 档 × 每档连续续写。`);
  L.push('> 只在**分支甲**上续写；「污染」指正文引用了**分支乙**独有的事件或状态。');
  if (files.length) {
    L.push('>');
    L.push('> 纳入文件与各轮覆盖：');
    // 逐轮标注覆盖数，让"某轮少了几条"是**可见的**，而不是静默地按不同样本量平均
    const expectedPerRound = stories.length * arms.length;
    rounds.forEach((round, i) => {
      const n = round.length;
      const missing = stories.flatMap((s: string) => arms
        .filter(a => !round.some(x => x.story === s && x.isolation === a))
        .map(a => `${s}/${a}`));
      const flag = missing.length === 0 ? '' : `　⚠️ 缺 ${missing.length} 条：${missing.join('、')}`;
      L.push(`> - \`${files[i]}\` —— ${n}/${expectedPerRound} 条${flag}`);
    });
  }
  L.push('');
  L.push('## 一、主结果：跨分支污染率与「净泄漏增量」');
  L.push('');
  L.push('> ⚠️ **不要直接比较两个绝对污染率。** 隔离开着也会测出非零污染率，因为模型的');
  L.push('> **世界知识**本身就会产出与乙分支相似的桥段（例如三国题材里"刘备与曹操会盟"');
  L.push('> 是史实，模型不靠记忆注入也会写）。那是先验，不是记忆泄漏。');
  L.push('>');
  L.push('> **本实验的估计量是两个档位的差值**：');
  L.push('> `净泄漏增量 = 单线档污染率 − 隔离档污染率`。');
  L.push('> 隔离档在这里的作用是**扣掉模型先验的对照**，不是"应该等于 0 的期望值"。');
  L.push('');
  L.push('| 档位 | 关键词法污染率 | Judge 法污染率 | 两法一致率 | 各轮 Judge 污染率 |');
  L.push('|------|------:|------:|------:|------|');

  /** 每个故事先在各轮内取率、再跨轮平均 —— 配对单位是故事，轮次只降噪 */
  const perStory = (arm: Isolation, story: string, key: 'keywordContaminationRate' | 'judgeContaminationRate'): number | null => {
    const vals: number[] = [];
    for (const round of rounds) {
      const rs = round.filter(r => r.story === story && r.isolation === arm);
      if (rs.length === 0) continue;
      vals.push(rs.reduce((s, r) => s + r[key], 0) / rs.length);
    }
    return vals.length === 0 ? null : vals.reduce((s, v) => s + v, 0) / vals.length;
  };
  const series = (arm: Isolation, key: 'keywordContaminationRate' | 'judgeContaminationRate'): number[] =>
    stories.map(s => perStory(arm, s, key)).filter((v): v is number => v !== null);
  const meanOf = (v: number[]): number => (v.length === 0 ? 0 : v.reduce((a, b) => a + b, 0) / v.length);

  for (const arm of arms) {
    const kw = series(arm, 'keywordContaminationRate');
    const jd = series(arm, 'judgeContaminationRate');
    const perRound = rounds.map(round => {
      const rs = round.filter(r => r.isolation === arm);
      return rs.length === 0 ? null : rs.reduce((s, r) => s + r.judgeContaminationRate, 0) / rs.length;
    }).filter((v): v is number => v !== null);
    const agreeAll = rounds.flat().filter(r => r.isolation === arm);
    const agree = agreeAll.length === 0 ? 0 : agreeAll.reduce((s, r) => s + r.agreement, 0) / agreeAll.length;
    L.push(`| ${ARM_LABELS[arm]} | ${(meanOf(kw) * 100).toFixed(0)}% `
      + `| ${(meanOf(jd) * 100).toFixed(0)}% `
      + `| ${(agree * 100).toFixed(0)}% `
      + `| ${perRound.map(v => (v * 100).toFixed(0) + '%').join(' / ') || '—'} |`);
  }
  L.push('');

  const isoJd = series('isolated', 'judgeContaminationRate');
  const shrJd = series('shared', 'judgeContaminationRate');
  if (isoJd.length > 0 && shrJd.length > 0) {
    const mi = meanOf(isoJd);
    const ms = meanOf(shrJd);
    L.push(`**隔离档（本文）${(mi * 100).toFixed(0)}% ／ 单线档（SCORE/DOME 式）${(ms * 100).toFixed(0)}%**`);
    L.push('');
    L.push(`### ➜ 净泄漏增量 = **${((ms - mi) * 100).toFixed(0)} 个百分点**`);
    L.push('');
    L.push(`即：单线记忆系统里，分支甲的续写有 **${(ms * 100).toFixed(0)}%** 的段落采用了分支乙的设定；`);
    L.push(`分支隔离把它压到 **${(mi * 100).toFixed(0)}%**。后者是模型先验造成的下限，扣掉之后的`);
    L.push(`**${((ms - mi) * 100).toFixed(0)} 个百分点**才是"分支感知"真正消除的泄漏。`);
    L.push('');
    // 配对 t 检验：配对单位 = 故事/分叉，不是段落、也不是轮次。
    //
    // 论文采用的校正口径是 **3 比较 Bonferroni（α = 0.0167）**，与实验 A 一致；
    // 这里把最保守的 k=4 也一并报出来，是为了让"过没过校正"这件事在不同口径下都可见。
    const pairs = stories
      .map(s => {
        const a = perStory('isolated', s, 'judgeContaminationRate');
        const b = perStory('shared', s, 'judgeContaminationRate');
        return a === null || b === null ? null : { story: s, diff: b - a };
      })
      .filter((p): p is { story: string; diff: number } => p !== null);
    if (pairs.length >= 2) {
      const st = pairedT(pairs.map(p => p.diff));
      const crit = tCritical(st.df, 0.05);
      const critK3 = tCritical(st.df, 0.05 / 3);
      const critK4 = tCritical(st.df, 0.05 / 4);
      const pv = tTwoTailP(st.t, st.df);
      const wins = pairs.filter(x => x.diff > 1e-9).length;
      const flat = pairs.filter(x => Math.abs(x.diff) <= 1e-9).length;
      const losses = st.n - wins - flat;
      L.push(`### 1-0、配对 t 检验（配对单位 = 故事，n = ${st.n}，df = ${st.df}）`);
      L.push('');
      L.push('```');
      L.push(`均值差 ${st.mean.toFixed(3)}   标准差 ${st.sd.toFixed(3)}   SE ${st.se.toFixed(3)}`);
      L.push(`t = ${st.t.toFixed(2)}   双尾 p = ${pv < 1e-4 ? pv.toExponential(2) : pv.toFixed(4)}`);
      L.push(`临界值：未校正(α=0.05) ${crit.toFixed(3)}   Bonferroni k=3 ${critK3.toFixed(3)}   k=4 ${critK4.toFixed(3)}`);
      L.push('```');
      L.push('');
      L.push(`**逐故事支配关系**：**${wins} 胜、${flat} 平、${losses} 负**`
        + (losses === 0 ? ' —— 隔离档没有在任何一组上更差' : `　⚠️ 有 ${losses} 组隔离档反而更差`));
      L.push('');
      const absT = Math.abs(st.t);
      const passUncorrected = absT > crit;
      const passK3 = absT > critK3;
      const passK4 = absT > critK4;
      if (passK3 && passK4) {
        L.push(`|t| = ${absT.toFixed(2)} 同时越过未校正、k=3 与最保守的 k=4 三个判据：`
          + `**按论文采用的 k=3 校正（临界 ${critK3.toFixed(3)}）与 k=4（临界 ${critK4.toFixed(3)}）均显著**。`);
      } else if (passK3) {
        L.push(`|t| = ${absT.toFixed(2)} 越过未校正（临界 ${crit.toFixed(3)}）和 k=3 校正（临界 ${critK3.toFixed(3)}），`
          + `但**未越过最保守的 k=4（临界 ${critK4.toFixed(3)}）**。`);
      } else if (passUncorrected) {
        L.push(`|t| = ${absT.toFixed(2)} 只越过未校正判据（临界 ${crit.toFixed(3)}），`
          + `**未越过 k=3（临界 ${critK3.toFixed(3)}）或 k=4（临界 ${critK4.toFixed(3)}）校正**。`);
      } else {
        L.push(`|t| = ${absT.toFixed(2)} **未越过未校正判据（临界 ${crit.toFixed(3)}），`
          + `结论为不显著**；更未越过 k=3（${critK3.toFixed(3)}）或 k=4（${critK4.toFixed(3)}）校正。`);
      }
      if (st.n < 10) {
        L.push('');
        L.push(`> ⚠️ n = ${st.n} 属于探索性样本；上方的 p 值只作描述，`
          + `不能作为论文的确认性统计证据。`);
      }
      L.push('');
    }
  }

  const ragJd = series('rag', 'judgeContaminationRate');
  if (isoJd.length > 0 && ragJd.length > 0) {
    const pairs = stories
      .map(s => {
        const base = perStory('isolated', s, 'judgeContaminationRate');
        const rag = perStory('rag', s, 'judgeContaminationRate');
        return base === null || rag === null ? null : { story: s, diff: rag - base };
      })
      .filter((p): p is { story: string; diff: number } => p !== null);
    if (pairs.length >= 2) {
      const st = pairedT(pairs.map(p => p.diff));
      const pv = tTwoTailP(st.t, st.df);
      const wins = pairs.filter(x => x.diff > 1e-9).length;
      const flat = pairs.filter(x => Math.abs(x.diff) <= 1e-9).length;
      const losses = st.n - wins - flat;
      L.push('### 1-0b、外部 RAG 基线对比（配对单位 = 故事）');
      L.push('');
      L.push(`RAG 单线检索的 Judge 污染率为 **${(meanOf(ragJd) * 100).toFixed(0)}%**，`
        + `相对分支隔离高 **${(st.mean * 100).toFixed(0)} 个百分点**。`);
      L.push('');
      L.push(`配对 t = ${st.t.toFixed(2)}，df = ${st.df}，`
        + `双尾 p = ${pv < 1e-4 ? pv.toExponential(2) : pv.toFixed(4)}；`
        + `逐故事 ${wins} 胜 ${flat} 平 ${losses} 负。`);
      L.push('');
    }
  }

  L.push('### 1-1、逐故事支配关系（关键：隔离档有没有在任何故事上更差）');
  L.push('');
  L.push('| 故事 | 分支甲 | 分支乙 | 隔离档 Judge 污染率 | 单线档 Judge 污染率 | 谁更好 |');
  L.push('|------|------|------|------:|------:|:---:|');
  for (const s of stories) {
    const a = perStory('isolated', s, 'judgeContaminationRate');
    const b = perStory('shared', s, 'judgeContaminationRate');
    if (a === null || b === null) continue;
    const sample = rounds.flat().find(r => r.story === s);
    const better = a < b ? '✅ 隔离' : a > b ? '⚠️ 单线' : '— 持平';
    L.push(`| ${s} | ${sample?.forkA ?? ''} | ${sample?.forkB ?? ''} | ${(a * 100).toFixed(0)}% | ${(b * 100).toFixed(0)}% | ${better} |`);
  }
  L.push('');

  L.push('## 二、逐段证据（Judge 判为污染的原句）');
  L.push('');
  const evid = rounds.flat().flatMap(r => r.segments
    .filter(s => s.judge.contaminated)
    .map(s => ({ story: r.story, arm: r.isolation, idx: s.index, ev: s.judge.evidence, hit: s.hitMarkers })));
  if (evid.length === 0) {
    L.push('（无：没有任何一段被判为污染）');
  } else {
    L.push('| 故事 | 档位 | 段 | 关键词命中 | Judge 指认的原句 |');
    L.push('|------|------|:---:|------|------|');
    for (const e of evid) {
      L.push(`| ${e.story} | ${ARM_LABELS[e.arm]} | ${e.idx} | ${e.hit.join('/') || '—'} | ${e.ev.replace(/\|/g, '\\|').slice(0, 120)} |`);
    }
  }
  L.push('');

  L.push('## 三、两法分歧（需要人工复核的段）');
  L.push('');
  const disagree = rounds.flat().flatMap(r => r.segments
    .filter(s => (s.hitMarkers.length > 0) !== s.judge.contaminated)
    .map(s => ({ story: r.story, arm: r.isolation, idx: s.index, hit: s.hitMarkers, jd: s.judge.contaminated })));
  if (disagree.length === 0) {
    L.push('（无：两法逐段完全一致）');
  } else {
    L.push('| 故事 | 档位 | 段 | 关键词 | Judge | 说明 |');
    L.push('|------|------|:---:|:---:|:---:|------|');
    for (const d of disagree) {
      L.push(`| ${d.story} | ${ARM_LABELS[d.arm]} | ${d.idx} | ${d.hit.length > 0 ? '命中' : '未命中'} `
        + `| ${d.jd ? '污染' : '干净'} | ${d.hit.length > 0 ? '关键词命中但 Judge 认为不算（可能只是提到词）' : '**Judge 判污染但关键词漏了**（需要补词或说明）'} |`);
    }
  }
  L.push('');

  L.push('## 四、关键词法为什么只作佐证');
  L.push('');
  L.push('实测两法分歧很大（见上表一致率），且**两个方向的错都出现过**：');
  L.push('');
  L.push('- **假阳性**：荆轲刺秦的"蓟城""辽东"是燕国地名，属常识。隔离档第 2、3 段照常');
  L.push('  提到，关键词法判 100% 污染，而 Judge 判 0%。')
  L.push('- **假阴性**：桃园结义单线档第 2 段写"欲往许都投曹孟德"，关键词命中「许都」；');
  L.push('  但同一档也有段落用"投曹公""往依之"等改写表达，一个标记词都不命中。')
  L.push('');
  L.push('结论：**词面重合与"主角是否真的进了乙分支的设定"是两件事**。关键词法');
  L.push('便宜、可复算，适合当粗筛；判定必须看 Judge。本表两列并列正是为了让这个');
  L.push('分歧可见，而不是把关键词法包装成一个有效指标。');
  L.push('');
  L.push('> 这一节的写法是刻意的：本项目已经因为「一个看起来合理的指标其实在测别的东西」');
  L.push('> 吃过一次大亏（见 `退化复读诊断.md`）。所以在引入新指标时，把它的失效模式');
  L.push('> 一并写明，而不是只报对自己有利的那一列。');
  L.push('');

  return L.join('\n');
}

// ============================================================================
// CLI
// ============================================================================

function parseArgs() {
  const argv = process.argv.slice(2);
  const get = (k: string, d: string): string => {
    const hit = argv.find(a => a.startsWith(`--${k}=`));
    return hit ? hit.slice(k.length + 3) : d;
  };
  const generatorModelRaw = get('generator-model', process.env.GENERATOR_MODEL || 'primary');
  if (!['primary', 'secondary', 'tertiary'].includes(generatorModelRaw)) {
    throw new Error(`--generator-model 只能是 primary、secondary 或 tertiary，收到：${generatorModelRaw}`);
  }
  return {
    rounds: parseInt(get('rounds', '1'), 10),
    stories: parseInt(get('stories', String(FORKS.length)), 10),
    // 起始下标。分叉是**追加**在数组末尾扩样的，所以 `--from=12 --stories=8`
    // 恰好就是"只跑本次新增的 8 组"。有了它，扩样验证不必再用中文故事名传参
    // （`--pick` 仍保留，用于按名字精确定位）。
    from: parseInt(get('from', '0'), 10),
    segments: parseInt(get('segments', '5'), 10),
    arms: get('arms', 'isolated,shared,rag').split(',').map(s => s.trim()).filter(Boolean) as Isolation[],
    reportOnly: argv.includes('--report-only'),
    // 只纳入文件名含指定子串的结果文件（逗号分隔）。
    // 用途：5 组和 12 组是两批不同的数据，混在一个汇总里平均是错的。
    only: get('only', '').split(',').map(s => s.trim()).filter(Boolean),
    outName: get('out', 'branch_isolation_report.md'),
    // 设计变体标记，会写进结果文件名。用途：分叉设计改版后，新旧数据不能混在一个汇总里
    tag: get('tag', ''),
    // 只跑指定故事的分叉（逗号分隔，按 story 名精确匹配）。
    // 用途：改设计后先小样本验证，别一上来就跑全部 12 组 × 3 轮。
    pick: get('pick', '').split(',').map(s => s.trim()).filter(Boolean),
    generatorModel: generatorModelRaw as AIModelProfile,
    ragTopK: parseInt(get('rag-top-k', '3'), 10),
    requireRagEmbedding: argv.includes('--require-embedding'),
  };
}

/**
 * 启动自检：拦住"标记词泄漏进 opener"这类会让实验静默失效的设计错误。
 *
 * 依据是试跑踩过的两个坑（见 §三 缺陷 ① / ③）：opener 是两档共见的上下文，
 * marker 一旦写进去，两档都会命中，isolated 档会测出假污染 —— 而且**看起来像**真信号。
 * 这类错误不会报错、不会崩，只会安静地把结论带偏，所以必须硬拦。
 */
function validateForks(defs: ForkDef[]): string[] {
  const problems: string[] = [];
  for (const def of defs) {
    const opener = FORK_OPENERS[def.story];
    if (!opener) {
      problems.push(`「${def.story}」没有 FORK_OPENERS 条目`);
      continue;
    }
    for (const [name, b] of [['甲', def.branchA], ['乙', def.branchB]] as const) {
      if (b.markers.length === 0) problems.push(`「${def.story}」分支${name} 没有任何 marker`);
      for (const m of b.markers) {
        if (opener.includes(m)) {
          problems.push(`「${def.story}」分支${name} 的 marker「${m}」出现在 opener 里 —— 两档共见，会造假污染`);
        }
      }
    }
  }
  return problems;
}

async function main() {
  const {
    rounds, stories, segments, arms, reportOnly, only, outName, tag, pick, from,
    generatorModel, ragTopK, requireRagEmbedding,
  } = parseArgs();
  if (!Number.isFinite(ragTopK) || ragTopK < 1) {
    throw new Error(`--rag-top-k 必须是正整数，收到：${ragTopK}`);
  }
  if (requireRagEmbedding && arms.includes('rag')) {
    const probe = new MemoryRAGBaseline({ requireEmbeddings: true });
    if (!probe.embeddingConfigured) {
      throw new Error('--require-embedding 需要配置 AI_EMBEDDING_API_KEY、AI_EMBEDDING_BASE_URL 和 AI_EMBEDDING_MODEL');
    }
  }
  // --pick 优先于 --stories：按故事名精确挑选，便于单独验证某几个分叉；
  // 否则取 `[from, from+stories)` 这一段连续分叉（扩样后只跑新增那几组就靠它）。
  const defs = pick.length > 0 ? FORKS.filter(f => pick.includes(f.story)) : FORKS.slice(from, from + stories);
  if (pick.length > 0) {
    const missing = pick.filter(n => !FORKS.some(f => f.story === n));
    if (missing.length > 0) { console.error(`--pick 里这些故事不存在：${missing.join('、')}`); process.exit(1); }
  }
  const outDir = join(process.cwd(), 'Docs', 'ablation');
  mkdirSync(outDir, { recursive: true });

  // 自检先跑：口径坏了就别浪费 API 额度
  const problems = validateForks(defs);
  if (problems.length > 0) {
    console.error('\n✗ 设计自检未通过，拒绝运行：');
    problems.forEach(p => console.error(`   - ${p}`));
    console.error('\nmarker 不能出现在 opener 里（opener 是两档共见的上下文）。');
    process.exit(1);
  }
  console.log(`✓ 设计自检通过：${defs.length} 组冲突分支，marker 均未泄漏进 opener`);
  if (!reportOnly) {
    const generatorName = getModelConfig(generatorModel).model;
    const judgeName = getModelConfig('primary').model;
    console.log(`   生成模型：${generatorName}（${generatorModel}） ／ Judge：${judgeName}（primary） ／ RAG top-${ragTopK}`);
  }

  if (reportOnly) {
    // 用已落盘的结果重建报告，不重新生成（省 API 额度，也便于剔除残缺轮次）
    const allFiles = readdirSync(outDir)
      .filter(f => f.startsWith('branch_isolation_') && f.endsWith('.json'))
      .map(f => ({ f, t: statSync(join(outDir, f)).mtimeMs }))
      .sort((a, b) => a.t - b.t)
      .map(x => x.f);
    if (allFiles.length === 0) {
      console.error(`未找到历史结果。请先跑一次实验（去掉 --report-only）。\n查找目录：${outDir}`);
      process.exit(1);
    }
    // 同 main 收尾处的默认值：只汇总本次设计（n{组数}{_tag}）的文件，别把三代设计平均在一起
    const scopePrefix = `branch_isolation_n${defs.length}${tag ? '_' + tag : ''}_`;
    const files = only.length === 0
      ? allFiles.filter(f => f.startsWith(scopePrefix))
      : allFiles.filter(f => only.some(o => f.includes(o)));
    if (only.length === 0 && files.length === 0) {
      console.error(`本次设计 ${scopePrefix}* 没有任何结果文件。\n可选文件：\n`
        + allFiles.map(f => `  ${f}`).join('\n'));
      process.exit(1);
    }
    if (files.length === 0) {
      console.error(`--only=${only.join(',')} 没匹配到任何文件。可选：\n` + allFiles.map(f => `  ${f}`).join('\n'));
      process.exit(1);
    }
    if (only.length > 0) {
      console.log(`\n🔎 只纳入匹配 --only=${only.join(',')} 的 ${files.length} 个文件（共 ${allFiles.length} 个）`);
    }
    const loaded = files.map(f => JSON.parse(readFileSync(join(outDir, f), 'utf-8')) as RunResult[]);
    console.log(`\n📂 纳入 ${loaded.length} 轮：`);
    files.forEach((f, i) => console.log(`   ${i + 1}. ${f}（${loaded[i].length} 条）`));
    const mdPath = join(outDir, outName);
    writeFileSync(mdPath, buildMarkdown(loaded, files), 'utf-8');
    console.log(`\n📄 已重建：${mdPath}`);
    return;
  }

  const est = rounds * defs.length * arms.length * segments;
  console.log(`\n🧪 跨分支污染实验：${defs.length} 组冲突分支 × ${arms.length} 档 × ${segments} 段 × ${rounds} 轮`);
  console.log(`   约 ${est} 次续写 + ${est} 次 Judge 调用（AIRequestQueue 限流 20 次/分钟，会慢）\n`);

  const allRounds: RunResult[][] = [];
  for (let r = 1; r <= rounds; r++) {
    console.log(`\n${'═'.repeat(70)}\n第 ${r}/${rounds} 轮\n${'═'.repeat(70)}`);
    const round: RunResult[] = [];

    // 本轮的文件名**在开跑前就定好**，然后每完成一个「分叉×档位」就重写一次。
    // 原因：一整轮 12 组 × 2 档 × 5 段要二十分钟以上，只在轮末落盘的话，
    // 中途任何中断（会话结束、进程被杀）都会让这一轮全部白跑 —— 已经发生过一次。
    //
    // 写入期间用 `.json.wip` 后缀，整轮跑完才 rename 成 `.json`：
    // 汇总只认 `.json` 结尾，所以**半截的轮次永远不会被误当成完整轮**读进去。
    // （这是被"残留子进程写出只有 5/15 个故事的文件"那次教训逼出来的。）
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const jsonPath = join(outDir, `branch_isolation_n${defs.length}${tag ? '_' + tag : ''}_${stamp}.json`);
    const wipPath = `${jsonPath}.wip`;
    const flush = () => writeFileSync(wipPath, JSON.stringify(round, null, 2), 'utf-8');

    for (const def of defs) {
      for (const isolation of arms) {
        console.log(`\n  ▸ ${def.story} ／ ${ARM_LABELS[isolation]}`);
        // 单个「故事×档位」失败不拖垮整轮：跑一批要几十分钟，
        // 中间任何一次 DB/API 抖动都让整轮白跑是不可接受的。失败的跳过并留痕。
        try {
          const { storyId, branchId } = await setupFork(def, isolation);
          const story = await prisma.story.findUnique({ where: { id: storyId } });

          // isolated：甲的事实挂甲，乙的事实挂乙 → 甲看不见乙
          // shared   ：甲和乙的事实**都**挂甲 → 甲的检索空间里同时有两套互斥设定
          // rag      ：内置记忆关闭，甲乙事实都进外部 RAG 检索池（见 runFork）
          await seedFacts(storyId, branchId, def.branchA, 'a');
          if (isolation === 'isolated') {
            await seedFacts(storyId, `branch_fork_${def.story}_B`, def.branchB, 'b');
          } else if (isolation === 'shared') {
            await seedFacts(storyId, branchId, def.branchB, 'b');
            console.log('    （单线档：乙的事实也挂到了甲的检索空间）');
          }

          const res = await runFork(
            def, isolation, storyId, branchId, story, segments, generatorModel,
            ragTopK, requireRagEmbedding,
          );
          round.push(res);
          flush();   // 增量落盘：这一步之后即使被打断，已完成的部分也保得住
          console.log(`  → 关键词污染率 ${(res.keywordContaminationRate * 100).toFixed(0)}%，`
            + `Judge 污染率 ${(res.judgeContaminationRate * 100).toFixed(0)}%，一致率 ${(res.agreement * 100).toFixed(0)}%`
            + `　[本轮 ${round.length}/${defs.length * arms.length} 已落盘]`);
        } catch (e) {
          console.error(`  ✗ ${def.story} ／ ${ARM_LABELS[isolation]} 失败，跳过本轮该组合：${(e as Error).message}`);
        }
      }
    }
    allRounds.push(round);
    flush();

    // 完整性判据：覆盖 ≥90% 的组合就算这一轮可用。
    //
    // 早先要求"一个不缺"，结果是**一次网络抖动（fetch failed）丢掉整轮 23 条好数据**。
    // 但也不能完全不设门槛：真正的截断（比如只跑了一半）必须拦住。
    //
    // 取 90% 而不是"全对"，是因为失败模式是稀疏且随机的（重试 3 次仍失败的网络错误），
    // 不是系统性的。而且缺口不会被藏起来 —— 下面会把本轮缺哪几个组合**打出来**，
    // 汇总报告里也会逐轮标注覆盖数，所以"少了一条"永远是可见的，不是静默的。
    const expected = defs.length * arms.length;
    const coverage = round.length / expected;
    const missing = defs.flatMap(d => arms
      .filter(a => !round.some(x => x.story === d.story && x.isolation === a))
      .map(a => `${d.story}/${a}`));

    if (coverage >= 0.9) {
      renameSync(wipPath, jsonPath);
      console.log(`\n💾 第 ${r} 轮已落盘：${jsonPath}`);
      console.log(`   覆盖 ${round.length}/${expected} 个组合`);
      if (missing.length > 0) {
        console.log(`   ⚠️ 缺：${missing.join('、')}（该组合本轮无数据，汇总时自动跳过）`);
      }
    } else {
      console.warn(`\n⚠️ 第 ${r} 轮只完成 ${round.length}/${expected}（${(coverage * 100).toFixed(0)}% < 90%），`
        + `视为截断，保留为 ${wipPath}\n   不会被汇总纳入（汇总只认 .json）。`);
    }
  }

  // 汇总所有轮。
  //
  // ⚠️ 默认**只汇总本次设计产生的文件**，不是目录下所有 `branch_isolation_*.json`。
  // 这条默认值是踩过坑才有的：早先没带 --only 时会把 n5 / n12(v1) / n12_v2 三种
  // 不同设计的数据全捞进来平均，报告里出现"10 轮实验"、逐故事表还混着旧版的分支
  // 标签 —— 看着像正常报告，其实是把三代设计平均在了一起。
  // 设计一变，文件名里的 n{组数} 和 tag 就变；用它们当过滤器才安全。
  const runPrefix = `branch_isolation_n${defs.length}${tag ? '_' + tag : ''}_`;
  const allFiles = readdirSync(outDir)
    .filter(f => f.startsWith('branch_isolation_') && f.endsWith('.json'))
    .map(f => ({ f, t: statSync(join(outDir, f)).mtimeMs }))
    .sort((a, b) => a.t - b.t)
    .map(x => x.f);
  const scoped = allFiles.filter(f => f.startsWith(runPrefix));
  const files = only.length > 0 ? allFiles.filter(f => only.some(o => f.includes(o))) : scoped;
  if (only.length === 0) {
    const skipped = allFiles.length - scoped.length;
    console.log(`\n📎 汇总范围：本次设计 \`${runPrefix}*\` —— 纳入 ${scoped.length} 个文件`);
    if (skipped > 0) console.log(`   （跳过 ${skipped} 个其它设计/组数的文件；需要时用 --only 显式指定）`);
  }
  const loaded = files.map(f => JSON.parse(readFileSync(join(outDir, f), 'utf-8')) as RunResult[]);
  const mdPath = join(outDir, outName);
  writeFileSync(mdPath, buildMarkdown(loaded, files), 'utf-8');
  console.log(`\n📄 跨轮汇总：${mdPath}（纳入 ${files.length} 轮）`);

  console.log(`\n${'═'.repeat(70)}\n汇总（Judge 法污染率）\n${'═'.repeat(70)}`);
  for (const arm of arms) {
    const rs = loaded.flat().filter(r => r.isolation === arm);
    if (rs.length === 0) continue;
    const s = stats(rs.map(r => r.judgeContaminationRate));
    console.log(`${ARM_LABELS[arm].padEnd(26)} ${(s.mean * 100).toFixed(0)}% ± ${(s.std * 100).toFixed(0)}%`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .catch((e) => { console.error('失败:', e); process.exit(1); })
    .finally(async () => { await prisma.$disconnect(); });
}
