# Studio 为自己的代码阅读工具补上去重

当长文件里有三段完全相同的模板，原先的阅读建议可能把三个位置都留给模板。现在先用全部候选计算 BM25 分数和稳定排序，再按原文去重。空字符串可以作为键，大小写和空格差异都保留。只有显式传入 `distinctBy` 的调用方启用它，普通记忆检索的排序仍照旧。

## 一份交付如何进入项目

选用[分组对照](../2026-12-15-opencode-metering/README.md)中新题 H 的新版 Native 交付 HB。三方均通过原先的验收。这次选择为了验证 Native 能否直接改好 Studio，并不说明它比另外两份更好。开发者未看到参考代码、外部验收或当轮独立验收。按[原始记录](../2026-12-15-native-runtime-contracts/flash.json)，12 次 Flash 请求，首次成功写入约 113 秒，至待审核约 163 秒，峰时估算 0.278 元。一次写入遇到文件版本冲突后自行恢复，保存的测试首次运行通过。脚本按规则操作和批准，没有人工纠错。下面的移植、复核和补充修复单独计算。

1. [原样接入](https://github.com/erich04/ai-devflow-studio/commit/0d70294ae7a0b7e3a8f0a1fc1bf94f718f836b54)前先校验导出补丁、两个原始源文件和三份交付内容的 SHA-256。保留 Node 测试原件。没有把评测工作区的公开或隐藏测试复制进产品。
2. [转入项目测试](https://github.com/erich04/ai-devflow-studio/commit/7c6660f252c16f3ac5b293cb210bcde3ca4f14cc)时保留了 8 个测试意图，改用 Vitest。增加调用方反例和真实 `read_file → read_ranges` 往返。去掉无选项路径的额外集合分配。
3. [复核修正](https://github.com/erich04/ai-devflow-studio/commit/812d67c551dbc920ceb1c88d2dd438bffdd97af4)发现未覆盖的短列表问题。128 行文件从第 97 行读到末尾，如果第 1 行与第 65 行开始的两页相同，模型原稿仍建议从第 1 行读。修正后选第 65 行。最多三页可选时，仅调整已命中的相同文本的位置，不强制加入无关页。更多页时仍按原规则预留相邻位置。

## 能拦截哪些错误

| 版本 | 原有行为检查 | 独立调用方检查 | 模型写的 8 个测试 | 后加的 4 项调用方用例 |
|---|---:|---:|---:|---:|
| 原版 | 5/12 | 2/7 | 3/8 | 0/4 |
| 原始交付 | 12/12 | 7/7 | 8/8 | 3/4 |
| 审阅后 | 12/12 | 7/7 | 8/8 | 4/4 |

原版也能通过全部 4 项公开测试，单靠它们会漏掉这个缺陷。对原稿及审阅后源码重新执行外部用例、调用方和类型检查。模型编写的测试在原版跑两次，均有同 5 项断言失败，在候选上两次全过，正确参考全过。故意改成先去重后评分时能拦住 4 项。后加的用例还覆盖相邻页与重复页不同的情形。仅删除调用处的去重选项会让后加的第 3、4 项失败。

[离线重放摘要](integration.json)按版本记录。这些补充用例没有回填首轮得分。实际工具只给出行号和长度，读取前仍需检查文件状态和权限。

```sh
corepack pnpm exec vitest run packages/shared/src/page-diversity.test.ts packages/shared/src/memory-relevance.test.ts apps/desktop/electron/harness/reading-ranges.test.ts apps/desktop/electron/native-coding-tools.test.ts
```
