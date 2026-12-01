# pi-auto-mode

[中文](#中文) | [English](#english)

---

## 中文

Pi 工具调用的自动审批扩展。默认放行常规开发操作，拦截高风险操作；按 `Alt+A` 可在自动审批（`auto`）、人工确认（`ask`）和关闭（`off`）模式之间切换。**它不是沙箱。**

### 安装

使用 Pi 1.7.0 和它支持的 Node.js 版本，在任意目录运行以下命令即可从 GitHub 安装扩展。

```sh
pi install git:github.com/Shouyupedia/pi-auto-mode
```

启动 Pi，或在已打开的 Pi 会话中运行 `/reload`。输入 `/auto-mode status` 可查看当前审批模式，确认扩展已加载。

如果已有本地源码，可在仓库根目录运行 `pi install "$PWD"` 安装，或运行 `pi -e ./src/index.ts --auto-mode auto` 单次试用。如需手动安装，请将 `src/` 下的全部文件复制到 `~/.pi/agent/extensions/pi-auto-mode/`。Pi 会直接加载 TypeScript 源码。

### 选择模式

按 `Alt+A` 循环切换模式，或运行 `/auto-mode auto`、`/auto-mode ask`、`/auto-mode off`。运行 `/auto-mode` 或 `/auto-mode status` 可查看当前模式、拦截计数、分类器模型与配置文件路径。模式状态会保存在会话中，启动时可通过 `--auto-mode <mode>` 覆盖已保存的模式。

| 模式 | 行为 |
| --- | --- |
| `auto`（默认） | 放行常规项目内写入、非敏感文件读取以及已识别的安全 Shell 命令（如 `git status`、`npm test`）。拦截已知高风险操作（如提权、大范围删除、强制推送、写入凭证文件）。将未识别或敏感操作交由分类器模型审查。 |
| `ask` | 放行 Pi 内置的 `read`、`grep`、`find`、`ls` 工具。其余工具调用在有交互 UI 时弹窗确认；无 UI 时直接拦截。 |
| `off` | 不应用扩展规则，由 Pi 自行处理工具调用。 |

在 `auto` 模式下，每次拦截都会发出警告、向代理说明原因，并在会话中记录审计条目（不发送给模型）。达到连续或总拦截上限后，若当前环境支持交互 UI，下一次本应拦截的调用会改为弹窗询问用户是否放行。

### 配置扩展

在 Pi 代理目录创建 `auto-mode.json`（通常为 `~/.pi/agent/auto-mode.json`），所有字段均为可选。省略 `classifierModel` 时默认使用当前 Pi 模型：

```json
{
  "defaultMode": "auto",
  "classifierTimeoutMs": 30000,
  "allow": [{ "tool": "bash", "pattern": "^docker compose ps$" }],
  "deny": [{ "tool": "write", "pattern": "migrations/" }],
  "maxConsecutiveDenials": 3,
  "maxTotalDenials": 20
}
```

受信任项目的 `.pi/auto-mode.json` 仅允许追加 `deny` 规则。在 `auto` 模式下，规则判定顺序为：`deny` 规则 -> 内置硬拦截 -> `allow` 规则 -> 其余内置规则与分类器模型。因此，`allow` 规则无法覆盖内置硬拦截（例如 `{"pattern": "^docker compose ps\\b"}` 仍会拦截 `docker compose ps; rm -rf ~`）。规则按精确工具名匹配，并使用 JavaScript 正则表达式匹配 Shell 命令、文件路径或其他工具的 JSON 参数。无效的配置文件会报错，并在该文件上回退为默认配置。

敏感与凭证路径包括：`.env*`、Shell 启动文件、`/etc/shadow`、`.pgpass`、`.my.cnf`、`.terraformrc`、Shell/REPL 历史文件（`*_history`），以及 `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`~/.docker/config.json`、`~/.config/gh`、`~/.config/gcloud`、`~/.config/hub` 下的文件与私钥文件（`id_rsa`、`id_ed25519`、`id_ecdsa`、`id_dsa`、`*.pem`、`*.key`）。读取这些路径会送交审查；路径或工作目录解析为主目录、`/` 或包含凭证位置的目录的递归读取（`grep -r`、`rg`、`find`、`tree`、`du`、`diff -r`、`ls -R`、`git diff`）同样会送交审查；`git diff --no-index` 始终送交审查。

### 局限性

本扩展是护栏（guardrail），而非沙箱。Shell 规则基于模式匹配而非完整脚本解释，路径检查为词法检查（不解析符号链接）。带显式选项列表的读取与开发命令（如 `rg`、`grep`、`sort`、`pytest`、`go`）在遇到未识别选项或可执行外部程序的标志（如 `rg --hostname-bin`、`rg --search-zip`）时会送交审查。白名单中的构建与测试命令可能会执行项目代码，请仅在受信任项目中使用，并对不可信代码配合操作系统级隔离。

当前规则存在两项已知限制：
1. 在项目根目录执行递归读取（如 `grep -r '' .` 或 `rg -uu '' .`）会扫描到项目自身的 `.env*` 文件，因为递归检查仅针对包含主目录、`/etc` 或凭证位置的目录；搜索项目时请显式排除 `.env*`（例如 `--exclude='.env*'` 或 `-g '!.env*'`）。
2. 部分开发命令可能接收项目外的操作数（如 `pytest /tmp/x_test.py` 或 `npx tsc ../x.ts`）。

需要审查的调用会将当前工作目录、最多 5 条最近的用户文本消息以及待审批的工具调用发送给分类器模型。扩展会截断过长输入，并排除助手消息与工具输出，但仍请勿在提示词或工具参数中放入密钥。同一会话内完全相同的调用会复用分类器结果。分类器出错或超时会拦截调用，除非已达到拦截上限且用户通过 UI 弹窗批准。

---

## English

An automatic tool-approval guardrail extension for Pi. By default it allows routine development operations and blocks high-risk actions; press `Alt+A` to cycle between `auto`, `ask`, and `off` modes. **It is not a sandbox.**

### Install

With Pi 1.7.0 and a Node.js version it supports, run this command from any directory to install the extension from GitHub.

```sh
pi install git:github.com/Shouyupedia/pi-auto-mode
```

Start Pi, or run `/reload` in an open Pi session. Enter `/auto-mode status` to see the current approval mode and confirm the extension loaded.

If you have a local checkout, run `pi install "$PWD"` from the repository root to install it, or run `pi -e ./src/index.ts --auto-mode auto` to try it for one invocation. For manual installation, copy the contents of `src/` to `~/.pi/agent/extensions/pi-auto-mode/`. Pi loads the TypeScript sources directly.

### Choose a mode

Press `Alt+A` to cycle through the modes, or run `/auto-mode auto`, `/auto-mode ask`, or `/auto-mode off`. Run `/auto-mode` or `/auto-mode status` to see the mode, denial counts, classifier model, and config paths. The mode is saved in the session. `--auto-mode <mode>` overrides the saved mode at startup.

| Mode | Behavior |
| --- | --- |
| `auto` (default) | Allows ordinary project writes, non-secret file reads, and recognized shell commands such as `git status` and `npm test`. Blocks known high-risk actions, such as privilege escalation, broad deletion, force pushes, and credential file writes. Sends unrecognized or sensitive actions to a classifier. |
| `ask` | Allows Pi's built-in `read`, `grep`, `find`, and `ls` tools. Asks before other calls; without a dialog-capable UI, blocks them. |
| `off` | Leaves tool calls to Pi; no extension rules apply. |

Auto mode warns on blocks, tells the agent why, and records the reason in the session without sending the audit entry to the model. Once a denial limit is reached, the next would-be block asks the user instead, if a UI is available.

### Configure the extension

Create `auto-mode.json` in your Pi agent directory (usually `~/.pi/agent/auto-mode.json`). All fields are optional. Omit `classifierModel` to use the current Pi model.

```json
{
  "defaultMode": "auto",
  "classifierTimeoutMs": 30000,
  "allow": [{ "tool": "bash", "pattern": "^docker compose ps$" }],
  "deny": [{ "tool": "write", "pattern": "migrations/" }],
  "maxConsecutiveDenials": 3,
  "maxTotalDenials": 20
}
```

A trusted project's `.pi/auto-mode.json` can only add `deny` rules. In `auto`, deny rules are checked first, then built-in hard blocks, then allow rules, then the remaining built-in rules and the classifier. An allow rule therefore cannot override a hard block: `{"pattern": "^docker compose ps\\b"}` still blocks `docker compose ps; rm -rf ~`. Rules match the exact tool name and test a JavaScript regular expression against the shell command, file path, or JSON arguments of other tools. Invalid config files produce an error and use defaults for that file.

Secret and credential paths include `.env*`, shell startup files, `/etc/shadow`, `.pgpass`, `.my.cnf`, `.terraformrc`, shell and REPL histories (`*_history`), and anything under `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker/config.json`, `~/.config/gh`, `~/.config/gcloud`, or `~/.config/hub`, plus private key files (`id_rsa`, `id_ed25519`, `id_ecdsa`, `id_dsa`, `*.pem`, `*.key`). Reads of these paths go to review. So do recursive reads (`grep -r`, `rg`, `find`, `tree`, `du`, `diff -r`, `ls -R`, `git diff`) whose path, or working directory, resolves to the home directory, `/`, or any directory containing a credential location; `git diff --no-index` is always reviewed.

### Limitations

This is a guardrail, not a sandbox. Shell rules inspect patterns rather than interpreting scripts, and path checks are lexical (they don't follow symlinks). Read and dev commands with explicit option lists (such as `rg`, `grep`, `sort`, `pytest`, and `go`) send unrecognized or program-running flags (such as `rg --hostname-bin` or `rg --search-zip`) to review. Allowlisted build and test commands may run project code. Use trusted projects and OS-level isolation for untrusted code.

Two limits apply to the current rules. A recursive read rooted at the project directory, such as `grep -r '' .` or `rg -uu '' .`, includes the project's own `.env*` files, because the recursive check only covers directories that contain the home directory, `/etc`, or a credential location; exclude `.env*` explicitly when searching the project (for example, `--exclude='.env*'` or `-g '!.env*'`). Dev commands may also take operands outside the project, such as `pytest /tmp/x_test.py` or `npx tsc ../x.ts`.

For calls that need review, Pi sends the working directory, up to five recent user messages (text only), and the pending tool call to the classifier model. The extension truncates long inputs and excludes assistant messages and tool results. Do not put secrets in prompts or tool arguments. Identical calls reuse classifier decisions within a session. Classifier errors and timeouts block the call unless the denial-limit fallback is available and the user approves it.
