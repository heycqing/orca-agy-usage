# AGY Usage for Orca

一个轻量级的本地 [Orca](https://www.onorca.dev/) 插件，用于在 Orca 底部状态栏与右侧边栏面板中查看 `agy`（Antigravity CLI）各模型组的当前额度与重置倒计时。

## 功能特性

- **底部状态栏常驻展示**：单行紧凑显示各模型组瓶颈额度与重置倒计时（如 `AGY G 90% 4h42m · C 75% 2d7h`），支持错误/超时状态简短提示（`AGY --`）。
- **悬停 Tooltip**：悬停即可查看各模型组 `5h` 与 `每周` 限额详情、上次更新时间及错误原因。
- **Orca 原生风格面板**：右侧边栏 `AGY Usage` 面板提供「详细 / 精简」两种视图切换，以及「剩余 ⇅ / 已用 ⇅」百分比模式切换（状态同步至底部状态栏并持久化在插件存储中）。
- **零外部依赖**：纯 Node.js 内置模块 + 原生 HTML/CSS/JS（自适应 Orca `--orca-*` 明暗主题变量），无 `node_modules`、无需构建步骤。
- **低开销与防风控设计**：
  - **无后台定时轮询**：仅在插件激活启动时自动查询 1 次，之后完全由手动点击刷新（打开面板仅读取缓存）。
  - **并发防重入锁**：上一次查询尚未返回时自动忽略并复用进行中的请求，避免重复拉起子进程。
  - **进程超时强杀**：单次查询限制 18 秒超时，超时或插件卸载时自动清理子进程树，防止僵尸进程。
  - **GUI 环境兼容**：自动补全常见 `PATH` 目录，并在 GUI 进程缺少代理变量时兼容读取本机代理配置（Windows 用户环境变量/系统代理、macOS `scutil --proxy`）。

## 前置条件

- **Orca Desktop**：`>= 1.4.248`（支持 `statusBarItems` 与无构建 `.ts` Worker）
- **Antigravity CLI (`agy`)**：已在本机安装并完成登录认证，可执行 `agy -p /usage --output-format json`

## 安装与使用

### 方式一：通过 GitHub 仓库安装（推荐）

由于本插件包含可执行 Worker 代码与本地 `storage:own` 权限，首次安装需确认授权指纹：

```bash
# 1. 查看插件权限清单并获取授权指纹
orca plugin install heycqing/orca-agy-usage --json

# 2. 确认无误后使用返回的 --approve <fingerprint> 完成安装
orca plugin install heycqing/orca-agy-usage --approve <fingerprint>
```

### 方式二：本地开发模式加载

```bash
git clone https://github.com/heycqing/orca-agy-usage.git
cd orca-agy-usage

# 校验 manifest 与结构（离线，不运行插件代码）
orca plugin validate .

# 加载到本机 Orca（首次加载同样需确认输出的 --approve 指纹）
orca plugin dev load . --approve <fingerprint>
```

### 日常交互

- **底部状态栏**：直接查看剩余/已用额度与倒计时；点击状态栏项立即手动刷新（显示 `AGY 刷新中...`）。
- **右侧边栏面板**：点击活动栏中的 `AGY Usage` 图标展开面板，可切换 `详细` / `精简` 视图或 `剩余 ⇅` / `已用 ⇅`。
- **命令面板**：运行 `AGY Usage: Refresh Quota` 手动触发刷新。

## 目录结构

```text
.
├── orca-plugin.json   # 插件清单（声明 trusted-worker、statusBarItems、commands、panels）
├── panel/
│   └── index.html     # 原生 HTML/CSS/JS 详情面板（复用 --orca-* 主题变量）
├── src/
│   ├── protocol.ts    # Panel <-> Worker 通信契约与数据类型
│   ├── parser.ts      # agy JSON 输出解析、TSV 兜底与状态栏文案格式化
│   ├── worker.ts      # 子进程调用、并发锁、18s 超时控制、环境 PATH/代理兼容
│   └── worker.test.ts # 基于 orca/testing 的纯离线单元测试
├── tsconfig.json
├── LICENSE
└── README.md
```

## 本地校验与测试

所有测试均为纯离线 Mock 测试，不会触发真实的 `agy` 请求：

```bash
orca plugin validate .   # 离线校验 manifest 与引用文件
orca plugin test .       # 运行 src/worker.test.ts 单元测试
orca plugin types .      # 生成 .orca/types TypeScript 类型提示（已被 .gitignore 忽略）
```

## 隐私与安全说明

- 本插件仅在本地调用已认证的 `agy` CLI 并展示配额信息，不上传、不收集、不转发任何账号凭据或用量数据。
- 插件仅申请 `storage:own` 权限，用于缓存最近一次配额快照及界面偏好设置。

## License

[MIT](./LICENSE)
