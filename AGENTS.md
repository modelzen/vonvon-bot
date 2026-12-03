# vonvon-bot 协作与开发规则

owner 2026-12-03 修订（在 2026-12-02 规则基础上升级为「Antigravity 单入口 + 本地 Codex CLI 零传话直调 + 极简 Linear 台账」模式）。本文是本仓库现行的协作、开发、验收、CI 与发布规则，完全取代此前基于人工跨窗口传话、双向轮询接力、Claude Code、JP-VPS、Paseo 及 GitHub `#322` / `#422` / `#436` 队列的旧流程。不得把过去某次验收或发布授权当作新改动的授权。

---

## 1. 协作分工（Antigravity 主控 × 本地 Codex CLI × 极简 Linear）

日常需求、架构设计、编码、跨模型独立审查、真机桌面验收与合入均以 **Antigravity 作为 owner 的单一交互入口**：由 Antigravity 直接调用本机 Codex CLI 完成独立审查与桌面 Computer Use 验收并自动闭环修复，不再需要 owner 在 Antigravity 与 Codex App 之间人工传话或开启双边轮询。Linear 工作区 `ClayZhang`（Team `CLA`）下的 **`Vonvon Bot`** Project（`P-CLA-1`）仅作为面向人类可读的极简需求与版本台账，不再使用 `codex-worker` 子代理、Claude Code 或远程 VPS。

| 参与方 | 使用模型 | 核心职责 |
| --- | --- | --- |
| **Antigravity（主控开发）** | Neon / Carbon | 前期产品/技术讨论与方案设计、维护极简 Linear 台账与设计文档、功能代码与单元测试开发、调用本机 Codex CLI 发起独立审查与真机验收、按打回项自修闭环直至 `PASS`、按需打包本地预览版供 owner 体验、CI 与合入 `dev`、版本筹备（汇总变更、起草 Release Notes、准备 `dev → main` 集成 PR）。 |
| **Codex CLI（本机 Mac 独立评审与 CUA 验收）** | sol / astra（只读沙箱） | 由 Antigravity 按精确 Commit SHA 通过只读隔离 worktree 与临时会话（`--ephemeral`）直接调用，承担跨模型独立 Code Review、自动化复核，以及涉及桌面外壳/托盘/菜单/系统弹窗/外部桌面应用的真实 macOS Computer Use 验收。**正式三平台构建/签名/公证/上传/切 `stable` 与官网发布仍由 owner 在 Codex App 会话中按第 4 节执行与亲口确认。** |
| **Owner** | — | 需求与产品决策、在 Antigravity 中完成本地体验确认（默认“先体验，再合入 `dev`”）、决定何时将 `dev` 提升至 `main`、在 Codex App 会话中亲口确认发布 `stable`。 |

### 代码主权与本地 Codex CLI 直调规范

- **单一写入方**：每个功能/修复分支原则上由 **Antigravity 单方开发和 push**；Antigravity 调用本机 Codex CLI 做独立审查与验收时，不交出开发 worktree 写权限，必须走只读隔离流程：
  1. 固定精确 **40 位 Head SHA**（已完成本地自测并提交）；
  2. 用 `T=$(mktemp -d)` 创建临时目录并检查每一步命令成功（`mktemp` 或 `git worktree add` 失败时立即中止，不继续调用），通过 `git worktree add --detach "$T/review" <目标SHA>` 检出只读验收副本，严禁让 Codex 在开发 worktree 中混读未提交改动；
     - **治理/规则 PR 防自审污染**：当待审改动涉及任意可被代理或 CI 加载的指令、配置或门禁路径（包括仓库根及任意子目录下的 `AGENTS.md`、`AGENTS.override.md`、`CLAUDE.md`，以及 `.codex/**`、`.claude/**`、`.agents/**`、`.github/**`）时，严禁以候选提交的 worktree 作为 Codex CLI 的 `-C` 工作目录；须检出受信任基线（`origin/dev` 或 `origin/main`）作为 `-C` 目录，并通过 `git diff <基线>...<完整Head-SHA>` 与 `git show <完整Head-SHA>:<path>` 仅把候选规则当作只读待审材料审查。
  3. 调用本机 Codex CLI（`codex`，若 `PATH` 未配置可使用 `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`）执行非交互式独立审查或真机验收，每轮使用位于隔离目录外、独立命名的 `$OUT` 保存回执：
     ```bash
     codex exec -C "$T/review" -s read-only --ephemeral -o "$OUT" "<审查与验收任务书>"
     ```
     - 默认使用 `-s read-only` 与 `--ephemeral`（只读沙箱且不持久化会话文件）；需要显式指定独立评审模型时附加 `-m <评审模型>`。**严禁**对临时验收目录使用 `--dangerously-bypass-approvals-and-sandbox` 或 `--trust`（避免持久化临时目录信任并放开沙箱外命令）。
     - 任务书须写明：**精确 40 位 Head SHA**、变更范围（如 `origin/dev...<Head-SHA>`）、受信任基线约束、验收清单（明确是否需要桌面 CUA）及结构化输出格式（`VERDICT: PASS | FAIL | BLOCKED`、`Verified SHA`、阻塞项/建议项与脱敏证据）。若任务要求桌面 CUA 而当前会话缺少桌面工具，必须明确返回 `BLOCKED`，不得跳过 CUA 给出 `PASS`。
     - 若本轮包含桌面 CUA 或本机体验验收，被测构建必须来自**对应精确 40 位 Head SHA 的干净检出**，并按实际运行形态绑定产物身份、在合入前再次复核一致：
       - **桌面应用（`.app`）验收**：任务书与回执同时记录精确 40 位源码 SHA 以及**实际启动的完整 `.app` 包文件清单摘要（digest/manifest）**；
       - **纯浏览器 / WebUI 验收**（由本地 daemon 直接托管构建后的 UI，不打 Electron 包）：记录精确 40 位源码 SHA 以及**实际运行的 daemon 与 UI 构建产物清单摘要**。
       - 凡验收后源码或上述被测产物清单摘要任一部分发生变化，既有 CUA 回执与 owner 体验确认同时失效，必须基于最新构建重新验证与确认。
  4. **零传话自修闭环**：仅当 Codex CLI 进程退出码为 `0` 且 `$OUT` 明确给出 `VERDICT: PASS` 与精确匹配的 40 位 `Verified SHA` 时才算本轮通过。若返回 `FAIL`，Antigravity 直接读取 `$OUT` 中的阻塞项，在开发 worktree 中修复、自测并提交新 SHA，清理旧隔离 worktree 后对新 SHA 使用新的 `$OUT` 再次调用 Codex CLI 复审。若遇产品/架构分歧、连续阻塞或本机锁屏/权限弹窗（`BLOCKED`），立即停下向 owner 汇报决策，不盲目死循环。
  5. **用完即清**：每轮验收结束后立即执行 `git worktree remove --force "$T/review"`，并按第 5 节文件删除硬规矩执行 `rm -rf -- "${T:?}"`（`$OUT` 回执保留在隔离目录外的本地日志路径）。
- **验收通道分工**：
  - 纯网页端 / WebUI / 浏览器交互优先由 Antigravity 用自动化测试或 `ego-browser` skill 完成，不占用 macOS 桌面 Computer Use。
  - 桌面外壳（窗口、托盘、菜单、daemon 启停、系统弹窗）或跨桌面应用真实视觉/操作验收，由 Antigravity 准备与当前 Head SHA 绑定的被测构建后，交由本机 Codex CLI 的桌面 Computer Use 严格串行验收。
  - Antigravity 的本地自测不能替代 Codex CLI 跨模型独立审查（除非满足第 2 节第 5 条的 owner 本地验收直通规则）。
- **Codex 直接改代码的例外**：仅当 owner 明确指定由 Codex 直接修复（例如本机本地验收即时修改或紧急热修）时，才由 Codex 从 `origin/dev`（紧急修复时从 `origin/main`）开独立 `codex/<主题>` 分支提交 PR，不向 Antigravity 正在开发中的分支直接 push。

### 极简 Linear 台账约定（Team `CLA` / Project `P-CLA-1`）

- **定位**：Linear 仅作为面向人类可读的需求池、设计沉淀、版本 Milestone 与发布台账，由 Antigravity 顺手维护；不再作为 Antigravity 与 Codex 之间的跨窗口传话板或定时轮询队列。
- **精简状态流转**：
  1. `Backlog`：需求池、产品讨论、技术设计与拆单（设计定稿写入 Linear Project Document）。
  2. `In Progress`：Antigravity 正在独立分支开发、自测与 Codex CLI 内部闭环审查验收中。
  3. `In Review`（可选，配合 `needs-owner`）：已完成 Codex CLI `PASS` 与必要本地预览，等待 owner 体验确认后合入 `dev`。
  4. `Done`（开发单）：已通过 `CI gate` 并按精确 Head SHA 合入 `dev`（记录 PR 链接与最终 SHA）；发版单（`release`）的 `Done` 条件以第 4 节三平台同步发布完成后为准。
- **精简标签**：
  - `needs-owner`：需 owner 体验确认、产品决策、扫码或授权。
  - `cua`：涉及桌面外壳、托盘、菜单、系统弹窗等，须由 Codex CLI Computer Use **严格串行**验收。
  - `webui`：纯网页端或 daemon/protocol，可用自动化测试或浏览器验收，不占用桌面 Computer Use。
  - `release`：版本升级与三平台发版筹备/执行单。
  - 旧跨窗口接力标签（`antigravity`、`codex-qa`、`changes-requested`）及双边定时轮询流程已废止，不再使用。
- **阅读体验**：面向人类阅读的需求背景、设计摘要、PR 链接与最终验收结论写在正文或简洁评论中；多轮 Codex CLI 原始审查日志保存在本机隔离目录，不刷屏污染 Linear。

---

## 2. 开发分支 → `dev` → `main` → 发布

### 分支、审查与合入规则

1. **日常开发面向 `dev`**：新功能、修复和流程调整，默认从最新 `origin/dev` 建独立分支（Antigravity 使用 `agy/<issue-key>-<主题>`，如 `agy/cla-12-tray-menu`；owner 明确交由 Codex 修改时使用 `codex/<主题>`），在隔离 worktree 中开发、自测。日常 PR 的目标是 `dev`；同步基线时 merge 最新 `dev`，不 force-push，不 rebase 已 push 的分支。未完成或暂不发布的功能留在开发分支。
2. **PR 粒度与审查**：一个 PR 对应一个完整的功能或修复，不人为按行数拆分；diff（不含 lockfile 与生成文件）超过约 1500 行时，按跨模块整体 + 分模块方式拆开审查；超过约 5000 行或审查者报告无法读完时，按可独立审查与验收的边界拆 PR。改动涉及子进程、并发、关闭或清理顺序、错误路径、macOS 原生代码、数据迁移或合入门禁（CI 与本规则）时，除常规跨模型独立审查外，需加做一轮多角度风险审查。
3. **多片功能集成分支（可选）**：当大功能必须拆成多片顺序开发时，可从最新 `origin/dev` 建 `agy/<功能>-integration`；各片 PR 以集成分支为目标（不触发 `dev` CI、不打 `frozen`），且中间切片的**分支名、提交信息、PR 标题与描述均不带可触发 Linear 自动关闭的 `CLA-xx` 编号或 closing 关键词**（例如切片分支命名为 `agy/<功能>-slice-1`；仅在已核实 Linear GitHub Integration 对集成分支配置了 `no action` 合并规则后才可放宽命名限制），各自完成审查后合入集成分支；全部完成后再统一开一个集成分支 → `dev` 的集成 PR（关联对应工单号），写齐独立审查结论并加 `frozen` 跑一次完整 CI。合入 `dev` 后再确认并记录工单 `Done`（若因联动被误标 `Done`，须以最终集成 PR 实际合入 `dev` 为准并及时修正）。
4. **合入 `dev` 条件（默认先体验再合入）**：完成必要自动化检查、Codex CLI 跨模型独立审查及本次需要的验收（涉及桌面应用或浏览器界面体验时，须由对应精确 40 位 Head SHA 的干净检出构建，桌面验收绑定完整启动 `.app` 包清单摘要、纯浏览器验收绑定实际托管的 daemon/UI 构建产物清单摘要，并在合入前复核一致），并解决评审线程、通过 `CI gate` 后，涉及用户可见行为的改动默认先交付 owner 本地体验确认（除非 owner 明确指示“验收通过直接合入 `dev`”），获确认后再在准确 Head SHA 上合入 `dev`。若确认后源码、被测产物清单摘要或可见行为任一部分再次变更，原有 CUA 回执与 owner 确认同时失效，须基于最新构建重新验证与确认。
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

- 严禁触碰 owner 日常自用的 `~/.vonvon-bot`、`com.vonvon.bot.daemon`、bridge 和 `/Applications/Vonvon Bot.app`（除非获得下文所述 owner 明确授权）。
- 默认本地预览与桌面验收一律使用**独立路径的打包产物**并在单条启动命令前显式传入隔离的 `VONVON_HOME` 与 `VONVON_DESKTOP_TEST_HOME`，严禁覆盖 `/Applications/Vonvon Bot.app` 或触碰生产 `~/.vonvon-bot` 与 `com.vonvon.bot.daemon`。
- 替换 `/Applications/Vonvon Bot.app` 前，必须先检查生产 LaunchAgent（`com.vonvon.bot.daemon`）的完整 `ProgramArguments`（同时核查可执行文件与 daemon 入口脚本指向）：若任一目标指向 `/Applications/Vonvon Bot.app` 内部路径或无法核验，覆盖安装该应用包会导致后续重启加载预览代码访问生产数据目录。因此，**仅当 owner 明确授权直接在其日常环境用预览版替换安装（并接受预览代码配合日常环境与守护进程运行）时**，才允许替换 `/Applications/Vonvon Bot.app`；替换前须确认原版本备份（如 `~/.vonvon-bot-app-backup-<原版本>`）完整存在，并使用 `packages/desktop/entitlements.plist` 与 Developer ID Application 签名打包。若 owner 未明确授权预览代码访问生产数据（或上述指向无法核验），则必须将预览 App 放在独立路径启动，不得替换 `/Applications/Vonvon Bot.app`。无论何种情况，均严禁改动 owner 其余生产 Bot 配置或测试清单之外的群组。
- 隔离的 `HOME`、`VONVON_HOME`、userData 和 `VONVON_DESKTOP_TEST_HOME` **只写在单条被测命令前面**（例如 `HOME="$T/home" VONVON_HOME="$T/vh" npx vitest run`），不在 shell 中赋值或 `export`。`git`、`gh` 和签名/公证命令使用本机正常账号和钥匙串。
- 涉及 launchd / 装卸后台服务的测试命令，必须显式传入非 `$HOME/.vonvon-bot` 的 `VONVON_HOME`，确保任务名带数据目录哈希而不影响 owner 的 `com.vonvon.bot.daemon`。

### 文件删除硬规矩

- 临时目录只用 `T=$(mktemp -d)` 创建，只用 `rm -rf -- "${T:?}"` 删除，或删除刚在 `/tmp/` 下建出的明确字面路径。
- 严禁对 `$HOME`、`~`、`$PWD`、`$VONVON_HOME` 或任何可能为空、未设置、指向真实主目录的变量拼接路径执行 `rm`、`find -delete`、`find -exec rm` 或 `xargs rm`。

### Worktree 与本机并发约束

- 每个任务在独立 worktree 中运行；合入或验收结束后用 `git worktree remove` 清理，不手动复制 `node_modules`、`dist`、`build` 或 `release`。
- 本机 Mac 上 **Computer Use（`cua`）、测试 Bot 环境以及签名打包同一时间只给一个任务占用**，必须严格串行。
- 界面验收优先使用自动化测试或 Antigravity 的 `ego-browser` skill；只有桌面外壳自身行为（窗口、停止/启动 daemon、托盘、菜单、系统弹窗）或跨桌面应用视觉/操作核验才调用本机 Codex CLI Computer Use。飞书侧测试操作优先使用 `lark-cli`，不操作真实飞书客户端。
- 若因 Mac 锁屏或权限弹窗导致 Computer Use 失败，立即停止当前验收并在对话中向 owner 报告阻塞（若有关联 Linear 工单同时标 `needs-owner`），不盲目重试。

### 对外脱敏红线（Linear / GitHub / 文档 / 摘要）

- 不得粘贴任何凭据、令牌、密码、app secret、Key ID、Issuer ID、Team ID、Apple ID、COS/R2 SecretId/SecretKey、私钥、IP、设备名、群号/群名、飞书完整 ID 或带凭据的网址。
- 本机路径统一脱敏为 `/Users/<u>`，签名身份只写“Developer ID Application”。原始详细日志仅保存在本机隔离目录中。

### 资料目录约定

- 产品说明维护在 `docs/product.md`，技术方案或阶段计划可沉淀在 Linear Project Documents 或 `docs/plans/`。
- 调研记录放在 `docs/research/`；开始调研前先阅读 `docs/research/README.md`，避免重复调研。
