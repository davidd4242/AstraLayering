# 维护检查

`pnpm env:check` 展示实际生效配置。补丁构建和验证见 [patches](../patches/README.md)。

## token-usage.ts

`pnpm usage <任务目录>`：读取各 agent 调用的 result.json，按步骤汇总输入（含缓存）、输出（含思考）token，从多到少列出，用来判断哪一步最值得省。

## image-noise.ts

`pnpm noise <任务目录>`：按生图代数估算噪点（Immerkær 方法，0–255 亮度单位）。第 0 代是 prepare_part_reference 写出的原图参考，第 1、2 代按 generated/lineage 里的记录认出。同一批部件里数字逐代明显升高，就是生图在累积颗粒。线稿也会抬高这个数，所以只比较代与代，不比较不同部件。
