# 历史演练

本目录保存 2026 年 10 月的 DevFlow B 桌面交付演练，便于复核[当时的运行记录](../../docs/validation/devflow-b-real-20261023.md)。这些脚本绑定了当时的应用版本、独立用户目录、预算和进程归属。当前 Native 对照从[评测入口](../../docs/evaluation/README.md)开始。

从仓库根目录离线复核脚本行为。

```sh
node --test scripts/archive/*.test.mjs
python3 -B scripts/archive/devflow-b-budget-gateway.test.py
```

这两条命令使用临时目录和本机回环测试服务，不启动真实模型实验。
