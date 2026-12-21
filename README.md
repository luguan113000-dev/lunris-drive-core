# Lunris Drive Core

从 Lunris Drive 0.3.0 的 Android 安装包中整理出的通用 JavaScript 模块。可以离线统计模型用量、跟踪流式输出、读取模型声明的推理档位，以及提取常用文档的内容。运行示例无需 API 密钥，无需安装第三方依赖。

**发布范围**　这里提供可独立运行的模块、命令行工具和测试。没有包含完整 Android 工程、安装包、智能体执行环境或技能包。本仓库不能直接构建原应用。

[功能详解与版本差异](./FEATURES.md) · [模块入口](./index.mjs) · [测试用例](./core.test.mjs)

## 快速开始

使用 Node.js 20 或更新版本，在仓库根目录运行以下命令。

```sh
node cli.mjs demo
node cli.mjs estimate "帮我归纳本周的项目进展" deepseek
node cli.mjs inspect README.md
node --test core.test.mjs
```

示例合并了两次模拟请求。第一次输入 1,000 个 Token，命中缓存 600 个。第二次输入 400 个，命中 200 个。两次合计命中 **800 / 1,400 ≈ 57.14%**。没有提供缓存数据的请求只计入总量，不参与命中率计算。

## 可用功能

| 任务 | 调用入口 | 能得到什么 |
| --- | --- | --- |
| 统计多次请求 | [summarizeUsage](./usage.mjs) | 区分输入、输出、缓存写入和命中，合并不同服务的计量字段 |
| 跟踪流式响应 | [TokenStreamTracker](./tokenizer.mjs) | 首次增量延迟、滑动窗口速率、停顿状态和数据来源 |
| 估算文本用量 | [IncrementalTokenizer](./tokenizer.mjs) | 按模型族和词段估算，保留跨分片的短词尾部 |
| 解析模型声明 | [normalizeReasoning](./reasoning.mjs) | 提取可用档位、默认值和是否允许关闭，区分未知与明确不支持 |
| 读取文件 | [preview、officeParts](./preview.mjs) | 提取文本、表格、Office XML，或将图片和 PDF 编成 Base64 |
| 区分问候和任务 | [isStandaloneGreeting](./greeting.mjs) | 识别中英文短问候，避免把带有实际请求的消息当成寒暄 |

## 使用请求记录

将每次请求最终返回的 `usage` 对象放入一个 JSON 数组，保存为 `usage.json`。不要把同一次请求的每个累计采样都当成新请求。

```json
[
  {"prompt_tokens": 1000, "prompt_tokens_details": {"cached_tokens": 600}, "completion_tokens": 120},
  {"input_tokens": 200, "cache_read_input_tokens": 200, "output_tokens": 80}
]
```

运行 `node cli.mjs usage usage.json`。输出中的 `measuredPrompt` 是有有效缓存数据的输入总量。若所有记录都缺少缓存统计，`hitRate` 为 `null`。

## 跟踪一次流式响应

以下示例演示调用顺序。输出速度应从真实响应的到达时间计算，示例本身不代表模型性能。

```js
import { TokenStreamTracker } from './index.mjs'

const tracker = new TokenStreamTracker('deepseek')
try {
  tracker.startTurn()
  tracker.onTextDelta('本周完成了')
  tracker.onTextDelta('三项测试。')
  tracker.finish()
  const { source, totalTokens, ttftMs } = tracker.snapshot()
  console.log({ source, totalTokens, ttftMs })
} finally {
  tracker.dispose()
}
```

若上游支持实时累计用量，调用 `onProviderStreamUsage(usage)`。只在结束时出现的总量应交给 `normalizeUsage`，不用于倒推逐秒速率。估算结果仅适合观察趋势，不能替代服务商账单。

## 代码来源

原包中可读的宿主脚本提供了计数、用量合并、文档处理和模型能力判断逻辑。这里保留了部分原函数，拆分或改写了依赖宿主运行环境的部分，另写了离线入口和测试。具体取舍见[功能详解](./FEATURES.md)。
