# 维护检查

`pnpm env:check` 展示实际生效配置。补丁构建和验证见 [patches](../patches/README.md)。

## token-usage.ts

`pnpm usage <任务目录>`：读取各 agent 调用的 result.json，按步骤汇总输入（含缓存）、输出（含思考）token，从多到少列出，用来判断哪一步最值得省。
