# DeepSeek Harness for VS Code

一个零依赖的 VS Code 扩展，把 **DeepSeek Harness (DSH)** 接入 VS Code 的两种形态：

1. **忠实窗口**：把 DSH 的 Web GUI 原样内嵌到 VS Code 侧边栏 / 辅助侧边栏 / 编辑器标签页，自动检测、启动 DSH 服务——不注入脚本、不改写界面、不拦截交互，不影响你对 DSH 的页面组织、第三方插件装配等任何二次开发行为；
2. **Copilot 桥接（v0.7.13 起）**：把 DSH 注册为 VS Code 聊天模型——模型选择器里出现 **DeepSeek Harness 下属模型** 条目（`DSH (DeepSeek Harness)` 跟随 DSH 设置里的默认模型，其余条目固定对应 DeepSeek 官方现役模型，条目名随 DeepSeek 模型版本更新），选中即可在 Copilot Chat 里借助 DSH 强大的任务编排与工具调用能力解题。

> **Copilot 桥接不影响「忠实窗口」形态**——它只是为便捷编程而做的功能提升；你不选这些模型条目时，一切与没有桥接功能时完全一样。

如果喜欢本扩展请转至 [Deepseek-Harness-for-VS-Code](https://github.com/Vithrive/Deepseek-Harness-for-VS-Code) 星标助力；对 Chrome Extension 有需求也请关注 [Deepseek-Harness-for-Chrome](https://github.com/Vithrive/Deepseek-Harness-for-Chrome)。

> **版本适配**：本扩展 **v0.8.34 起**适配 **dsh v0.1.2-rc.1 及以上版本**——自动完成该版本起新增的 Web 浏览器认证（扩展受管认证代理，面板与 Copilot 桥接全程免登录、免打扰，详见下文「dsh web 浏览器认证」）；同时**向下兼容**未启用认证的旧版 dsh（启动参数探测、RPC 端点新旧格式自动回退）。**1.0.0 起**同步适配 **dsh 0.2.x** 的回答事件通道（`assistant/message`，旧的 `assistant/chunk` 仍兼容），并跟随 DeepSeek 现役模型（`deepseek-flash` = V4.1-Flash、`deepseek-v4-pro`）。

> 完整变更记录（含测试与验证细节）见 [CHANGELOG.md](./CHANGELOG.md)。

## 🙏 致谢

- [Pelapis](https://github.com/Pelapis)——贡献 macOS 面板剪贴板快捷键修复并迭代收敛作用域（内置插件 `dsh-webview-clipboard`，PR #11、#14）。
- [curtainsmall](https://github.com/curtainsmall)——修复面板 iframe 非整数倍缩放的整页模糊（改用 CSS zoom，PR #10）。
- [anupamme](https://github.com/anupamme)——报告工作区设置注入面，推动子进程调用安全加固（PR #12）。

---

## 🚀 快速安装

- **Marketplace**：在 VS Code 扩展市场搜索 **DeepSeek Harness for VSCode** 一键安装（[Marketplace 页面](https://marketplace.visualstudio.com/items?itemName=vithrive.deepseek-harness-vscode)）。
- **.vsix**：从 [GitHub Releases](https://github.com/Vithrive/Deepseek-Harness-for-VS-Code/releases/latest) 下载 `deepseek-harness-vscode-<版本>.vsix`，然后：

  ```bash
  code --install-extension deepseek-harness-vscode-<版本>.vsix
  ```

  或在 VS Code 中：`Ctrl+Shift+P` → `Extensions: Install from VSIX...`。

安装后 `Ctrl+Shift+P` → `Reload Window`。打开面板时扩展会自动检测并启动 DSH（未安装会提示并代为执行 `npm install -g @deepseek-ai/dsh`）；如果装的是**官网 Windows 桌面版**，扩展会直接用它自带的内置 CLI 启动，**不需要 npm / Node**（见下节）。

### 官网 Windows 桌面版（自动支持）

从 [官网](https://deepseek.com) 下载安装的 **DeepSeek Harness Windows 桌面版**是 Electron 应用，DSH 运行时内嵌在 `app.asar` 里、`dsh` 也不在 PATH 上，所以早期版本会把它误判成「未安装」。现在扩展会自动识别：

- **安装位置**：优先读注册表卸载项的 `InstallLocation`（`HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall`，兼容机器级安装；**支持自定义安装目录**，如 `E:\DSH`——先按卸载项找到命中子键，再逐个子键读 `InstallLocation`，缺失时从 `DisplayIcon` / `UninstallString` 反推），再兜底常见的 `%LOCALAPPDATA%\Programs\DeepSeek Harness` 等目录；
- **启动方式**：用桌面版自带的内置 CLI `<安装目录>\resources\runtime\cli\bin\dsh.cmd` 起一个 `dsh web` 实例（默认端口仍是 `dshPanel.port` = 3080），走的仍是 **web profile**——扩展的全部配套插件（`dsh-drop-caret`、剪贴板、文件链接、布局/工作区/快捷键/外链等）照常安装并生效；
- **认证**：桌面版 CLI 打印的启动链接里同样带令牌，扩展受管认证代理照旧无感完成浏览器认证；
- **与桌面 App 的关系**：桌面 App 自己的后端固定为 `127.0.0.1:19387` + `desktop` profile，且带浏览器认证（令牌只经 Electron IPC 下发，外部无法复用），因此面板**不接管**桌面 App 正在运行的那个实例，而是用同一个 `~/.dsh` 起一个独立的 web 实例：**会话与凭据共享，插件/界面设置各自独立**——同一个会话在 App 与 VS Code 面板里都能看到；
- **检测顺序**：`dshPanel.dshCommand`（或 PATH 上的 `dsh`）→ 桌面版内置 CLI → `npx` 缓存；也可把 `dshPanel.dshCommand` 直接填成内置 CLI 的完整路径来强制指定。

---

## 🪟 忠实窗口（面板）

- 把 DSH Web GUI 原样内嵌到侧边栏 / 辅助侧边栏 / **编辑器标签页**（标签页可 Pin 住；与侧边栏「单活动视图」自动让位，规避 DSH 前端 webview 单实例限制）；
- **自动检测 / 自动启动 / 自动安装** dsh，服务就绪后再渲染，避免白屏；
- **工作区自动对接**：以 VS Code 当前工作区启动 dsh 并注册到 DSH 工作区列表（幂等，不覆盖你在 DSH 里的手动选择）；
- **远程支持**：Remote-SSH / Dev Containers 下运行于服务器端，自动检测安装服务器端 dsh、经端口转发把面板接入本地 VS Code；
- 面板按钮：刷新（不打断运行中的任务）/ 重启 dsh web / 在浏览器中打开；字号跟随 `editor.fontSize` 等比缩放（CSS zoom 实现，非整数倍缩放同样清晰）；
- **发送选中内容 / 拖放文件到 DSH 对话框**（自动安装配套插件 `dsh-drop-caret`）：把文件、文件夹、代码段以 `路径:行号` 引用精确插入对话框光标处——**从 VS Code 资源管理器拖拽直接引用源文件本身**（不产生副本）；从系统文件管理器拖入时浏览器无法取得真实路径，此时才回退为工作区 `.dsh-drop/` 下的内容快照。点击 DSH 对话中的外链按 `dshPanel.externalLinkAction` 打开（自动安装配套插件 `dsh-vscode-open-external`）。
- **面板内剪贴板修复（自动安装配套插件 `dsh-webview-clipboard`；v1.0.6 起覆盖复制按钮）**：
  - **复制按钮（全平台）**：DSH 代码块 / 消息上的「复制」走 `navigator.clipboard.writeText`，而 VS Code 的权限策略会拒绝 webview 内层跨源 iframe（[microsoft/vscode#182642](https://github.com/microsoft/vscode/issues/182642)），按钮直接失败且 DSH 不会回退。插件改为「原生 → 宿主 `vscode.env.clipboard` → `execCommand`」三级回退；仅面板内嵌时接管，系统浏览器直接打开 DSH 行为不变。
  - **macOS 快捷键**：⌘C/⌘V/⌘X 在跨源 iframe 内嵌时原生默认动作不会发生，插件拦截三键并经 `execCommand` 显式执行；仅 macOS + 被内嵌时启用。
- **点击对话里的工作区文件/文件夹链接 → 在 VS Code 资源管理器中定位并打开（自动安装配套插件 `dsh-vscode-file-links`，v0.8.46 起）**：模型回答里的 `src/a.ts`、`docs/` 这类工作区相对路径链接，原本点击后会在 DSH 侧边栏打开；现在在面板内点击会改为在本窗口的**资源管理器**中定位并打开（文件同时打开编辑器，文件夹仅定位）。**前提**：目标必须位于当前 VS Code 打开的工作区内且真实存在——不满足时自动回落到原来的 DSH 侧边栏行为，绝不出现「点了没反应」。详见下文专节。
- **隐藏 DSH 左侧栏（v1.0.1 起）**：面板顶部工具条上的按钮可在「隐藏 / 显示 DSH 左侧栏」之间切换，窄面板（<1024px，如侧边栏、底部面板）默认隐藏，让对话区占满宽度；隐藏只靠父容器视口裁剪实现，**不往 DSH 页面里注入任何东西**。详见下文专节。
- **配套插件防静默清理**：内置插件同时写入 profile 的 `vendor/` 与 `node_modules/` 两份副本，并在 profile `package.json` 里声明 `file:./vendor/<name>` 依赖——`dsh plugin` 的 pnpm 不会再把它们当多余包清进 `.ignored` 导致文件链接/剪贴板/外链桥悄悄失效；任一侧缺失或版本不符都会在打开面板时自动重建，并提示「重启 dsh web」。
- **官网 Windows 桌面版启动**：自动从注册表 / 常见默认目录定位桌面版内置 CLI，按 `dshPanel.dshCommand` → 桌面版 CLI → `npx` 的顺序启动，不需要 PATH / npm / Node；桌面版起的实例仍是 web profile，会话与凭据共享（同一个 `~/.dsh`）。
- **Remote-SSH / Dev Containers 受管认证代理**：真远程下按「`dshPanel.url` 是否回环」判定代理可用，面板经 `asExternalUri` 转发加载；远程模式只放行已转发 authority 的请求，扩展自身请求带一次性密钥头。新增 `dshPanel.remoteAuthProxy`（默认 `true`），多用户共享服务器建议关闭。
- **面板内外链改用系统浏览器或 VS Code 内置浏览器（自动安装配套插件 `dsh-vscode-open-external`，0.2.0 起）**：VS Code webview 的 sandbox 没有 `allow-popups`，DSH 页面里的 `<a target="_blank">`、Ctrl/Cmd/Shift+点击、中键以前「点了没反应」。插件在页面内只识别**新窗口/新标签意图**，经 webview 中继交给宿主，按 `dshPanel.externalLinkAction` 用系统浏览器或 VS Code 内置浏览器（Simple Browser / 浏览器视图）打开；DSH 自己接管的点击（聊天「在侧栏打开」）不受影响，登录授权页固定系统浏览器。`dshPanel.installOpenExternalPlugin`（默认 `true`）可整体关闭安装；只想关 `<a>` 点击桥请用 `dshPanel.externalLinkAction=off`。

### 使用示例：发送选中内容到对话框

拖拽 / 右键发送是 `dsh-drop-caret` 最常用的能力，操作如下：

1. 在 VS Code 中**框选住代码块 / 文字块**；
2. **右键**，点击 **「DeepSeek Harness: 发送选中内容到对话框」**：

   ![右键菜单：发送选中内容到对话框](media/send-selection-menu.png)
3. 代码块所在行数的链接（`路径:起始行-结束行`）就会被发送到对话框，插入在当前光标位置：

   ![发送结果出现在 DSH 对话框中](media/send-selection-result.png)
4. 在 DSH 里直接发送消息即可，模型可通过引用精确定位到代码块所在文件与行号。

> 同样地，也可以把文件 / 文件夹从系统文件管理器或 VS Code 资源管理器**直接拖进**对话框，插入位置同样是拖放点对应的光标位置。

### 面板相关配置

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `dshPanel.url` | `http://127.0.0.1:3080` | 面板连接的 DSH 地址。Remote-SSH 下在「远程」设置中填写服务器端地址；它与自动启动的 `dshPanel.port` 独立 |
| `dshPanel.host` / `dshPanel.port` | `127.0.0.1` / `3080` | 自动启动时绑定的主机与端口 |
| `dshPanel.autoStart` | `true` | 未运行时是否自动启动 dsh |
| `dshPanel.autoRegisterWorkspace` | `true` | 是否把当前工作区登记到 DSH 工作区列表（幂等；只登记，不改变 DSH 当前选中的工作区） |
| `dshPanel.pinWorkspaceToVSCode` | `true` | 面板打开时把 DSH 当前工作区切到 VS Code 正在打开的文件夹（自动安装配套插件 `dsh-vscode-workspace`）；已在该工作区时不动，关闭后不安装插件、不切换 |
| `dshPanel.autoInstallDsh` | `true` | 检测到当前环境（含远程服务器）未安装 dsh 时，是否提示并代为安装（npm install -g @deepseek-ai/dsh）。注：官网 Windows 桌面版会被自动识别，不会走到这里 |
| `dshPanel.dshCommand` | `dsh` | dsh 命令（默认从 PATH 解析；未找到时自动尝试官网 Windows 桌面版内置 CLI 与 npx。如需强制指定完整路径，例如 `C:\Users\you\AppData\Roaming\npm\dsh.cmd` 或 `<桌面版安装目录>\resources\runtime\cli\bin\dsh.cmd`） |
| `dshPanel.killOnDispose` | `true` | 扩展停用时是否结束它启动的 dsh |
| `dshPanel.openSystemBrowser` | `false` | 扩展启动 dsh 时是否保留弹系统浏览器的旧行为 |
| `dshPanel.installClipboardPlugin` | `true` | 自动安装内置 `dsh-webview-clipboard` 插件（面板内复制按钮走宿主剪贴板；macOS 额外修复 ⌘C/⌘V/⌘X）。怀疑影响 dsh web 启动时可关闭对比；关闭后复制按钮恢复 DSH 原生行为 |
| `dshPanel.installOpenExternalPlugin` | `true` | 自动安装内置 `dsh-vscode-open-external` 插件（外链/登录桥）：面板内 `window.open`（典型：DeepSeek 账号登录授权页）与 `<a>` 新窗口/新标签点击交给宿主。关闭后插件不安装/不更新；只想关 `<a>` 点击桥请用 `dshPanel.externalLinkAction=off` |
| `dshPanel.externalLinkAction` | `systemBrowser` | 面板内 `<a target="_blank">` / Ctrl/Cmd/Shift+点击 / 中键外链的打开方式：`systemBrowser` 系统默认浏览器（Remote-WSL / Remote-SSH 下由客户端打开）/ `vscodeBrowser` VS Code 内置浏览器（Simple Browser / 浏览器视图）/ `off` 不接管（保持 DSH 当前行为；`window.open` 登录/新标签链路不变）。DSH 自己接管的点击（聊天「在侧栏打开」）与 `target="_self"` 不受影响；修改即时生效，不重载面板 |
| `dshPanel.remoteAuthProxy` | `true` | Remote-SSH / Dev Containers 等真远程窗口下是否启用受管认证代理（默认启用）；代理只监听服务器回环，多用户共享服务器建议关闭，关闭后面板会给出浏览器认证引导 |
| `dshPanel.workspaceFileLinkAction` | `revealAndOpen` | 对话里工作区文件/文件夹链接的点击行为（同时覆盖 `button.fileLink` 按钮与普通 `<a href>` 本地路径链接）：`revealAndOpen` 资源管理器定位并打开 / `diffAndOpen` 定位 + 展示变更（并排 diff，工作区外的文件也能看该轮变更，见下节）/ `revealOnly` 仅定位 / `off` 不接管（保持 DSH 侧边栏打开，也不安装配套插件） |
| `dshPanel.outOfWorkspaceFileAccess` | `false` | 是否把**工作区外**文件也交给 VS Code。默认 `false`（工作区外链接取不到轮级记录时保持 DSH 侧栏打开）。DSH 的轮级变更记录只在进程内存，**重启 dsh web 后旧轮次就没有数据**；开启后按「轮级 → 与 git `HEAD` 的差异 → 直接打开」降级，等价于把模型给的任意路径交给编辑器，请自行权衡 |
| `dshPanel.dshSidebar` | `auto` | DSH 左侧栏显示策略：`auto` 窄面板（<1024px）自动隐藏、宽面板显示 / `show` 始终显示（等同关闭本能力）/ `hide` 始终隐藏；顶部工具条可随时手动切换，修改本配置会清除手动切换 |
| `dshPanel.debugLogToFile` | `false` | **把调试日志写入文件**（默认关闭）：开启后侧栏诊断（页面侧 + 面板侧时间线）、手动显示/隐藏、策略变更、插件安装变化等事件追加到本扩展的全局存储目录 `<globalStorage>/logs/dsh-vscode-debug.log`（便携版即 `data/user-data/User/globalStorage/vithrive.deepseek-harness-vscode/logs/`；从旧版本升级会把 `~/.dsh-debug` 的历史日志复制一次），超过 2MB 自动轮转为 `.log.1`（只留一份）。落盘前统一脱敏（不含 token/对话内容）。排查完记得关掉；用命令「DeepSeek Harness: 打开调试日志」可直接打开该文件 |
| `dshPanel.forwardVSCodeKeys` | `true` | 面板内焦点时转发 VS Code 快捷键（自动安装配套插件 `dsh-vscode-keys`）。转发前先查 DSH 自己的键位表，命中即让位，不会抢 DSH 的快捷键；关闭后不安装插件、不监听按键，行为与本能力不存在时完全一致 |
| `dshPanel.forwardKeybindings` | `{}` | 在默认转发表之上增删按键：值写命令 id 表示转发（也可覆盖默认），写 `false` 表示永不拦截。不支持两段式（`ctrl+k ctrl+s`）；无修饰键的单键不会被拦截（会破坏输入框） |
| `dshPanel.focusReleaseKey` | `F6` | 把焦点交还 VS Code 的按键。按下后可使用任意自定义键位与两段式快捷键，办完事按 `Ctrl+Shift+J`（macOS `⇧⌘J`）直接跳回输入框；置空字符串可关闭（不影响快捷键转发） |
| `dshPanel.focusInputEnabled` | `true` | 是否为「聚焦 DSH 输入框」提供默认键位 `Ctrl+Shift+J`（macOS `⇧⌘J`）。关闭后该组合彻底不生效（不占用你的按键），命令本身仍可在命令面板调用；换组合请在「键盘快捷方式」里搜 `dshPanel.focusInput` |
| `dshPanel.locale` | `auto` | **界面文案语言**（中英双语）：`auto` 跟随 VS Code 显示语言——显示语言是中文（`zh-cn`/`zh-tw`/`zh-Hans`…）就显示中文，其它语言一律显示英文；`zh` / `en` 强制单语，改完下一条提示即生效。只影响本扩展自己的文案（通知、状态栏、面板工具条、设置说明、命令标题），不改 DSH 页面本身的语言 |

**中英双语界面**：上面这条 `dshPanel.locale` 决定扩展**运行时文案**（通知、状态栏、面板工具条与错误页、QuickPick、进度提示、模型选择器条目说明）的语言——中文环境显示中文（与历史版本逐字节一致），其它环境显示英文；`auto` 下改 VS Code 显示语言立即跟随。插件上报给宿主的失败原因走机器码（`reasonCode`）由宿主本地化，旧版插件的原始原因文本也会原样透传、不会丢提示。少数**序列化格式标记**（`用户：`、`【文件引用】` 等）是扩展与 Copilot/DSH 之间读回匹配的协议，按数据格式处理、保持语言稳定。

**命令菜单与设置页说明不归本设置管**：它们来自扩展清单（`package.json` 的 `%key%` + `package.nls*.json`），由 VS Code 在加载扩展时按**显示语言**解析，没有「按扩展设置在运行时换语言」的口子。想让右键菜单、命令面板标题、设置描述也变英文，用 `Ctrl+Shift+P` → `Configure Display Language` 把显示语言切成 English（Reload 生效）——此时 `auto` 下运行时提示也自动是英文，全界面一致。`dshPanel.locale` 与显示语言被拧开（例如显示语言中文 + `dshPanel.locale=en`）会出现「提示英文、菜单中文」的混排，扩展会**弹一次**提示说明原因与统一办法。

### 面板内外部链接怎么打开（v1.1.0 起）

DSH 被以跨源 iframe 嵌进 VS Code webview 时，webview 的 sandbox 不允许弹窗：`window.open`、
`<a target="_blank">`、Ctrl/Cmd/Shift+点击、中键都可能「点了没反应」。内置插件
`dsh-vscode-open-external` 0.2.0 起补齐这一层：

| 点击 | 行为 |
| --- | --- |
| 聊天里 DSH 自己接管的普通左键（「在侧栏打开」） | 保持 DSH 行为，不抢 |
| `<a target="_blank">`（设置页、插件市场、工具结果等） | 按 `dshPanel.externalLinkAction` |
| Ctrl/Cmd/Shift + 左键、中键（链接本身须是新窗口目标，如 `_blank`） | 按 `dshPanel.externalLinkAction` |
| 登录 DeepSeek 账号的授权页 | 固定系统浏览器 |
| `target="_self"` / 同源 / `#hash` / download / 非 http(s) | 保持原行为，不接管 |

- `systemBrowser`（默认）：系统默认浏览器；Remote-SSH / WSL 下由客户端浏览器打开。
- `vscodeBrowser`：VS Code 内置浏览器（Simple Browser / 浏览器视图）新标签页；命令不可用时状态栏
  提示一次并回退系统浏览器。
- `off`：不接管 `<a>` 点击，保持现状；`window.open` 的登录/新标签链路不变。

设置修改即时生效，不重载 iframe（对话与输入不丢）。若刚更新扩展，需要点面板顶部
「重启 dsh web」让新的页面插件生效。

### 面板内快捷键转发（v1.0.6 起）

焦点在面板里时，按键只落在 DSH 页面内，不会冒泡给 VS Code（跨源 iframe 的限制，
[microsoft/vscode#65452](https://github.com/microsoft/vscode/issues/65452)）。本扩展在 DSH 页面内装一个
只读监听插件，把下面这些**工作台级**快捷键转给 VS Code 执行：

| 组合（`mod` = macOS 的 ⌘ / 其它平台的 Ctrl） | 动作 |
| --- | --- |
| `mod+Shift+P` / `F1` | 命令面板 |
| `mod+P` | 快速打开 |
| `mod+Shift+E` / `mod+Shift+G` / `mod+Shift+X` / `mod+Shift+D` | 资源管理器 / 源代码管理 / 扩展 / 调试 |
| `mod+B` / `mod+J` | 侧边栏 / 面板开关（侧边栏模式下会隐藏 DSH 面板本身） |
| `mod+,` | 设置 |
| `mod+Shift+F` / `mod+Shift+O` | 全局搜索 / 打开文件 |
| `mod+\`` | 终端 |
| `F6` | 把焦点交还 VS Code（之后可用任意键位，含两段式） |

**与 DSH 的冲突怎么处理**：插件每次按键前都会读 DSH 自己的快捷键表（`shortcuts` 服务，含你改绑后的结果），
命中就让位——所以 DSH 用着的键永远不会被抢（典型：`Ctrl/Cmd+Shift+F` 仍是 DSH 的 fork 会话，
`Ctrl/Cmd+\`` 仍是 DSH 的终端）。想把这些键拿回来：在 DSH 的快捷键面板（`Ctrl/Cmd+/`）里把对应命令改绑到别的组合，
改完立即生效，不需要重启。

**自己加/删按键**：执行命令 `DeepSeek Harness: 查看快捷键转发`，能看到「生效中 / 已禁用 / 因 DSH 占用而让位」
三类清单，并可直接添加或禁用（写入用户设置，立即生效）。也可以手写：

```jsonc
"dshPanel.forwardKeybindings": {
  "ctrl+shift+y": "workbench.action.togglePanel",  // 新增或覆盖
  "ctrl+shift+f": false                            // 永不拦截
}
```

键名 = 修饰键（`mod`/`ctrl`/`meta`/`alt`/`shift`）+ 一个主键（字母、数字、`f1`–`f24`，或 `backquote`、
`comma` 这类 code 名）；必须带修饰键，不支持两段式。命令 id 可在命令面板里右键「复制命令 ID」获得。

**从编辑器跳回输入框**：`Ctrl+Shift+J`（macOS `⇧⌘J`）或命令 `DeepSeek Harness: 聚焦 DSH 输入框`——
面板未打开时会先打开它（用 VS Code 的视图级命令 `<view id>.focus`，容器命令在部分环境只 resolve 不切换），
然后把光标直接放进 DSH 的输入框（光标停在草稿末尾）。与 `F6` 正好一出一进：
`F6` 出去用 VS Code 的任意键位，`Ctrl+Shift+J` 回来接着写。
- 不想占用这个组合：`dshPanel.focusInputEnabled = false`（键位彻底失效，不阻塞你另绑的键）；
- 想换成别的组合：去「键盘快捷方式」搜 `dshPanel.focusInput` 改——扩展不支持动态注册键位，
  所以改键走 VS Code 自己的 UI（也可以从「查看快捷键转发」菜单里一键打开）。
- **选组合的两个坑**（真机踩过）：
  1. `Ctrl+Alt+D` 这类组合会被 Linux 桌面当「显示桌面」抢走；
  2. **带 `Alt` 的组合在底部面板（终端）里会被当作 AltGr 字符输入**，按键进不到 workbench。
  所以默认用了不带 Alt 的 `Ctrl+Shift+J`。自己改键后若在终端里仍不响应，把命令加进白名单：
  ```jsonc
  // settings.json
  "terminal.integrated.commandsToSkipShell": ["dshPanel.focusInput"]
  ```

> 已知限制：不支持两段式；不读你的 `keybindings.json`（远程场景下它在客户端，扩展在服务端）；
> 焦点交还后再按 `F6` 会按 VS Code 自己的「切到下一部分」语义继续移动焦点。
> Linux 上 DSH 的 web 端只允许 `Ctrl+/`、`Ctrl+Shift+,`、`Ctrl+Shift+.` 三种自定义绑定（且只有 `Ctrl+/` 有默认值），
> 所以 Linux 的「让位」通常只在 `Ctrl+/` 这一个键上发生，其余转发表键都会生效。

### 点击对话里的文件/文件夹链接 → 在 VS Code 资源管理器中定位（v0.8.46 起）

模型回答里的工作区路径链接（指向 `src/a.ts`、`docs/` 这类路径的 Markdown 链接）在 DSH 里是
可点击的：DSH 会把它们打开在自己的右侧边栏。本扩展在面板内把这一点击改接到 VS Code。
除 DSH 渲染的 `button.fileLink` 按钮外，插件也接管普通 **`<a href>` 形式**的本地路径链接
（相对路径、`./` 前缀、盘符绝对路径）——外部链接、`#锚点`、`mailto:` / `file:` / `javascript:`
等 scheme 一律不接管：

| 场景 | 行为 |
| --- | --- |
| 目标在当前 VS Code 工作区内且存在 | 资源管理器中定位并选中；文件同时用**非预览标签页**打开编辑器（文件夹只定位） |
| 链接带行号（`src/a.ts:12`、`src/a.ts#L12`，含裸文件名 `package.json:348`） | 打开编辑器并**跳转到该行**；带行号的链接一律不开 diff（即使 `diffAndOpen`），失败时按无行号降级 |
| 对话轮尾「已编辑 N 个文件」卡片（文件行 / header） | 文件行 → VS Code 打开**该文件的本轮 diff**（并排对比）；header → **第一个文件**的 diff（对齐 DSH `openReview(0)`）。任何模式都接管（`off` 除外），三级降级 P1 轮级 → P0 git → 打开原文件；轮级数据由 `dsh-vscode-changes` 常装保证。按住 `Ctrl` 点击 → 保持 DSH 右侧栏 review 原行为；折叠按钮不接管 |
| 目标不在工作区内（或不存在） | 自动回落到 DSH 自身行为：在 DSH 侧边栏打开，并在状态栏提示「不在当前 VS Code 工作区内」 |
| 按住 `Ctrl`/`Cmd`/`Shift`/`Alt` 再点击 | 始终走 DSH 侧边栏（临时绕过接管） |
| 在系统浏览器里打开 DSH（非面板内） | 完全不介入，行为与以前一致 |
| `dshPanel.workspaceFileLinkAction` = `off` | 完全不接管，行为与以前一致 |

实现方式与「忠实窗口」原则的边界：

- 由内置插件 `dsh-vscode-file-links` 在 DSH 页面内**只监听**「文件链接」的点击
  （DSH 的 `MarkdownFileLink` 按钮，`title` 就是链接目标路径；以及本地路径形状的
  普通 `<a href>`），以及轮尾「已编辑 N 个文件」卡片的 header/文件行
  （按稳定属性 `data-changed-files` 匹配，不绑 hash 类名与本地化文案），
  其余 DOM 一律不碰；
- 点击路径经 `postMessage` 逐级转发：DSH 页面 → webview → 扩展宿主；扩展宿主解析路径
  （相对路径对每个工作区文件夹依次尝试，绝对路径与 `../` 越界一律拒绝）并执行
  `revealInExplorer` / `vscode.open`（卡片点击则为并排 diff），再把结果回执原路返回；
  卡片的轮坐标取自 `data-chat-turn` 祖先 + 当前会话 id，取不到时不猜轮次、降级 git 对比；
- 插件只在收到面板握手回执（`ack`）后才接管；`off` 时面板不给回执，插件保持惰性；
- 首次安装/升级该插件后，需点击面板顶部「重启 dsh web」使其加载（扩展会提示）。

### 点击文件链接时直接看变更（`diffAndOpen`）

把 `dshPanel.workspaceFileLinkAction` 设为 `diffAndOpen` 后，点击对话里的文件链接不再只是打开原文件，
而是直接给出**并排 diff**。数据按三级降级取，每一级的标题都不同，不会混淆：

| 级别 | 展示内容 | diff 标题 | 取不到的后果 |
| --- | --- | --- | --- |
| 轮级（首选） | **点击那条消息所属轮次**的开始/结束原文 | `a.ts · 第 7 轮` | 退到下一级 |
| 与 HEAD 对比 | 工作树 vs `HEAD` 的未提交改动 | `a.ts · 与 HEAD 的差异` | 退到下一级 |
| 普通打开 | 1.0.x 行为（原文件） | — | — |

关于「轮级」需要知道的几件事（DSH 的记录粒度就是轮，不是每次编辑）：

- 同一轮里同一文件被改多次 → 只看得到**净变更**（轮开始 ↔ 轮结束），中间态 DSH 不存；
- 不同轮各自独立：点第 3 轮的链接得到第 3 轮的增量，不会累积到最新；
- 历史轮在会话存活期间都能看；**重启 dsh web 或会话释放后**记录消失，自动退回「与 HEAD 的差异」；
- 二进制文件、单侧超过 1 MiB、本轮没改过的文件：退回普通打开并给出状态栏提示；
- **shell 直接改动（脚本/`sed`/`mv`）的文件同样能看轮级 diff**（spec 026）：这类改动没有文件工具的
  捕获记录，扩展会改用 DSH **轮开始/结束的 git 快照**（`summary.snapshot` 的 tree id）从仓库
  对象库还原两侧全文——与 DSH 侧栏的轮次修改同源同质；仅当快照缺失（无 git / dsh 重启过）
  才退回下一级。
- **文件不在当前 VS Code 工作区里也能看**（1.0.7 起）：DSH 改到工作区外（或本轮删除）的文件，
  点击同样给出该轮的并排 diff——两侧内容全部来自 DSH 自己的记录，不从磁盘读那个文件，
  也不在资源管理器定位；取不到记录时仍交给 DSH 侧栏，并在状态栏说明原因。
  （`revealAndOpen` / `revealOnly` 仍只接管工作区内目标，提示里会告知可切到 `diffAndOpen`。）
- **相对路径按 DSH 的工作区解析**（1.0.7 起）：`src/a.ts` 这种相对链接以 DSH **当前会话的 cwd**
  为基准，不再拿 VS Code 文件夹去拼——DSH 工作区与 VS Code 文件夹不一致时，那样会定位到
  同名的**另一个**文件。拿不到 cwd（老版 dsh）时才退回旧的多根尝试。
- **拿不到点击所属轮就不展示轮级变更**：历史消息里往往没有轮标记，此时不猜轮、也不再问
  「这个文件最后一次改动是哪一轮」——直接按上表退到「与 HEAD 对比 → 普通打开」。
  绝不把别的轮（尤其最新一轮）的变更当成你点的那一轮展示（曾出现在已有会话里继续提问后，
  点先前轮次的链接却打开最新一轮内容的错觉）。

实现与边界（沿用「忠实窗口」）：

- 轮级数据由内置插件 `dsh-vscode-changes`（仅宿主半边）从 DSH 进程内的会话记录里取出，
  经一条鉴权路由交给扩展；路由只按「会话 + 轮 + 已记录的文件清单」匹配，**不接受任意路径读盘**；
- 客户端插件只多带「会话 + 轮 + DSH 会话 cwd」几个坐标，不搬运文件内容；轮标记缺失、
  连会话都拿不到时就不带坐标（宿主自动走 HEAD 对比）。轮坐标只认**点击所属轮**这一个语义：
  旧插件发来的 `latest` 跨轮坐标在中继处被丢弃、在宿主净化处被拒绝，DSH 路由的
  `turn=latest` 也已移除（400）——任何路径都不会展示别的轮；
- 取数慢于 2.5 s 时宿主先回「已接单」，把等待放宽到 6 s，避免超时回放导致「diff 与 DSH 侧栏同时打开」；
- 首次切换到这个模式会安装配套插件，需点「重启 dsh web」使其生效（扩展会提示）。

点击行为不对时可在面板 DevTools（帮助 → 切换开发人员工具）里执行一行：

```js
__dshVscodeFileLinks.log()   // 最近 20 次点击：{path, cwd, change, result, reason?}
```

`cwd` 为空说明拿不到 DSH 会话工作区；`result: 'failed'` 时看 `reason`：`no-coord`（没拿到会话）、
`no-record`（该轮在插件里没记录，多为重启 dsh web 之前）、`no-text`（清单里有但没捕获到全文，
多为 shell 直接改动）、`unavailable`（插件未生效）；`result: 'timeout'` 说明宿主没回执。

#### 工作区外文件没有轮级数据时

`dsh web` 重启后（或会话被卸载后）旧轮次的变更记录就没了——DSH 自己的 `workspaceChanges`
也一样只在内存里。工作区内文件这时还能退回「与 HEAD 的差异」或直接打开；**工作区外**文件默认
只能退回 DSH 侧栏（会提示原因）。需要直接看的话把 `dshPanel.outOfWorkspaceFileAccess` 设为 `true`：
优先轮级记录，拿不到就与 git `HEAD` 对比，再不行直接在工作区外文件上打开。

### 隐藏 DSH 左侧栏（v1.0.1 起）

DSH 的左侧栏（会话列表/导航）在 VS Code 的窄面板里会占掉不少宽度。现在面板顶部有一条 28px 工具条，
右侧按钮可在「隐藏 / 显示 DSH 左侧栏」之间切换；`dshPanel.dshSidebar=auto`（默认）时，
**窄于 1024px 的面板（侧边栏、底部面板）自动隐藏，编辑器标签页保持显示**。

| 场景 | 行为 |
| --- | --- |
| 窄面板（<1024px）+ `auto` | 默认隐藏：对话区占满宽度 |
| 极窄面板（<768px，dsh 0.2.2+ 抽屉态） | 侧栏交还 DSH 自己的抽屉：**不裁剪**（对话区不会缺角/闪烁），顶部按钮改为请 DSH 展开/收起 |
| 编辑器标签页 / 宽面板 + `auto` | 保持显示（与你平时在浏览器里看到的一致） |
| 点顶部按钮 / 执行命令 | 立即切换，**不重载面板**（滚动位置、输入内容、运行中的任务都不受影响） |
| `dshPanel.dshSidebar=show` | 完全不介入：不裁剪、不安装测量插件、不显示工具条 |
| 手动切换过之后 | 窗口重载 / 切换视图保持；**拖动面板、改缩放也保持**（不会被 auto 重新隐藏，含 <768px 抽屉态）；修改 `dshPanel.dshSidebar` 会清除手动选择、回到配置策略 |

实现与边界：

- **不碰 DSH 页面**：父容器把 iframe 加宽「侧栏宽度」的像素、再向左偏移同样的像素（`overflow:hidden` 裁切），
  对话区正好铺满面板；DSH 页面的 DOM、事件一律不改，也不会擅自改它的状态（详见项目宪法第一条）。
  唯一例外在 <768px 抽屉态（dsh 0.2.2+）：那里侧栏是浮层、裁剪必然切对话区，因此内置插件收到
  顶部按钮/命令的请求后，调 DSH 公开服务 `ctx.layout.toggleSidebar()` 展开/收起抽屉；
  未握手（非本面板内嵌）时完全不动作，`dshPanel.dshSidebar=show` 时插件根本不安装。
- **宽度实时测量**：内置插件 `dsh-vscode-layout` 上报左侧栏对布局的真实占位（grid 首轨道）与折叠状态，
  所以你在 DSH 里拖动分隔条（264–420px）、折叠成导轨（56px）、改变面板宽度之后，隐藏都保持精确；
  侧栏保持展开时还会多裁 4px，避免 DSH 的拖动手柄热区留在可见区左缘被误触。
  抽屉态（<768px）占位为 0 → 不裁剪。
- **按实际像素换算**：面板里的 DSH 页面带字号缩放（`editor.fontSize/16`），DSH 内部像素与面板像素
  并不相等（例如 20px 字号下会差 25%）。扩展用「iframe 实宽 ÷ 插件上报的页面视口」**实测比例**换算裁剪量，
  所以字号不是 16px 时也不会残留一条侧栏、或把对话区多切掉一截；
  比例只在**请求-应答配对**（面板宽未变的那一拍）时采信，拖动中的自发上报一律不采信
  （否则会把拖动幅度误算成缩放比例）；量不到时回退到不换算（与旧版一致）。
- **抖动可取证**：如果仍出现侧栏闪动，执行命令「DeepSeek Harness: 导出 DSH 侧栏诊断」，
  输出面板「DeepSeek Harness」会给出页面侧 + 面板侧的时间线（含窗口缩放、字号、实测比例）；
  抖动风暴（1 秒内折叠态翻转 7 次以上）也会自动写入一次并在状态栏提示。
  需要**重启后还能看/直接发给维护者**时，打开 `dshPanel.debugLogToFile`（默认关闭）：
  除了诊断包，面板侧的布局现场（`layout`/`recompute`/`hidden`/`resize`/`ratio`）会**自动**按批
  （1 秒一包、单包 ≤200 条）追加到本扩展的全局存储目录 `<globalStorage>/logs/dsh-vscode-debug.log`
  （2MB 轮转、写前脱敏），**不用再手动导出**；用命令「DeepSeek Harness: 打开调试日志」可直接查看。
  关闭时零额外开销（不建队列、不起定时器、不发消息）。
- **读不到就不裁**：测量插件未生效（例如未重启 dsh web）时不猜测宽度，保持原样并在状态栏提示一次。
- **已知限制**：依赖 DSH 当前的布局实现（1024/768px 断点、264–420/56/抽屉轨道 0 三档占位）；
  隐藏期间无法从面板内新建/切换会话，需要先点按钮显示侧栏；隐藏后仍可用顶部按钮或命令
  「DeepSeek Harness: 切换 DSH 侧栏显示」恢复。若实机仍出现闪动，先跑
  「DeepSeek Harness: 导出 DSH 侧栏诊断」把两侧时间线发给维护者（见上一条）。

### dsh web 浏览器认证（v0.8.35 起，自动完成，无需任何操作）

dsh `0.1.2-rc` 起为 Web GUI 启用了浏览器认证：每次 `dsh web` 启动会生成一个一次性「进程启动令牌」并打印形如 `dsh web: http://127.0.0.1:3080/?token=…` 的认证链接，浏览器打开该链接后换取签名 Cookie，此后凭 Cookie 访问；裸地址一律返回 401。同时 `/api` 还有浏览器信任围栏（Host 必须回环、Origin 与 Host 一致、拒绝跨站请求）。

扩展的处理方式（**不关闭 dsh 的任何安全机制，全程无感**）：

- 由扩展启动 dsh 时，自动捕获其 stdout 打印的认证链接，并在本机 `127.0.0.1` 随机端口启动一个**受管认证代理**：由代理完成令牌 → Cookie 换发，之后给每个转发请求（页面、API、WebSocket）注入凭据，面板与 Copilot 桥接全部改走代理；
- 令牌会缓存到 VS Code 全局状态：其他窗口 / 重载 VS Code 后，只要 dsh 实例没变，依然静默认证；
- 启动 dsh 时默认附加 `--no-open`，不再弹出系统浏览器（需要旧行为时打开 `dshPanel.openSystemBrowser`）；
- 如果 dsh 是**在本扩展之外启动**的，优先选择「粘贴认证链接」，粘贴当前实例终端打印的 `dsh web:` 认证链接，不中断现有浏览器或任务。只有明确选择并确认重启才会接管实例。`dshPanel.url` 建议只写不含令牌的服务地址，不要把认证链接共享或提交到工作区设置；回环地址如果误填了认证链接，扩展会分开处理地址和令牌；
- 「在浏览器中打开」按钮会自动携带当前令牌，系统浏览器可正常换取自己的 Cookie；Remote-SSH / Dev Containers 下该地址同样经端口转发后再打开（否则打开的是**客户端本机**的 127.0.0.1，而不是服务器上的 DSH）；
- 真远程（Remote-SSH / Dev Containers）场景同样启用代理（v1.0.2 起）：代理只监听服务器回环，再经 `vscode.env.asExternalUri` 把端口转发到客户端供面板加载；扩展自身的 `/api` 调用留在服务器侧直连代理。共享服务器上的安全说明见下文「远程服务器场景」；

### 对旧版本 dsh 的兼容（无认证版本）

扩展对未启用 web 认证的旧版 dsh 保持完整兼容，回退路径全部自动、无感：

- **启动参数**：`--no-open` 先经 `dsh web --help` 探测，老版本不支持就不传（不会因未知参数导致启动失败）；
- **认证链路**：面板加载前会探测首页状态——旧版返回 200（无认证）即走原直连路径，不启用代理注入；「重启并自动认证」等引导也只在探测到 401 时出现；
- **RPC 端点**：扩展按新版斜杠端点（`workspace/create` 等）请求，收到 404 自动回退旧点号端点（`workspace.create`）；`session/page` 不可用时回退 `session.history`；
- **历史游标**：dsh 0.2.2+ 直接按「省略 `throughSeq` 取最新尾部」拉历史；旧版回退到越界探测（兼容 `past cursor N` 与 `session history cut N exceeds M` 两代文案）；更老版本回退 `session.history`；
- **完全启动等待**：以「`dsh web:` 打印行」为就绪信号（新旧版本都会打印）；个别从不打印的极老版本会被记忆（`dsh.quietBoot`），之后不再等待。

### 远程服务器（vscode-server）场景

扩展声明 `extensionKind: ["workspace"]`，在 Remote-SSH / Dev Containers 等场景下运行于服务器端：

1. 自动检测并安装服务器端的 dsh（`npm install -g @deepseek-ai/dsh`，要求服务器已装 Node.js 与 npm）；
2. 自动端口转发：通过 `vscode.env.asExternalUri` 把远程 `127.0.0.1:3080` 暴露到本地，iframe 直接加载，无需手动配 SSH 隧道（首次转发确认允许即可）；
3. dsh 以远程工作区为 cwd 启动并自动注册。

`dshPanel.url` 在「设置 → 远程」中填写**远程服务器上** DSH 的实际监听地址；如远端监听 `127.0.0.1:3999`，就填 `http://127.0.0.1:3999`。若由扩展自动启动且希望改用 `3999`，还应配置 `dshPanel.port`。VS Code 工作区设置可以覆盖远程用户设置。面板实际显示的客户端回环转发端口与远端端口不同是正常的。

**安全说明（重要）**：代理本身不做身份认证——本地场景一直如此。真远程下它意味着服务器回环上多了一个可被同机其他用户枚举到的端口，因此 v1.0.2 加了两道限制：

- 远程模式下代理只放行 **Host 等于扩展已转发给客户端的 authority** 的匿名请求，其余（无密钥 + 其它 Host）一律 403；扩展自身的请求带一次性随机密钥头；
- 提供 `dshPanel.remoteAuthProxy`（默认 `true`）开关；多用户共享服务器建议设为 `false`，此时面板回到「提示完成浏览器认证」的旧引导。

默认受管链路适用于 VS Code 提供的**私有回环转发**。若实际转发为非回环 HTTPS 域名，DSH 默认可能返回 403；扩展不会自动将该域名加入信任范围，也不会重写不匹配的 `Origin`。请使用私有回环转发（或 `ssh -L` 后在本机窗口连接），不要为排障公开端口或关闭 DSH 的安全检查。

如果 DSH 跑在另一台机器、且不是通过 VS Code Remote 连接的，可手动建隧道：`ssh -L 3080:127.0.0.1:3080 user@server`，并把 `dshPanel.autoStart` 设为 `false`。

---

## 🧭 Copilot 桥接：操作指南

### 快速上手

1. 打开 Chat 面板（`Ctrl+Alt+I`）→ 模型选择器（`Ctrl+Alt+.`）里选择 **DeepSeek Harness 下属模型**（`DSH (DeepSeek Harness)`，或任一固定的 DeepSeek 官方模型条目）；
2. 直接提问，例如「帮我分析这个项目的数据」——DSH 用其配置的模型在工作区执行任务、调用工具解题，答案**流式回写**聊天框；
3. 每个 Copilot 聊天对应一个 DSH 会话：**新聊天自动新建 DSH 会话，同一聊天内持续追问复用同一会话**；你可以在 DSH 面板里实时看到完整执行过程。

### 模型与推理档位

- **模型**：`DSH (DeepSeek Harness)` 条目默认跟随 DSH 设置里的默认模型（`agent-default-model`）；也可用 `dshPanel.chatProvider` / `dshPanel.chatModel` 指定（如 `deepseek-official` / `deepseek-flash`，需先在 DSH 设置中配置好对应 provider）。其余条目是 **DeepSeek Harness 下属模型**里的固定项——固定对应 DeepSeek 官方**现役**模型，条目名随 DeepSeek 模型更新（当前映射见下表）。
- **推理档位（reasoningEffort）**：在聊天界面的模型配置里选择（off / low / high / max，与 DSH 会话同步生效）；`dshPanel.dshReasoningEffort` 作为兜底配置。

#### 与 DeepSeek 现役模型的对应关系（1.0.0）

DeepSeek 于 2026-09-10 发布 **DeepSeek-V4.1-Flash**（原生多模态），并把旧的 V4 Flash、V4 Flash Vision Exp 两个模型**退役**为兼容路由（旧模型名仍可用，请求由 V4.1-Flash 承接、按 Flash 计价）——因此模型选择器里只保留现役条目（当前 DeepSeek Harness 下属模型）：

| VS Code 模型条目 | DSH 侧模型 id | 说明 |
| --- | --- | --- |
| `DSH (DeepSeek Harness)` | 跟随 DSH 设置 | 当前 DSH 默认即 `deepseek-flash`（V4.1-Flash） |
| `DeepSeek-V4.1-Flash (DSH)` | `deepseek-flash` | 1M 上下文、原生多模态（桥接转发当前轮图片） |
| `DeepSeek-V4-Pro (DSH)` | `deepseek-v4-pro` | DeepSeek-V4-Pro-0813 |

> DSH 的 `session.selectModel` 会校验模型是否登记在 `llm-deepseek` 配置里，未登记的 id 会报 `session/model-unavailable` 并被扩展**静默**回落成 DSH 默认模型——所以映射用的是「DSH 侧真实模型 id」而非 DeepSeek API 的兼容旧名。v0.8.48 起每次会话首次提问还会做一次漂移自检（读 DSH 的 `session/modelCatalog`），映射失配时直接弹告警而不是继续静默。
>
> 条目名与映射随 DeepSeek 模型更新：0.8.47 及更早的 `DeepSeek-V4-Flash (DSH)` / `deepseek-v4-flash-vision-exp (DSH)` 条目已移除，若旧会话/设置里仍留存这些条目 id，扩展仍会把它们解析到 `deepseek-flash`。发现下拉框里的名字与实际模型不符时，通常意味着需要升级本扩展。

### 切换模型再切回

Copilot 会话中途切到其他自定义模型问答、再切回 DSH 模型时，扩展会把「其他模型产出的中间对话」**打上产地标签补发给 DSH 会话**；DSH 自己答过的内容不会重复回传（省 token、不占上下文）——DSH 侧时间线保持完整。

### 常用命令

| 命令 | 作用 |
| --- | --- |
| `DeepSeek Harness: 重置 DSH 会话映射` | 清空「聊天 → DSH 会话」映射，下次提问创建全新 DSH 会话 |
| `DeepSeek Harness: 复制 DSH 链接` | 把当前 DSH 的浏览器地址（与「在浏览器中打开」同源）复制到剪贴板；面板标题栏「在浏览器中打开」图标之后也有同功能图标按钮（保持原有按钮顺序） |
| `DeepSeek Harness: 检查 DSH 状态` | 查看 DSH 是否可达、模型提供方是否注册、当前模型配置 |
| `DeepSeek Harness: 诊断 DSH 模型注册表` | 导出模型注册表诊断数据（排查用） |

> 取消等待不会杀掉 DSH 任务：任务会继续在 DSH 中运行，可到面板查看。

### 桥接相关配置

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `dshPanel.enableDshModel` | `true` | 是否注册 DSH 聊天模型条目（关闭则桥接不生效，面板不受影响） |
| `dshPanel.chatProvider` / `dshPanel.chatModel` | 空 | `DSH (DeepSeek Harness)` 条目使用的 provider / 模型（如 `deepseek-official` / `deepseek-flash`）；留空跟随 DSH 默认 |
| `dshPanel.chatAgentPreset` | 空 | DSH 会话创建时使用的 agent 预设（如 `liangshen`）；留空=DSH 默认 |
| `dshPanel.dshReasoningEffort` | 空 | 推理档位兜底：off / low / high / max；界面选择优先 |
| `dshPanel.chatTimeoutMs` | `900000` | 单次任务最长等待毫秒数（15 分钟），超时后任务仍在 DSH 面板运行 |
| `dshPanel.chatSyncLookbackMin` | `60` | 聊天会话文件扫描窗口（分钟） |
| `dshPanel.debugModelMessages` | `false` | 调试：把 VS Code 发给模型的消息结构写入 `.dsh-debug/` |

---

## 🧩 Copilot 桥接：实现原理

整体数据流：

```
Copilot Chat（VS Code 组织好的对话）
        │  语言模型提供方协议（vscode.lm.registerLanguageModelChatProvider）
        ▼
本扩展（dsh 提供方）
  1. 滤除杂音：剥离系统提示词、工具定义、环境/上下文包裹（<prompt>/<userRequest>/<instructions>…），
     只保留真实问答与 Copilot 记忆正文
  2. 会话映射：以 Copilot 聊天的 sessionId 为键，映射到 DSH 会话（一聊天一会话）
  3. 增量同步：只把 DSH 尚未见过的内容发给 DSH（自己答过的不回传；其他模型的问答打产地标签补发）
  4. 档位同步：把界面选择的 reasoningEffort 传给 DSH（session.selectModel）
        │  session.create / session.prompt / session.history（DSH RPC）
        ▼
DSH：用自己的一套 harness（记忆 / 技能 / AGENTS.md / 工具 / agent 预设）二次组织，交给配置的模型执行
        │  会话事件流（assistant/message 的 text 块；旧版 dsh 为 assistant/chunk 的 text-delta）
        ▼
本扩展：增量流式回写 Copilot 聊天框
```

> **回答通道（v0.8.49 修复）**：dsh 0.2.x 起助手正文改为「每个 step 一条 `assistant/message`」
> 事件（正文在 `data.message.content` 的 `text` 块里，`reasoning` / `tool-call` 块不外发），
> 旧的 `assistant/chunk` 增量通道已不再发送。扩展现在两代协议都认：新协议按消息回写，
> 旧协议仍按 `text-delta` 增量回写（历史回放里只有整块 `block-end` 时用整块文本、不重复）。
> 若某一轮结束却没有任何正文，会在回答里明确提示，而不是静默空白。

要点：

- **滤除杂音**：VS Code 交给模型的每条消息可能包裹 `<instructions>`（.copilot/instructions、AGENTS.md 引用）、`<prompt>` 真实提问、`<userMemory>/<sessionMemory>` 记忆块等。扩展只提取真实提问与记忆正文——上下文组织交给 DSH 自己的 harness，避免两套 harness 互相干扰。
- **会话映射（sessionId 直接映射）**：Copilot 每个聊天在磁盘上有唯一文件 `workspaceStorage/<哈希>/chatSessions/<sessionId>.jsonl`（文件名即 sessionId）。扩展以 `m-<sessionId>` 为键建立「聊天 → DSH 会话」的一对一映射：
  - 非首轮：用「文件最后一条提问 == 当前转录的上一轮提问」认领聊天文件（上一轮必然已落盘，零竞态、零等待）；
  - 首轮：新聊天文件此刻只有元数据，直接认定「最近 60 秒内新建的空聊天文件」为当前聊天；
  - 兼容 Windows / macOS / Linux，以及 vscode-server（Remote-SSH / WSL / Dev Containers）等不同用户数据目录，并优先匹配当前工作区；
  - 兜底：请求落盘竞态等极少数情况退回首问哈希，并配合转录校验防串线。
- **增量同步（省 token）**：DSH 会话自己会回放已答内容，因此扩展只发送「最后一条 DSH 答案之后的新增内容」——连续对话时只发新提问；切走再切回时，外来问答以 `【Copilot 其他模型回答】` 标签补发。
- **干净的回写**：普通续聊发给 DSH 的 prompt 不再带 `用户：` 前缀；需要带历史上下文时才用 `【历史对话上下文】/【当前提问】` 包装。Copilot 回答也不再显示 `⏳ 已提交给 DeepSeek Harness…` 占位前缀，改用不可见产地标记。
- **图片与视觉输入**：当前用户消息里的图片（PNG/JPEG/WebP/GIF）会作为 DSH prompt 的 image part 转发，历史轮图片由 DSH 会话自行保存；旧版 DSH 不接受图片时自动回退纯文本并在回答里提示。仅发图片的提问会以 `[图片]` 占位保持会话映射。
- **失效会话恢复**：如果映射的 DSH 会话已被删除或不可用，桥接会新建一个 DSH 会话并把当前上下文回放到新会话，同时更新映射，不会让当前对话永久卡死。
- **双投递去重**：VS Code 会把同一次提问投递两次（裸提问 + 带上下文），扩展识别为同一问题后只执行一次，另一路直接回放同一份答案。
- **并发支持**：多个聊天同时使用 DSH 模型时，各聊天独立定位、独立会话、并行返回；扩展对启动探测、文件解析做了记忆化与缓存，避免并发互相拖慢。

---

## 🌱 版本状态声明

**1.0.0 是第一个正式版本**：忠实窗口（面板）与 Copilot 桥接两条能力线都已长期自用 + 回归测试覆盖，功能完整可用：

- 两条能力线：**忠实窗口**（把 DSH Web GUI 原样内嵌到侧边栏 / 编辑器标签页）与 **Copilot 桥接**（把 DSH 注册为 VS Code 聊天模型）——桥接仍在持续跟进 DeepSeek 模型与 dsh 版本演进，遇到不一致会在扩展内明确告警而不是静默降级；
- 欢迎大家在不同操作系统（Windows / macOS / Linux，以及 Remote-SSH、WSL、Dev Containers 等远程场景）中测试使用；
- 如遇问题请在 [GitHub Issues](https://github.com/Vithrive/Deepseek-Harness-for-VS-Code/issues) 提出，作者会尽快回复和改进；
- 再次强调：**Copilot 桥接不影响「忠实窗口」形态**——面板始终忠实呈现 DSH Web GUI，不对页面注入、改写或拦截任何东西，也不干涉你对 DSH 的插件开发与界面定制。（例外只有几个可关闭的配套插件：修复 macOS 剪贴板快捷键的 `dsh-webview-clipboard`、把对话里的工作区文件链接改接到 VS Code 资源管理器的 `dsh-vscode-file-links`、把 DSH 当前工作区跟随 VS Code 文件夹的 `dsh-vscode-workspace`，以及供两者使用的布局测量/轮级变更插件 `dsh-vscode-layout` / `dsh-vscode-changes`；全部由本扩展随包分发、可一键关闭。）

---

## 🔧 从源码安装（开发模式）

本扩展是纯 JavaScript，不需要 npm install、不需要编译：

```bash
git clone https://github.com/Vithrive/Deepseek-Harness-for-VS-Code.git
code Deepseek-Harness-for-VS-Code
```

在 VS Code 中按 `F5` 打开扩展开发宿主窗口，在其中打开你的项目文件夹即可。自行打包安装：

```bash
npm run package                 # 正式版 → out/deepseek-harness-vscode-<版本>.vsix
npm run package:debug           # 调试版 X.Y.Z-dev.N → out/（每次重打包 N 自动 +1）
npm run package:rc              # 候选/预览版 X.Y.Z-rc.N → out/；可传基版本：npm run package:rc -- 1.1.3
code --install-extension out/deepseek-harness-vscode-<版本>.vsix
```

预发布包（debug / rc）只用来装来自测：**不打 tag、不进 Release**（`v*` 会触发正式发布工作流）。

### 开发与测试

```bash
npm test                    # 语法检查 + 26 套离线单测（1548 项断言，无需 npm install）
npm run test:one -- file-link   # 只跑文件名含该子串的套件
npm run test:all            # 追加真实 dsh 端到端（需本机已安装 dsh）
npm run package             # 打正式版 .vsix → out/（= package:release）
npm run package:debug       # 调试版 X.Y.Z-dev.N → out/；package:rc 候选版（-- 1.1.3 可指定基版本）
```

贡献流程采用 **SDD（规格驱动）+ TDD**：行为变更先写 `docs/sdd/specs/NNN-*/spec.md`，
再由失败测试驱动实现。开发约定、架构与发布流程：

- [AGENTS.md](AGENTS.md)：命令、红线、约定、已知坑（供 AI 代理与贡献者）
- [项目宪法](docs/CONSTITUTION.md) · [架构说明](docs/ARCHITECTURE.md) · [代码风格](docs/CONVENTIONS.md)
- [测试与 TDD](docs/TESTING.md) · [CI/CD](docs/CI-CD.md) · [SDD 流程与模板](docs/sdd/README.md)

## 前置条件与已知限制

- **前置条件**：已安装 DeepSeek Harness（`npm install -g @deepseek-ai/dsh` 全局安装或 `npx @deepseek-ai/dsh` 均可，扩展自动识别两种方式，也可用 `dshPanel.dshCommand` 指定完整路径）；DSH 默认响应头未设置 `X-Frame-Options` / 严格 CSP，可被 iframe 正常内嵌。
- **已知限制**：DSH 前端在 VS Code webview 多实例下退化为单例（普通浏览器多开正常，属 DSH 前端实现层面问题），因此标签页与侧边栏暂不能同时加载 DSH；扩展以「单活动视图」策略规避（打开标签页时侧边栏自动让位显示占位，关闭后自动恢复）。