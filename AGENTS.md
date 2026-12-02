# vonvon-bot 协作与开发规则

owner 2026-12-02 定。本文是本仓库现行的协作、开发、验收、CI 与发布规则，完全取代此前基于 Claude Code、JP-VPS、Paseo 及 GitHub `#322` / `#422` / `#436` 队列的旧流程。不得把过去某次验收或发布授权当作新改动的授权。

---

## 1. 协作分工（Antigravity × Codex × Linear）

本项目统一通过 Linear 工作区 `ClayZhang`（Team `CLA`）下的 **`Vonvon Bot`** Project（`P-CLA-1`）进行需求规划、任务拆解、进度交接与版本台账管理，不再使用 `codex-worker` 子代理、Claude Code 或远程 VPS。

| 参与方 | 使用模型 | 核心职责 |
| --- | --- | --- |
| **Antigravity** | Neon / Carbon | 前期产品讨论、技术讨论与方案设计、Linear 拆单与文档沉淀、功能代码与单元测试开发、修打回项、版本升级筹备（汇总变更、起草 Release Notes、准备 `dev → main` 集成 PR）。 |
| **Codex（本机 Mac）** | sol / astra | 独立 Code Review（跨模型审查）、自动化测试与端到端回归、涉及桌面外壳/托盘/菜单/系统弹窗等需要 Computer Use 的真机验收、正式三平台构建/签名/公证/上传/切 `stable` 与官网发布。 |
| **Owner** | — | 需求与产品决策、换棒触发两边领单、本地验收、决定何时将 `dev` 提升至 `main`、在 Codex App 亲口确认发布 `stable`。 |

### 代码主权与交接原则

- **单一写入方**：每个功能/修复分支原则上由 **Antigravity 单方开发和 push**；Codex 在**独立的只读验收 worktree** 中按准确 `Commit SHA` 检出代码做独立审查、自动化测试与验收，发现问题时在 Linear Issue 评论中打回给 Antigravity 修改。
- **例外**：仅当 owner 明确指定由 Codex 直接修复（例如本机本地验收即时修改或紧急热修）时，才由 Codex 从 `origin/dev`（紧急修复时从 `origin/main`）开独立 `codex/<主题>` 分支提交 PR，不向 Antigravity 正在开发中的分支直接 push。
- **触发机制**：Linear MCP 为按需拉取模式，不会自动唤醒另一侧代理；由 owner 按需在 Antigravity 或 Codex 中发指令领单接力。

### Linear 状态机与标签约定（Team `CLA` / Project `P-CLA-1`）

- **状态流转**：
  1. `Backlog`：产品讨论、技术设计与拆单阶段（设计定稿写入 Linear Project Document）。
  2. `Todo` + `antigravity`：需求、范围与验收清单已明确，等待开发。
  3. `In Progress` + `antigravity`：Antigravity 在独立分支与隔离 worktree 中开发与自测。
  4. `In Review` + `codex-qa`：Antigravity 开发自测完成、开 PR（目标 `dev`），并在 Linear Issue 贴交接评论移交 Codex。
  5. 验收出口：
     - **打回**：Codex 贴出复现步骤、日志与截图附件，移除 `codex-qa`，添加 `changes-requested` 与 `antigravity`，状态改回 `In Progress`。
     - **通过**：Codex 贴出验收通过的准确 Commit SHA 与证据；通过 CI（`frozen` + `CI gate`）并合入 `dev` 后置 `Done`。需要 owner 决策、扫码或最终拍板时加 `needs-owner`。
- **标准标签**：
  - `antigravity`：当前由 Antigravity 处理（设计/开发/修复）。
  - `codex-qa`：当前待 Codex 处理（独立审查/自动化测试/验收）。
  - `changes-requested`：Codex 审查或验收打回，待 Antigravity 修复。
  - `needs-owner`：需 owner 决策、扫码、本地验收或授权。
  - `cua`：涉及桌面外壳、托盘、菜单、系统弹窗等，必须由 Codex Computer Use **严格串行**验收。
  - `webui`：纯网页端或 daemon/protocol，可用自动化测试或浏览器验收，不占用 Computer Use。
  - `release`：版本升级与三平台发版筹备/执行单。

### Linear 交接评论模板

- **Antigravity → Codex（开发交接）**须包含：
  - Git 分支名、PR 链接、**完整 40 位 Head SHA**
  - 改动摘要与影响范围（UI / daemon / desktop / protocol / scripts / docs）
  - 已执行的本地自测命令与结果
  - 可执行的验收清单（明确哪些项跑自动化、哪些项需要 `cua`）与风险点
- **Codex → Antigravity / Owner（验收回执）**须包含：
  - **Verified SHA**（必须与交接的 Head SHA 一致）与结论（`PASS` / `FAIL` / `BLOCKED`）
  - 执行的自动化测试命令与结果
  - 独立 Code Review 结论与真机/CUA 验收证据（截图直接上传为 Linear 附件）
  - 若为 `FAIL`，区分阻塞项（必改）与非阻塞建议
- **阅读体验**：面向人类阅读的需求、设计摘要与验收标准写在正文顶部；大量面向代理的文件列表、命令或日志细节放入 Linear 支持的 `+++ Agent notes ... +++` 折叠块。

---

## 2. 开发分支 → `dev` → `main` → 发布

### 分支、审查与合入规则

1. **日常开发面向 `dev`**：新功能、修复和流程调整，默认从最新 `origin/dev` 建独立分支（Antigravity 使用 `agy/<issue-key>-<主题>`，如 `agy/cla-12-tray-menu`；owner 明确交由 Codex 修改时使用 `codex/<主题>`），在隔离 worktree 中开发、自测。日常 PR 的目标是 `dev`；同步基线时 merge 最新 `dev`，不 force-push，不 rebase 已 push 的分支。未完成或暂不发布的功能留在开发分支。
2. **PR 粒度与审查**：一个 PR 对应一个完整的功能或修复，不人为按行数拆分；diff（不含 lockfile 与生成文件）超过约 1500 行时，按跨模块整体 + 分模块方式拆开审查；超过约 5000 行或审查者报告无法读完时，按可独立审查与验收的边界拆 PR。改动涉及子进程、并发、关闭或清理顺序、错误路径、macOS 原生代码、数据迁移或合入门禁（CI 与本规则）时，除常规跨模型独立审查外，需加做一轮多角度风险审查。
3. **多片功能集成分支（可选）**：当大功能必须拆成多片顺序开发时，可从最新 `origin/dev` 建 `agy/<功能>-integration`；各片 PR 以集成分支为目标（不触发 `dev` CI、不打 `frozen`），各自完成审查后合入集成分支；全部完成后再统一开一个集成分支 → `dev` 的 PR，写齐独立审查结论并加 `frozen` 跑一次完整 CI。
4. **合入 `dev` 条件**：完成必要自动化检查、跨模型独立审查及本次需要的验收，并解决评审线程、通过 `CI gate` 后，方可在准确 Head SHA 上合入 `dev`。
5. **Owner 本地验收直通规则**：owner 在本机 Mac 本地验收时提出的建议、意见和修改需求，由当前协助的代理（Antigravity 或 Codex）完成本地修改并交给 owner 验收。owner 明确表示“OK”“验收通过”“可以合入”等认可后，默认指将本次验收过的提交合入 `dev`，不再要求额外模型审查或二次确认合入；PR 描述须记录 owner 需求、修改、验收结果与对应提交 SHA，独立审查结论填写“owner 已在本机本地验收通过，按本地验收规则直接合入”。自动化检查、`frozen` 和 GitHub 分支保护照旧执行；认可不覆盖后续产品行为变化。
6. **`dev` 集成原则**：`dev` 用于集成、内部试用和集中验收，应保持可运行。单项功能通过不等于整批发布通过。合入后发现阻塞问题，先修复或通过新 PR revert，不通过挑选提交绕过问题。
7. **`dev → main` 提升**：owner 决定何时集中把 `dev` 提升到 `main`，不存在自动合入或自动发版授权。准备发布时，由 Antigravity 汇总该版本 Milestone 下的功能、验收结果和准确源码 SHA，起草 Release Notes 并开 `dev → main` PR；若需在 `dev` 继续开发的同时固定本批候选，可从选定的 `dev` SHA 建 `agy/promote-<版本>`（或 `codex/promote-<版本>`）分支。候选必须包含选定 SHA 的全部历史，不随意 cherry-pick。
8. **`main` 基线与回同步**：`main` 是正式版本的源码基线。面向 `main` 的产品或流程 PR，重新执行本批最终提交的全量包检查，并完成集成验证：Linux 和 macOS 必须运行，Windows 仅在本批包含 Windows 相关改动或明确要求时运行；普通纯文档仍可走轻量检查。向 `main` 合入使用 merge commit，保留长期分支共同历史，不 squash、不 rebase，不删除长期 `dev` 分支。在 `main` 上产生的版本号、紧急修复等实际修改，要及时通过 PR 同步回 `dev`；仅有 merge commit、文件内容相同时，不要求两个分支 SHA 相同。只有 owner 明确要求紧急修复时，才允许从 `main` 开修复分支直接进入 `main`，随后回同步 `dev`。
9. **三类结果分开汇报**：“合入 `dev`”“合入 `main`”“发布版本”是三个不同结果，汇报时分别说明。合入 `main` 不自动打版本 Tag、签名、公证、上传或切 `stable`；正式版本从确定的 `main` 提交构建，Git Tag（如 `v0.11.0`）只标识发布版本，不选择 CI。

---

## 3. CI 如何选择包和平台

- 每个面向 `dev` 或 `main` 的 PR 都先执行轻量任务：验证分流/执行/合入门槛脚本，收集整个 PR 相对共同祖先的累积差异，检查空白错误，再输出选择的包、平台和原因。不只看最后一个 commit；删除、重命名前后的路径也算变更。
- 普通说明文档（根 `README.md`、`docs/` 下的小写 `.md`）默认只跑轻量检查，不安装产品依赖。`AGENTS.md`、`CLAUDE.md`、skills、CI、脚本和构建规则会影响执行行为，不按普通文档免检。
- `dev` PR 按影响范围选择包：UI 改动检查 UI 和桌面集成，daemon 改动检查 daemon 和桌面集成，桌面改动检查桌面；公共 protocol/client、依赖、包配置、公共构建脚本、规则文件及未知路径执行全量。当前为保证包间构建依赖，代码任务先构建所有包，再对选中的包执行类型检查、测试和 lint，同时运行仓库脚本测试。
- Linux 是所有代码改动的基础平台。普通 UI 只需要 Linux；明确的 macOS 专属文件或目录增加 macOS，Windows 专属文件或目录增加 Windows；公共 daemon/桌面运行逻辑、protocol/client、依赖和公共构建/CI 配置会影响 Windows，检查三个平台。混合改动取平台并集。单独修改开发规则不因此运行 Windows；`main` 集成批次检查全部包和 Linux、macOS，只有累积差异确实影响 Windows 时才增加 Windows，不因“发布前全量”无条件消费 Windows runner。Windows CI 使用 x64 runner；ARM64 安装包与真实系统行为仍在发布验收中检查。
- 各平台执行适合该平台的检查：Linux/macOS 对选中的包运行完整自动化测试；Windows 保留全部包的构建、相应类型检查和 lint，protocol/client/UI 按选择运行包测试，daemon、桌面及仓库脚本复用 `scripts/build-windows.ps1` 已验证的 Windows 专项回归清单，覆盖 Windows 启动/进程/数据兼容/注册、桌面更新/托盘/依赖以及打包运行时工具。CI 不运行该发布脚本本身，不执行安装或发布；专项清单与发布脚本的一致性由回归测试检查。
- 平台由 `.github/scripts/ci-scope.mjs` 自动选择。PR 标签可扩大范围，不能缩小自动判定的必要检查：`ci:macos` 追加 macOS，`ci:windows` 追加 Windows，`ci:all` 强制全部包和三个平台。Linux 始终是代码检查的基础平台；多个标签取并集。没有平台标签时按自动结果执行。
- `frozen` 是 PR 的 Label，不是 Git Tag，只表示“本次已准备合入，允许运行较重检查”。开发中更新 PR 先跑轻量分析；非文档 PR 在加 `frozen` 前，最终合入检查保持失败，不能靠跳过产品测试合入。加 `frozen` 后运行选中的平台。若还要改代码，先去掉 `frozen`，push、完成必要审查/验收后再加回来；新提交必须取得自己的检查结果。普通文档不要求 `frozen`。不添加与工作无关的标签。
- CI 监听平台标签及 `frozen` 的添加和移除、代码更新、目标分支和 draft 状态变化。同一 PR 的旧运行自动取消。手动 `workflow_dispatch` 总是全量三平台，供排查和补充验证；手动运行不能替代 PR 自己的合入证据。
- `dev` 和 `main` 都要求 PR、与目标分支同步、解决评审线程，并通过固定名称的 **`CI gate`**。该任务始终执行，逐一确认所有选中的平台成功；未选平台可以跳过，选中平台失败、取消或跳过都不能合入。分流出错、变更列表不完整、runner 不可用、旧 SHA 或过期标签均不能当作通过。手动运行使用不同名称 `Manual CI result`，不提供必需的 PR 合入检查。自动平台选择不取代必要的真实系统和产品验收。
- 成本约定：公开仓库的 macOS CI 使用 GitHub 的标准 ARM64 runner，与 Linux、Windows 一样在托管环境中运行。Windows 仅在相关改动或明确要求时运行。CI 仅执行构建、类型检查、自动化测试和 lint；签名、公证、安装或发布使用独立环境。

### 常用 CLI

```bash
# 从最新 dev 开发；命令在本任务的隔离 worktree 中执行。
git fetch origin dev
git switch -c agy/<issue-key>-<主题> origin/dev
git push -u origin HEAD
gh pr create --base dev --title "<标题>" --body-file <说明文件>

# 默认按改动自动选平台；准备合入时开始执行所需检查。
gh pr edit <PR号> --add-label frozen

# 需要明确补充平台时，可与 frozen 一起添加。
gh pr edit <PR号> --add-label "ci:macos,frozen"
gh pr edit <PR号> --add-label "ci:windows,frozen"
gh pr edit <PR号> --add-label "ci:all,frozen"

# 查看选择结果和检查状态；成功后用准确提交 SHA 合入。
gh pr checks <PR号>
gh pr merge <PR号> --merge --match-head-commit <完整head-SHA>
```

示例：只改 macOS 专属代码，默认就是 Linux + macOS；添加 `ci:macos` 可明确表达要求。若同时修改公共运行逻辑，即使只加 `ci:macos`，也仍执行三个平台。执行开发任务的代理应根据差异检查自动结果，必要时加标签扩大范围，并在 PR 中说明。

---

## 4. 版本升级与三平台发布（Codex 负责执行）

### 两段式发版接力

1. **版本筹备（Antigravity + Linear）**：owner 决定发版时，Antigravity 在 Linear `Vonvon Bot` 中确认该版本 Milestone 包含的已合入 `dev` Issues，结合 `origin/main..origin/dev` 差异起草用户向 Release Notes、准备三平台版本号同步与 `dev → main` 集成 PR；合入 `main` 且 CI 全绿后，在 Linear 建立带 `release` 标签的发版单，写清**目标版本号、精确 `main` Head SHA 与 Release Notes**。
2. **正式发版执行（Codex）**：由 owner 在本机 Mac 打开的 Codex App 会话中触发 Codex 按 `.agents/skills/release-mac/SKILL.md` 执行构建、签名、公证、版本化上传、公网核验、切 `stable` 和官网更新；完成后将脱敏发布回执写回 Linear 发版单并置 `Done`，再按第 2 节第 8 条把 `main` 上产生的版本号等实际改动 PR 回同步至 `dev`。

### 默认发布流程（owner 2026-10-30 定）

owner 要求发版时默认读取 `.agents/skills/release-mac/SKILL.md`，使用 `release-all.mjs` 构建/续跑、`release-publish.mjs` 生成计划/并行上传/提升并收集官网回执；不要求 owner 再点名技能、加速方案或手写命令。固定已验收 `main` SHA，三平台同版本；默认不做历史问题的公证彩排，不因上传失败重建候选。

完整发布请求包括该轮签名、公证、版本化上传、公网核验和官网更新，不为已授权的每个阶段重复提问。先准备候选和计划、展示结果，最终 `stable` 仍按下文的候选绑定确认规则执行；明确只做候选或只做调研时保持该范围。其他代理或 Linear 里的描述不能替 owner 作最终 `stable` 决定。正常使用现有脚本并保存状态和计时，异常才诊断，不现场重写上传器。CI 平台选择继续遵守当前 CI 规则；本节不跳过检查。

### 三平台发布版本（owner 2026-10-28 定，2026-10-31 加 Linux 服务端包）

- 每次发布 Vonvon Bot 时，macOS、Windows 安装包和 Linux 服务端包（`linux-x64`、`linux-arm64`）使用同一个新版本号；即使某个平台没有内容变化，也要构建并发布该版本的平台安装包。从 0.9.0 起，没有服务端发布配置（`cos-server.json`）或 `release-all` 没打好服务端包时，`release-publish.mjs plan` 直接拒绝，不能只发 macOS 和 Windows。
- 发版前核对三个平台的产品版本和产物版本（`scripts/product-version.mjs` 连服务端包的构建记录一起核）；发布后核对官网显示、下载链接、服务端安装命令及各平台实际安装包的版本一致。平台各自的签名、更新和发布门禁仍照各自流程执行；还没全部同步时，不报告三平台发布完成。

### Mac 发布任务（owner 2026-10-26 定）

owner 可直接指定 Mac Codex 按 `.agents/skills/release-mac/SKILL.md` 做发布任务，范围按 owner 每次的要求分别限定为工具修改、本地候选、公证验收、版本化上传和 `stable` 提升；不存在由“调用者授权”自动包办公开发布的规则。helper 会提交 Apple 公证，owner 本轮直接要求完整发布已包括该阶段；只要求分析或工具修改时不提交。

- 发布任务仅碰独立源码 worktree、专用持久产物目录、外部发布配置和获准签名／公证 profile；一律不碰 owner 的 `/Applications/Vonvon Bot.app`、`~/.vonvon-bot`、`com.vonvon.bot.daemon`、bridge 和默认数据。
- 安装依赖和构建使用单条命令前的隔离 HOME；签名、公证、git、gh 使用正常账号。构建和打包仍须遵守单任务占用及文件删除硬规矩。
- 版本化对象准备并公网验证后，先展示版本、准确 SHA、公证 ID、最终哈希和 URL。**stable 确认绑定已展示候选：owner 在自己打开的 Codex App 会话里，看过版本、准确源码 SHA、产物和计划哈希后，可以回复“确认”“发布当前候选”或“发布到 stable”，不要求手抄 SHA。代理原样保存回复，以 --reviewed-plan 和准确计划哈希绑定该候选。确认只覆盖展示过的计划；版本、来源、字节或计划改变时重新展示并确认。代理转述、队列消息和预填确认不算 owner 的回复。**计划、工作流或其他代理转述也不算。COS/CDN 具体写入工具和命令亦须先准备供 owner 审阅；没有工具时不临场执行。
- Linux 服务端的签名 `stable` 清单和 `install.sh`、`uninstall.sh` 与 macOS/Windows 的 `stable` 同一道门，只由 `release-publish.mjs promote` 带同一个计划哈希和 owner 的确认一起切，排在 macOS、Windows 之后。服务端签名私钥只放在 `cos-server.json` 的 `updatePrivateKeyFile` 指的文件里（0600），不贴、不进仓库。
- 公证、上传与公网验证结果分别记录；对外输出（GitHub / Linear）遵守下文脱敏红线，绝不贴 Key ID、Issuer ID、Team ID、Apple ID 或 COS/R2 密钥。

---

## 5. 安全红线、环境隔离与本机操作规范

### 数据与环境隔离

- 严禁触碰 owner 日常自用的 `~/.vonvon-bot`、`com.vonvon.bot.daemon`、bridge 和 `/Applications/Vonvon Bot.app`（除非 owner 明确要求安装预览版到本机）。
- 隔离的 `HOME`、`VONVON_HOME`、userData 和 `VONVON_DESKTOP_TEST_HOME` **只写在单条被测命令前面**（例如 `HOME="$T/home" VONVON_HOME="$T/vh" npx vitest run`），不在 shell 中赋值或 `export`。`git`、`gh` 和签名/公证命令使用本机正常账号和钥匙串。
- 涉及 launchd / 装卸后台服务的测试命令，必须显式传入非 `$HOME/.vonvon-bot` 的 `VONVON_HOME`，确保任务名带数据目录哈希而不影响 owner 的 `com.vonvon.bot.daemon`。

### 文件删除硬规矩

- 临时目录只用 `T=$(mktemp -d)` 创建，只用 `rm -rf -- "${T:?}"` 删除，或删除刚在 `/tmp/` 下建出的明确字面路径。
- 严禁对 `$HOME`、`~`、`$PWD`、`$VONVON_HOME` 或任何可能为空、未设置、指向真实主目录的变量拼接路径执行 `rm`、`find -delete`、`find -exec rm` 或 `xargs rm`。

### Worktree 与本机并发约束

- 每个任务在独立 worktree 中运行；合入或验收结束后用 `git worktree remove` 清理，不手动复制 `node_modules`、`dist`、`build` 或 `release`。
- 本机 Mac 上 **Computer Use（`cua`）、测试 Bot 环境以及签名打包同一时间只给一个任务占用**，必须严格串行。
- 界面验收优先使用自动化测试或网页端控制；只有桌面外壳自身行为（窗口、停止/启动 daemon、托盘、菜单、系统弹窗）才使用 Codex Computer Use。飞书侧测试操作优先使用 `lark-cli`，不操作真实飞书客户端。
- 若因 Mac 锁屏或权限弹窗导致 Computer Use 失败，立即停止当前任务并在 Linear 标 `BLOCKED` 与 `needs-owner`，不盲目重试。

### 对外脱敏红线（Linear / GitHub / 文档 / 摘要）

- 不得粘贴任何凭据、令牌、密码、app secret、Key ID、Issuer ID、Team ID、Apple ID、COS/R2 SecretId/SecretKey、私钥、IP、设备名、群号/群名、飞书完整 ID 或带凭据的网址。
- 本机路径统一脱敏为 `/Users/<u>`，签名身份只写“Developer ID Application”。原始详细日志仅保存在本机隔离目录中。

### 资料目录约定

- 产品说明维护在 `docs/product.md`，技术方案或阶段计划可沉淀在 Linear Project Documents 或 `docs/plans/`。
- 调研记录放在 `docs/research/`；开始调研前先阅读 `docs/research/README.md`，避免重复调研。
