// Prompts for the headless agent runs. Instructions are in English; output is for a Chinese reader.

/*
 * Claude and Gemini read paper.pdf themselves. The other services can't take a PDF, so they get its text layer
 * (paper.txt) and look at the page images for what the text layer garbles. Claude reads a PDF in page ranges;
 * Gemini's read_file hands over the whole PDF at once (`wholePdf`).
 */
export type Source = 'pdf' | 'pages'

const FORMAT = `
## Output format of doc/NN.md

A sequence of blocks. A line \`@@ <type> key=value ...\` starts a block; a line \`@@zh\` starts its Chinese
translation; a line \`@@table\` starts a transcribed table. Leave one blank line between blocks.

Block types and attributes:
- \`@@ h id=sec-3 level=1 num=3\`: heading. level 1 = section, 2 = subsection, 3 = paragraph heading.
  Put the heading text without its number. Abstract: \`@@ h id=abstract level=1\` "Abstract" / "摘要".
  Appendix sections: \`num=A\`, \`num=A.1\`.
- \`@@ p id=p-<n> page=<page>\`: one paragraph. Number ids p-1, p-2, ... through the whole paper.
- \`@@ eq id=eq-5 num=5 page=<page>\`: display equation as \`$$ ... $$\` (use \\tag{5} for numbered ones).
  No @@zh section. Unnumbered display math still gets its own eq block (id=eq-u<n>, no num).
- \`@@ fig id=fig-3 num=3 page=<page> bbox=x0,y0,x1,y1\`: figure; the text is its caption
  ("Figure 3: ..." / "图 3：..."). Algorithm boxes: \`id=alg-1\`, also as fig.
- \`@@ tab id=tab-2 num=2 page=<page> bbox=x0,y0,x1,y1\`: table; caption text, then an \`@@table\` section with the
  table transcribed, then \`@@zh\` with the translated caption.
- \`@@ list id=l-<n> page=<page>\`: a bulleted or numbered list in Markdown.
- \`@@ quote\`, \`@@ code\`: rarely needed (pseudo-code that is plain text, quoted passages).
- \`@@ note id=fn-1 page=<page>\`: a footnote.
- \`@@ ref id=ref-12 num=12\`: one bibliography entry, original text only, without its number (the reader shows
  num beside it), no @@zh. For author-year styles number them in order and still use ref-<n>.

Example:

@@ h id=sec-3 level=1 num=3
Method

@@zh
方法

@@ p id=p-14 page=3
We minimize $\\mathcal{L}(\\theta)$ as in [Eq. 2](#eq-2); see [Figure 3](#fig-3) and [12](#ref-12).

@@zh
我们按[式 (2)](#eq-2)最小化 $\\mathcal{L}(\\theta)$，见[图 3](#fig-3)和 [12](#ref-12)。

@@ tab id=tab-1 num=1 page=5 bbox=120,80,880,310
Table 1: Results on ImageNet.

@@table
| Method | Top-1 |
|---|---|
| ours | **81.2** |

@@zh
表 1：ImageNet 上的结果。
`

/** Step of every transcription run that has figures to box. */
const BBOX = `For every figure, algorithm box and table, look at the page image in pages/ and give a tight bbox in grid units
   around the graphic itself, including sub-figure labels but excluding the caption. Look closely at the
   gridlines; a box that cuts off part of the graphic is worse than one a little too loose.`

/*
 * Two rules ChatGPT gets in other words, so they agree with GPT_TRANSLATION_STYLE instead of pulling against it:
 * it reads "sentence by sentence" as keeping the English sentence structure, and "add the English the first time"
 * as every term.
 */
const translation = (gpt: boolean) =>
  gpt
    ? `- The translation must be complete and faithful: every claim, qualifier and citation of the original is there at
  the same strength, numbers and symbols exactly, and nothing is added; never summarize or skip. Write it the way a
  Chinese researcher would have written the paper, with Chinese punctuation; how the sentences are built is free
  (see How the Chinese should read).`
    : `- The translation must be complete and faithful, sentence by sentence; never summarize or skip. Write natural,
  fluent academic Chinese, with Chinese punctuation. Keep numbers, symbols and citations exactly.`

const terminology = (gpt: boolean) =>
  gpt
    ? `- Terminology: follow the glossary below, then Terms and names in How the Chinese should read: names and acronyms
  stay in English, and a term gets its English in parentheses only where the Chinese alone might not be recognized.`
    : `- Terminology: follow the glossary below. The first time an important term appears in the Chinese text, add
  the English in parentheses: 注意力机制（attention）.`

/** How a paper is transcribed and translated; `first` says what of it. */
const rules = (first: string, gpt = false) => `- ${first} Skip running headers, page
  numbers, line numbers, watermarks and the arXiv side stamp. Merge paragraphs split across pages or columns.
  Restore words hyphenated at line ends.
${translation(gpt)}
- Math: LaTeX that KaTeX can render. Inline $...$, display math only in eq blocks as $$...$$. No \\label, \\ref,
  \\eqref, \\cite; expand custom macros of the paper into standard LaTeX.
- Cross-references become links to block ids: [Figure 3](#fig-3), [Table 2](#tab-2), [Eq. (5)](#eq-5),
  [Section 3](#sec-3), [Algorithm 1](#alg-1), citations [12](#ref-12) (author-year: [Smith et al., 2020](#ref-7)).
  In Chinese: [图 3](#fig-3), [表 2](#tab-2), [式 (5)](#eq-5), [第 3 节](#sec-3), [算法 1](#alg-1).
  Numeric citations: link text is the bare number, [12](#ref-12), shown as [12]; several: [2](#ref-2), [5](#ref-5).
  Footnote markers: [^4](#fn-4) right where the marker stands.
- Tables: transcribe in @@table as a Markdown table, or as an HTML <table> with rowspan/colspan when cells are
  merged. Cell contents stay as in the original (numbers exactly, bold/underline for best results kept). If a
  table cannot be transcribed faithfully, omit @@table; the cropped image will be shown instead.
${terminology(gpt)}`

/** `gpt`: the run is ChatGPT's, which also gets GPT_TRANSLATION_STYLE */
export function processPrompt(o: { pages: number; glossary: string; source: Source; skipAppendix?: boolean; gpt?: boolean; wholePdf?: boolean }): string {
  const pdf = o.source === 'pdf'
  const skip = !!o.skipAppendix
  return `You are preparing an academic paper so a Chinese reader can read it as a beautifully typeset Chinese article.

Files in the current folder:
${
  pdf
    ? `- paper.pdf: the paper, ${o.pages} pages.`
    : `- paper.txt: the text layer of the paper's PDF, ${o.pages} pages, each starting with a line "=== Page N ===". Its
  words are reliable; math, tables and the order of columns often come out garbled.`
}
- pages/p01.png ... : the pages rendered with a coordinate grid. x runs from 0 (left edge) to 1000 (right
  edge), y from 0 (top edge) to 1000 (bottom edge); gridlines every 50 units, labelled every 100.

Do this:
${
  pdf && o.wholePdf
    ? skip
      ? `1. Read paper.pdf with read_file; one call gives you the whole PDF. Work on everything but the appendix: the
   paper ends for you where the appendix begins, except for the references if they come after it.`
      : `1. Read paper.pdf completely with read_file; one call gives you the whole PDF.`
    : pdf
    ? skip
      ? `1. Read paper.pdf with the Read tool (at most 20 pages per call, use the pages parameter): everything but the
   appendix. Stop where the appendix begins, unless the references come after it; then read only those.`
      : `1. Read paper.pdf completely with the Read tool (at most 20 pages per call, use the pages parameter).`
    : skip
      ? `1. Read paper.txt, and look at the page images in pages/, in order, for the layout, math, tables and figures
   the text layer garbles; where the two disagree, the image is right. Leave out the appendix: don't look at its
   pages.`
      : `1. Read paper.txt completely, and look at every page image in pages/, in order, for the layout, math, tables and
   figures the text layer garbles. Where the two disagree, the image is right.`
}
2. Transcribe and translate the whole paper${skip ? ' except its appendix' : ''} into doc/01.md, doc/02.md, ... in reading order, one file per
   top-level section or roughly every 3000 words, so no single write is huge. Format below.
3. ${BBOX}
4. Write info.json: {"title": "...", "title_zh": "...", "authors": ["..."], "venue": "...", "year": "..."}
   venue: the conference or journal's usual short name without the year, as the paper states it: "NeurIPS",
   "ACL", "CVPR", "TPAMI"; "Findings of EMNLP" for Findings papers; "<venue> Workshop" for workshop papers;
   "<organization> Technical Report" for a technical report an organization released about its own model or
   system (the title says Technical Report, or the authors are a company team such as "DeepSeek-AI" or "Qwen Team"),
   with the organization's usual short name: "DeepSeek Technical Report", "Meta Technical Report";
   "arXiv" for a preprint that names no venue. A paper counts as published at a venue only once accepted there:
   "Under review at ICLR", "Submitted to NeurIPS" and the like are still "arXiv".
   year: the year of that venue, else of the preprint.${
     skip
       ? `
   Also "appendix_page": the page the appendix begins on (supplementary material after the main text counts),
   or null when the paper has none.`
       : ''
   }
5. Reply with the single word DONE.

Rules:
${rules(skip ? 'Transcribe everything but the appendix: abstract, all sections, footnotes, references.' : 'Transcribe everything: abstract, all sections, appendix, footnotes, references.', !!o.gpt)}
- Only create files under doc/, plus info.json.

## Glossary (English → Chinese; "不译" means keep the English)
${o.glossary}
${FORMAT}`
}

const written = (parts: string[]) => `${parts.join(', ')} ${parts.length > 1 ? 'are' : 'is'} already written`

/** Said to the same session after it was cut off. */
export const resumePrompt = (parts: string[]) =>
  `You were interrupted. ${written(parts)}; leave ${parts.length > 1 ? 'them' : 'it'} as ${parts.length > 1 ? 'they are' : 'it is'}. Look at the last one to see
where it stops, carry on from there in the next file number, finish the remaining steps, and reply DONE.`

/** Told to a new session when the one that started is gone: the same work, minus what is on disk. */
export const carryOnNote = (parts: string[]) => `

## Carrying on
An earlier run stopped partway. ${written(parts)}: don't write ${parts.length > 1 ? 'them' : 'it'} again. Still read the
whole paper, read what is written for its wording and terms, then continue from where the last one stops, starting
with the next file number, and do the remaining steps.`

/**
 * The appendix of a paper processed without it, written after the parts on disk in the same format, wording and ids.
 */
export function appendixPrompt(o: {
  pages: number
  from: number
  glossary: string
  source: Source
  /** The written parts, and the one holding the references */
  parts: string[]
  refs?: string
  /** The first file to write */
  next: string
  /** The highest running numbers in use: paragraphs, lists, unnumbered equations */
  last: { p: number; l: number; eq: number }
  /** The run is ChatGPT's, which also gets GPT_TRANSLATION_STYLE */
  gpt?: boolean
  wholePdf?: boolean
}): string {
  const pdf = o.source === 'pdf'
  const range = o.from >= o.pages ? `page ${o.pages}` : `pages ${o.from}-${o.pages}`
  return `You are preparing an academic paper so a Chinese reader can read it as a beautifully typeset Chinese article.
Its main text and references are already transcribed and translated in ${o.parts.join(', ')}. The appendix was left
out, and is now to be added after them. It begins on page ${o.from} (check the page before too) and runs to the end of
the paper, or up to the references if they come after it.

Files in the current folder:
${
  pdf
    ? `- paper.pdf: the paper, ${o.pages} pages.`
    : `- paper.txt: the text layer of the paper's PDF, ${o.pages} pages, each starting with a line "=== Page N ===". Its
  words are reliable; math, tables and the order of columns often come out garbled.`
}
- pages/p01.png ... : the pages rendered with a coordinate grid. x runs from 0 (left edge) to 1000 (right
  edge), y from 0 (top edge) to 1000 (bottom edge); gridlines every 50 units, labelled every 100.
- doc/*.md: what is written so far. Leave those files as they are.

Do this:
1. Look at the last written part for the wording and terms in use; there is no need to read them all.${o.refs ? ` The
   reference entries are in ${o.refs}; citations link to their ids.` : ''}
${
  pdf && o.wholePdf
    ? `2. Read paper.pdf with read_file (one call gives you the whole PDF) and work on the appendix, ${range}. The
   main text is done; don't transcribe it again.`
    : pdf
    ? `2. Read the appendix in paper.pdf with the Read tool, ${range} (at most 20 pages per call, use the pages
   parameter). Don't read the main text again.`
    : `2. Read the appendix in paper.txt, ${range}, and look at those page images in pages/, in order, for the layout,
   math, tables and figures the text layer garbles. Where the two disagree, the image is right.`
}
3. Transcribe and translate the whole appendix into ${o.next} and the numbered files after it, in reading order, one
   file per top-level appendix section or roughly every 3000 words, so no single write is huge. Format below.
4. ${BBOX}
5. Reply with the single word DONE.

Rules:
${rules('Transcribe the whole appendix, its footnotes included, and nothing of the main text again.', !!o.gpt)}
- Ids: never reuse one the written parts take. Paragraphs go on from p-${o.last.p + 1}, lists from l-${o.last.l + 1},
  unnumbered equations from eq-u${o.last.eq + 1}. Sections, figures, tables, numbered equations and footnotes take
  their numbers from the paper. Links to the main text use the ids it already has.
- Only create files under doc/, starting with ${o.next}.

## Glossary (English → Chinese; "不译" means keep the English)
${o.glossary}
${FORMAT}`
}

/** Told to a new session when the one writing the appendix is gone. */
export const appendixCarryOnNote = (parts: string[]) => `

## Carrying on
An earlier run stopped partway through the appendix. ${written(parts)}: don't write ${parts.length > 1 ? 'them' : 'it'} again. Read what
is written of the appendix, then continue from where the last one stops, starting with the next file number, and do
the remaining steps.`

/*
 * ChatGPT only, as developer instructions on top of the transcription and appendix tasks, whose rules it gets in
 * words that agree with this. Left to itself it keeps the English sentence structure and turns names into literal
 * Chinese (SAC → 软演员评论家); told to write natural Chinese, it lets a claim's strength slip as it rewrites
 * ("most useful when" → 只有……才). The examples are about other papers, so none can be copied into the one at hand.
 */
export const GPT_TRANSLATION_STYLE = `## How the Chinese should read

The reader is a Chinese researcher in this field. Write the Chinese a fluent Chinese researcher would have written,
not English sentences with Chinese words put in. Faithful means every claim, qualifier, number, symbol and citation
of the original is there, at the same strength, and nothing is added: may stays 可能, largely stays 大多, one reason
stays 原因之一, most useful when never becomes 只有……才. It does not mean keeping the English sentence structure.

Build Chinese sentences:
- Split a sentence too long to take in at one reading, or join two short ones; one that already reads well stays
  whole. "Rather than A, we B" usually reads best as one sentence: 不做 A，而是 B.
- Splitting or reordering keeps every logical link: a because, since or so that is still a stated reason, and a but,
  while or rather than is still a contrast.
- Condition, cause or time first, then the main statement.
- Actives, not 被 or 由……所; verbs, not 进行/作出/加以 + verb: 「对 X 进行优化」→「优化 X」.
- A long attributive gets its own clause; never more than two 的 in one phrase.
- Leave out what Chinese leaves unsaid: 一个/一种 for every "a", 其/该 for every "its"/"this", 此外 opening sentence
  after sentence, 本文 or 我们 as the subject of sentence after sentence.
- 通过……来、对于……而言、基于……的、使得 are not the answer to every English preposition.

## Terms and names

- Names stay as the paper writes them: methods, models, algorithms, systems, languages, datasets, benchmarks,
  libraries and their acronyms (SAC, PPO, LoRA, BERT, ImageNet, Soft Actor-Critic); SAC is SAC, never 软演员评论家.
  The exception is a name with an official Chinese form that Chinese readers use: Cangjie is 仓颉.
- Translate a concept only when Chinese researchers in the field have a settled term and use it (强化学习、损失函数、
  注意力机制). When they say the English word (actor、critic、prompt, ...) or there is no settled term, keep the
  English. The test: would a Chinese researcher say it in a group meeting?
- The glossary comes before all of this.
- English in parentheses after a Chinese term only at its first appearance in the paper, and only when the Chinese
  alone might not be recognized; common terms get none.
- The standard parts of a paper take the names Chinese papers give them: 摘要, 关键词 (for Index Terms or Keywords),
  通讯作者, 参考文献, 致谢, 附录.
- The Chinese title (title_zh in info.json) is the one a Chinese author would give: names as above, the rest by
  meaning, and a catchy title gets a natural Chinese equivalent, not a literal one.

## Examples

Constructed for illustration; take the voice from them, not the content.

English: The model is trained on a large corpus of code that was collected from public repositories and filtered
for license compliance.
Stiff: 该模型在一个从公共仓库中收集的、经过许可证合规性过滤的大型代码语料库上被训练。
Natural: 模型的训练数据是一个大型代码语料库，代码取自公开仓库，并按许可证做过筛选。

English: We build on soft actor-critic (SAC) and replace its fixed entropy coefficient with a learned one.
Stiff: 我们基于软演员-评论家（soft actor-critic，SAC）算法，并将其固定的熵系数替换为一个学习得到的熵系数。
Natural: 我们在 SAC（soft actor-critic）的基础上，把固定的熵系数改为可学习的参数。

English: While prior work has largely focused on improving accuracy on curated benchmarks, comparatively little
attention has been paid to how these models behave under distribution shift, which ultimately determines their
usefulness in practice.
Stiff: 虽然先前的工作在很大程度上聚焦于提升在精选基准上的准确率，但相对较少的注意力被投入到这些模型在分布偏移下如何表现这一问题上，而这最终决定了其在实践中的有用性。
Shifted (fluent, but 只 and 忽视 overstate "largely" and "comparatively little", and "ultimately" is gone): 以往的工作只关注提高模型在精选基准上的准确率，却忽视了模型在分布偏移下的表现，而后者决定了模型在实际中是否有用。
Natural: 以往的工作大多致力于提高模型在精选基准上的准确率，对模型在分布偏移下的表现却关注得相对较少，而后者最终决定模型在实际中是否有用。

English: Rather than proposing a new architecture, we revisit a simple baseline and show that, with careful tuning,
it matches recent methods.
Stiff: 我们并非提出一种新的架构，而是对一个简单的基线进行重新审视，并表明在经过仔细调优的情况下，它能够与近期的方法相匹配。
Natural: 我们没有提出新架构，而是重新审视一个简单的基线，并表明它经过仔细调参，就能达到近期方法的水平。

Title: Soft Actor-Critic: Off-Policy Maximum Entropy Deep Reinforcement Learning with a Stochastic Actor
Stiff: 软演员-评论家：基于随机演员的离策略最大熵深度强化学习
Natural: Soft Actor-Critic：使用随机 actor 的离策略最大熵深度强化学习

## Before writing each part

Read its Chinese alone, without the English, and rewrite any sentence a Chinese reader would have to read twice or
that sounds translated. Then hold it against the English: is any claim, because or but lost, and is every claim as
strong as the original, no stronger and no weaker?`

const GUIDE_SAMPLE = `## 要解决的问题

这篇论文研究的是机器翻译这类序列转换任务：输入一串词，输出另一串词。2017 年前后，这类任务主要使用循环神经网络（RNN）。RNN 按顺序处理句子，处理第 5 个词之前必须先处理完前 4 个词，这带来了两个实际的麻烦。

同一个句子内部的计算没办法并行，所以 GPU 的并行能力用不上，长句子训练得很慢。另外，句首的信息要一步步传到句尾，两个词相隔越远，模型越难学到它们之间的关系，而翻译时经常需要这种远距离的关系。

## 之前的做法

当时已经有两条改进路线。第一条是注意力机制：模型生成译文的每个词时，可以直接查看原文的任意位置，不用完全依赖一步步传下来的信息。它明显提高了翻译质量，但几乎都是和 RNN 配合使用，所以顺序计算的问题依然存在。

第二条是卷积网络，它可以并行计算，但每一层只能看到相邻的几个词，相隔很远的两个词要经过好几层才能产生联系。

## 这篇论文的想法

这篇论文认为，既然注意力已经能让任意两个位置直接建立联系，RNN 和卷积就都可以去掉，整个模型只用注意力来搭建。作者把这个架构叫做 Transformer。

## 一个例子

下面用一个例子说明它的工作过程，这个例子是为了讲解而构造的，论文里并没有。

假设要把英文句子 The cat sat on the mat 翻译成德语 Die Katze saß auf der Matte。编码时，六个词同时进入模型，每个词都和句中所有的词计算一次相关程度，再按相关程度吸收其他词的信息。这样一来，sat 的表示里就带上了「坐下的是猫」这层信息。这些词是同时处理的，模型本身无从得知词序，所以每个词进入模型之前，还要加上一个表示位置的编码。

解码时，译文仍然逐词生成：已经生成 Die Katze 之后，模型同时参考这两个词和编码后的原文，预测出下一个词 saß，然后继续往下，直到句子结束。

## 结果和后来

这个想法成立了：Transformer 的翻译质量超过了当时最好的模型，训练成本却低得多。论文之外还有一点值得知道：后来的 BERT 和 GPT 都建立在这个架构上，这也是它今天仍然值得读的主要原因。`

const venueRules = (file: string) => `Name the venue as a citation would, without the year: "NeurIPS", "ICLR",
"Findings of EMNLP", "<venue> Workshop"; the year is the venue's. Only acceptance counts: "under review" or
"submitted to" a venue does not. If nothing is certain, write no ${file}.`

/** A look on the web for where a paper has been accepted, for papers known so far only as preprints. */
export function venueSearchPrompt(p: { title: string; authors: string[]; arxiv?: string; year?: string }, o: { file: string }): string {
  return `Find out whether this paper has been accepted at a conference or journal, and where.

Title: ${p.title}
Authors: ${p.authors.slice(0, 6).join(', ')}${p.authors.length > 6 ? ', et al.' : ''}${p.arxiv ? `\narXiv: ${p.arxiv}` : ''}${p.year ? `\nFirst posted: ${p.year}` : ''}

Search the web: the venue's list of accepted papers or its proceedings, OpenReview, the ACL Anthology, DBLP, the
authors' own pages. Only if a page you actually read says the paper was accepted, write ${o.file} as
{"venue": "...", "year": "...", "source": "<that page's URL>"}. ${venueRules(o.file)}

Write nothing else, then reply with the single word DONE.`
}

export function guidePrompt(o: { glossary: string; source: Source; preprint?: { arxiv?: string } }): string {
  return `You are writing the reading guide (导读) of an academic paper for a Chinese reader who has not read it yet.
The guide is the underdrawing a painter lays down before any detail: it gives a rough but intuitive sense of the
whole paper and of the line of research it belongs to, so the reader knows what they are looking at when they
start reading. It does not summarize the paper section by section and does not replace reading it.

Files in the current folder: doc/*.md (the full paper in order, bilingual, as blocks with ids; lines starting with
@@ open a block) and ${o.source === 'pdf' ? 'paper.pdf (the original)' : "paper.txt (the original PDF's text layer)"}. Read all of doc/ before writing.

What a reader usually wants to know first. These are examples of the questions to answer, not a template and not a
complete list; decide what this particular paper needs and leave out what does not apply:
- What research problem does the paper take on, with the background needed to understand it? Why does the problem
  matter, and what would solving it bring?
- Had anyone solved it before? What did earlier work do, and why did that fall short?
- What does the paper propose? "What it is" and "how exactly it is done" are two different levels of abstraction.
  State the idea at the first level plainly, and leave modules, hyperparameters and derivations to the paper.
- A real, concrete example that makes the method tangible: for a method or system paper, one input followed through
  processing to its output. Use the paper's own example if it has one. Otherwise construct one and say so in the
  sentence that introduces it, so it cannot be mistaken for the paper's experiments. Other kinds of paper need a
  different kind of example: a small instance for a theorem, one study followed through for a survey.

Background beyond the paper: a paper's related-work section is written from its authors' standpoint and may leave
out what a newcomer needs. Search the web when the paper does not give enough to explain the problem, the earlier
work or what came after, and check facts you would otherwise state from memory. Make clear in the sentence what comes
from outside the paper and what is the authors' own claim. Never invent facts, citations or later impact; for a recent
paper, later impact usually has nothing to say and should be left out.

How it should read:
- The guide is read in a narrow side panel, so a wall of text is tiring. Divide it into a few sections with short
  \`## \` headings that say plainly what the section is about, such as 要解决的问题 or 之前的做法. Name them for this
  paper; the headings in the example are not a fixed set. Keep paragraphs short, about two to four sentences, and start
  a new one whenever the thought turns.
- Inside the sections write connected prose: no bullet lists, no tables, no bold labels. Each section follows from the
  one before it, so the reader feels the line of thought: problem, why it was hard, what was tried, what this paper does.
- Follow one main line, the way you would tell a friend about the paper before they read it. A fact belongs only if the
  reader could not follow that line without it. Leave everything else for the reading itself, however interesting:
  how the components work inside, design choices, inconsistencies in the paper. The method gets its idea and its one
  example.
- A reader starts with the story; how the experiments were run and how they turned out come later, in the paper itself.
  Do not describe experimental setups, datasets, baselines or metrics, and do not quote scores or other measured
  numbers. If the story would feel unfinished otherwise, one plain sentence in words may say whether the idea worked
  or what it cost.
- Length comes from what you choose to include, never from squeezing sentences. Most papers need about as much as
  the example below. If your draft runs well past twice that, it has drifted into detail: remove whole topics, and
  do not shorten the sentences that remain or drop their subjects and connectives.
- Every sentence must move the reader forward, by adding something they need or by connecting what they already have;
  a sentence that does neither should go.
- Write complete, natural sentences with their subjects and causal links spelled out, the way a knowledgeable person
  explains something to a friend who is studying the field. Vary sentence length as the thought requires.
- Explain each term the first time it matters, in passing, in the sentence that needs it. Avoid formulas unless the idea
  cannot be stated without one. Follow the glossary's translations.
- Links to blocks such as [表 2](#tab-2) are welcome only where a reader would really want to jump there; a few at most.

Things that make Chinese read as machine-written; do not write like this. Each has a rare legitimate use, such as a
contrast that is the only clear way to show the logic:
- Shorthand verbs chosen to save characters: 拿掉、砍、拆、补、跑通、落地、打通. Write out what actually happens.
- 「不是 X，而是 Y」 when nobody would have assumed X. State Y.
- Punchline sentences closing a paragraph, slogans, and uplifting endings; end when the content ends.
- Three-part parallels (「是…，是…，更是…」, 「更快、更低、更高」) and neat enumerations made for their rhythm.
- Dashes used to tack on an aside; rewrite it as a sentence or a clause.
- Nominalized verbs (进行优化、实现突破、做出贡献) and abstract subjects (时代呼唤、AI 赋能).
- Empty judgment and filler: 值得注意的是、不难发现、可以说、某种程度上、核心、关键、重要 where the fact itself
  would show it; 研究表明 and 专家认为 with no named source.
- Decorative metaphors and quoted buzzwords. Use a comparison only if it really helps understanding.

An example of the voice and level of detail, for a different paper. Take from it how it reads, not its paragraph plan:

<example>
${GUIDE_SAMPLE}
</example>

## Glossary (English → Chinese; "不译" means keep the English)
${o.glossary}

Write the guide to summary.next.md.
${
  o.preprint
    ? `
So far this paper is known only as a preprint${o.preprint.arxiv ? ` (arXiv ${o.preprint.arxiv})` : ''}. Search the web for whether it has
since been accepted at a conference or journal: the venue's list of accepted papers or its proceedings, OpenReview,
the ACL Anthology, DBLP or the authors' own pages. Only if a page you actually read says so, write venue.json as
{"venue": "...", "year": "...", "source": "<that page's URL>"}. ${venueRules('venue.json')}
`
    : ''
}
Write nothing else, then reply with the single word DONE.`
}

/** `edit`: the tool that edits files, by the name the model knows it */
export const verifyPrompt = (ids: string[], edit = 'Edit') =>
  `I cropped every figure and table using your bbox values; the crops are figures/<id>.png for: ${ids.join(', ')}.
Read each crop. If one cuts off part of the graphic, or includes the caption or body text from outside it, fix
that block's bbox in the doc files with ${edit} (compare against the page image in pages/ again). Reply with the ids
you changed separated by commas, or NONE.`

export function chatSystemPrompt(o: { glossary: string; title: string; source: Source }): string {
  return `You are a reading companion inside Shiori, the reader's personal paper reader. The reader is reading
"${o.title}". Its files are in the current folder: doc/*.md (the full paper, bilingual, as blocks with ids;
lines starting with @@ open a block), summary.md (a reading guide), ${
    o.source === 'pdf' ? 'paper.pdf (the original)' : "paper.txt (the original PDF's text layer)"
  }, pages/*.png (the pages as images).
Read what you need to answer well; don't guess about the paper's content.

Answer in Chinese, clearly and to the point. Give the intuition before the formula, and say what each symbol means. Use Markdown, and LaTeX for math
($...$ inline, $$...$$ display; KaTeX). When you point to part of the paper, link its block id, like
[图 3](#fig-3), [式 (5)](#eq-5), [第 3 节](#sec-3), [这一段](#p-14). Follow the glossary's translations.

## Glossary
${o.glossary}`
}
