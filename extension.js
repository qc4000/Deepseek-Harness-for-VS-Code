const vscode = require('vscode');
const http = require('http');
const https = require('https');
const os = require('os');
const crypto = require('crypto');
const { spawn, exec, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
// 界面双语文案（spec 023）：tr(中文, English, vars) 按当前语言二选一。
// 不能叫 t——extension.js 里已有两处局部变量 t，同名会遮蔽。
const { tr, trPair, setLocale, resolveLocale, htmlLang, DSH_ANSWER_MARKERS } = require('./i18n');

const VIEW_ID = 'dsh.webview';
const DEFAULT_URL = 'http://127.0.0.1:3080';

// 当前 webview 视图引用，供“刷新”命令使用。
let activeView = null;
// 由扩展自己启动的 dsh 子进程；复用已有服务时不记录、不管理。
let managedChild = null;
// 防止多个视图实例同时触发启动。
let ensurePromise = null;
// 解析出的 dsh 启动方式：{ cmd, prefix, kind }。null 表示尚未解析或都不可用。
// 优先级：PATH 上的 dsh（npm 全局安装）→ 官网 Windows 桌面版内置 CLI → npx 缓存安装。
let dshInvocation = null;
let dshInvocationAt = 0;
// 编辑器标签页模式：当前打开的 DSH 标签页 panel（未打开时为 null）。
let activeTab = null;
// 扩展上下文（globalState 持久化会话映射）。
let gContext = null;
// dsh 语言模型提供方（模型选择器里的 DSH (DeepSeek Harness)）是否注册成功。
let dshModelProviderRegistered = false;
// dsh 0.1.2-rc 起新增 web 浏览器认证：进程启动令牌（每次重启变化，从 stdout 学习）。
let dshLaunchToken = null;
let dshLaunchTokenTarget = null;
// 受管认证代理（null = 未创建或不可用：目标非回环地址、或远程场景被配置关闭）。
let authProxy = null;
let activeProxyConfiguredToken = null;
// ensureAuthProxy 的并发去重：多个视图/API 同时触发时只创建一次。
let authProxyPromise = null;
// 老版本 dsh 不识别 --no-open 时置位（启动快速退出后自动去掉该参数重试）。
let dshNoOpenBroken = false;
// dsh 是否支持 web 浏览器认证（首次捕获 stdout 令牌行置 true；
// 确认为老版 dsh 后置 false 并持久化，启动等待逻辑据此跳过）。
let dshAuthCapable;
// 「dsh web: <url>」打印行的最后时间戳（新旧版本都打印，作为完全启动信号）。
let dshBootAnnouncedAt = 0;
// 进程内缓存的 --no-open 支持探测结果（undefined=未探测）。
let dshNoOpenSupported;
// 认证引导提示的上次弹出时间（冷却，避免反复打扰）。
let lastAuthPromptAt = 0;
// 标签页模式的重载函数（供认证引导完成后重新渲染标签页）。
let tabReloadFn = null;

/**
 * 读取配置。
 */
function cfg() {
  return vscode.workspace.getConfiguration();
}

function getConfiguredUrl() {
  const config = cfg();
  const key = 'dshPanel.url';
  const url = config.get(key, DEFAULT_URL);
  // 正常使用 VS Code 的合并值。个别远程宿主 inspect 已报告远程用户值，get 却仍返回客户端值。
  // 只修复这一回退，不覆盖工作区设置，也不把混合的 globalValue 当成远程用户值。
  if (!vscode.env?.remoteName || typeof config.inspect !== 'function') return url;
  const values = config.inspect(key);
  const remote = values?.globalRemoteValue;
  if (typeof remote !== 'string' || !remote.trim() ||
      values.workspaceValue !== undefined || values.workspaceFolderValue !== undefined ||
      values.policyValue !== undefined || (values.globalValue !== undefined && values.globalValue !== remote)) return url;
  const local = values.globalLocalValue;
  return url === (local === undefined ? DEFAULT_URL : local) ? remote : url;
}

function getUrl() {
  return splitDshTarget(getConfiguredUrl()).url;
}

// ── 配置输入净化（安全加固：以下设置项会经由 shell:true 的子进程，必须收敛到安全字符集）──
// 主机名白名单：IPv4/IPv6 字面量与域名。
const HOST_PATTERN = /^[A-Za-z0-9._:-]+$/;
// shell 元字符：出现即拒绝（cmd.exe 与 POSIX sh 都会解释）。
const SHELL_META_PATTERN = /[&|<>^%!"`;]|\r|\n/;
const DEFAULT_PORT = 3080;

function getHost() {
  const raw = String(cfg().get('dshPanel.host', '127.0.0.1') || '').trim();
  // 非法（含 shell 元字符等）一律回退默认回环地址，堵 startDsh 参数注入。
  return HOST_PATTERN.test(raw) ? raw : '127.0.0.1';
}

function getPort() {
  // 强制整数 + 端口范围校验：堵 freePort 的 shell 拼接注入与 startDsh 参数注入。
  const n = Math.floor(Number(cfg().get('dshPanel.port', DEFAULT_PORT)));
  return Number.isFinite(n) && n >= 1 && n <= 65535 ? n : DEFAULT_PORT;
}

/** 净化用户配置的命令：拒绝 shell 元字符（允许空格，Windows shell 启动前会加引号）。 */
function sanitizeCommand(cmd) {
  const s = String(cmd || '').trim();
  if (!s || SHELL_META_PATTERN.test(s)) return null;
  return s;
}

function getDshCommand() {
  // 配置了非法命令（含元字符）时回退 'dsh'，后续探测失败会自然落到桌面版/npx 兜底。
  return sanitizeCommand(cfg().get('dshPanel.dshCommand', 'dsh')) || 'dsh';
}

// ── 官网 Windows 桌面版（Electron 应用）支持 ──
// 桌面版把完整 dsh runtime 内嵌在 app.asar 里，并附带可直接调用的 CLI：
//   <安装目录>\resources\runtime\cli\bin\dsh.cmd
// 它用应用自带的 Electron 以 Node 模式跑 dsh CLI（`dsh web` 仍是 web profile），
// 所以不需要 PATH 上的 dsh，也不需要 npm / Node。桌面版自己的后端固定在
// 127.0.0.1:19387 + desktop profile，且带浏览器认证（令牌只经 Electron IPC 下发），
// 外部无法复用；因此这里走「用桌面版自带 CLI 起一个 web profile 实例」。
const DESKTOP_UNINSTALL_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';
const DESKTOP_CLI_REL = path.win32.join('resources', 'runtime', 'cli', 'bin', 'dsh.cmd');
// 桌面版 CLI 探测结果缓存：值为 {cmd, installDir} 或 null；正负结果都缓存 5 分钟，
// 避免面板每次刷新都去查注册表（用户装完桌面版后最多 5 分钟生效，重载窗口可立即重查）。
let desktopDshCache;
let desktopDshCacheAt = 0;
const DESKTOP_DSH_CACHE_MS = 5 * 60 * 1000;

/**
 * 执行一条命令并判断是否成功（exit code === 0）。
 * 在扩展运行的机器上执行 —— 本地场景即本机，Remote/vscode-server 场景即远程服务器。
 * @param {string} cmd
 * @param {string[]} args
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
/**
 * Windows 下经 cmd.exe 启动时的命令文本：含空格的单文件命令需整体加引号。
 * 官网桌面版的 CLI 路径形如
 *   C:\Users\<user>\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd
 * 含空格，不加引号会被 cmd.exe 按空格切碎。
 * @param {string} cmd
 * @returns {string}
 */
function shellCommandText(cmd) {
  return (process.platform === 'win32' && /\s/.test(cmd) && fs.existsSync(cmd)) ? '"' + cmd + '"' : cmd;
}

function runCommandOk(cmd, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    // 纵深校验（PR #12 思路）：cmd 来自 getDshCommand()（已净化），此处再拒一次。
    if (typeof cmd !== 'string' || cmd === '' || SHELL_META_PATTERN.test(cmd)) {
      resolve(false);
      return;
    }
    // 与 startDsh 同规则：含空格且确实是一个存在的文件 → 加引号；多 token 前缀 → shell 分词。
    // POSIX 上 shell:false 参数按数组直达进程（无解释器、无注入面）；
    // Windows 上 shell:true 为命中 dsh.cmd shim 所必需（Node ≥18.20 无 shell 执行
    // .cmd 会抛 EINVAL，CVE-2024-27980 防护），注入面由上方的净化+白名单收敛。
    const cmdText = shellCommandText(cmd);
    const child = spawn(cmdText, args, {
      shell: process.platform === 'win32',
      stdio: 'ignore',
      windowsHide: true
    });
    let settled = false;
    const finish = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    child.on('error', () => finish(false));
    child.on('exit', (code) => finish(code === 0));
    setTimeout(() => {
      try { child.kill(); } catch (_) { /* noop */ }
      finish(false);
    }, timeoutMs);
  });
}

/**
 * 执行命令并捕获 stdout（用于探测 dsh 能力，如 `dsh web --help`）。
 * @param {string} cmd
 * @param {string[]} args
 * @param {number} timeoutMs
 * @returns {Promise<string>} stdout（失败抛错）
 */
function runCommandOutput(cmd, args, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    // 纵深校验（PR #12 思路）：同 runCommandOk。
    if (typeof cmd !== 'string' || cmd === '' || SHELL_META_PATTERN.test(cmd)) {
      reject(new Error(tr('命令包含 shell 元字符或为空，已拒绝执行', 'Command contains shell metacharacters or is empty; execution rejected')));
      return;
    }
    if (process.platform === 'win32') {
      // Windows：dsh 为 .cmd shim，必须经 cmd.exe（无 shell 会 EINVAL/ENOENT，
      // 见 CVE-2024-27980 防护）；cmd/参数均已净化，含空格文件路径加引号。
      const quoted = shellCommandText(cmd);
      exec(`${quoted} ${args.join(' ')}`, {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024
      }, (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout || ''));
      });
    } else {
      // POSIX：execFile 无 shell——参数按数组直达进程（采纳 PR #12 的第二层防御：
      // 即使净化被绕过，元字符也只是字面文件名字符，不会注入）。
      execFile(cmd, args, {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024
      }, (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout || ''));
      });
    }
  });
}

/**
 * 解析 `reg query … /f "DeepSeek Harness" /d` 输出里的 InstallLocation 行。
 * 注册表写法形如 `    InstallLocation    REG_SZ    D:\Apps\DeepSeek Harness`。
 * @param {string} stdout
 * @returns {string[]}
 */
function parseRegInstallLocations(stdout) {
  const dirs = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = /^\s*InstallLocation\s+REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/i.exec(line);
    if (m) dirs.push(m[1]);
  }
  return dirs;
}

/**
 * 从候选安装目录里挑出第一个带桌面版内置 CLI 的（纯函数，便于测试）。
 * @param {string[]} dirs 候选安装目录
 * @param {(p: string) => boolean} [exists] 存在性判断（测试注入）
 * @returns {{cmd: string, installDir: string} | null}
 */
function pickDesktopCli(dirs, exists = fs.existsSync) {
  const seen = new Set();
  for (const dir of dirs || []) {
    if (typeof dir !== 'string' || dir.trim() === '') continue;
    const key = dir.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const cli = path.win32.join(dir, DESKTOP_CLI_REL);
    if (exists(cli)) return { cmd: cli, installDir: dir };
  }
  return null;
}

/**
 * 解析 `reg query <键> /s …` 输出里出现的卸载项子键路径。
 *
 * 为什么需要它（Issue #29）：`reg query … /s /f "DeepSeek Harness" /d` 只打印
 * 「数据命中」的值行；桌面版装在自定义目录（如 E:\DSH）时，InstallLocation 的数据
 * 不含产品名，于是该行根本不会出现在输出里——旧实现只在输出里找 InstallLocation 行，
 * 就漏掉了自定义目录安装（默认安装路径本身含 "DeepSeek Harness"，所以从没暴露）。
 * 这里先取出命中的子键，再逐个 `reg query <子键>` 读全部值，与安装路径是否含产品名无关。
 * @param {string} stdout
 * @returns {string[]} 卸载项子键路径（已去重）
 */
function parseRegKeyPaths(stdout) {
  const keys = [];
  const seen = new Set();
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    if (!/^HKEY_/i.test(raw)) continue; // 值行有缩进；Root 提示行不是键路径
    const key = raw.trim();
    if (key === '' || !/\\Uninstall\\/i.test(key)) continue;
    const lower = key.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    keys.push(key);
  }
  return keys;
}

/** 取 Windows 风格路径的父目录（不依赖宿主平台的 path 实现，便于跨平台测试）。 */
function windowsDirname(p) {
  const v = String(p || '').trim().replace(/[\\/]+$/, '');
  const idx = Math.max(v.lastIndexOf('\\'), v.lastIndexOf('/'));
  return idx > 0 ? v.slice(0, idx) : v;
}

/**
 * 在 `reg query <卸载项子键>` 的完整输出里找安装目录。
 * InstallLocation 优先；缺失时从 DisplayIcon / UninstallString 的可执行文件反推
 * 目录（部分安装器版本或清理工具会删掉 InstallLocation，但这两项仍在）。
 * @param {string} stdout
 * @returns {string[]} 候选安装目录
 */
function parseRegSubkeyDirs(stdout) {
  const dirs = [];
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const m = /^\s*(InstallLocation|DisplayIcon|UninstallString)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/i.exec(raw);
    if (!m) continue;
    const name = m[1].toLowerCase();
    const rawValue = m[2].trim();
    if (name === 'installlocation') {
      dirs.push(rawValue.replace(/^"(.*)"$/, '$1'));
      continue;
    }
    if (name === 'displayicon') {
      // DisplayIcon 形如 `E:\DSH\DeepSeek Harness.exe,0`，也见过 `"E:\DSH\x.exe",0`。
      const comma = rawValue.indexOf(',');
      let exe = (comma > 0 ? rawValue.slice(0, comma) : rawValue).trim();
      exe = exe.replace(/^"(.*)"$/, '$1').trim();
      const dir = windowsDirname(exe);
      if (dir) dirs.push(dir);
      continue;
    }
    // UninstallString 形如 `"E:\DSH\Uninstall DeepSeek Harness.exe" /currentuser /S`
    const quoted = /^"([^"]+)"/.exec(rawValue);
    const exe = quoted ? quoted[1] : rawValue.split(/\s+/)[0];
    const dir = windowsDirname(exe);
    if (dir) dirs.push(dir);
  }
  return dirs;
}

/**
 * 展开 REG_EXPAND_SZ 里的 %VAR%（如 %ProgramFiles%），否则字面路径永远不存在。
 * @param {string} value
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
function expandRegEnv(value, env) {
  const source = env || process.env;
  return String(value || '').replace(/%([^%]+)%/g, (whole, name) => {
    const hit = source[name] !== undefined ? source[name] : source[String(name).toUpperCase()];
    return typeof hit === 'string' && hit !== '' ? hit : whole;
  });
}

/**
 * 探测官网 Windows 桌面版的内置 CLI。
 * 安装位置来源：1) 注册表卸载项——优先读命中子键的 InstallLocation（覆盖自定义
 * 安装盘/目录，修复 Issue #29），缺失时用 DisplayIcon / UninstallString 反推；
 * 旧的「直接从 /f /d 输出里找 InstallLocation 行」保留作兜底（默认路径场景更快）；
 * 2) 常见默认目录兜底（注册表被清理、安装器路径变体等）。
 * @param {{run?: (cmd: string, args: string[], timeoutMs: number) => Promise<string>,
 *          exists?: (p: string) => boolean, env?: Record<string, string | undefined>,
 *          force?: boolean}} [opts] 测试注入口（run/exists/env）；force 允许非 Windows 上运行解析逻辑
 * @returns {Promise<{cmd: string, installDir: string} | null>}
 */
async function probeDesktopDshCli(opts = {}) {
  if (process.platform !== 'win32' && !opts.force) return null;
  const run = typeof opts.run === 'function' ? opts.run : runCommandOutput;
  const exists = typeof opts.exists === 'function' ? opts.exists : fs.existsSync;
  const env = opts.env || process.env;
  const dirs = [];
  const keys = [
    'HKCU\\' + DESKTOP_UNINSTALL_KEY,
    'HKLM\\' + DESKTOP_UNINSTALL_KEY,
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
  ];
  // 子键路径可能含空格（按产品名建的卸载项），作为 cmd.exe 参数时需加引号。
  const quoteArg = (s) => (/\s/.test(s) ? '"' + s + '"' : s);
  for (const key of keys) {
    let out = '';
    try {
      // /f … /d 按「数据」搜，卸载项 DisplayName 为 "DeepSeek Harness <版本>"。
      out = await run('reg', ['query', key, '/s', '/f', '"DeepSeek Harness"', '/d'], 8000);
    } catch (_) {
      continue; // 该 hive 无匹配项或无权限：继续下一个
    }
    // A) 旧解析：安装路径本身含产品名时（默认安装目录）该行会被打印，直接可用。
    dirs.push(...parseRegInstallLocations(out));
    // B) 新解析：命中的卸载项子键逐条读取全部值——自定义目录（E:\DSH）也能拿到。
    for (const subkey of parseRegKeyPaths(out).slice(0, 16)) {
      try {
        const detail = await run('reg', ['query', quoteArg(subkey)], 6000);
        dirs.push(...parseRegSubkeyDirs(detail));
      } catch (_) {
        // 子键读取失败（权限/已卸载）：跳过
      }
    }
  }
  // 2) 默认安装目录兜底（注册表被清理、安装器路径变体等）。
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  dirs.push(path.join(localAppData, 'Programs', 'DeepSeek Harness'));
  dirs.push(path.join(env.ProgramFiles || 'C:\\Program Files', 'DeepSeek Harness'));
  dirs.push(path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'DeepSeek Harness'));
  return pickDesktopCli(dirs.map((dir) => (typeof dir === 'string' ? expandRegEnv(dir, env) : dir)), exists);
}

/** 定位桌面版内置 CLI（带缓存，避免面板每次刷新都查注册表）。 */
async function findDesktopDshCli() {
  if (desktopDshCache !== undefined && (Date.now() - desktopDshCacheAt) < DESKTOP_DSH_CACHE_MS) {
    return desktopDshCache;
  }
  const found = await probeDesktopDshCli();
  desktopDshCache = found;
  desktopDshCacheAt = Date.now();
  return found;
}

/**
 * 解析可用的 dsh 启动方式，按优先级返回 { cmd, prefix, kind } 或 null。
 * 1) 配置的 dsh 命令（默认 'dsh'，即 npm 全局安装、已写入 PATH）；
 * 2) 官网 Windows 桌面版内置 CLI（无需 PATH / npm / Node，桌面版自带 Electron runtime）；
 * 3) npx 缓存安装（npx 安装只缓存到 npx 目录，不写全局 PATH，
 *    此时 'dsh' 不在 PATH 里，但 'npx @deepseek-ai/dsh' 仍可运行）。
 * 探测 npx 用 --no-install：只检查本地/全局/npx 缓存，缺失时不触发下载，
 * 从而保留「完全未安装时弹出安装提示」的既有流程。
 * @param {{probe?: (cmd: string, args: string[]) => Promise<boolean>, desktop?: {cmd: string, installDir?: string} | null}} [opts]
 *   测试注入口：probe 替换命令探测，desktop 替换桌面版定位结果。
 * @returns {Promise<{cmd: string, prefix: string[], kind: string, installDir?: string} | null>}
 */
async function resolveDshInvocation(opts) {
  const probe = (opts && opts.probe) || runCommandOk;
  const cmd = getDshCommand();
  if (await probe(cmd, ['--version'])) {
    return { cmd, prefix: [], kind: 'command' };
  }
  const hasDesktopOverride = !!opts && Object.prototype.hasOwnProperty.call(opts, 'desktop');
  const desktop = hasDesktopOverride ? opts.desktop : await findDesktopDshCli();
  if (desktop) {
    if (await probe(desktop.cmd, ['--version'])) {
      console.info(tr('[DeepSeek Harness] 使用官网 Windows 桌面版内置 dsh：', '[DeepSeek Harness] Using the official Windows desktop built-in dsh: ') + desktop.cmd);
      return { cmd: desktop.cmd, prefix: [], kind: 'desktop', installDir: desktop.installDir };
    }
    console.warn(tr('[DeepSeek Harness] 检测到官网桌面版，但其内置 dsh CLI 无法运行：', '[DeepSeek Harness] Official desktop detected, but its built-in dsh CLI cannot run: ') + desktop.cmd);
  }
  if (await probe('npx', ['--no-install', '@deepseek-ai/dsh', '--version'])) {
    return { cmd: 'npx', prefix: ['--yes', '@deepseek-ai/dsh'], kind: 'npx' };
  }
  return null;
}

/**
 * 安装 dsh（npm 全局安装）。在远程场景即在服务器上执行。
 * @returns {Promise<void>}
 */
function installDsh() {
  return new Promise((resolve, reject) => {
    exec('npm install -g @deepseek-ai/dsh', {
      timeout: 300000,
      windowsHide: true
    }, (err, _stdout, stderr) => {
      if (err) {
        reject(new Error((stderr || '').trim() || err.message));
      } else {
        resolve();
      }
    });
  });
}

/**
 * 确保 dsh 已安装。未安装时，按配置提示用户并代为安装。
 * @returns {Promise<boolean>} 最终是否已安装可用。
 */
async function ensureDshInstalled() {
  // 已解析成功过的启动方式直接复用（15 分钟内）：避免每次提问都起子进程探测
  // dsh/npx（并发聊天时重复探测会拖慢扩展宿主、造成后一个聊天卡顿）。
  if (dshInvocation && (Date.now() - dshInvocationAt) < 15 * 60 * 1000) {
    return true;
  }
  const inv = await resolveDshInvocation();
  if (inv) {
    dshInvocation = inv;
    dshInvocationAt = Date.now();
    return true;
  }

  if (!cfg().get('dshPanel.autoInstallDsh', true)) {
    return false;
  }

  // 按钮文案与比较共用同一常量：两边各自翻译会失配（用户点了却认不出来）。
  const INSTALL = tr('安装', 'Install');
  const choice = await vscode.window.showWarningMessage(
    tr('检测到当前环境未安装 DeepSeek Harness (dsh)，是否现在安装？', 'DeepSeek Harness (dsh) is not installed in this environment. Install it now?'),
    { modal: true },
    INSTALL
  );
  if (choice !== INSTALL) {
    return false;
  }

  const installed = await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: tr('正在安装 DeepSeek Harness（npm install -g @deepseek-ai/dsh）…', 'Installing DeepSeek Harness (npm install -g @deepseek-ai/dsh)...'),
    cancellable: false
  }, async () => {
    try {
      await installDsh();
      return true;
    } catch (e) {
      // 桌面版用户通常没有 Node/npm：明确给出「装桌面版」这条路，别让用户去翻日志。
      const hint = process.platform === 'win32'
        ? tr('（也可改用官网 Windows 桌面版，扩展会自动识别它；或在 dshPanel.dshCommand 里直接指定其 CLI 路径）', '(You can also use the official Windows desktop version; the extension detects it automatically, or set its CLI path directly in dshPanel.dshCommand)')
        : '';
      vscode.window.showErrorMessage(tr('DeepSeek Harness 安装失败：{msg}{hint}', 'DeepSeek Harness installation failed: {msg}{hint}', { msg: e.message, hint }));
      return false;
    }
  });

  if (!installed) {
    return false;
  }
  const after = await resolveDshInvocation();
  if (after) {
    dshInvocation = after;
    dshInvocationAt = Date.now();
    return true;
  }
  return false;
}

/**
 * 工作区目录：优先 VS Code 打开的第一个工作区文件夹，否则退回用户主目录。
 * 这就是 dsh 启动时的工作区（cwd）。
 * @returns {string}
 */
function getWorkspaceDir() {
  const folders = vscode.workspace.workspaceFolders;
  if (folders && folders.length > 0) {
    return folders[0].uri.fsPath;
  }
  return os.homedir();
}

/**
 * 该路径能否作为「要钉住的 DSH 工作区」下发。
 * 只认非空、≤4096、无控制字符、无 scheme 的本地路径（Windows 盘符 `C:\` 不受影响）。
 * 页面侧还会再校验一遍——两侧规则必须一致，改这里要同步插件。
 * @param {unknown} raw
 * @returns {boolean}
 */
function isValidWorkspacePinPath(raw) {
  if (typeof raw !== 'string') return false;
  const value = raw.trim();
  if (value.length === 0 || value.length > 4096) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return false;
  return true;
}

/** 是否启用「面板打开时把 DSH 工作区指向当前文件夹」。 */
function workspacePinEnabled() {
  return cfg().get(WORKSPACE_PIN_KEY, true) !== false;
}

/**
 * 要钉住的工作区路径；返回空串表示不下发（开关关闭 / 空窗口 / 路径不合法）。
 * 空窗口必须返回空串：`getWorkspaceDir()` 此时退到用户主目录，把 `~` 钉成工作区是错的。
 * @returns {string}
 */
function workspacePinPath() {
  if (!workspacePinEnabled()) return '';
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) return '';
  const first = folders[0];
  const raw = first && first.uri ? first.uri.fsPath : '';
  return isValidWorkspacePinPath(raw) ? raw : '';
}

/**
 * 探测 DSH 服务是否可访问。连接成功（任意状态码）即视为已打开。
 * @param {string} url
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
function checkUrl(url, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const lib = url.startsWith('https://') ? https : http;
    const req = lib.get(url, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(false);
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 向 DSH 的 /api 端点发送 JSON RPC 请求。
 * @param {string} url
 * @param {object} payload
 * @param {number} timeoutMs
 * @returns {Promise<any>}
 */
function httpPostJson(url, payload, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (e) {
      reject(e);
      return;
    }
    const lib = target.protocol === 'https:' ? https : http;
    const data = JSON.stringify(payload);
    // 远程模式下代理会拒绝无密钥请求：扩展自身的 /api 调用统一带上当前代理密钥
    // （直连 dsh 时多一个自定义头，dsh 忽略，无副作用）。
    const proxyAuth = (remoteAuthProxyKey() || {});
    const req = lib.request({
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname + target.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        ...proxyAuth
      }
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        let out;
        try {
          out = JSON.parse(body);
        } catch {
          out = { raw: body };
        }
        out.__httpStatus = res.statusCode;
        resolve(out);
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.write(data);
    req.end();
  });
}

/**
 * 向 DSH 的 /api 端点发送 GET 并解析 JSON（轮级变更取数用）。
 * 非 2xx 一律 reject，错误对象带 `status` 供调用方区分「路由不存在」与「取数失败」。
 * @param {string} url
 * @param {number} timeoutMs
 * @returns {Promise<any>}
 */
function httpGetJson(url, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (e) {
      reject(e);
      return;
    }
    const lib = target.protocol === 'https:' ? https : http;
    const req = lib.get({
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname + target.search,
      method: 'GET',
      headers: { Accept: 'application/json' }
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        body += c;
        // 上限同理：超过单侧上限的响应不可能用来造 diff。
        if (body.length > 2 * MAX_DIFF_SIDE_BYTES) req.destroy(new Error('response too large'));
      });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const err = new Error('HTTP ' + res.statusCode);
          err.status = res.statusCode;
          // 保留响应体：轮级路由用 404 的 error 码区分「插件没装/结构不符」
          // 与「会话已释放/该轮没记录」，文案不同（spec 005 第 8 节）。
          err.body = body;
          reject(err);
          return;
        }
        try {
          resolve(JSON.parse(body || 'null'));
        } catch (e) {
          reject(new Error(tr('响应不是 JSON', 'Response is not JSON')));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
  });
}

/**
 * 判断是否为 VS Code 注入的"非对话"内容块（系统提示词/环境信息/上下文提醒等）。
 * @param {string} t
 * @returns {boolean}
 */
function isJunkUserText(t) {
  if (!t) return true;
  if (/^You are an expert/i.test(t)) return true; // VS Code 系统提示词（含 <instructions><skills><description> 等）
  if (t.indexOf('<instructions>') >= 0 && t.indexOf('<skills>') >= 0) return true;
  if (/^\s*<(environment_info|workspace_info|context|reminderInstructions|user_info|instructions|userMemory|sessionMemory|repoMemory)>/.test(t)) return true;
  return false;
}

/**
 * 从 <userRequest>...</userRequest> 包裹中提取真实提问；未包裹返回 null。
 * @param {string} t
 * @returns {string|null}
 */
function extractUserRequest(t) {
  let m = t.match(/<userRequest>\s*([\s\S]*?)\s*<\/userRequest>/);
  if (m) return m[1].trim();
  // VS Code 也会把真实提问包在 <prompt>…</prompt> 里（前面常跟 instructions/上下文块）
  m = t.match(/<prompt>\s*([\s\S]*?)\s*<\/prompt>/);
  return m ? m[1].trim() : null;
}

/**
 * 剥离 VS Code 注入的 Copilot instructions 前置说明与 <instructions>…</instructions> 块。
 * 这些是「上下文」不是用户提问；DSH 有自己的指令体系，不应作为对话内容回传。
 * @param {string} t
 * @returns {string}
 */
function stripCopilotContext(t) {
  let s = String(t || '');
  // 去掉 <instructions>…</instructions>（含 .copilot/instructions 附件与 AGENTS.md 等引用）
  s = s.replace(/<instructions>[\s\S]*?<\/instructions>/gi, '');
  // 去掉 VS Code 的 instructions 前置说明句（中英文变体兜底）
  s = s.replace(/when generating code, please follow these user provided coding instructions\.?/gi, '');
  s = s.replace(/you can ignore an instruction if it contradicts a system message\.?/gi, '');
  return s.trim();
}

/**
 * 把 VS Code 当前工作区注册到 DSH 的工作区列表。
 * workspace/create 是幂等的：已存在时返回现有记录，不会重复。
 * 尽力而为，失败不影响面板渲染。
 * @returns {Promise<boolean>}
 */
async function registerWorkspace() {
  if (!cfg().get('dshPanel.autoRegisterWorkspace', true)) {
    return false;
  }
  try {
    const base = await apiBase();
    const value = await dshRpc(base, 'workspace.create', { path: getWorkspaceDir() }, 8000);
    return !!value;
  } catch {
    return false;
  }
}

// =====================================================================
// dsh web 浏览器认证（dsh 0.1.2-rc 起新增）与本地受管认证代理
// ---------------------------------------------------------------------
// 新版 dsh web 每次启动都会生成一个「进程启动令牌」，并往 stdout 打印形如
//   dsh web: http://127.0.0.1:3080/?token=<64位令牌>
// 的认证链接；浏览器打开该链接时，服务器用令牌换取 `HttpOnly; SameSite=Strict`
// 的签名 Cookie（绑定请求 Host），此后所有请求凭 Cookie 通过；裸地址一律 401。
// /api 另有浏览器信任围栏：Host 必须回环（或受信）、Origin 必须与 Host 一致、
// 拒绝跨站 sec-fetch-site。
//
// webview 里 dsh 页面处于第三方 iframe 上下文，SameSite=Strict 的 Cookie 在
// 其中无法设置也无法携带，因此「iframe 直接加载 token 链接」不可靠。故改为：
// 扩展捕获 stdout 里的令牌链接，在本机回环随机端口启动「认证代理」，由代理
// 完成令牌→Cookie 换发，随后给每个转发请求注入 Cookie 与 Host。webview 与
// 扩展自身的 /api 调用全部改走代理——不关闭 dsh 任何安全机制，全程无感。
// =====================================================================

const AUTH_PROXY_STATE_KEY = 'dsh.webAuth.tokenCache';

/**
 * dshPanel.url 是否指向回环地址（以扩展宿主视角）。
 *
 * 扩展声明 `extensionKind: ["workspace"]`，所以本地 / WSL Remote / Remote-SSH /
 * Dev Containers 下扩展宿主都与 dsh 同机：只要 url 是回环地址，宿主就能直连，
 * 受管认证代理也就能建起来（代理监听宿主回环）。区别只在「客户端 webview 能否
 * 直接访问宿主的 127.0.0.1」——WSL 可以（VS Code 的 localhost 转发），真远程不行，
 * 需要 asExternalUri 把代理端口转发一次（见 toClientUrl）。
 * @returns {boolean}
 */
function isLocalLoopbackTarget() {
  try {
    const u = new URL(getUrl());
    return isLoopbackHostname(u.hostname);
  } catch {
    return false;
  }
}

/**
 * 是否处于「真远程」窗口：Remote-SSH / Dev Containers 等，客户端 webview 访问不到
 * 宿主的 127.0.0.1，必须经 asExternalUri 把端口转发到客户端。
 * WSL Remote 例外：VS Code 的 localhost 转发让 Windows 侧直达 WSL 回环，无需转发。
 * @returns {boolean}
 */
function needsPortForwarding() {
  return !!(vscode.env && vscode.env.remoteName && vscode.env.remoteName !== 'wsl');
}

/**
 * 把「扩展宿主可达的地址」转换成「客户端 webview/浏览器可达的地址」。
 * 真远程经 vscode.env.asExternalUri 建立端口转发（返回客户端本机转发地址或隧道域名），
 * 本地 / WSL 原样返回（行为不变）。
 * @param {string} url
 * @returns {Promise<{url: string, forwarded: boolean}>} forwarded=false 表示无需转发或转发失败
 */
async function toClientUrlInfo(url) {
  if (!needsPortForwarding()) return { url, forwarded: false };
  try {
    const external = await vscode.env.asExternalUri(vscode.Uri.parse(url));
    const out = external && typeof external.toString === 'function' ? external.toString() : '';
    return { url: out || url, forwarded: !!out };
  } catch (e) {
    console.warn(tr('[DeepSeek Harness] asExternalUri 端口转发失败，退回宿主地址：', '[DeepSeek Harness] asExternalUri port forwarding failed, falling back to the host address: ') + ((e && e.message) || e));
    return { url, forwarded: false };
  }
}

/**
 * toClientUrlInfo 的简写：只要地址（转发失败时退回宿主地址）。
 * @param {string} url
 * @returns {Promise<string>}
 */
async function toClientUrl(url) {
  return (await toClientUrlInfo(url)).url;
}

/** 与 dsh 服务端一致的 Host 归一化：new URL('http://' + host).host。 */
function normAuthority(hostHeader) {
  try {
    return new URL('http://' + String(hostHeader || '')).host;
  } catch {
    return undefined;
  }
}

function isLoopbackHostname(hostname) {
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostname);
}

/** 回环认证链接的 token 不属于服务地址，不能进入 iframe 基址、错误提示或缓存键。 */
function splitDshTarget(raw) {
  try {
    const u = new URL(raw);
    if (!['http:', 'https:'].includes(u.protocol) || !isLoopbackHostname(u.hostname) || !u.searchParams.has('token')) {
      return { url: raw, token: null };
    }
    const values = u.searchParams.getAll('token');
    const token = values.length === 1 && /^[A-Za-z0-9_.-]+$/.test(values[0]) ? values[0] : null;
    u.searchParams.delete('token');
    return { url: !u.search && !u.hash && u.pathname === '/' && !u.username && !u.password ? u.origin : u.toString(), token };
  } catch {
    return { url: raw, token: null };
  }
}

function dshAuthTargetKey(raw) {
  try {
    const u = new URL(splitDshTarget(raw).url);
    u.hash = '';
    return u.href;
  } catch { return raw; }
}

/** 排障只展示连接端点，不展示 URL 查询、路径中的认证参数或用户名。 */
function dshConnectionHint(raw) {
  try {
    const url = new URL(raw);
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : tr('配置的 DSH 地址', 'Configured DSH address');
  } catch { return tr('配置的 DSH 地址', 'Configured DSH address'); }
}

function tokenForTarget(url) {
  return dshLaunchTokenTarget === dshAuthTargetKey(url) ? dshLaunchToken : null;
}

/** 从认证链接或裸令牌字符串中提取 token 参数值。 */
function extractTokenParam(input) {
  const s = String(input || '').trim();
  if (/^[A-Za-z0-9_.\-]{16,}$/.test(s)) return s; // 本身就是令牌
  const m = s.match(/[?&]token=([A-Za-z0-9_.\-]+)/);
  return m ? m[1] : null;
}

/**
 * 学习/更新 dsh 启动令牌（来自 stdout 行或用户粘贴的认证链接）。
 * 更新后立即为代理的本机来源（127.0.0.1 / localhost）静默换发 Cookie，
 * 并把令牌缓存进 globalState，供其他 VS Code 窗口 / 重载后复用（免打扰）。
 * @param {string} tokenOrUrl
 * @returns {boolean} 是否成功提取到令牌
 */
/** 记录/持久化 dsh 的 web 认证能力（true=支持，false=老版无认证）。 */
function setDshAuthCapable(value) {
  dshAuthCapable = value;
  if (gContext) {
    gContext.globalState.update('dsh.authCapable', value).then(() => {}, () => {});
  }
}

function learnDshToken(tokenOrUrl, url = getUrl()) {
  const token = extractTokenParam(tokenOrUrl);
  if (!token) return false;
  const target = dshAuthTargetKey(url);
  dshLaunchToken = token;
  dshLaunchTokenTarget = target;
  if (dshAuthCapable !== true) {
    setDshAuthCapable(true);
  }
  if (gContext) {
    gContext.globalState.update(AUTH_PROXY_STATE_KEY, {
      target,
      token: token,
      ts: Date.now()
    }).then(() => {}, () => {});
  }
  if (authProxy && dshAuthTargetKey(authProxy.target()) === target) authProxy.onToken(token);
  return true;
}

/**
 * 确保本地受管认证代理已启动（127.0.0.1 随机端口，仅本机可访问）。
 * 目标非回环地址、或真远程场景被 dshPanel.remoteAuthProxy 关闭时返回 null（维持原直连行为）。
 * @returns {Promise<object|null>}
 */
/** 当前场景是否应启用受管认证代理：回环目标；真远程还需用户未关闭 remoteAuthProxy。 */
function authProxyWanted() {
  if (!isLocalLoopbackTarget()) return false;
  if (needsPortForwarding() && !cfg().get('dshPanel.remoteAuthProxy', true)) return false;
  return true;
}

async function ensureAuthProxy() {
  if (!authProxyWanted()) {
    // 配置把代理关掉（或目标改成非回环）时，及时释放旧代理，避免残留监听。
    if (authProxy) {
      const old = authProxy;
      authProxy = null;
      authProxyPromise = null;
      await old.close().catch(() => {});
    }
    return null;
  }
  const remote = needsPortForwarding();
  if (authProxy) {
    if (authProxy.target() !== getUrl() || authProxy.remoteMode() !== remote) {
      // 目标/远程模式被改配置：旧 Cookie/令牌/来源白名单对新实例无效，整组重建。
      const old = authProxy;
      authProxy = null;
      authProxyPromise = null;
      await old.close().catch(() => {});
    } else {
      const configured = splitDshTarget(getConfiguredUrl());
      if (configured.token !== activeProxyConfiguredToken) {
        activeProxyConfiguredToken = configured.token;
        if (configured.token) authProxy.onToken(configured.token, authProxy.token());
      }
      return authProxy;
    }
  }
  if (authProxyPromise) return authProxyPromise;
  authProxyPromise = (async () => {
    let proxy;
    try {
      proxy = await createAuthProxy(getUrl(), { remote });
    } catch (e) {
      console.error(tr('[DeepSeek Harness] 认证代理启动失败，回退直连：', '[DeepSeek Harness] Auth proxy failed to start, falling back to a direct connection: '), e);
      return null;
    }
    authProxy = proxy;
    // 优先复用其他窗口/上次会话缓存的令牌与认证能力标记，尽量无感。
    if (gContext) {
      try {
        if (dshAuthCapable === undefined) {
          const cap = gContext.globalState.get('dsh.authCapable');
          if (typeof cap === 'boolean') dshAuthCapable = cap;
        }
      } catch { /* 忽略缓存读取失败 */ }
    }
    const url = proxy.target();
    let cachedToken = null;
    if (gContext) {
      try {
        const cache = gContext.globalState.get(AUTH_PROXY_STATE_KEY);
        if (cache && dshAuthTargetKey(cache.target) === dshAuthTargetKey(url) && typeof cache.token === 'string') {
          cachedToken = cache.token;
        }
      } catch { /* 忽略缓存读取失败 */ }
    }
    const configured = splitDshTarget(getConfiguredUrl());
    const explicitToken = dshAuthTargetKey(configured.url) === dshAuthTargetKey(url) ? configured.token : null;
    activeProxyConfiguredToken = explicitToken;
    // stdout / 用户刚粘贴的令牌优先。配置地址里若残留旧令牌，不覆盖已知可用的 Cookie。
    const learned = tokenForTarget(url);
    if (learned) proxy.onToken(learned);
    else if (explicitToken) proxy.onToken(explicitToken, cachedToken);
    else if (cachedToken) proxy.onToken(cachedToken);
    return proxy;
  })();
  const result = await authProxyPromise;
  if (result === null) authProxyPromise = null; // 失败允许下次重试
  return result;
}

/**
 * 创建认证代理 HTTP 服务器：
 * - 监听 127.0.0.1 随机端口（localhost 亦可访问，服务于标签页 origin 隔离）；
 * - 每个来源 authority（请求 Host）独立持有换取到的签名 Cookie；
 * - 转发时注入 Host 与 Cookie；遇 401 且持有令牌时自动重换并重试一次；
 * - 响应剥离 Set-Cookie（Cookie 由代理持有，不进 webview 第三方上下文）；
 * - WebSocket 升级按原头转发并双向透传（注入 Host/Cookie）。
 *
 * 远程窗口（Remote-SSH / Dev Containers）下的额外约束：代理经 asExternalUri 把端口
 * 转发给客户端后，服务器回环上就多了一个可被同机其他用户枚举到的端口。因此 remote
 * 模式会对**无密钥请求**要求 Host 属于「扩展已经转发给客户端的 authority」白名单
 * （acceptClientAuthority 登记），扩展自身的请求用 x-dsh-proxy-key 头放行；其他一律 403。
 * 本地模式保持原行为（Host 即代理自身 authority），不做额外校验。
 * @param {string} targetUrl dsh web 服务地址
 * @param {{remote?: boolean}} [options]
 * @returns {Promise<object>} 代理句柄
 */
function createAuthProxy(targetUrl, options) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl);
    const targetPort = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
    const remoteMode = !!(options && options.remote);
    // 扩展自身访问代理的共享密钥（远程模式下无密钥只能靠客户端 authority 白名单）。
    const proxyKey = crypto.randomBytes(24).toString('base64url');
    // iframe 首次跨站导航的专用能力：不能仅凭 Host 或跨站请求头放行，
    // 否则任意网页都可能借代理注入的认证 Cookie 绕过 DSH 的浏览器围栏。
    const embedKey = crypto.randomBytes(32).toString('base64url');
    const embedParam = '__dsh_vscode_embed';
    const clientAuthorities = new Set(); // 已转发给客户端的 authority（远程模式白名单）
    const cookies = new Map(); // authority -> 'name=value'
    const exchanges = new Map(); // authority -> { token, promise }（同一令牌并发去重）
    let token = null;
    let port = 0;

    /** 扩展自身请求带的密钥头（本地模式同样发送，代理侧本地不校验，无副作用）。 */
    function keyHeaders() {
      return { 'x-dsh-proxy-key': proxyKey };
    }

    /** 远程模式：无密钥请求只放行已登记给客户端的 authority。 */
    function allowsRequest(req) {
      if (!remoteMode) return true;
      if (req.headers && req.headers['x-dsh-proxy-key'] === proxyKey) return true;
      const authority = normAuthority(req.headers && req.headers.host);
      return !!(authority && clientAuthorities.has(authority));
    }

    /** 为指定 authority 换发 Cookie（GET /?token=，Host 指向代理自身 authority）。 */
    function exchangeFor(authority) {
      const key = normAuthority(authority) || String(authority);
      const exchangeToken = token;
      if (!exchangeToken) return Promise.resolve(null);
      const inFlight = exchanges.get(key);
      if (inFlight && inFlight.token === exchangeToken) return inFlight.promise;
      const p = new Promise((done) => {
        const req = http.request({
          hostname: target.hostname,
          port: targetPort,
          path: '/?token=' + encodeURIComponent(exchangeToken),
          method: 'GET',
          headers: { host: key, connection: 'close', accept: '*/*' }
        }, (res) => {
          res.resume();
          let cookieValue = null;
          const setCookies = res.headers['set-cookie'];
          if (res.statusCode === 303 && Array.isArray(setCookies) && setCookies.length > 0) {
            const raw = setCookies[0];
            const eq = raw.indexOf('=');
            const semi = raw.indexOf(';');
            if (eq > 0 && (semi < 0 || semi > eq)) cookieValue = raw.slice(0, semi < 0 ? raw.length : semi).trim();
          }
          if (token !== exchangeToken) return done(null);
          if (cookieValue) cookies.set(key, cookieValue);
          done(cookieValue);
        });
        req.on('error', () => done(null));
        req.setTimeout(5000, () => req.destroy(new Error('auth exchange timeout')));
        req.end();
      }).finally(() => {
        if (exchanges.get(key)?.promise === p) exchanges.delete(key);
      });
      exchanges.set(key, { token: exchangeToken, promise: p });
      return p;
    }

    /** 令牌到位后为两个本机来源静默预换 Cookie。 */
    async function preAuth() {
      if (!token) return false;
      const [baseCookie] = await Promise.all([
        exchangeFor(`127.0.0.1:${port}`),
        exchangeFor(`localhost:${port}`)
      ]);
      return !!baseCookie;
    }

    /** 无 Cookie 时的鉴权探测：直接访问上游首页的状态码（401 = 需认证）。 */
    function probeIndexStatus(timeoutMs = 4000) {
      return new Promise((done) => {
        try {
          const req = http.request({
            hostname: target.hostname,
            port: targetPort,
            path: '/',
            method: 'GET',
            headers: { accept: '*/*' }
          }, (res) => {
            res.resume();
            done(res.statusCode || 0);
          });
          req.on('error', () => done(0));
          req.setTimeout(timeoutMs, () => { req.destroy(); done(0); });
          req.end();
        } catch {
          done(0);
        }
      });
    }

    /** 端到端自检：请求代理自身首页（走完整转发链），200 即「webview 可用」。 */
    function probeSelf(timeoutMs = 2500) {
      return new Promise((done) => {
        try {
          const req = http.get({
            host: '127.0.0.1',
            port,
            path: '/',
            headers: keyHeaders(),
            agent: new http.Agent({ keepAlive: false })
          }, (res) => {
            res.resume();
            done(res.statusCode || 0);
          });
          req.on('error', () => done(0));
          req.setTimeout(timeoutMs, () => { req.destroy(); done(0); });
        } catch {
          done(0);
        }
      });
    }

    /** 只有持有随机能力的 iframe 导航可移除跨站标记；其余请求保留上游围栏。 */
    function embedNavigation(req) {
      let url;
      try { url = new URL(req.url, 'http://proxy.invalid'); } catch { return { allowed: false, hasParam: false, path: req.url }; }
      const keys = url.searchParams.getAll(embedParam);
      if (!keys.length) return { allowed: false, hasParam: false, path: req.url };
      url.searchParams.delete(embedParam); // 能力不能泄漏到上游 DSH 或其访问日志
      const supplied = Buffer.from(keys[0]);
      const expected = Buffer.from(embedKey);
      const authority = normAuthority(req.headers.host);
      const validAuthority = remoteMode ? clientAuthorities.has(authority)
        : authority === `127.0.0.1:${port}` || authority === `localhost:${port}`;
      const panelDocument = validAuthority && url.pathname === '/' && keys.length === 1
        && supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected)
        && req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'iframe';
      const allowed = panelDocument && req.headers['sec-fetch-site'] === 'cross-site';
      return { allowed, panelDocument, hasParam: true, path: url.pathname + url.search };
    }

    /** 清理 hop-by-hop 头，注入 Host/Cookie 后转发。 */
    function buildForwardHeaders(req, authority, cookieValue, embedAllowed) {
      const headers = { ...req.headers };
      delete headers.host;
      delete headers.cookie;
      if (embedAllowed) delete headers['sec-fetch-site'];
      for (const h of ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailers', 'transfer-encoding', 'upgrade']) {
        delete headers[h];
      }
      headers.host = authority;
      if (cookieValue) headers.cookie = cookieValue;
      return headers;
    }

    /** 普通 HTTP 转发（含 401 自动重换重试一次）。 */
    async function forward(req, res) {
      const authority = normAuthority(req.headers.host) || `127.0.0.1:${port}`;
      const embed = embedNavigation(req);
      let cookie = cookies.get(authority) || null;
      if (!cookie && token) cookie = await exchangeFor(authority);
      let status = await attempt(cookie);
      if (status === 401 && token) {
        const fresh = await exchangeFor(authority);
        if (fresh && fresh !== cookie) status = await attempt(fresh);
      }
      // 上游 401 在第一次转发时被截获以重试；最终仍失败必须结束响应，否则面板一直空白。
      if (status === 401 && !res.headersSent) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        res.end(tr('DeepSeek Harness：认证已失效或尚未完成（HTTP 401）。请刷新面板并粘贴当前实例的认证链接；无需重启服务。',
          'DeepSeek Harness: authentication expired or not yet completed (HTTP 401). Refresh the panel and paste the current instance auth link; no need to restart the service.'));
      }
      return status;

      function attempt(cookieValue) {
        return new Promise((done) => {
          let settled = false;
          const finish = (v) => { if (!settled) { settled = true; done(v); } };
          let upstream;
          try {
            upstream = http.request({
              hostname: target.hostname,
              port: targetPort,
              path: embed.path,
              method: req.method,
              headers: buildForwardHeaders(req, authority, cookieValue, embed.allowed)
            }, (ures) => {
              if (ures.statusCode === 401) {
                // 只淘汰刚被拒绝的 Cookie，不覆盖并发请求刚换发的新 Cookie。
                if (cookieValue && cookies.get(authority) === cookieValue) cookies.delete(authority);
                ures.resume();
                finish(401);
                return;
              }
              if (ures.statusCode === 403 && embed.panelDocument) {
                // 不修改 Host / Origin 信任规则；只向本扩展授权的主页面解释真实上游拒绝。
                ures.resume();
                res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
                res.end(tr('DeepSeek Harness：DSH 拒绝了面板请求（HTTP 403）。', 'DeepSeek Harness: DSH rejected the panel request (HTTP 403).') + (remoteMode
                  ? tr('请核对 Remote 设置中的 DSH 地址、实际监听端口及 VS Code 的私有回环端口转发；不要关闭 DSH 的来源校验。', 'Check the DSH address in the Remote settings, the actual listening port, and VS Code private loopback port forwarding; do not disable DSH origin validation.')
                  : tr('请核对 DSH 地址和版本，再刷新面板。', 'Check the DSH address and version, then refresh the panel.')));
                finish(403);
                return;
              }
              const outHeaders = { ...ures.headers };
              delete outHeaders['set-cookie'];
              delete outHeaders['transfer-encoding'];
              delete outHeaders['connection'];
              // 文档 URL 含能力值，不允许导航到其他站点时作为 Referer 泄漏。
              if (embed.hasParam) {
                outHeaders['referrer-policy'] = 'no-referrer';
                outHeaders['cache-control'] = 'no-store';
              }
              res.writeHead(ures.statusCode || 502, outHeaders);
              ures.pipe(res);
              ures.on('end', () => finish(ures.statusCode || 0));
              ures.on('error', () => finish(ures.statusCode || 0));
            });
          } catch {
            finish(0);
            return;
          }
          upstream.on('error', () => {
            if (!res.headersSent) {
              res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
            }
            try { res.end(tr('DeepSeek Harness 代理：上游 dsh 连接失败', 'DeepSeek Harness proxy: upstream dsh connection failed')); } catch { /* noop */ }
            finish(0);
          });
          req.on('error', () => { try { upstream.destroy(); } catch { /* noop */ } });
          req.pipe(upstream);
        });
      }
    }

    /** WebSocket 升级透传（注入 Host/Cookie，原始字节双向转发）。 */
    function onUpgrade(req, socket, head) {
      if (!allowsRequest(req)) {
        try {
          socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
          socket.destroy();
        } catch { /* noop */ }
        return;
      }
      const authority = normAuthority(req.headers.host) || `127.0.0.1:${port}`;
      // 即使能力被错误用于 WebSocket，也不能将它转发给上游或清理跨站标记。
      const path = embedNavigation(req).path;
      const cookie = cookies.get(authority) || null;
      const headers = { ...req.headers };
      headers.host = authority;
      if (cookie) headers.cookie = cookie;
      const upstream = http.request({
        hostname: target.hostname,
        port: targetPort,
        path,
        method: req.method,
        headers
      });
      upstream.on('upgrade', (ures, usocket, uhead) => {
        try {
          const lines = [`HTTP/1.1 ${ures.statusCode} ${ures.statusMessage || ''}`.trimEnd()];
          for (const [k, v] of Object.entries(ures.headers)) {
            if (Array.isArray(v)) { for (const vv of v) lines.push(`${k}: ${vv}`); }
            else if (v !== undefined) lines.push(`${k}: ${v}`);
          }
          socket.write(lines.join('\r\n') + '\r\n\r\n');
          if (uhead && uhead.length) usocket.write(uhead);
          const cleanup = () => {
            try { socket.destroy(); } catch { /* noop */ }
            try { usocket.destroy(); } catch { /* noop */ }
          };
          socket.on('error', cleanup);
          usocket.on('error', cleanup);
          socket.on('close', cleanup);
          usocket.on('close', cleanup);
          usocket.pipe(socket);
          socket.pipe(usocket);
        } catch {
          try { socket.destroy(); } catch { /* noop */ }
        }
      });
      upstream.on('response', (ures) => {
        // 上游拒绝升级（如 401/404）：把状态原样回给客户端。
        const chunks = [];
        ures.on('data', (c) => chunks.push(c));
        ures.on('end', () => {
          try {
            socket.write(
              `HTTP/1.1 ${ures.statusCode} ${ures.statusMessage || ''}\r\n` +
              'content-type: text/plain; charset=utf-8\r\nconnection: close\r\n\r\n' +
              Buffer.concat(chunks).toString('utf8')
            );
            socket.end();
          } catch {
            try { socket.destroy(); } catch { /* noop */ }
          }
        });
      });
      upstream.on('error', () => { try { socket.destroy(); } catch { /* noop */ } });
      upstream.end();
    }

    const server = http.createServer((req, res) => {
      if (!allowsRequest(req)) {
        // 远程模式：无密钥且 Host 不在客户端转发白名单（同机他人枚举到该端口的典型请求）。
        try {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(tr('DeepSeek Harness 认证代理：拒绝未授权的来源', 'DeepSeek Harness auth proxy: unauthorized source rejected'));
        } catch { /* noop */ }
        return;
      }
      forward(req, res).catch(() => { try { res.destroy(); } catch { /* noop */ } });
    });
    server.on('upgrade', onUpgrade);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      server.removeAllListeners('error');
      server.on('error', (e) => console.error(tr('[DeepSeek Harness] 认证代理错误：', '[DeepSeek Harness] Auth proxy error: '), e));
      resolve({
        target: () => targetUrl,
        port: () => port,
        remoteMode: () => remoteMode,
        baseUrl: () => `http://127.0.0.1:${port}`,
        /** 仅供受信 VS Code 面板嵌入；不要用于普通浏览器链接或日志。 */
        embedUrl: (url) => {
          const u = new URL(url);
          u.searchParams.set(embedParam, embedKey);
          return u.toString();
        },
        urlForTab: () => {
          const u = new URL(`http://127.0.0.1:${port}`);
          u.hostname = 'localhost';
          return u.toString();
        },
        hasCookieForBase: () => cookies.has(`127.0.0.1:${port}`),
        hasCookieForTab: () => cookies.has(`localhost:${port}`),
        token: () => token,
        /** 扩展自身访问代理的密钥头（远程模式下无密钥请求会被 403）。 */
        keyHeaders,
        /** 登记一个已转发给客户端的 authority（远程模式白名单，来自 asExternalUri 结果）。 */
        acceptClientAuthority: (authority) => {
          const norm = normAuthority(authority);
          if (norm) clientAuthorities.add(norm);
        },
        status: () => ({
          target: targetUrl,
          proxy: `http://127.0.0.1:${port}`,
          remoteMode,
          clientAuthorities: [...clientAuthorities],
          tokenKnown: !!token,
          authedAuthorities: [...cookies.keys()]
        }),
        /** 供「在浏览器中打开」：携带当前令牌的认证链接（真实浏览器可自行换 Cookie）。 */
        authenticatedUrl: () => {
          if (!token) return targetUrl;
          try {
            const u = new URL(targetUrl);
            u.pathname = '/';
            u.search = '';
            u.hash = '';
            u.searchParams.set('token', token);
            return u.toString();
          } catch {
            return targetUrl;
          }
        },
        onToken: (t, fallback) => {
          token = t;
          preAuth().then((authenticated) => {
            // 配置里可能残留重启前的链接。只在本次换发失败且尚无更新令牌时试缓存。
            if (!authenticated && token === t && fallback && fallback !== t) {
              token = fallback;
              return preAuth();
            }
          }).catch(() => {});
        },
        exchangeFor,
        probeIndexStatus,
        probeSelf,
        /** 等待基础来源（127.0.0.1）的 Cookie 就绪或超时；无令牌时立即返回。 */
        waitAuthed: (ms = 8000) => new Promise((done) => {
          if (!token || cookies.has(`127.0.0.1:${port}`)) { done(); return; }
          const t0 = Date.now();
          const timer = setInterval(() => {
            if (cookies.has(`127.0.0.1:${port}`) || Date.now() - t0 > ms) {
              clearInterval(timer);
              done();
            }
          }, 120);
        }),
        close: () => new Promise((done) => {
          try {
            server.close(() => done());
            setTimeout(() => done(), 1500).unref();
          } catch { done(); }
        })
      });
    });
  });
}

/** 无代理时对 dsh 首页做直接状态探测（401 = 新版需要认证，用于让引导可达）。 */
function probeDirectIndexStatus(timeoutMs = 4000) {
  return new Promise((done) => {
    try {
      const u = new URL(getUrl());
      const lib = u.protocol === 'https:' ? https : http;
      const req = lib.request({
        hostname: u.hostname,
        port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
        path: '/',
        method: 'GET',
        headers: { accept: '*/*' }
      }, (res) => {
        res.resume();
        done(res.statusCode || 0);
      });
      req.on('error', () => done(0));
      req.setTimeout(timeoutMs, () => { req.destroy(); done(0); });
      req.end();
    } catch {
      done(0);
    }
  });
}

/**
 * 为面板解析最终展示地址：
 * - 代理可用且 Cookie 就绪 → 代理地址（webview 由此获得无感认证）；
 * - 代理可用但未认证且上游 401 → { unauthorized: true }（引导接管）；
 * - 无代理（真远程/非回环）但直连探测到 401 → { unauthorized: true }（让中文引导
 *   与「在浏览器中打开（携带令牌）」可达，不再让用户面对英文 401 原文）；
 * - 其余（本地老版 dsh / 无认证远程）→ 原直连展示地址；
 * - 真远程还需要把地址经 asExternalUri 转发给客户端：转发失败时返回
 *   { forwardFailed: true, reason }，由调用方给出可读错误页而不是白屏。
 * @param {boolean} isTab 是否标签页模式
 * @returns {Promise<{displayUrl: string} | {unauthorized: true} | {forwardFailed: true, reason: string}>}
 */
async function resolvePanelTarget(isTab) {
  const proxy = await ensureAuthProxy();
  let displayUrl = null;
  let usingProxy = false;
  if (proxy) {
    await proxy.waitAuthed(8000);
    if (proxy.hasCookieForBase()) {
      displayUrl = isTab ? proxy.urlForTab() : proxy.baseUrl();
      usingProxy = true;
      // 端到端就绪确认：代理链路（注入 Cookie → 上游 → 回包）拿到 200 才交给
      // iframe，避免 dsh 半就绪（端口已监听但插件/连接未加载完）导致首次加载失败。
      const deadline = Date.now() + 6000;
      let status = 0;
      while (Date.now() < deadline) {
        status = await proxy.probeSelf(2500);
        if (status === 200) break;
        await sleep(400);
      }
      // 同地址的外部实例重启后，缓存 Cookie 可能已经失效。等待启动宽限后若仍为
      // 401，进入粘贴认证链接流程，而不是把同样无法认证的 iframe 交给面板。
      if (status === 401) return { unauthorized: true };
    }
  }
  if (!displayUrl) {
    displayUrl = isTab ? getTabDisplayUrl(getUrl()) : getUrl();
    // 无代理（非回环 / 远程代理已关闭 / 创建失败）或代理未认证：探测直连状态，
    // 401 时返回引导（老版本 dsh 无认证则照旧直连）。
    const status = proxy ? await proxy.probeIndexStatus() : await probeDirectIndexStatus();
    if (status === 401) return { unauthorized: true };
    // 非受管的部署可能对 Node 探针和浏览器采取不同策略，不以探针 403 代替实际导航。
    if (proxy && status === 403) return {
      forwardFailed: true,
      reason: tr('DSH 拒绝了面板连接（HTTP 403）。请检查 DSH 的来源信任规则和转发地址；不要关闭安全检查。',
        'DSH rejected the panel connection (HTTP 403). Check the DSH origin trust rules and forwarding address; do not disable security checks.')
    };
  }
  // 真远程（Remote-SSH / Dev Containers）：把「宿主可达」的地址经 asExternalUri
  // 转发成「客户端可达」的地址，webview iframe 才能加载。
  const info = await toClientUrlInfo(displayUrl);
  if (needsPortForwarding() && !info.forwarded) {
    // asExternalUri 失败（端口转发被禁用/被拒）：如果继续返回宿主地址，webview 只会
    // 白屏或连接失败且没有可读原因——这里直接返回可读错误，便于用户自查。
    return {
      forwardFailed: true,
      reason: tr('面板地址端口转发失败：无法把服务器回环地址经 VS Code 端口转发暴露给客户端', 'Panel address port forwarding failed: the server loopback address cannot be exposed to the client through VS Code port forwarding') +
        tr('（请确认 Remote 会话允许端口转发，或检查 remote.autoForwardPorts / 代理设置）。', '(Confirm that the Remote session allows port forwarding, or check remote.autoForwardPorts and your proxy settings).')
    };
  }
  const clientUrl = info.url;
  if (proxy && clientUrl !== displayUrl) {
    // 登记转发后的 authority：远程模式下代理只放行来自该 authority 的匿名请求，
    // 同机他人直接扫宿主回环端口会被 403。
    try { proxy.acceptClientAuthority(new URL(clientUrl).host); } catch { /* noop */ }
  }
  return { displayUrl: usingProxy ? proxy.embedUrl(clientUrl) : clientUrl };
}

/**
 * 认证引导（免打扰策略：仅在确认 401 且无法静默认证时触发，且带 3 分钟冷却）：
 * 优先提供不中断服务的粘贴流程；重启仍需显式选择及确认。
 * @param {boolean} isTab
 */
function maybeGuideAuth(isTab) {
  const now = Date.now();
  if (now - lastAuthPromptAt < 3 * 60 * 1000) return;
  lastAuthPromptAt = now;
  const hasProxy = !!authProxy; // 无代理 = 真远程/非回环：给浏览器认证出路
  // 三个按钮文案既进选项列表又参与比较：共用常量，避免两边翻译不一致导致点了没反应。
  const RESTART_AUTO = tr('重启并自动认证（推荐）', 'Restart and authenticate automatically (recommended)');
  const OPEN_BROWSER = tr('在浏览器中打开（携带令牌）', 'Open in browser (with token)');
  const PASTE_LINK = tr('粘贴认证链接', 'Paste authentication link');
  const actions = hasProxy
    ? [RESTART_AUTO, PASTE_LINK]
    : [OPEN_BROWSER, PASTE_LINK];
  const message = hasProxy
    ? tr('新版 dsh web 启用了浏览器认证，当前实例不是由本窗口启动，无法静默认证。', 'The new dsh web uses browser authentication. This instance was not started by this window, so silent authentication is not possible.')
    : tr('新版 dsh web 需要浏览器认证，当前 Remote/非回环场景无法在面板内自动代理认证。', 'The new dsh web requires browser authentication. In a Remote or non-loopback scenario the panel cannot proxy the authentication automatically.');
  vscode.window.showWarningMessage(message, ...actions).then(async (choice) => {
    if (!choice) return;
    if (choice === RESTART_AUTO) {
      const confirmed = await vscode.window.showWarningMessage(
        tr('重启会中断正在使用此 dsh web 的浏览器、VS Code 窗口和任务。要继续吗？', 'Restarting will interrupt the browsers, VS Code windows, and tasks currently using this dsh web. Continue?'),
        { modal: true }, tr('重启', 'Restart')
      );
      if (confirmed !== tr('重启', 'Restart')) return;
      const ok = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: tr('正在重启 dsh web 以完成自动认证…', 'Restarting dsh web to complete automatic authentication...'),
        cancellable: false
      }, async () => {
        const installed = await ensureDshInstalled();
        if (!installed) return false;
        return restartDsh();
      });
      if (ok) {
        lastAuthPromptAt = 0;
        if (isTab && tabReloadFn) tabReloadFn();
        else if (activeView) render(activeView);
      } else {
        vscode.window.showErrorMessage(tr('dsh web 重启失败，请手动重启后重试。', 'dsh web failed to restart. Restart it manually and try again.'));
      }
    } else if (choice === OPEN_BROWSER) {
      await vscode.commands.executeCommand('dshPanel.openInBrowser');
      lastAuthPromptAt = 0;
      // 浏览器完成认证后，用户可手动刷新面板查看（真远程面板仍无法带 Cookie）。
    } else if (choice === PASTE_LINK) {
      const input = await vscode.window.showInputBox({
        prompt: tr('粘贴 dsh web 启动时打印的认证链接（形如 http://127.0.0.1:3080/?token=…，整行粘贴即可）', 'Paste the authentication link printed when dsh web started (it looks like http://127.0.0.1:3080/?token=...; paste the whole line)'),
        ignoreFocusOut: true
      });
      if (input && learnDshToken(input)) {
        lastAuthPromptAt = 0;
        await (authProxy && authProxy.waitAuthed(8000));
        if (isTab && tabReloadFn) tabReloadFn();
        else if (activeView) render(activeView);
      }
    }
  });
}

/** 当前代理的密钥头；无代理时返回 null（供扩展自身的 /api 请求附加）。 */
function remoteAuthProxyKey() {
  return (authProxy && typeof authProxy.keyHeaders === 'function') ? authProxy.keyHeaders() : null;
}

/**
 * 扩展自身访问 dsh /api 的基址：代理就绪时走代理（自动带认证）。
 * 远程窗口下代理同样可用（Remote-SSH / Dev Containers 中扩展宿主与 dsh 同机），
 * 只是 iframe 侧还要把代理端口经 asExternalUri 转发给客户端（见 resolvePanelTarget）。
 */
async function apiBase() {
  if (isLocalLoopbackTarget()) {
    const proxy = await ensureAuthProxy();
    if (proxy) {
      // Cookie 可能尚未换发完成（dsh 刚启动）：短暂等待，避免打到裸地址吃 401。
      await proxy.waitAuthed(5000);
      if (proxy.hasCookieForBase()) {
        return proxy.baseUrl();
      }
    }
  }
  return getUrl().replace(/\/+$/, '');
}

/**
 * 「在浏览器中打开」的目标地址：优先携带启动令牌的认证链接（真实浏览器顶层导航
 * 可正常换取 Cookie）；真远程再经 asExternalUri 转发到客户端——否则在 Remote-SSH
 * 下打开的是**客户端本机**的 127.0.0.1:3080，而不是服务器上的 DSH。
 * @returns {Promise<string>}
 */
async function resolveBrowserUrl() {
  let url = getUrl();
  const proxy = await ensureAuthProxy();
  if (proxy && proxy.token()) {
    url = proxy.authenticatedUrl();
  } else {
    const configured = splitDshTarget(getConfiguredUrl());
    const token = tokenForTarget(url) || (dshAuthTargetKey(configured.url) === dshAuthTargetKey(url) ? configured.token : null);
    if (!token) return toClientUrl(url);
    try {
      const u = new URL(url);
      u.searchParams.set('token', token);
      url = u.toString();
    } catch { /* 保持裸地址 */ }
  }
  return toClientUrl(url);
}

/**
 * 启动 dsh web 进程。Windows 通过 shell 执行以命中 dsh.cmd shim。
 * 兼容新旧版本：--no-open 先经 `dsh web --help` 探测，老版本不支持时不传，
 * 避免未知参数导致启动失败。
 * @returns {Promise<import('child_process').ChildProcess>}
 */
async function startDsh() {
  // 使用 ensureDshInstalled 解析出的启动方式（PATH 上的 dsh / 官网桌面版内置 CLI / npx）。
  // 兜底回退到配置的命令，避免异常时序下拿到空值。
  const inv = dshInvocation || { cmd: getDshCommand(), prefix: [] };
  // host/port 均已净化（getHost 白名单 / getPort 整数），cmd 经 sanitizeCommand
  // 拒绝 shell 元字符——Semgrep detect-child-process 指示的 shell:true 在此数据流
  // 下无注入面（win32 需 shell 命中 dsh.cmd shim，POSIX 不经 shell）。
  // 纵深校验（PR #12 思路）：cmd 来自 getDshCommand()（已净化），此处再拒一次。
  if (typeof inv.cmd !== 'string' || inv.cmd === '' || SHELL_META_PATTERN.test(inv.cmd)) {
    throw new Error(tr('dsh 命令包含 shell 元字符或为空，已拒绝启动', 'The dsh command contains shell metacharacters or is empty; startup rejected'));
  }
  const args = [
    ...inv.prefix,
    'web',
    '--host', String(getHost()),
    '--port', String(getPort())
  ];
  // dsh 0.1.2-rc 起的 web 浏览器认证由扩展自动完成（受管认证代理），
  // 默认不再弹系统浏览器；需要保留旧行为时打开 dshPanel.openSystemBrowser。
  // 老版本 dsh 不识别 --no-open：探测支持才传，探测失败按支持处理（仍有回退）。
  if (!cfg().get('dshPanel.openSystemBrowser', false) && (dshNoOpenBroken !== true)) {
    if (await dshWebSupportsNoOpen(inv)) {
      args.push('--no-open');
    }
  }
  // Windows 经 cmd.exe 启动：含空格的 cmd 需区分两种形态——
  //   a) 单个存在的可执行文件（带空格目录，含官网桌面版内置 dsh.cmd）→ 整体加引号；
  //   b) 多 token 命令行前缀（如 "node C:\x\dsh.js"）→ 原样透传由 shell 分词（≤0.8.33 行为）。
  const cmdText = shellCommandText(inv.cmd);
  const startupUrl = getUrl();
  const child = spawn(cmdText, args, {
    cwd: getWorkspaceDir(),
    shell: process.platform === 'win32',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  managedChild = child;
  attachDshOutputReader(child, startupUrl);

  child.on('error', (err) => {
    if (activeView) {
      activeView.description = tr('启动失败', 'Startup failed');
    }
    vscode.window.showErrorMessage(tr('DeepSeek Harness 启动失败: {msg}', 'DeepSeek Harness failed to start: {msg}', { msg: err.message }));
  });
  child.on('exit', (code) => {
    if (managedChild === child) {
      managedChild = null;
    }
  });

  return child;
}

/**
 * 探测当前 dsh 的 web 子命令是否支持 --no-open（读 `dsh web --help` 输出）。
 * 结果按进程缓存；探测异常时按支持处理（保留 dshNoOpenBroken 回退兜底）。
 * @param {{cmd: string, prefix: string[]}} inv
 * @returns {Promise<boolean>}
 */
async function dshWebSupportsNoOpen(inv) {
  if (dshNoOpenSupported !== undefined) return dshNoOpenSupported;
  try {
    const out = await runCommandOutput(inv.cmd, [...inv.prefix, 'web', '--help'], 12000);
    dshNoOpenSupported = /--no-open/.test(out);
  } catch {
    dshNoOpenSupported = true;
  }
  if (dshNoOpenSupported === false) {
    dshNoOpenBroken = true; // 老版本：不再尝试该参数（等待逻辑也直接跳过认证链接等待）
  }
  return dshNoOpenSupported;
}

/**
 * 逐行读取 dsh web 的 stdout：
 * - 捕获「完全启动」信号：任何 `dsh web: <url>` 打印行（新版带 token=，
 *   老版为纯 URL，都代表 dsh 自身就绪）；
 * - 带令牌的行交给 learnDshToken（认证代理据此换发 Cookie）；
 * - 不带令牌的行说明当前 dsh 无 web 认证（老版本），记 dshAuthCapable=false。
 * stderr 仅记录日志便于排障。
 * @param {import('child_process').ChildProcess} child
 * @param {string} startupUrl 启动时的目标地址；设置变化后不把旧进程的令牌发给新目标
 */
function attachDshOutputReader(child, startupUrl) {
  let buf = '';
  const onData = (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      const m = line.match(/dsh web:\s*(\S+)/);
      if (m) {
        dshBootAnnouncedAt = Date.now();
        if (extractTokenParam(m[1])) {
          learnDshToken(m[1], startupUrl);
        } else if (dshAuthCapable !== true) {
          setDshAuthCapable(false); // 老版 dsh：URL 无 token 参数
        }
      }
      if (line.indexOf('opening the default browser') >= 0) {
        // --no-open 未生效（老版本不支持该参数等）：提示一次便于定位。
        console.warn(tr('[DeepSeek Harness] dsh 自行打开了系统浏览器（--no-open 未生效）。', '[DeepSeek Harness] dsh opened the system browser by itself (--no-open did not take effect).') +
          tr('新版 dsh 由扩展自动抑制弹页；若仍弹页请检查 dshPanel.openSystemBrowser 与 dsh 配置。', 'The extension suppresses the popup for the new dsh automatically; if it still appears, check dshPanel.openSystemBrowser and the dsh configuration.'));
      }
    }
    if (buf.length > 64 * 1024) buf = '';
  };
  if (child.stdout) child.stdout.on('data', onData);
  if (child.stderr) {
    child.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8').trimEnd();
      if (s) console.error('[dsh web]', s);
    });
  }
}

/**
 * 杀掉进程树。Windows 上 spawn 走 shell 时，child.kill() 只能杀 cmd.exe，
 * 需要 taskkill /t 才能连同真正的 node 进程一起结束。
 */
function killTree(child) {
  if (!child || child.pid == null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
      stdio: 'ignore',
      windowsHide: true
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch (_) {
      child.kill('SIGTERM');
    }
  }
}

/**
 * 确保 DSH 正在运行：检测 ->（未运行时）启动 -> 轮询等待就绪。
 * 返回是否成功就绪。
 * @returns {Promise<boolean>}
 */
async function ensureRunning() {
  const url = getUrl();
  const autoStart = cfg().get('dshPanel.autoStart', true);

  if (await checkUrl(url)) {
    return true; // 已有服务，直接复用
  }

  if (!autoStart) {
    return false;
  }

  return startDshAndWaitReady(url);
}

/**
 * 启动 dsh 并等待就绪（最多约 30 秒）。
 * 老版本 dsh 可能不识别 --no-open（启动即退出）：自动去掉该参数重试一次。
 * @param {string} url
 * @returns {Promise<boolean>}
 */
async function startDshAndWaitReady(url) {
  // 记录启动前的「启动广播」快照：dsh 完全就绪（插件/连接加载完）才会打印
  // `dsh web: <url>` 行——新版带 token=，老版为纯 URL。端口可达 ≠ 就绪，
  // 过早渲染 iframe 会让前端在半就绪服务上启动失败（表现为重启后首次
  // 加载不出来、刷新一次才好）。
  const announceBefore = dshBootAnnouncedAt;
  if (!await startDshAndAwaitPort(url)) {
    return false;
  }
  return await waitDshFullBoot(announceBefore);
}

/** 端口可达即返回（401 也算）；含「探测漏判 --no-open」时的一次去参重试。 */
async function startDshAndAwaitPort(url) {
  startDsh().catch(() => {});
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if (await checkUrl(url)) {
      return true;
    }
  }
  if (!dshNoOpenBroken && !cfg().get('dshPanel.openSystemBrowser', false)) {
    // 兜底：探测误判（如 --help 输出异常）导致带参启动失败，去掉参数重试一次。
    startDsh().catch(() => {});
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      if (await checkUrl(url)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 等待本次启动的 dsh 打印启动广播行（完全启动信号，新旧版本通用）。
 * - 「从不广播的安静 dsh」在 globalState 记忆（dsh.quietBoot），之后直接跳过；
 * - 广播超时的兜底：进程仍存活则放行（渲染前还有代理自检兜底），并记忆
 *   quietBoot，之后不再等待。
 * @param {number} announceBefore 启动前的广播时间戳快照
 * @returns {Promise<boolean>}
 */
async function waitDshFullBoot(announceBefore) {
  if (gContext && gContext.globalState.get('dsh.quietBoot') === true) {
    return true;
  }
  const budget = dshAuthCapable === true ? 30000 : 20000;
  const deadline = Date.now() + budget;
  while (Date.now() < deadline) {
    await sleep(250);
    if (managedChild === null) {
      return false; // 启动即退出/被杀
    }
    if (dshBootAnnouncedAt !== announceBefore) {
      // 广播到位；带令牌时认证代理已开始预换 Cookie，稍候片刻。
      await sleep(300);
      return true;
    }
  }
  if (managedChild === null) {
    return false;
  }
  // 进程存活但始终没有广播行（极老版本的安静 dsh）：记忆后不再等待。
  if (gContext) {
    gContext.globalState.update('dsh.quietBoot', true).then(() => {}, () => {});
  }
  return true;
}

/**
 * 并发去重：确保无论有多少视图同时 resolve，都只跑一次启动流程。
 */
function ensureRunningOnce() {
  if (!ensurePromise) {
    ensurePromise = ensureRunning().finally(() => {
      ensurePromise = null;
    });
  }
  return ensurePromise;
}

/**
 * 释放指定端口上监听的进程（best-effort）。
 * 用于「重启」：本窗口持有的 dsh 由 killTree 结束，这里再兜底清掉本窗口未持有的
 * dsh（外部启动 / 残留进程），确保新进程能成功绑定端口。仅在用户确认重启后调用。
 * @param {number} port
 * @returns {Promise<void>}
 */
function freePort(port) {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      exec('netstat -ano -p tcp', { windowsHide: true, timeout: 10000 }, (err, stdout) => {
        if (err) { resolve(); return; }
        const pids = new Set();
        for (const line of (stdout || '').split(/\r?\n/)) {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 5 &&
              parts[0].toUpperCase() === 'TCP' &&
              parts[1] && parts[1].endsWith(`:${port}`) &&
              parts[3] && parts[3].toUpperCase() === 'LISTENING' &&
              parts[4]) {
            pids.add(parts[4]);
          }
        }
        if (pids.size === 0) { resolve(); return; }
        let remaining = pids.size;
        const done = () => { if (--remaining === 0) resolve(); };
        for (const pid of pids) {
          const k = spawn('taskkill', ['/pid', pid, '/t', '/f'], { stdio: 'ignore', windowsHide: true });
          k.on('exit', done);
          k.on('error', done);
        }
      });
    } else {
      // POSIX：fuser 优先，失败退回 lsof + kill。命令本身 best-effort，忽略退出码。
      exec(`fuser -k ${port}/tcp 2>/dev/null`, { timeout: 10000 }, () => {
        exec(`lsof -ti:${port} 2>/dev/null | xargs -r kill -9 2>/dev/null`, { timeout: 10000 }, () => resolve());
      });
    }
  });
}

/**
 * 重启 dsh web：停掉当前 dsh、释放端口、重新启动并等待就绪。
 * 本窗口持有的 dsh 直接 killTree；本窗口未持有的（外部启动/残留）由 freePort 按端口释放，
 * 调用方需先征得用户确认，避免误杀其他窗口正在使用的 dsh。
 * @returns {Promise<boolean>} 是否重启成功就绪。
 */
async function restartDsh() {
  const url = getUrl();
  // 1. 结束本窗口启动的 dsh 进程树。
  if (managedChild) {
    killTree(managedChild);
    managedChild = null;
  }
  // 2. 释放端口（兜底外部启动 / 残留进程）。
  await freePort(getPort());
  // 3. 等端口真正释放（最多约 5 秒）。
  for (let i = 0; i < 10; i++) {
    await sleep(500);
    if (!(await checkUrl(url))) break;
  }
  // 4. 重新启动并等待就绪（最多约 30 秒；含 --no-open 兼容回退）。
  return startDshAndWaitReady(url);
}

/**
 * 计算 iframe 的字体缩放比例。
 * DSH 对话正文基准字号为 16px，按 editor.fontSize / 16 缩放，
 * 使面板字号跟随编辑器；编辑器字号安全夹取到 8..72，缩放夹取到 0.5..2。
 * @returns {number}
 */
function getFontScale() {
  const raw = vscode.workspace.getConfiguration('editor').get('fontSize', 16);
  const fontSize = Number(raw);
  const base = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 16;
  const clamped = Math.min(72, Math.max(8, base));
  const scale = clamped / 16;
  return Math.min(2, Math.max(0.5, scale));
}

/**
 * 生成一次性 CSP nonce，用于放行内联缩放监听脚本。
 * @returns {string}
 */
function makeNonce() {
  return crypto.randomBytes(16).toString('base64');
}

function buildLoadingHtml() {
  // 页面文案在宿主侧取好再插值：模板原文里不能出现中文（静态守卫按整个模板判）。
  const title = tr('正在启动 DeepSeek Harness…', 'Starting DeepSeek Harness...');
  const wsLabel = tr('工作区：', 'Workspace: ');
  return `<!DOCTYPE html>
<html lang="${htmlLang()}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
  html, body { margin: 0; height: 100%; }
  body {
    display: flex;
    align-items: center;
    justify-content: center;
    font-family: var(--vscode-editor-font-family, -apple-system, 'Segoe UI', sans-serif);
    font-size: var(--vscode-editor-font-size, 13px);
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
  }
  .sub { margin-top: 8px; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
  <div style="text-align:center;">
    <div>${title}</div>
    <div class="sub">${wsLabel}${escapeHtml(getWorkspaceDir())}</div>
  </div>
</body>
</html>`;
}

function buildErrorHtml(reason) {
  // 文案宿主侧取好再插值（原因 + 下一步动作），模板原文保持无中文。
  const title = tr('无法连接 DeepSeek Harness', 'Cannot connect to DeepSeek Harness');
  const hintRefresh = tr('请确认 dsh 已安装，或点击面板顶部的“刷新”重试。', 'Make sure dsh is installed, or click Refresh at the top of the panel to retry.');
  const hintInstall = tr('如未安装 dsh 请参考：', 'If dsh is not installed, see: ');
  return `<!DOCTYPE html>
<html lang="${htmlLang()}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
  html, body { margin: 0; height: 100%; }
  body {
    display: flex;
    align-items: center;
    justify-content: center;
    font-family: var(--vscode-editor-font-family, -apple-system, 'Segoe UI', sans-serif);
    font-size: var(--vscode-editor-font-size, 13px);
    color: var(--vscode-errorForeground);
    background: var(--vscode-editor-background);
  }
  .box { text-align: center; max-width: 80%; }
  .title { font-weight: 600; }
  .sub { margin-top: 8px; color: var(--vscode-descriptionForeground); word-break: break-all; }
  .hint { margin-top: 12px; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
  <div class="box">
    <div class="title">${title}</div>
    <div class="sub">${escapeHtml(reason)}</div>
    <div class="hint">${hintRefresh}</div>
    <div class="hint">${hintInstall}https://www.runoob.com/deepseek-harness/deepseek-harness-install.html</div>
  </div>
</body>
</html>`;
}

/**
 * 标签页模式下的侧边栏占位页：DSH 已由标签页接管，侧边栏不再重复加载，
 * 避免两个 webview 同时加载 DSH 导致插件加载互斥（DSH 前端在 webview 双实例场景的限制）。
 */
function buildSuspendedHtml() {
  // 文案宿主侧取好再插值，模板原文保持无中文。
  const title = tr('DeepSeek Harness 已在标签页中打开', 'DeepSeek Harness is already open in a tab');
  const sub = tr('关闭标签页后，本侧边栏面板会自动恢复加载。', 'Close the tab and this sidebar panel reloads automatically.');
  return `<!DOCTYPE html>
<html lang="${htmlLang()}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
  html, body { margin: 0; height: 100%; }
  body {
    display: flex; align-items: center; justify-content: center;
    font-family: var(--vscode-editor-font-family, -apple-system, 'Segoe UI', sans-serif);
    font-size: var(--vscode-editor-font-size, 13px);
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
  }
  .box { text-align: center; max-width: 80%; }
  .title { font-weight: 600; }
  .sub { margin-top: 8px; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
  <div class="box">
    <div class="title">${title}</div>
    <div class="sub">${sub}</div>
  </div>
</body>
</html>`;
}

/**
 * 把字符串编成可安全嵌入 <script> 的 JS 字面量（转义 `<`/`>`/`&` 与行分隔符，
 * 防止内容提前闭合脚本标签）。
 * @param {unknown} value
 * @returns {string}
 */
function jsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * 生成面板 HTML：内嵌 DSH Web GUI 的 iframe + 与 DSH 页面内插件通信的中继脚本。
 * @param {string} url 显示地址（DSH Web GUI）
 * @param {number} scale 字号缩放比例
 * @param {'revealAndOpen'|'revealOnly'|'off'} [requestedFileLinkMode] 工作区文件链接接管开关
 * @returns {string}
 */
function buildIframeHtml(url, scale, requestedFileLinkMode, sidebar, pinPathRaw, debugFile) {
  // 解析显示地址，仅放行 http/https，并把其精确 origin 写入 frame-src，
  // 不再通配整个本机回环地址段，保持 webview 沙箱最小权限。
  // Remote 场景下 asExternalUri 可能返回带转发端口的 localhost 地址，也可能返回 HTTPS 转发域名，
  // 这里都按其实际 origin 精确放行，因此两种形式都兼容。
  let target;
  try {
    target = new URL(url);
  } catch (e) {
    throw new Error(tr('无法解析显示地址：{url}', 'Cannot parse the display URL: {url}', { url }));
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error(tr('不允许的显示地址协议：{proto}', 'Disallowed display URL protocol: {proto}', { proto: target.protocol }));
  }
  const origin = target.origin; // 形如 http://127.0.0.1:3080 或 https://xxxx.example.com
  const nonce = makeNonce();
  const s = Number.isFinite(scale) ? Math.min(2, Math.max(0.5, scale)) : 1;
  // 工作区文件链接接管开关（off = 只做环境标记，不给握手回执，DSH 页面内的插件保持惰性）。
  const fileLinkMode = FILE_LINK_ACTIONS.includes(requestedFileLinkMode) && requestedFileLinkMode !== 'off' ? requestedFileLinkMode : 'off';
  // 侧栏隐藏（父容器视口裁剪）：有效隐/显由页面内按实际宽度与策略计算，宿主只提供策略与手动覆盖。
  // show 且无手动覆盖时完全不介入：不渲染工具条、不发 layout 握手回执（行为同 1.0.1 之前）。
  const ui = sidebar || { policy: 'show', override: null };
  const sidebarPolicyValue = SIDEBAR_POLICIES.includes(ui.policy) ? ui.policy : 'auto';
  const sidebarOverrideValue = typeof ui.override === 'boolean' ? ui.override : null;
  const sidebarChrome = sidebarPolicyValue !== 'show' || sidebarOverrideValue !== null;
  // 要钉住的 DSH 工作区路径（空串 = 不下发：开关关闭 / 空窗口 / 路径不可用）。
  const pinPath = typeof pinPathRaw === 'string' && isValidWorkspacePinPath(pinPathRaw) ? pinPathRaw : '';
  // 快捷键转发：宿主把生效表编译成「物理键签名 → true」下发；页面只查表，
  // 命中后再按 DSH 的键位目录决定是否让位（DSH 优先）。关闭时下发空表 + 不回 ack。
  const keys = forwardKeysState();
  // 页面插件是「快捷键转发」与「聚焦输入框」的共同载体：任一开启都需要握手；
  // 转发关闭时下发空表（只保留聚焦能力）。
  const keysEnabled = keys.enabled || focusInputEnabled();
  const keysTable = keys.enabled ? keys.table : {};
  const keysRelease = keys.enabled ? keys.releaseKey : null;
  // 工具条与页面内脚本的双语文案：宿主侧取好再插值（模板原文保持无中文，
  // 静态守卫按整个模板 token 判；生成的脚本里也不能出现 tr( —— 页面里没有 tr）。
  const sidebarLabelHide = tr('隐藏 DSH 侧栏', 'Hide DSH sidebar');
  const sidebarLabelShow = tr('显示 DSH 侧栏', 'Show DSH sidebar');
  const sidebarTextHide = tr('隐藏侧栏', 'Hide sidebar');
  const sidebarTextShow = tr('显示侧栏', 'Show sidebar');
  const sidebarToolbarHtml = sidebarChrome
    ? '<div id="dsh-toolbar"><button id="dsh-sidebar-toggle" type="button" aria-label="' + sidebarLabelHide + '" title="' + sidebarLabelHide + '" data-hidden="false">'
      + '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1" aria-hidden="true">'
      + '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"></rect><line x1="6" y1="2.5" x2="6" y2="13.5"></line></svg>'
      + '<span id="dsh-sidebar-toggle-label">' + sidebarTextHide + '</span></button></div>'
    : '';
  // 用 CSS zoom 缩放（重新布局、按设备分辨率渲染，任意字号下清晰），
  // 不用 transform:scale（渲染后栅格化缩放，非整数倍缩放时整页模糊）。
  return `<!DOCTYPE html>
<html lang="${htmlLang()}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; frame-src ${escapeHtml(origin)}; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  /* 顶部 28px 工具条 + 裁剪层：隐藏侧栏只改 --dsh-crop，不重载 iframe。 */
  html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; background: var(--vscode-editor-background); }
  body { display: flex; flex-direction: column; }
  #dsh-toolbar { flex: none; display: flex; align-items: center; gap: 6px; height: 28px; padding: 0 6px; box-sizing: border-box;
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, .35));
    font-family: var(--vscode-font-family); font-size: 12px; color: var(--vscode-foreground); }
  #dsh-sidebar-toggle { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 6px; border: none;
    border-radius: 3px; background: transparent; color: inherit; font: inherit; cursor: pointer; }
  #dsh-sidebar-toggle:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128, 128, 128, .2)); }
  #dsh-sidebar-toggle:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  #dsh-sidebar-toggle svg { width: 14px; height: 14px; display: block; }
  /* 裁剪层不参与缩放：--dsh-crop 即视觉像素，与 iframe 上的 zoom 解耦。 */
  #dsh-stage { position: relative; flex: 1 1 auto; min-height: 0; overflow: hidden; }
  /* 焦点交还后的落点：不画焦点框，但能接住键盘（否则字母会落进编辑器）。 */
  #dsh-stage:focus { outline: none; }
  #dsh-clip { position: absolute; top: 0; bottom: 0; left: calc(-1 * var(--dsh-crop, 0px)); width: calc(100% + var(--dsh-crop, 0px)); }
  #dsh-frame { width: 100%; height: 100%; border: none; display: block; zoom: ${s}; }
</style>
</head>
<body>
${sidebarToolbarHtml}
<div id="dsh-stage" tabindex="-1">
<div id="dsh-clip">
<iframe id="dsh-frame" name="${VSCODE_HOST_ID}" src="${escapeHtml(url)}"
        style="width:100%;height:100%;border:none;display:block;zoom:${s};"
        allow="clipboard-read; clipboard-write; autoplay"></iframe>
</div>
</div>
<script nonce="${nonce}">
(function () {
  var frame = document.getElementById('dsh-frame');
  var stage = document.getElementById('dsh-stage');
  var clip = document.getElementById('dsh-clip');
  var toolbar = document.getElementById('dsh-toolbar');
  var toggle = document.getElementById('dsh-sidebar-toggle');
  var toggleLabel = document.getElementById('dsh-sidebar-toggle-label');
  var current = ${s};
  var vscode = acquireVsCodeApi();
  // 与 DSH 页面内插件之间的协议常量：插件发消息时带自己的 source，本 webview 回消息时带 HOST_ID。
  var HOST_ID = ${jsonForScript(VSCODE_HOST_ID)};
  var PLUGIN_ID = ${jsonForScript(FILE_LINK_PLUGIN_SOURCE)};
  var LAYOUT_ID = ${jsonForScript(LAYOUT_PLUGIN_SOURCE)};
  var OPEN_PLUGIN_ID = ${jsonForScript(OPEN_EXTERNAL_PLUGIN_SOURCE)};
  var FRAME_ORIGIN = ${jsonForScript(origin)};
  var fileLinkMode = ${jsonForScript(fileLinkMode)};
  // <a> 新窗口/新标签点击是否转交宿主（dshPanel.externalLinkAction !== off）。
  // 热更新只改这个变量并重发 ack，不重载 iframe。
  var externalLinksEnabled = ${jsonForScript(externalLinkAction() !== 'off')};
  // 工作区钉住：独立消息类型（不复用 ack——文件链接插件的 layoutOnly 判别会被
  // 新字段误判，从而丢掉 diff 模式）。
  var WS_PIN_ID = ${jsonForScript(WORKSPACE_PLUGIN_SOURCE)};
  var workspacePinPath = ${jsonForScript(pinPath)};
  // 复制按钮回退：剪贴板写入请求从页面内插件转给扩展宿主（VS Code 权限策略
  // 拒绝内层跨源 iframe 的 navigator.clipboard，见 microsoft/vscode#182642）。
  var CLIPBOARD_ID = ${jsonForScript(CLIPBOARD_PLUGIN_NAME)};
  var CLIPBOARD_MAX = ${CLIPBOARD_MAX_TEXT};
  // 快捷键转发（spec 008）：表由宿主下发生成，页面只做签名命中；
  // 命令 id 不在页面里出现，页面无法要求宿主执行任意命令。
  var KEYS_ID = ${jsonForScript(KEYS_PLUGIN_SOURCE)};
  var keysEnabled = ${jsonForScript(keysEnabled)};
  var keysTable = ${jsonForScript(keysTable)};
  var keysRelease = ${jsonForScript(keysRelease)};
  var PIN_TIMEOUT_MS = ${WORKSPACE_PIN_TIMEOUT_MS};
  var PIN_REASON_MAX = ${WORKSPACE_PIN_REASON_MAX};
  // 侧栏策略：override（用户手动）> policy（配置）> 宽度自适应（与 DSH 的 1024 断点一致）。
  var sidebarChrome = ${jsonForScript(sidebarChrome)};
  var sidebarPolicy = ${jsonForScript(sidebarPolicyValue)};
  var sidebarOverride = ${sidebarOverrideValue === null ? 'null' : String(sidebarOverrideValue)};
  // 调试日志落盘开关（spec 019）：只有开启时才把事件流批量推给扩展；
  // 关闭时这里恒为 false，热路径上只多一次布尔判断（零 IO、零定时器）。
  var debugFileLog = ${debugFile === undefined ? (debugLogEnabled() ? 'true' : 'false') : (debugFile === true ? 'true' : 'false')};
  var NARROW = ${SIDEBAR_NARROW_WIDTH};
  var HANDLE = ${SIDEBAR_HANDLE_ALLOWANCE};
  var MAX_MEASURE = ${SIDEBAR_MAX_MEASURE};
  // 插件实测值（null = 尚未测量）与「测量不可用」提示状态。
  var measured = null;
  var unavailableReported = false;
  var unavailableTimer = null;
  // spec 016：宿主诊断环形日志（与页面日志合并后交扩展写输出面板）、
  // 导出等待（页面 600ms 超时兜底）、auto 重算尾沿去抖（150ms）。
  var DIAG_LOG_MAX = 120;
  var DIAG_WAIT_MS = 600;
  var HIDDEN_DEBOUNCE_MS = 150;
  // 落盘事件流（spec 019）：开启时把同一批现场攒 1s 再发，关闭时零开销。
  var TRACE_BATCH_MS = 1000;
  var TRACE_MAX = 200;
  var tracePending = [];
  var traceTimer = null;
  var diagLog = [];
  var diagPending = false;
  var diagTimer = null;
  var hiddenTimer = null;
  // 实测比例的可信状态（spec 020）：只有「我们主动要来的那一拍」才算数——
  // 页面在收到 request-layout 后按当前裁剪重排再报，innerWidth 与 iframe 实宽必然同拍；
  // 自发上报（尤其拖动中）一律不采信，避免把拖动抖动算成缩放。
  var trustedRatio = 0;          // 0 = 尚未校准（裁剪按 1 处理）
  var calibPendingStage = -1;    // 已发请求、等待应答；记录请求时的面板宽
  var calibLastAskAt = 0;
  var CALIB_MIN_INTERVAL_MS = 500;
  var hidden = computeHidden();
  /** 记一条宿主侧诊断日志（环形 120 条；只记布局数值与短枚举，不落盘）。 */
  function diagLogPush(ev, v) {
    var entry = { t: Date.now(), ev: String(ev).slice(0, 24), v: String(v === undefined ? '' : v).slice(0, 160) };
    diagLog.push(entry);
    if (diagLog.length > DIAG_LOG_MAX) diagLog.shift();
    // 关闭落盘时这里直接返回（一次布尔判断），不建队列、不起定时器、不发消息。
    traceQueue(entry);
  }

  /** 攒批事件流：开启落盘时才排队，满 200 条或 1s 到点发一包。 */
  function traceQueue(entry) {
    if (!debugFileLog) return;
    tracePending.push(entry);
    if (tracePending.length >= TRACE_MAX) { traceFlush(); return; }
    if (traceTimer === null) traceTimer = setTimeout(traceFlush, TRACE_BATCH_MS);
  }

  /** 发送并清空增量（失败静默：面板已销毁时日志本就无处可写）。 */
  function traceFlush() {
    if (traceTimer !== null) { clearTimeout(traceTimer); traceTimer = null; }
    if (!debugFileLog || tracePending.length === 0) { tracePending = []; return; }
    var batch = tracePending.slice(0, TRACE_MAX);
    tracePending = [];
    try { vscode.postMessage({ type: 'dsh-sidebar-trace', entries: batch }); } catch (e) { /* 面板已销毁 */ }
  }
  diagLogPush('init', 'policy=' + sidebarPolicy + ' override='
    + (sidebarOverride === null ? 'null' : String(sidebarOverride))
    + ' hidden=' + (hidden ? 1 : 0) + ' stage=' + stageWidth() + ' scale=' + current);

  /**
   * 页面日志白名单截断：页面是不可信输入，中继先按形状过滤 + 截断再转发
   * （扩展侧还会再做一道，双层校验；宪法第五条）。
   * @param {any} list
   * @returns {Array} 最多 200 条 {t, ev, v}
   */
  function sanitizeDiagEntries(list) {
    var out = [];
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length && out.length < 200; i++) {
      var e = list[i];
      if (!e || typeof e !== 'object') continue;
      if (typeof e.t !== 'number' || !isFinite(e.t) || e.t < 0) continue;
      if (typeof e.ev !== 'string' || !/^[a-z][a-z0-9-]{0,23}$/.test(e.ev)) continue;
      if (typeof e.v !== 'string') continue;
      out.push({
        t: Math.round(e.t),
        ev: e.ev,
        v: e.v.replace(/[\\u0000-\\u001f\\u007f]/g, '').slice(0, 160)
      });
    }
    return out;
  }

  /**
   * 把一包诊断（宿主环形日志 + 页面日志）交给扩展写输出面板（spec 016）。
   * reason 只认小写短横线形状；字段净化在扩展侧再做一道（防御性双层校验）。
   * @param {string} reason 诊断原因（flip-storm / request / timeout / manual …）
   * @param {any[]} pluginEntries 页面侧日志条目（可空）
   * @param {boolean} pluginUnavailable 页面未回包（老插件/加载中）
   */
  function sendSidebarDiag(reason, pluginEntries, pluginUnavailable) {
    var r = String(reason === undefined || reason === null ? 'manual' : reason);
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(r)) r = 'manual';
    var plugin = sanitizeDiagEntries(pluginEntries);
    diagLogPush('diag', 'reason=' + r + ' host=' + diagLog.length
      + ' plugin=' + (pluginUnavailable === true ? 'unavailable' : String(plugin.length)));
    try {
      vscode.postMessage({
        type: 'dsh-sidebar-diag',
        reason: r,
        host: diagLog.slice(-200),
        plugin: plugin,
        pluginUnavailable: pluginUnavailable === true
      });
    } catch (e) { /* 面板已销毁 */ }
  }

  /** 页面侧诊断包：导出回包清掉超时兜底；风暴等自发包直接合并上报。 */
  function handlePageDiag(data) {
    var reason = String(data.reason === undefined || data.reason === null ? 'manual' : data.reason);
    diagLogPush('recv', 'layout-diag reason=' + reason.slice(0, 32));
    var entries = Array.isArray(data.entries) ? data.entries : [];
    if (reason === 'request') {
      diagPending = false;
      if (diagTimer !== null) { clearTimeout(diagTimer); diagTimer = null; }
      sendSidebarDiag('request', entries, false);
      return;
    }
    sendSidebarDiag(reason, entries, false);
  }
  function frameWindow() {
    return frame && frame.contentWindow ? frame.contentWindow : null;
  }
  /** 消息是否来自本面板的 DSH iframe：origin 必须相符；source 正常为 iframe 的
   *  window，个别宿主/沙箱环境下可能为 null（此时 origin 已足以判定——本页可达的
   *  同源窗口只有 DSH iframe 本身）。 */
  function fromOurFrame(event) {
    if (event.origin !== FRAME_ORIGIN) return false;
    return event.source === null || event.source === frameWindow();
  }
  function postToFrame(payload) {
    var w = frameWindow();
    if (!w) return;
    try { w.postMessage(payload, FRAME_ORIGIN); } catch (e) { /* 页面正在切换：忽略 */ }
  }

  /**
   * 页面发来的物理键事实：字段白名单 + 类型校验。多一个字段就整条丢弃——
   * 防止页面篡改后塞入命令 id 让宿主执行任意命令。
   */
  function normalizeGesture(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var allowed = { code: 1, ctrl: 1, meta: 1, alt: 1, shift: 1 };
    for (var name in raw) {
      if (Object.prototype.hasOwnProperty.call(raw, name) && !allowed[name]) return null;
    }
    if (typeof raw.code !== 'string' || !/^[A-Za-z][A-Za-z0-9]{0,15}$/.test(raw.code)) return null;
    var flags = ['ctrl', 'meta', 'alt', 'shift'];
    for (var i = 0; i < flags.length; i++) {
      if (typeof raw[flags[i]] !== 'boolean') return null;
    }
    return { code: raw.code, ctrl: raw.ctrl, meta: raw.meta, alt: raw.alt, shift: raw.shift };
  }

  /** 页面回报的运行状态：只保留白名单字段（签名 + DSH 命令 id）。 */
  function normalizeKeysReport(raw) {
    var out = { type: 'dsh-keys-status', degraded: raw.degraded === true, shadowed: [] };
    var rows = Array.isArray(raw.shadowed) ? raw.shadowed : [];
    for (var i = 0; i < rows.length && out.shadowed.length < 32; i++) {
      var row = rows[i];
      if (!row || typeof row.sig !== 'string'
          || !/^[A-Za-z][A-Za-z0-9]{0,15}\\|[01]\\|[01]\\|[01]\\|[01]$/.test(row.sig)) continue;
      var command = typeof row.command === 'string' && /^[a-z][a-zA-Z0-9_.\\-]*$/.test(row.command)
        ? row.command.slice(0, 128) : '';
      out.shadowed.push({ sig: row.sig, command: command });
    }
    return out;
  }

  /**
   * 焦点交还：先把焦点移出 iframe，再落到本页 stage（webview 文档）。
   * 不能合成按键（isTrusted=false），只能真的把焦点交出去。
   */
  function releaseFocus() {
    try { if (frame && typeof frame.blur === 'function') frame.blur(); } catch (e) { /* ignore */ }
    try {
      var host = document.getElementById('dsh-stage');
      if (host && typeof host.focus === 'function') host.focus();
    } catch (e2) { /* ignore */ }
  }


  /** 面板可视宽度（裁剪前）。 */
  function stageWidth() {
    var w = stage && typeof stage.clientWidth === 'number' ? stage.clientWidth : 0;
    if (!(w > 0) && document.documentElement) {
      w = typeof document.documentElement.clientWidth === 'number' ? document.documentElement.clientWidth : 0;
    }
    return w > 0 ? w : 0;
  }

  /** 有效隐藏状态：手动覆盖 > 配置策略 > 宽度自适应。 */
  function computeHidden() {
    if (sidebarOverride !== null) return sidebarOverride;
    if (sidebarPolicy === 'hide') return true;
    if (sidebarPolicy === 'show') return false;
    return stageWidth() < NARROW;
  }

  /** iframe 实宽（webview px）：clip = stage + crop，含 #dsh-frame 的 zoom 渲染。 */
  function frameWidthNow() {
    try {
      if (frame && typeof frame.getBoundingClientRect === 'function') {
        var r = frame.getBoundingClientRect().width;
        if (isFinite(r) && r > 0) return r;
      }
    } catch (e) { /* 量不到 → 按 1 处理 */ }
    return 0;
  }

  /**
   * 由一次上报配对出**实测缩放比例**：iframe 实宽(webview px) ÷ 页面视口 innerWidth(DSH px)。
   * 两者取自同一时刻（页面刚按当前裁剪完成重排），比例与裁剪量本身无关 → 回路仍单调不振荡。
   * 量不到 / 越界（<0.5 或 >2）→ 回退 1（= spec 015 行为）并留痕，绝不按离谱比例裁
   * （spec 016 AC-4；004 §10 的「实测量自校准」，不做任何预测）。
   * @param {number} iw 插件上报的 innerWidth（DSH px）
   * @returns {number} 比例（1 = 不校准）
   */
  /**
   * 由一次上报配对出**实测缩放比例**：iframe 实宽(webview px) ÷ 页面视口 innerWidth(DSH px)。
   * 两者取自同一时刻（页面刚按当前裁剪完成重排），比例与裁剪量本身无关 → 回路仍单调不振荡。
   * 量不到 / 越界（<0.5 或 >2）→ 回退 1（= spec 015 行为）并留痕，绝不按离谱比例裁
   * （spec 016 AC-4；004 §10 的「实测量自校准」，不做任何预测）。
   * @param {number} iw 插件上报的 innerWidth（DSH px）
   * @param {number} rect iframe 实宽（webview px；缺省现量）
   * @returns {number} 比例（1 = 不校准）
   */
  function pickRatio(iw, rect) {
    var r = typeof rect === 'number' && isFinite(rect) && rect > 0 ? rect : frameWidthNow();
    var stage = stageWidth();
    if (!isFinite(iw) || !(iw > 0) || !(r > 0)) return trustedRatio > 0 ? trustedRatio : 1;
    var ratio = r / iw;
    if (!(ratio >= 0.5) || !(ratio <= 2)) {
      // 越界（多半是拖动中的陈旧配对）：不采信，也清掉在途请求，等下一次重试。
      diagLogPush('ratio-fallback', 'ratio=' + Math.round(ratio * 1000) / 1000
        + ' rect=' + Math.round(r) + ' iw=' + Math.round(iw));
      calibPendingStage = -1;
      return trustedRatio > 0 ? trustedRatio : 1;
    }
    // 只采纳「请求发出后、面板宽没变」的那一拍：页面是收到请求才重排的，两量同拍。
    if (calibPendingStage >= 0 && Math.abs(stage - calibPendingStage) <= 1) {
      trustedRatio = Math.round(ratio * 10000) / 10000;
      calibPendingStage = -1;
      diagLogPush('ratio-set', 'ratio=' + trustedRatio + ' stage=' + Math.round(stage));
      return trustedRatio;
    }
    if (calibPendingStage >= 0) calibPendingStage = -1; // 面板动了：这次配对作废
    return trustedRatio > 0 ? trustedRatio : 1;
  }

  /** 需要校准但还没可信比例时，主动要一次「配对样本」（限流 500ms，避免拖动中刷屏）。 */
  function maybeRequestCalibration() {
    if (trustedRatio > 0 || calibPendingStage >= 0) return;
    if (!hidden || !measured || measured.drawer === true) return;
    var t = Date.now();
    if (t - calibLastAskAt < CALIB_MIN_INTERVAL_MS) return;
    calibLastAskAt = t;
    calibPendingStage = stageWidth();
    diagLogPush('ratio-request', 'stage=' + calibPendingStage);
    postToFrame({ source: HOST_ID, type: 'request-layout' });
  }

  /**
   * 需要裁掉的像素：(轨道 + 手柄余量) × 实测比例；未测量时为 0（宁可不隐藏也不切内容）。
   * 比例在收到上报时就定格在 measured.ratio，之后只用这个定值——避免「裁剪变了再量一次」
   * 把不同拍的两个量混在一起（spec 016 AC-4）。
   */
  function cropPixels() {
    if (!hidden || !measured) return 0;
    // 抽屉态（dsh 0.2.2+）恒不裁：侧栏是浮层、不占 grid 轨道，按浮层宽裁必然切掉
    // 对话区左侧；隐藏交给 DSH 自己的抽屉实现（spec 015 AC-2）。
    if (measured.drawer === true) return 0;
    var w = Number(measured.sidebarWidth);
    if (!isFinite(w) || w <= 0) return 0;
    var ratio = measured.ratio > 0 ? measured.ratio : 1;
    var px = Math.round((w + (measured.collapsed ? 0 : HANDLE)) * ratio);
    return Math.max(0, Math.min(MAX_MEASURE, px));
  }

  /**
   * 当前是否处于 DSH 抽屉态（插件上报 drawer=true；旧插件缺该字段 → false，走 004 老语义）。
   */
  function inDrawer() {
    return !!(measured && measured.drawer === true);
  }

  /**
   * 按钮要显示的「侧栏当前是否不可见」：抽屉态看 DSH 自己的折叠标志（浮层在不在视口里），
   * 其余看裁剪态（004 老语义，缺 drawer 字段时行为完全不变）。
   */
  function displayedHidden() {
    return inDrawer() ? (measured.collapsed === true) : hidden;
  }

  /**
   * 按钮与宿主命令 dsh-sidebar-toggle 共用的切换入口：
   * grid 态切裁剪（004 原语义，含覆盖持久化，只改 CSS 变量不重载 iframe）；
   * 抽屉态请求 DSH 原生展开/收起——裁剪隐藏浮层必然切对话区，故不许用裁剪；
   * 但「显示/隐藏」是同一份用户意图，抽屉态也必须写覆盖：否则拉宽离开抽屉态后
   * auto 的「<1024 隐藏」会把侧栏重新裁掉（spec 017）。
   * @param {string} reason 'user' 表示用户意图（需持久化覆盖）
   */
  function toggleSidebarNow(reason) {
    diagLogPush('toggle', 'from=' + String(reason || '?') + ' drawer=' + (inDrawer() ? 1 : 0)
      + ' hidden=' + (hidden ? 1 : 0) + ' ovr=' + (sidebarOverride === null ? 'null' : (sidebarOverride ? 1 : 0)));
    if (inDrawer()) {
      // 点击后的目标可见性 = 当前 collapsed 取反：当前收起 → 变可见（hidden=false）；
      // 当前展开 → 变不可见（hidden=true）。先落覆盖再转调，两者互不依赖。
      var wantHidden = !(measured && measured.collapsed === true);
      setHidden(wantHidden, reason);
      postToFrame({ source: HOST_ID, type: 'layout-toggle' });
      return;
    }
    setHidden(!hidden, reason);
  }

  function updateToggle() {
    if (!toggle) return;
    var shown = displayedHidden();
    var label = shown ? ${jsonForScript(sidebarLabelShow)} : ${jsonForScript(sidebarLabelHide)};
    toggle.setAttribute('aria-label', label);
    toggle.setAttribute('title', label);
    toggle.setAttribute('data-hidden', shown ? 'true' : 'false');
    if (toggleLabel) toggleLabel.textContent = shown ? ${jsonForScript(sidebarTextShow)} : ${jsonForScript(sidebarTextHide)};
  }

  /** 把裁剪量与按钮状态同步到 DOM（只改 CSS 变量，不重载 iframe）。 */
  function applyLayout() {
    if (clip && clip.style && typeof clip.style.setProperty === 'function') {
      clip.style.setProperty('--dsh-crop', cropPixels() + 'px');
    }
    updateToggle();
    // 裁剪已应用（iframe 宽度随之改变）→ 此时要一次配对样本最准（spec 020）。
    maybeRequestCalibration();
  }

  /** 隐藏但拿不到测量值：明确告知（禁止静默「点了没反应」）。 */
  function scheduleUnavailable() {
    if (unavailableReported || unavailableTimer !== null || !hidden || measured) return;
    unavailableTimer = setTimeout(function () {
      unavailableTimer = null;
      if (!hidden || measured || unavailableReported) return;
      unavailableReported = true;
      try { vscode.postMessage({ type: 'dsh-sidebar-unavailable' }); } catch (e) { /* 面板已销毁 */ }
    }, 3000);
  }

  function setHidden(value, reason) {
    hidden = !!value;
    // 手动切换必须同步**页面内**的覆盖态：覆盖值本来只在构建 HTML 时注入，
    // 若这里不同步，下一次 resize 的 auto 重算（016 去抖）会按「<1024 隐藏」
    // 把用户刚做的选择冲掉——抽屉态拉宽必现，grid 态也会被拖动重置（spec 017）。
    if (reason === 'user') sidebarOverride = hidden;
    diagLogPush('hidden', 'hidden=' + (hidden ? 1 : 0) + ' reason=' + String(reason || 'policy')
      + ' ovr=' + (sidebarOverride === null ? 'null' : (sidebarOverride ? 1 : 0)) + ' stage=' + stageWidth());
    applyLayout();
    if (hidden) scheduleUnavailable();
    if (reason === 'user') {
      try { vscode.postMessage({ type: 'dsh-sidebar-state', hidden: hidden, reason: 'user' }); } catch (e) { /* 忽略 */ }
    }
  }

  /** 握手回执（文件链接 / 外链）：插件据此确认「外层是本 VS Code 面板」。
   *  fileLinks=false 时文件链接插件保持惰性；openExternal=true 允许转交外链/登录链接；
   *  externalLinks 控制 0.2.0 的 <a> 新窗口/新标签点击桥（off 时为 false）。 */
  function ackFileLinks() {
    var ack = {
      source: HOST_ID,
      type: 'ack',
      fileLinks: fileLinkMode !== 'off',
      openExternal: true,
      externalLinks: externalLinksEnabled,
      mode: fileLinkMode
    };
    // diff 模式额外告知：点击时会带「会话 + 轮」坐标，插件据此才去取。
    ack.diff = fileLinkMode === 'diffAndOpen';
    postToFrame(ack);
  }

  /** 握手回执（侧栏测量）：show 且无手动覆盖时完全不介入。 */
  function ackLayout() {
    if (!sidebarChrome) return;
    postToFrame({ source: HOST_ID, type: 'ack', layout: true });
  }

  // 工作区钉住的内联超时：插件装了但没重启 dsh web（或旧版 dsh 不加载客户端
  // 插件）时永远收不到回执，不能让用户卡在「没指向当前目录又没任何提示」。
  var pinTimer = null;
  var pinSettled = false;
  function schedulePinTimeout() {
    if (pinTimer !== null || pinSettled || !workspacePinPath) return;
    pinTimer = setTimeout(function () {
      pinTimer = null;
      if (pinSettled) return;
      pinSettled = true;
      try { vscode.postMessage({ type: 'dsh-workspace-pin-unavailable' }); } catch (e) { /* 面板已销毁 */ }
    }, PIN_TIMEOUT_MS);
  }
  function settlePin() {
    pinSettled = true;
    if (pinTimer !== null) {
      clearTimeout(pinTimer);
      pinTimer = null;
    }
  }

  /** 握手回执（工作区钉住）：没有目标路径时完全不下发，插件保持惰性。 */
  function ackWorkspacePin() {
    if (!workspacePinPath) return;
    postToFrame({ source: HOST_ID, type: 'workspace-pin', path: workspacePinPath });
    schedulePinTimeout();
  }

  function ackFrame() {
    ackFileLinks();
    ackLayout();
    ackWorkspacePin();  }
  if (frame) {
    // iframe 每次加载（刷新 / 重启 dsh web）后重新握手，兼容插件先于或后于本脚本就绪。
    frame.addEventListener('load', function () {
      // 页面重载 = 重新开始计「插件未生效」的等待窗口。
      pinSettled = false;
      if (pinTimer !== null) {
        clearTimeout(pinTimer);
        pinTimer = null;
      }
      ackFrame();
      setTimeout(ackFrame, 600);
      setTimeout(ackFrame, 2000);
    });
  }
  if (toggle) {
    // grid 态只切 CSS 变量（DSH 的滚动位置、输入内容、运行中的任务都不受影响）；
    // 抽屉态转调 DSH 原生收放（见 toggleSidebarNow）。
    toggle.addEventListener('click', function () { toggleSidebarNow('user'); });
  }
  /**
   * auto 策略的重算（尾沿去抖，spec 016 AC-6）：拖动 VS Code 侧边栏时 resize 每帧都来，
   * 逐帧重算会让裁剪在 1024 断点来回翻（侧栏反复显隐 = 用户看到的闪烁）。
   * 静默 150ms 后按**最终**宽度只算一次；静态规则与 004 完全一致（<1024 隐藏）。
   * 覆盖/配置分支不参与去抖（它们各有立即生效的入口）。
   */
  function recomputeHidden() {
    hiddenTimer = null;
    var ovr = sidebarOverride === null ? 'null' : (sidebarOverride ? 1 : 0);
    if (sidebarOverride !== null || sidebarPolicy !== 'auto') {
      // 覆盖/配置优先：跳过 auto 重算也要留痕，否则日志里看不出「为什么没被藏回去」。
      diagLogPush('recompute', 'stage=' + stageWidth() + ' skipped=1 ovr=' + ovr + ' policy=' + sidebarPolicy);
      return;
    }
    var next = computeHidden();
    diagLogPush('recompute', 'stage=' + stageWidth() + ' hidden=' + (next ? 1 : 0) + ' ovr=' + ovr);
    if (next === hidden) return;
    hidden = next;
    diagLogPush('hidden', 'hidden=' + (hidden ? 1 : 0));
    applyLayout();
    if (hidden) scheduleUnavailable();
  }
  // 覆盖/配置优先时，拖动会被忽略；但要在日志里留痕（1s 最多一条，避免拖动刷屏）——
  // 「拉宽后侧栏没被藏回去」正是靠这条证明 auto 没有介入（spec 017 的排障依据）。
  var lastResizeSkipAt = 0;
  window.addEventListener('resize', function () {
    if (sidebarOverride !== null || sidebarPolicy !== 'auto') {
      var tNow = Date.now();
      if (tNow - lastResizeSkipAt >= 1000) {
        lastResizeSkipAt = tNow;
        diagLogPush('resize', 'skipped=1 ovr='
          + (sidebarOverride === null ? 'null' : (sidebarOverride ? 1 : 0))
          + ' policy=' + sidebarPolicy + ' stage=' + stageWidth());
      }
      return;
    }
    if (hiddenTimer !== null) clearTimeout(hiddenTimer);
    hiddenTimer = setTimeout(recomputeHidden, HIDDEN_DEBOUNCE_MS);
  });
  function apply(scale) {
    var n = Number(scale);
    if (!isFinite(n)) return;
    n = Math.min(2, Math.max(0.5, n));
    if (n === current) return;
    current = n;
    frame.style.zoom = String(n);
    // 缩放比变了：旧比例作废，重新要一次配对样本（spec 020）。
    trustedRatio = 0;
    calibPendingStage = -1;
    calibLastAskAt = 0;
    maybeRequestCalibration();
  }
  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data) return;
    if (data.source === WS_PIN_ID) {
      // 工作区钉住插件：与其它插件同一套来源校验（本面板 iframe + DSH origin）。
      if (!fromOurFrame(event)) return;
      if (data.type === 'hello') {
        ackWorkspacePin();
        return;
      }
      if (data.type === 'workspace-pin-result') {
        // 状态白名单：只转发扩展认识的四种，其余丢弃（不让页面自定义宿主提示）。
        var status = data.status;
        if (status !== 'done' && status !== 'already' && status !== 'unsupported' && status !== 'failed') return;
        settlePin();
        var report = { type: 'dsh-workspace-pin-result', status: status };
        if (typeof data.reason === 'string' && data.reason !== '') report.reason = data.reason.slice(0, PIN_REASON_MAX);
        // reasonCode（spec 023）：机器码白名单转发，宿主据此把提示本地化；不在白名单就不带，
        // 不给页面自定义宿主提示的机会。正则里没有反斜杠，模板字面量中无需转义。
        if (typeof data.reasonCode === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(data.reasonCode)) report.reasonCode = data.reasonCode;
        try { vscode.postMessage(report); } catch (e) { /* 面板已销毁 */ }
      }
      return;
    }
    if (data.source === PLUGIN_ID) {
      // DSH 页面内插件发来的消息：只认自己那个 iframe、且 origin 必须是 DSH 地址。
      if (!fromOurFrame(event)) return;
      if (data.type === 'hello') {
        ackFrame();
        return;
      }
      if (data.type === 'reveal' && fileLinkMode !== 'off' && typeof data.token === 'string' && typeof data.path === 'string') {
        // 点击了工作区文件/文件夹链接：交给扩展宿主去资源管理器里定位并打开。
        var reveal = {
          type: 'dsh-reveal-path',
          token: data.token.slice(0, 64),
          path: data.path.slice(0, 4096)
        };
        // DSH 会话 cwd：相对链接的基准（规格 011）。只透传形状合法的值，宿主还会再校验。
        if (typeof data.cwd === 'string' && data.cwd.length > 0) reveal.cwd = data.cwd.slice(0, 4096);
        // 链接行号（spec 025 AC-5）：正整数且 ≤1e8 才透传，其余（0/负/小数/NaN/
        // 字符串/超上限）整字段丢弃——宿主按「无行号」降级，绝不把脏值放大到宿主。
        // 用 isFinite + Math.floor 判整数，避免在模板字面量里写正则（反斜杠前车之鉴）。
        if (typeof data.line === 'number' && isFinite(data.line)
            && Math.floor(data.line) === data.line && data.line >= 1 && data.line <= 100000000) {
          reveal.line = data.line;
        }
        // 变更卡片标记（spec 026 AC-5）：只认严格 true（防字符串/对象注入），原样转发。
        if (data.card === true) reveal.card = true;
        // 轮坐标只用于在 DSH 的「已记录清单」里查，不参与路径拼接；
        // 只有 diff 模式**或变更卡片**才送（卡片语义 = 查看改动，与模式解耦，spec 026），
        // 字段不合规就整条丢掉。
        var change = (fileLinkMode === 'diffAndOpen' || data.card === true) ? data.change : null;
        if (change && typeof change === 'object'
            && typeof change.sessionId === 'string' && change.sessionId.length > 0 && change.sessionId.length <= 128) {
          var okTurn = typeof change.turn === 'number' && isFinite(change.turn)
            && Math.floor(change.turn) === change.turn && change.turn >= 1 && change.turn <= 1000000;
          // 只透传「点击所属轮」这一种坐标。旧插件（0.2.7）在 dsh web 未重启时还会发
          // {latest:true} 跨轮坐标——直接丢弃：宿主把它当无坐标处理（规格 013，
          // 回 005 AC-7），绝不展示别的轮（尤其最新一轮）的变更冒充点击所属轮。
          if (okTurn) {
            reveal.change = { sessionId: change.sessionId, turn: change.turn };
          }
        }
        vscode.postMessage(reveal);
      }
      return;
    }
    if (data.source === OPEN_PLUGIN_ID) {
      // 外链/登录链接插件：DSH 页面里的 window.open 无法真正打开浏览器窗口，
      // 由插件把 http(s) 链接转交宿主，用系统默认浏览器（Remote/WSL 下即客户端）打开。
      if (!fromOurFrame(event)) return;
      if (data.type === 'hello') {
        ackFrame();
        return;
      }
      if (data.type === 'open' && typeof data.url === 'string') {
        var link = data.url.trim();
        if (link.length > 0 && link.length <= 8192 && /^https?:\\/\\//i.test(link)) {
          // kind 只认三种；旧插件没有 kind → popup（系统浏览器，兼容 0.1.0）。
          var kind = data.kind === 'login' ? 'login' : (data.kind === 'link' ? 'link' : 'popup');
          vscode.postMessage({ type: 'dsh-open-link', url: link, kind: kind });
        }
      }
      return;
    }
    if (data.source === LAYOUT_ID) {
      // DSH 页面内布局插件发来的实测值：只认自己那个 iframe、且 origin 必须是 DSH 地址。
      if (!fromOurFrame(event)) return;
      if (data.type === 'layout-diag') {
        // 页面侧现场（风暴自动上报 / 导出回包，spec 016 AC-2/AC-3）：合并宿主日志交扩展。
        handlePageDiag(data);
        return;
      }
      if (data.type === 'layout-toggle-result') {
        // 抽屉态转调回执（015 AC-4）：无论成败都补一次权威测量——竞态（not-drawer）
        // 与状态翻转都靠下一次上报自愈，按钮不会「点了没反应」。失败才上报宿主提示。
        postToFrame({ source: HOST_ID, type: 'request-layout' });
        var failReason = data.reason === 'unsupported' ? 'unsupported'
          : (data.reason === 'failed' ? 'failed' : null);
        if (data.ok !== true && failReason !== null) {
          try { vscode.postMessage({ type: 'dsh-sidebar-toggle-failed', reason: failReason }); } catch (e) { /* 面板已销毁 */ }
        }
        return;
      }
      var width = data.sidebarWidth;
      // 只接受真正的有限数字且落在合理区间（展开 264-420 / 折叠 56 / 抽屉轨道 0 / 隐藏 0）。
      if (typeof width !== 'number' || !isFinite(width) || width < 0 || width > MAX_MEASURE) return;
      // drawer 为 dsh 0.2.2+ 抽屉态标志：只认严格 true，旧插件缺字段按 false 走 004 老语义。
      // innerWidth（页面视口，DSH px）与本次几何同拍上报 → 在此定格实测 ratio（spec 016）。
      var inner = typeof data.innerWidth === 'number' && isFinite(data.innerWidth) && data.innerWidth > 0
        ? data.innerWidth : 0;
      var rectNow = frameWidthNow();
      var ratio = pickRatio(inner, rectNow);
      measured = {
        sidebarWidth: width,
        collapsed: data.collapsed === true,
        drawer: data.drawer === true,
        innerWidth: inner,
        ratio: ratio
      };
      // box 因子（rect ÷ clip 宽）是 004 §10 悬案的判定依据：≠1 说明 CSS zoom 缩放了 iframe 盒。
      var clipNow = stageWidth() + (parseFloat(clip.style.getPropertyValue('--dsh-crop')) || 0);
      diagLogPush('layout', 'w=' + width + ' c=' + (measured.collapsed ? 1 : 0)
        + ' d=' + (measured.drawer ? 1 : 0) + ' iw=' + inner + ' ratio=' + ratio
        + ' rect=' + Math.round(rectNow) + ' clip=' + Math.round(clipNow));
      applyLayout();
      return;
    }
    if (data.source === CLIPBOARD_ID) {
      // 只认本面板 iframe + DSH origin；非法字段整条丢弃，超长直接回失败。
      if (!fromOurFrame(event)) return;
      if (data.type === 'clipboard-write' && typeof data.token === 'string') {
        var clipToken = data.token.slice(0, 64);
        if (typeof data.text === 'string' && data.text.length <= CLIPBOARD_MAX) {
          vscode.postMessage({ type: 'dsh-clipboard-write', token: clipToken, text: data.text });
        } else {
          // 不截断（避免复制半截）：回失败让插件走 execCommand 兜底。
          postToFrame({ source: HOST_ID, type: 'clipboard-result', token: clipToken, ok: false });
        }
      }
      return;
    }
    if (data.source === KEYS_ID) {
      // 面板内快捷键转发：只认本面板 iframe + DSH origin；开关关闭时完全不理会。
      if (!fromOurFrame(event)) return;
      if (!keysEnabled) return;
      if (data.type === 'hello') {
        postToFrame({ source: HOST_ID, type: 'keys-ack', enabled: true, table: keysTable, releaseKey: keysRelease });
        return;
      }
      if (data.type === 'key') {
        var gesture = normalizeGesture(data.gesture);
        if (!gesture) return;
        vscode.postMessage({ type: 'dsh-forwarded-key', gesture: gesture });
        return;
      }
      if (data.type === 'focus-release') {
        releaseFocus();
        vscode.postMessage({ type: 'dsh-focus-released' });
        return;
      }
      if (data.type === 'focus-input-result') {
        // 页面插件已尝试把光标放进输入框（或明确告知找不到）。
        vscode.postMessage({ type: 'dsh-focus-input-result', ok: data.ok === true });
        return;
      }
      if (data.type === 'keys-status') {
        vscode.postMessage(normalizeKeysReport(data));
      }
      return;
    }
    if (data.type === 'dsh-reveal-accepted' && typeof data.token === 'string') {
      // 扩展宿主已接单（轮级取数可能较慢）：通知页面把这次等待放宽，避免超时
      // 回放导致「diff 与 DSH 侧栏同时打开」。
      postToFrame({ source: HOST_ID, type: 'reveal-ack', token: data.token.slice(0, 64) });
      return;
    }
    if (data.type === 'dsh-reveal-result' && typeof data.token === 'string') {
      // 扩展宿主的处理结果：转发回 DSH 页面，由插件决定是否回放原始点击。
      // reason 是失败短原因码（供页面诊断日志），不包含路径以外的新信息。
      var failed = { source: HOST_ID, type: 'reveal-result', token: data.token, ok: data.ok === true };
      if (data.ok !== true && typeof data.reason === 'string' && data.reason !== '') {
        failed.reason = data.reason.slice(0, 32);
      }
      postToFrame(failed);
      return;
    }
    if (data.type === 'dsh-clipboard-result' && typeof data.token === 'string') {
      // 宿主写剪贴板的结果：回传给页面内插件，决定 resolve 还是走 execCommand 兜底。
      postToFrame({ source: HOST_ID, type: 'clipboard-result', token: data.token.slice(0, 64), ok: data.ok === true });
      return;
    }
    if (data.type === 'dsh-font-scale' && typeof data.scale === 'number') {
      apply(data.scale);
    } else if (data.type === 'dsh-open-link' && typeof data.url === 'string') {
      // DSH 页面内点击外部链接：转发给扩展宿主，用系统浏览器打开。
      var u = data.url;
      // 注意：此处必须写成 \\/\\/ —— 模板字面量会把 \/ 折叠成 /，
      // 若写成 \/\/ 则注入的脚本变成 /^https?:///i，整段内联脚本语法错误，
      // 导致 insert-selection 消息监听器注册失败（发送选中内容不生效）。
      if (/^https?:\\/\\//i.test(u)) {
        vscode.postMessage({ type: 'dsh-open-link', url: u });
      }
    } else if (data.type === 'insert-selection') {
      // 扩展宿主发来的「选中代码」：转发给 DSH iframe，由 dsh-drop-caret 插件插入对话框。
      try {
        if (!frame || !frame.contentWindow) {
          vscode.postMessage({ type: 'insert-selection-ack', status: 'no-frame' });
        } else {
          frame.contentWindow.postMessage(data, '*');
          vscode.postMessage({ type: 'insert-selection-ack', status: 'forwarded' });
        }
      } catch (e) {
        try {
          vscode.postMessage({ type: 'insert-selection-ack', status: 'error' });
        } catch (e2) { /* ignore */ }
      }
    } else if (data.type === 'dsh-sidebar-toggle') {
      // 宿主命令 / 快捷键：与点按钮等价（grid 态同样算用户意图，需要持久化；
      // 抽屉态转调 DSH 原生展开/收起，不写覆盖）。
      toggleSidebarNow('user');
    } else if (data.type === 'dsh-debug-log-file') {
      // 落盘开关热更新（spec 019）：开启后的事件才会进队列；关闭时清空未发送的增量。
      debugFileLog = data.enabled === true;
      diagLogPush('config', 'debugFile=' + (debugFileLog ? 1 : 0));
      if (!debugFileLog) {
        if (traceTimer !== null) { clearTimeout(traceTimer); traceTimer = null; }
        tracePending = [];
      } else {
        traceFlush();
      }
    } else if (data.type === 'dsh-sidebar-diag-request') {
      // 导出命令（spec 016 AC-3）：向页面要现场日志；在途即忽略重复，
      // 600ms 无回包（老插件/页面仍在加载）→ 带宿主日志兜底上报并标注 unavailable。
      if (diagPending) return;
      diagPending = true;
      diagLogPush('recv', 'dsh-sidebar-diag-request');
      postToFrame({ source: HOST_ID, type: 'layout-diag-request' });
      if (diagTimer !== null) clearTimeout(diagTimer);
      diagTimer = setTimeout(function () {
        diagTimer = null;
        if (!diagPending) return;
        diagPending = false;
        sendSidebarDiag('timeout', [], true);
      }, DIAG_WAIT_MS);
    } else if (data.type === 'dsh-focus-input') {
      // 显式命令（dshPanel.focusInput）：先把焦点推进 iframe，再让页面插件把光标放进 composer。
      try { if (frame && typeof frame.focus === 'function') frame.focus(); } catch (e) { /* ignore */ }
      postToFrame({ source: HOST_ID, type: 'focus-input' });
    } else if (data.type === 'dsh-keys-config') {
      // 配置热更新：换表并重发 keys-ack，不重载 iframe（DSH 对话与输入不丢）。
      keysEnabled = data.enabled === true;
      keysTable = data.table && typeof data.table === 'object' ? data.table : {};
      keysRelease = typeof data.releaseKey === 'string' && data.releaseKey !== '' ? data.releaseKey : null;
      // 关闭也必须回执（spec 028）：已加载的页面据此立即停用并释放目录订阅，
      // 否则旧表/订阅一直留到窗口重载（「关了仍卡、重启才不卡」）。
      postToFrame({
        source: HOST_ID,
        type: 'keys-ack',
        enabled: keysEnabled,
        table: keysEnabled ? keysTable : {},
        releaseKey: keysEnabled ? keysRelease : null
      });
    } else if (data.type === 'dsh-sidebar-config') {
      // 配置变更（宿主已清除手动覆盖）：按新策略与当前宽度重新判定，不重载 iframe。
      sidebarPolicy = data.policy === 'hide' ? 'hide' : (data.policy === 'show' ? 'show' : 'auto');
      sidebarOverride = null;
      if (toolbar && toolbar.style) toolbar.style.display = sidebarPolicy === 'show' ? 'none' : 'flex';
      hidden = computeHidden();
      diagLogPush('config', 'policy=' + sidebarPolicy + ' hidden=' + (hidden ? 1 : 0));
      applyLayout();
      if (hidden) scheduleUnavailable();
    } else if (data.type === 'dsh-external-links-config') {
      // 外链点击开关热更新：只改标记并重发 ack，不重载 iframe（对话与输入不丢）。
      externalLinksEnabled = data.enabled === true;
      ackFileLinks();
    }
  });
  // 初始裁剪（未测量时为 0，等插件上报）；隐藏但拿不到测量时给出提示。
  applyLayout();
  if (hidden) scheduleUnavailable();
}());
</script>
</body>
</html>`;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// =====================================================================
// DSH 配套插件自动安装/管理
// 架构原因：面板把 DSH Web GUI 内嵌在跨域 iframe 中，扩展（webview 是
// iframe 的父容器）受安全隔离无法直接操作 DSH 页面内部的输入框。
// 「拖文件/文件夹/选中代码段插入对话框」必须在 DSH 页面内部由插件接收，
// 因此扩展自动在 DSH web profile 中补齐配套插件 dsh-drop-caret，
// 用户只需安装本扩展，无需手动安装 DSH 插件。
// =====================================================================
const DSH_PLUGIN_NAME = 'dsh-drop-caret';
const DSH_PLUGIN_MIN = '0.2.3';
const NPMJS_REGISTRY = 'https://registry.npmjs.org/';
// 内置分发的兼容插件（随扩展文件直接写入 DSH web profile，不经 npm）：
// - macOS 上 DSH 页面被本扩展以跨源 iframe 内嵌时 ⌘C/⌘V/⌘X 失效；
// - 所有平台上 DSH 的「复制」按钮走 navigator.clipboard.writeText，而 VS Code
//   的权限策略拒绝内层跨源 iframe（microsoft/vscode#182642），按钮直接失败。
// 两件事都由插件在页面侧接管：快捷键改 execCommand，复制按钮改走宿主剪贴板。
const CLIPBOARD_PLUGIN_NAME = 'dsh-webview-clipboard';
// 复制文本上限：与 diff 单侧上限同量级；超限不截断（避免复制半截），直接回失败。
const CLIPBOARD_MAX_TEXT = 1024 * 1024;
// 内置分发的工作区文件链接插件（源码在 dsh-plugins/ 目录，随扩展文件直接写入
// DSH web profile，不经 npm）：点对话里的工作区文件/文件夹链接时，改为在本窗口的
// VS Code 资源管理器中定位并打开。
const FILE_LINK_PLUGIN_NAME = 'dsh-vscode-file-links';
// 内置分发的外链/登录链接插件（源码在 dsh-plugins/ 目录，随扩展文件直接写入
// DSH web profile，不经 npm）：DSH 页面被跨源 iframe 内嵌时 window.open 打不开
// 浏览器窗口（DeepSeek 账号登录正是这条路径），由插件把链接交给宿主的
// vscode.env.openExternal，在客户端（如 WSL/Remote 下的 Windows 本机）浏览器打开。
const OPEN_EXTERNAL_PLUGIN_NAME = 'dsh-vscode-open-external';
// 插件源码所在目录（打包进 .vsix，运行时按单一源头读取，避免模板字面量转义问题）。
const BUNDLED_PLUGINS_DIR = 'dsh-plugins';
// DSH 页面（iframe）与 webview 之间的握手 / 转发协议标识。
const VSCODE_HOST_ID = 'dsh-vscode-host';
const FILE_LINK_PLUGIN_SOURCE = 'dsh-vscode-file-links';
const OPEN_EXTERNAL_PLUGIN_SOURCE = 'dsh-vscode-open-external';
// 面板内 `<a>` 新窗口/新标签链接的打开方式：
// - off：不接管（保持 DSH 行为；window.open 登录/新标签链路不受影响）
// - systemBrowser：系统默认浏览器（Remote 下由 VS Code 解析到客户端）
// - vscodeBrowser：VS Code 内置浏览器（Simple Browser / 浏览器视图）
const EXTERNAL_LINK_ACTION_KEY = 'dshPanel.externalLinkAction';
const EXTERNAL_LINK_ACTIONS = ['off', 'systemBrowser', 'vscodeBrowser'];
// 外链长度上限：与页面插件保持一致，宿主再校验一次（页面消息不可全信）。
const MAX_EXTERNAL_LINK_LENGTH = 8192;
// 文件链接点击行为：资源管理器定位 + 打开文件 / 定位 + 展示变更 diff / 仅定位 /
// 不接管（保持 DSH 行为）。
const FILE_LINK_ACTION_KEY = 'dshPanel.workspaceFileLinkAction';
const FILE_LINK_ACTIONS = ['revealAndOpen', 'diffAndOpen', 'revealOnly', 'off'];
// 链接行号上限（spec 025）：中继与宿主共用同一把尺子，超出即按「无行号」丢弃。
const LINK_LINE_MAX = 100000000;
// 轮级变更数据的出口插件（源码在 dsh-plugins/，随扩展直接写入 DSH web profile）：
// 在 DSH 进程内把「该轮开始/结束」的两侧全文取出来，供 VS Code 并排 diff。
const CHANGES_PLUGIN_NAME = 'dsh-vscode-changes';
const CHANGES_ROUTE = '/api/dsh-vscode.changes-file';
// 单侧文本上限：超过就不造 diff（避免把超大文件读进内存与虚拟文档）。
const MAX_DIFF_SIDE_BYTES = 1024 * 1024;
// 点击后客户端最多等这么久（收到 reveal-ack 才放宽）；超时由页面回放原始点击。
const DIFF_TIMEOUT_MS = 6000;
// 轮级取数（本机 HTTP，经认证代理）与 git 命令各自的上限。
const TURN_CHANGE_TIMEOUT_MS = 1500;
const GIT_TIMEOUT_MS = 4000;
// 虚拟文档：dsh-diff:<序号>/<名称>，内容只存在内存里。
const DIFF_SCHEME = 'dsh-diff';
const DIFF_DOC_MAX_ENTRIES = 64;
const DIFF_DOC_MAX_BYTES = 8 * 1024 * 1024;
// 内置布局测量插件（源码在 dsh-plugins/，随扩展直接写入 DSH web profile，不经 npm）：
// 只读上报 DSH 左侧栏宽度与折叠状态，供面板做父容器视口裁剪。
const LAYOUT_PLUGIN_NAME = 'dsh-vscode-layout';
const LAYOUT_PLUGIN_SOURCE = 'dsh-vscode-layout';
// 与 dsh 布局插件（dsh-client-ui-layout）的 SIDEBAR_AUTO_COLLAPSE 一致：
// 视口窄于该值时 DSH 自动把左侧栏折叠成导轨。
const SIDEBAR_NARROW_WIDTH = 1024;
// DSH 侧栏拖动手柄宽 8px、居中在 track 边界（margin-left:-4px）；只裁 track 会让 4px 热区
// 留在可见区左缘（误触会改侧栏宽度）。折叠态没有手柄，故不加。
const SIDEBAR_HANDLE_ALLOWANCE = 4;
// 侧栏合理宽度上限（展开 264-420 / 折叠 56 / 隐藏 0）；超出即视为异常测量。
const SIDEBAR_MAX_MEASURE = 1024;
// 侧栏显示策略与手动覆盖（globalState）。
const SIDEBAR_POLICY_KEY = 'dshPanel.dshSidebar';
const SIDEBAR_POLICIES = ['auto', 'show', 'hide'];
const SIDEBAR_OVERRIDE_KEY = 'dsh.ui.dshSidebarHidden';
// 内置工作区钉住插件（源码在 dsh-plugins/，随扩展直接写入 DSH web profile，不经 npm）：
// 面板加载后把 DSH 当前工作区切到 VS Code 正在打开的文件夹。DSH 的「选中工作区」
// 由页面自己恢复（客户端持久选择 → 最近活跃工作区），进程 cwd 与 workspace/create
// 都改不了它，因此必须由页面内的客户端插件调公开服务完成。
const WORKSPACE_PLUGIN_NAME = 'dsh-vscode-workspace';
const WORKSPACE_PLUGIN_SOURCE = 'dsh-vscode-workspace';
const WORKSPACE_PIN_KEY = 'dshPanel.pinWorkspaceToVSCode';
// 面板加载后这么久还没收到插件回执：视为「插件未生效」（装了没重启 dsh web /
// 旧版 dsh 不加载客户端插件），给一次可见提示。
const WORKSPACE_PIN_TIMEOUT_MS = 8000;
// 中继回传的结果原因上限（与插件侧一致），避免把整段堆栈塞进提示。
const WORKSPACE_PIN_REASON_MAX = 200;

/**
 * 工作区跟随失败的「原因」文案（spec 023 AC-6）。
 * 已知 `reasonCode` → 按当前语言本地化；无码 / 未知码 → 原样透传插件给的 reason
 * （旧插件回退路径：提示绝不丢，只是保持插件原文语言）。
 * @param {string} reason 插件上报的原始原因（可为空串）
 * @param {string} [reasonCode] 机器码：ready-timeout / unknown-error / contract-mismatch
 * @returns {string}
 */
function workspacePinReasonText(reason, reasonCode) {
  if (reasonCode === 'ready-timeout') {
    return tr('等待 DSH 工作区列表就绪超时', 'timed out waiting for the DSH workspace list');
  }
  if (reasonCode === 'unknown-error') {
    return tr('未知错误', 'unknown error');
  }
  if (reasonCode === 'contract-mismatch') {
    return tr('workspace/create 未返回 workspaceId', 'workspace/create did not return a workspaceId');
  }
  if (typeof reason === 'string' && reason !== '') return reason;
  return tr('未知原因', 'unknown reason');
}

/**
 * 工作区跟随失败的完整提示：原因 + 下一步动作（宪法第三条：失败必须可见且给出出口）。
 * 中文文案与改造前逐字节一致。
 * @param {string} status 'failed' | 'unsupported'
 * @param {string} [reason]
 * @param {string} [reasonCode]
 * @returns {string}
 */
function workspacePinResultText(status, reason, reasonCode) {
  if (status === 'unsupported') {
    return tr('当前 dsh 版本不支持自动切换工作区，请在 DSH 侧栏手动选择工作区。',
      'This dsh version cannot switch workspaces automatically. Pick the workspace in the DSH sidebar instead.');
  }
  return tr('自动切换到当前 VS Code 工作区失败：{reason}。请在 DSH 侧栏手动选择工作区。',
    'Failed to switch to the current VS Code workspace: {reason}. Pick the workspace in the DSH sidebar instead.',
    { reason: workspacePinReasonText(reason, reasonCode) });
}
// 内置快捷键转发插件（源码在 dsh-plugins/，随扩展直接写入 DSH web profile，不经 npm）：
// 面板内按下的工作台级快捷键不会冒泡到 VS Code（跨源 iframe 只把 keydown 派发给自己的
// document），由页面插件识别后经 webview 中继交给宿主 executeCommand 执行。
const KEYS_PLUGIN_NAME = 'dsh-vscode-keys';
const KEYS_PLUGIN_SOURCE = 'dsh-vscode-keys';
// 总开关 / 逐键配置 / 焦点交还键（默认 F6：DSH 未占用，且与 VS Code「切到下一部分」语义一致）。
const FORWARD_KEYS_KEY = 'dshPanel.forwardVSCodeKeys';
const FORWARD_MAP_KEY = 'dshPanel.forwardKeybindings';
const FOCUS_RELEASE_KEY = 'dshPanel.focusReleaseKey';
const FOCUS_RELEASE_DEFAULT = 'F6';
// 逐键配置的条数上限与组合串长度上限：防误填巨型对象 / 超长键名。
const FORWARD_MAX_ENTRIES = 64;
const COMBO_MAX_LENGTH = 64;
// 命令 id 只做形状校验（不设白名单）：不传参，因此没有参数注入面。
const FORWARD_COMMAND_ID = /^[a-z][a-zA-Z0-9_.-]*$/;
// 物理键签名：`<code>|<ctrl>|<meta>|<alt>|<shift>`，0/1 表示是否按下。
// 页面插件与宿主必须用同一格式（dsh-vscode-keys 的 signatureOf 与这里逐字一致）。
const GESTURE_SIGNATURE = /^[A-Za-z][A-Za-z0-9]{0,15}\|[01]\|[01]\|[01]\|[01]$/;
// 「聚焦 DSH 输入框」：显式命令 + 默认可关的快捷键（与快捷键转发共用页面插件）。
// VS Code 不允许扩展动态注册键位，所以「关闭」用 when 子句（context key）实现：
// 关闭后该组合彻底不生效（不占用户的键），而不是「按了没反应」。
const FOCUS_INPUT_KEY = 'dshPanel.focusInputEnabled';
const FOCUS_INPUT_CONTEXT = 'dshPanelFocusInput';
const FOCUS_INPUT_TIMEOUT_MS = 1200;
// 界面语言覆盖（spec 023）：auto 跟随 VS Code 显示语言，zh/en 强制单语。
const LOCALE_KEY = 'dshPanel.locale';
// 打开视图容器后等 webview 解析的上限（每条打开命令一次）。
const FOCUS_INPUT_OPEN_TIMEOUT_MS = 1500;
// 默认转发表：只放「工作台级」命令。编辑器级命令（撤销/注释/移动行…）一律不放，
// 否则会把焦点抢去编辑器。DSH 已占用的组合不会被抢：页面侧按 DSH 的键位目录逐键让位。
const DEFAULT_FORWARD_KEYS = [
  // 第一批：命令面板 / 快速打开 / 资源管理器 / 侧栏开关
  { combo: 'mod+shift+p', command: 'workbench.action.showCommands' },
  { combo: 'mod+p', command: 'workbench.action.quickOpen' },
  { combo: 'mod+shift+e', command: 'workbench.view.explorer' },
  { combo: 'mod+b', command: 'workbench.action.toggleSidebarVisibility' },
  // 第二批：面板 / 源代码管理 / 扩展 / 调试 / 设置 / 全局搜索 / 终端 / 打开文件 / F1
  { combo: 'mod+j', command: 'workbench.action.togglePanel' },
  { combo: 'mod+shift+g', command: 'workbench.view.scm' },
  { combo: 'mod+shift+x', command: 'workbench.view.extensions' },
  { combo: 'mod+shift+d', command: 'workbench.view.debug' },
  { combo: 'mod+,', command: 'workbench.action.openSettings' },
  { combo: 'mod+shift+f', command: 'workbench.action.findInFiles' },
  { combo: 'mod+`', command: 'workbench.action.terminal.toggleTerminal' },
  { combo: 'mod+o', command: 'workbench.action.files.openFile' },
  { combo: 'f1', command: 'workbench.action.showCommands' }
];
// 组合键里的主键 → DOM e.code（字母/数字/F1-F24 另行展开）。写 code 名比写符号更稳。
const FORWARD_KEY_CODES = {
  backquote: 'Backquote',
  '`': 'Backquote',
  minus: 'Minus',
  '-': 'Minus',
  equal: 'Equal',
  '=': 'Equal',
  comma: 'Comma',
  ',': 'Comma',
  period: 'Period',
  '.': 'Period',
  slash: 'Slash',
  '/': 'Slash',
  backslash: 'Backslash',
  '\\': 'Backslash',
  semicolon: 'Semicolon',
  ';': 'Semicolon',
  quote: 'Quote',
  "'": 'Quote',
  bracketleft: 'BracketLeft',
  '[': 'BracketLeft',
  bracketright: 'BracketRight',
  ']': 'BracketRight',
  enter: 'Enter',
  escape: 'Escape',
  esc: 'Escape',
  tab: 'Tab',
  space: 'Space',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  delete: 'Delete',
  backspace: 'Backspace'
};

/** 测量不可用的提示是否已弹过（每窗口只提醒一次）。 */
let sidebarUnavailableNotified = false;
/** 抽屉态转调失败的提示（unsupported / failed）各只提醒一次（spec 015 AC-4）。 */
const sidebarToggleFailedNotified = { unsupported: false, failed: false };
/** 工作区跟随的失败提示（插件未生效 / 旧版不支持 / 切换失败）各只提醒一次。 */
let workspacePinUnavailableNotified = false;
let workspacePinFailureNotified = false;
/** 复制失败的提示是否已弹过（每窗口只提醒一次，避免连续复制刷屏）。 */
let clipboardFailureNotified = false;
/** 打开外链失败的提示（每类只提醒一次，避免连续点击刷屏）。 */
let systemOpenFailureNotified = false;
let vscodeBrowserFailureNotified = false;
/** 快捷键转发的提示状态（每类只提醒一次，避免刷屏）。 */
let keysInvalidNotified = false;
let releaseKeyInvalidNotified = false;
let releaseKeyConflictNotified = false;
let focusReleasedNotified = false;
let keysDegradedNotified = false;
/** 单个命令 / 单个组合的失败提示只弹一次。 */
const forwardFailureNotified = new Set();
const forwardUnknownNotified = new Set();
/** 页面回报的运行时状态（降级 / 让位清单），供 dshPanel.keyStatus 展示。 */
let keysRuntimeStatus = null;
/** 「聚焦 DSH 输入框」的在途请求：页面回执 / 超时只结算一次。 */
let focusInputWaiter = null;
/** 最近一次自动打开面板尝试过、且命令存在的 id（用于失败提示）。 */
let lastOpenAttempted = [];
/** 最近一次自动打开面板的候选命令（排障用）。 */
let lastOpenCandidates = [];
/** 最近一次成功打开面板所用的命令 id（排障用，keyStatus 会展示）。 */
let lastOpenSucceeded = '';
let dshModelDriftChecked = false;

function dshHomeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function dshWebProfileDir() {
  return path.join(dshHomeDir(), 'profiles', 'web');
}

/** 简单版本比较：a >= b 返回 >=0，a < b 返回 <0。 */
function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da - db;
  }
  return 0;
}

async function readJsonFile(file) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function writeJsonFile(file, obj) {
  await fs.promises.writeFile(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

/**
 * 幂等：确保 profile 的 package.json 声明该插件（dependencies + dsh.profile.bundles）。
 * @param {string|null} versionSpec 依赖版本范围；传 null 表示不写入 dependencies
 *   （用于随扩展内置分发、直接落盘的插件——npm 注册表上没有该包，写进
 *   dependencies 反而会让用户后续 pnpm / dsh plugin add 解析失败）。
 */
async function ensureProfileDeclaration(profileDir, plugin, versionSpec) {
  const pkgFile = path.join(profileDir, 'package.json');
  const pkg = (await readJsonFile(pkgFile)) || { name: 'dsh-profile-web', private: true, dependencies: {}, dsh: { profile: { bundles: [] } } };
  pkg.dependencies = pkg.dependencies || {};
  pkg.dsh = pkg.dsh || {};
  pkg.dsh.profile = pkg.dsh.profile || {};
  pkg.dsh.profile.bundles = pkg.dsh.profile.bundles || [];
  let changed = false;
  if (versionSpec !== null && !pkg.dependencies[plugin]) {
    pkg.dependencies[plugin] = versionSpec;
    changed = true;
  }
  if (!pkg.dsh.profile.bundles.includes(plugin)) {
    pkg.dsh.profile.bundles.push(plugin);
    changed = true;
  }
  if (changed) await writeJsonFile(pkgFile, pkg);
}

/** 读取已安装插件版本；未安装返回 null。 */
async function installedPluginVersion(profileDir, plugin) {
  const pkg = await readJsonFile(path.join(profileDir, 'node_modules', plugin, 'package.json'));
  return pkg && pkg.version ? pkg.version : null;
}

/** 读取「插件包根目录」下的 package.json 版本（用于 vendor 副本）；不存在返回 null。 */
async function pluginVersionAt(dir) {
  const pkg = await readJsonFile(path.join(dir, 'package.json'));
  return pkg && pkg.version ? pkg.version : null;
}

/** 随扩展分发的内置插件在 profile 里的 vendored 副本目录名。 */
const VENDORED_PLUGINS_DIR = 'vendor';

/**
 * 内置插件在 profile package.json 里的依赖声明：`file:./vendor/<name>`。
 *
 * 为什么要写 dependencies（Issue #31）：扩展把插件直接写进 profile 的
 * node_modules，但 pnpm（`dsh plugin add/install` 的底层）会把不在 dependencies
 * 里的包当 extraneous 移到 node_modules/.ignored，dsh 启动时于是静默跳过这些
 * bundle——文件链接跳转、剪贴板中继、window.open 重定向全部悄悄失效。
 * 把插件同时写一份到 profile/vendor/ 并以 file: 依赖声明，pnpm 就会把它们当正常
 * 依赖保留并链接回 node_modules。
 * @param {string} name
 * @returns {string}
 */
function vendoredPluginSpec(name) {
  return 'file:./' + VENDORED_PLUGINS_DIR + '/' + name;
}

/**
 * 幂等写入内置插件文件：同时写 vendor/<name>（pnpm 保留的稳定副本）与
 * node_modules/<name>（dsh 立即加载用；若已被 pnpm 链接到 vendor，写入等价）。
 * @param {string} profileDir
 * @param {string} name
 * @param {Record<string, string>} files 相对路径 → 内容
 */
async function writeBundledPlugin(profileDir, name, files) {
  const bases = [
    path.join(profileDir, VENDORED_PLUGINS_DIR, name),
    path.join(profileDir, 'node_modules', name)
  ];
  for (const base of bases) {
    for (const rel of Object.keys(files)) {
      const dest = path.join(base, rel);
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.writeFile(dest, files[rel], 'utf8');
    }
  }
}

/**
 * 内置插件是否需要（重新）落盘：node_modules 缺失/版本不符（例如被 dsh plugin
 * 命令清理进了 .ignored），或 vendor 副本缺失/版本不符（v1.1.3 起才有的副本）。
 * @param {string} profileDir
 * @param {string} name
 * @param {string} version
 * @returns {Promise<boolean>}
 */
async function bundledPluginNeedsInstall(profileDir, name, version) {
  const installed = await installedPluginVersion(profileDir, name);
  const vendored = await pluginVersionAt(path.join(profileDir, VENDORED_PLUGINS_DIR, name));
  return installed !== version || vendored !== version;
}

/**
 * 用 npm pack 拉取插件并解压到 profile 的 node_modules（不依赖 pnpm）。 */
async function installPluginViaNpm(profileDir, plugin) {
  // 安全面守卫：plugin 仅允许内置常量（npm pack/tar 的命令拼接不做通用转义）。
  if (plugin !== DSH_PLUGIN_NAME) {
    throw new Error(tr('installPluginViaNpm 仅支持内置插件 ', 'installPluginViaNpm only supports the built-in plugin ') + DSH_PLUGIN_NAME);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-'));
  try {
    const packOut = await new Promise((resolve, reject) => {
      exec(
        `npm pack ${plugin} --pack-destination "${tmp}" --registry ${NPMJS_REGISTRY} --json`,
        { timeout: 180000, windowsHide: true },
        (err, stdout) => (err ? reject(new Error((stdout || '').trim() || err.message)) : resolve(stdout))
      );
    });
    const parsed = JSON.parse(packOut);
    const tarball = parsed && parsed[0] && parsed[0].filename ? parsed[0].filename : null;
    if (!tarball) throw new Error(tr('npm pack 未能解析 tarball 文件名', 'npm pack could not parse the tarball file name'));
    const extractDir = path.join(tmp, 'extract');
    await fs.promises.mkdir(extractDir, { recursive: true });
    await new Promise((resolve, reject) => {
      exec(`tar -xzf "${path.join(tmp, tarball)}" -C "${extractDir}"`, { timeout: 60000, windowsHide: true }, (err) => (err ? reject(err) : resolve()));
    });
    const pkgSrc = path.join(extractDir, 'package');
    const dest = path.join(profileDir, 'node_modules', plugin);
    await fs.promises.rm(dest, { recursive: true, force: true });
    await fs.promises.cp(pkgSrc, dest, { recursive: true });
    return true;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** 尝试用官方 dsh plugin add 安装（依赖 dsh + pnpm；桌面版则用其自带 pnpm）；成功返回 true。 */
function tryDshPluginAdd(plugin) {
  // 安全面守卫：plugin 仅允许内置常量（win32 经 shell 拼接）。
  if (plugin !== DSH_PLUGIN_NAME) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    // 用已解析的启动方式（PATH 上的 dsh / 官网桌面版内置 CLI / npx）：桌面版用户
    // 没有全局 dsh，写死 'dsh.cmd' 会让配套插件永远装不上。
    const inv = dshInvocation || { cmd: process.platform === 'win32' ? 'dsh.cmd' : 'dsh', prefix: [] };
    const env = Object.assign({}, process.env, {
      // npm 全局 bin 前置，避开旧 corepack shim 干扰 pnpm
      Path: path.join(os.homedir(), 'AppData', 'Roaming', 'npm') + path.delimiter + (process.env.Path || process.env.PATH || ''),
      npm_config_registry: NPMJS_REGISTRY
    });
    const child = spawn(shellCommandText(inv.cmd), [...inv.prefix, 'plugin', '--profile', 'web', 'add', plugin], {
      stdio: 'ignore',
      env,
      windowsHide: true,
      shell: process.platform === 'win32'
    });
    let done = false;
    const finish = (ok) => {
      if (!done) {
        done = true;
        resolve(ok);
      }
    };
    child.on('error', () => finish(false));
    child.on('exit', (code) => finish(code === 0));
    setTimeout(() => {
      try { child.kill(); } catch (_) { /* noop */ }
      finish(false);
    }, 180000);
  });
}

/**
 * 内置剪贴板兼容插件 dsh-webview-clipboard 的文件清单（相对路径 → 内容）。
 *
 * 源码以真实文件形式放在 dsh-plugins/ 目录（而非扩展内的模板字面量），避免正则
 * 反斜杠被模板转义折叠，也让插件可以单独语法检查。
 *
 * 职责（v0.3.0 起）：
 * 1. **跨平台剪贴板写中继**：面板内 DSH 页面（跨源 iframe）的
 *    navigator.clipboard.writeText 被 Electron 权限处理器拒绝（只对
 *    vscode-webview:// 来源放行 clipboard-*，见 microsoft/vscode#182642），而 DSH
 *    前端的复制工具在被拒时静默返回 false → 复制按钮毫无反应。插件按「原生 →
 *    宿主 vscode.env.clipboard（经 webview 中继）→ textarea+execCommand」三级回退
 *    包裹 writeText，宿主回执超时或旧宿主不认识该消息时仍有兜底。
 * 2. **macOS 快捷键修复**（v0.2.x 既有）：与 Electron 内嵌组合时 ⌘C/⌘V/⌘X 失效，
 *    改用 document.execCommand 显式执行。
 * @returns {Record<string, string>} 相对路径 → 文件内容
 */
function clipboardPluginFiles() {
  return bundledPluginFiles(CLIPBOARD_PLUGIN_NAME);
}

/** 内置剪贴板兼容插件的版本（以插件自己的 package.json 为单一源头）。 */
function clipboardPluginVersion() {
  try {
    return JSON.parse(clipboardPluginFiles()['package.json']).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * 确保内置兼容插件 dsh-webview-clipboard 已落盘并声明（不经 npm）。
 * v1.1.3 起同时写 vendor/ 副本并声明 `file:` 依赖，避免被 `dsh plugin` 的 pnpm
 * 当成 extraneous 清理（Issue #31）。
 * @returns {Promise<boolean>} 本次是否发生新增/升级/修复（true 时需重启 dsh web 生效）。
 */
async function ensureClipboardPlugin(profileDir) {
  return ensureBundledPlugin(profileDir, CLIPBOARD_PLUGIN_NAME, tr('剪贴板兼容', 'clipboard compatibility'));
}

/**
 * 内置插件的文件清单（相对路径 → 内容）。
 * 源码以真实文件形式放在扩展的 dsh-plugins/ 目录里（而非扩展内的模板字面量），
 * 避免正则反斜杠被模板转义折叠这类问题，也让插件可以单独语法检查。
 * @param {string} name 插件目录名（= 包名）
 * @returns {Record<string, string>}
 */
function bundledPluginFiles(name) {
  const base = path.join(__dirname, BUNDLED_PLUGINS_DIR, name);
  const rels = ['package.json', 'cordis.patch.yml', 'lib/index.js', 'lib/client.js'];
  const files = {};
  for (const rel of rels) {
    try {
      files[rel] = fs.readFileSync(path.join(base, rel), 'utf8');
    } catch (e) {
      // 只有宿主半边的插件（如 dsh-vscode-changes）没有 lib/client.js：跳过即可；
      // package.json 是版本单一源头，缺失属于打包错误。
      if (rel === 'package.json') throw e;
    }
  }
  return files;
}

/** 内置插件版本（以其自己的 package.json 为单一源头）。 */
function bundledPluginVersion(name) {
  try {
    return JSON.parse(bundledPluginFiles(name)['package.json']).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * 确保某个内置插件已落盘并声明（不经 npm，幂等）。
 *
 * v1.1.3 起同时写 vendor/<name> 副本并声明 `file:./vendor/<name>` 依赖（Issue #31）：
 * 只写 node_modules 时，pnpm（`dsh plugin add/install` 的底层）会把不在 dependencies
 * 里的包当 extraneous 移进 node_modules/.ignored，dsh 启动静默跳过这些 bundle——
 * 文件链接、剪贴板中继、外链跳转全部悄悄失效。
 * @param {string} profileDir
 * @param {string} name
 * @param {string} label 用于提示文案的中文名
 * @returns {Promise<boolean>} 本次是否发生新增/升级/修复（true 时需重启 dsh web 生效）
 */
async function ensureBundledPlugin(profileDir, name, label) {
  try {
    const version = bundledPluginVersion(name);
    if (!(await bundledPluginNeedsInstall(profileDir, name, version))) {
      // 两侧一致仍补声明：旧 profile 只登记了 bundles，升级后补上 file: 依赖。
      await ensureProfileDeclaration(profileDir, name, vendoredPluginSpec(name));
      return false; // 版本一致，无需写入
    }
    await writeBundledPlugin(profileDir, name, bundledPluginFiles(name));
    await ensureProfileDeclaration(profileDir, name, vendoredPluginSpec(name));
    return true;
  } catch (e) {
    console.error(tr('[DeepSeek Harness] 安装内置插件 {name} 失败：', '[DeepSeek Harness] Failed to install the built-in plugin {name}: ', { name }), e);
    vscode.window.showWarningMessage(tr('安装 DSH {label}插件 {name} 失败：{msg}', 'Failed to install the DSH {label} plugin {name}: {msg}', { label, name, msg: e.message }));
    return false;
  }
}

function fileLinkPluginFiles() {
  return bundledPluginFiles(FILE_LINK_PLUGIN_NAME);
}

function fileLinkPluginVersion() {
  return bundledPluginVersion(FILE_LINK_PLUGIN_NAME);
}

/** 确保内置工作区文件链接插件已落盘并声明（不经 npm）。 */
function ensureFileLinkPlugin(profileDir) {
  return ensureBundledPlugin(profileDir, FILE_LINK_PLUGIN_NAME, tr('工作区文件链接', 'workspace file links'));
}

/** 确保内置布局测量插件已落盘并声明（不经 npm）。 */
function ensureLayoutPlugin(profileDir) {
  return ensureBundledPlugin(profileDir, LAYOUT_PLUGIN_NAME, tr('布局测量', 'layout measurement'));
}

/**
 * 确保内置工作区钉住插件已落盘并声明（不经 npm）。
 * 只有客户端半边干活：把 DSH 当前工作区切到宿主正在打开的文件夹。
 */
function ensureWorkspacePlugin(profileDir) {
  return ensureBundledPlugin(profileDir, WORKSPACE_PLUGIN_NAME, tr('工作区跟随', 'workspace follow'));
}

/**
 * 确保内置轮级变更插件已落盘并声明（不经 npm）。
 * 仅宿主半边：把每轮两侧文件内容出口成一条鉴权路由，供 diffAndOpen 模式用。
 */
function ensureChangesPlugin(profileDir) {
  return ensureBundledPlugin(profileDir, CHANGES_PLUGIN_NAME, tr('变更对比', 'change comparison'));
}

/**
 * 内置外链/登录链接插件 dsh-vscode-open-external 的文件清单（相对路径 → 内容）。
 * @returns {Record<string, string>} 相对路径 → 文件内容
 */
function openExternalPluginFiles() {
  const base = path.join(__dirname, BUNDLED_PLUGINS_DIR, OPEN_EXTERNAL_PLUGIN_NAME);
  const rels = ['package.json', 'cordis.patch.yml', 'lib/index.js', 'lib/client.js'];
  const files = {};
  for (const rel of rels) {
    files[rel] = fs.readFileSync(path.join(base, rel), 'utf8');
  }
  return files;
}

/** 内置外链/登录链接插件的版本（以插件自己的 package.json 为单一源头）。 */
function openExternalPluginVersion() {
  try {
    return JSON.parse(openExternalPluginFiles()['package.json']).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * 确保内置插件 dsh-vscode-open-external 已落盘并声明（不经 npm）。
 * v1.1.3 起同时写 vendor/ 副本并声明 `file:` 依赖（Issue #31）。
 * @returns {Promise<boolean>} 本次是否发生新增/升级/修复（true 时需重启 dsh web 生效）。
 */
async function ensureOpenExternalPlugin(profileDir) {
  return ensureBundledPlugin(profileDir, OPEN_EXTERNAL_PLUGIN_NAME, tr('外链打开', 'external link opening'));
}

/**
 * 工作区文件链接的点击行为配置。
 * @returns {'revealAndOpen'|'revealOnly'|'off'}
 */
function fileLinkAction() {
  const raw = String(cfg().get(FILE_LINK_ACTION_KEY, 'revealAndOpen') || '');
  return FILE_LINK_ACTIONS.includes(raw) ? raw : 'revealAndOpen';
}

/**
 * 面板内 `<a>` 新窗口/新标签链接的打开方式。
 *
 * 只作用于「新窗口/新标签意图」：`target=_blank` / 具名 target / Ctrl(⌘/Shift)+点击 / 中键。
 * `target=_self`（含没写 target）保持 DSH 当前行为，不在这里接管。
 * @returns {'off'|'systemBrowser'|'vscodeBrowser'}
 */
function externalLinkAction() {
  const raw = String(cfg().get(EXTERNAL_LINK_ACTION_KEY, 'systemBrowser') || '');
  return EXTERNAL_LINK_ACTIONS.includes(raw) ? raw : 'systemBrowser';
}

/**
 * 解析并净化外部 http(s) 链接。页面消息与 webview 中继都只是「不可全信」的输入，
 * 宿主再按自己的白名单校验一次：只 http/https、去空白、限长。
 * @param {unknown} raw
 * @returns {string|null} 规范化后的 href；非法返回 null
 */
function parseHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (text.length === 0 || text.length > MAX_EXTERNAL_LINK_LENGTH) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** 是否回环地址（用于判断真远程下内置浏览器能否直接打开）。 */
function isLoopbackUrl(url) {
  try {
    const u = new URL(url);
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

/**
 * 外链打开失败的可见提示（每类只提示一次，避免连续点击刷屏）。
 * @param {'system'|'vscode'} kind
 */
function notifyOpenLinkFailure(kind) {
  if (kind === 'vscode') {
    if (vscodeBrowserFailureNotified) return;
    vscodeBrowserFailureNotified = true;
    vscode.window.setStatusBarMessage(
      tr('VS Code 内置浏览器不可用，已改用系统浏览器打开该链接。', 'The VS Code built-in browser is unavailable; the link was opened in the system browser instead.'),
      8000
    );
    return;
  }
  if (systemOpenFailureNotified) return;
  systemOpenFailureNotified = true;
  vscode.window.setStatusBarMessage(
    tr('系统浏览器未能打开该链接。可在设置 dshPanel.externalLinkAction 中改用 VS Code 内置浏览器。', 'The system browser could not open the link. You can switch to the VS Code built-in browser in the setting dshPanel.externalLinkAction.'),
    8000
  );
}

/**
 * 用系统默认浏览器打开外链。Remote 场景由 VS Code 的 openExternal 自动解析到客户端
 * （文档明确不要自己再调 asExternalUri）。
 * @param {string} url
 * @returns {Promise<boolean>}
 */
async function openInSystemBrowser(url) {
  try {
    const ok = await vscode.env.openExternal(vscode.Uri.parse(url));
    if (ok === false) {
      notifyOpenLinkFailure('system');
      return false;
    }
    return true;
  } catch (e) {
    console.warn(tr('[DeepSeek Harness] 打开系统浏览器失败：', '[DeepSeek Harness] Failed to open the system browser: ') + ((e && e.message) || e));
    notifyOpenLinkFailure('system');
    return false;
  }
}

/**
 * 用 VS Code 内置浏览器打开外链（Simple Browser / 浏览器视图）。
 *
 * 真远程下 Simple Browser 跑在客户端，回环地址必须先经 asExternalUri 转发；
 * 转发失败或命令不可用时回退系统浏览器，并给出可见提示（不静默）。
 * @param {string} url
 * @returns {Promise<boolean>}
 */
async function openInVSCodeBrowser(url) {
  let target = url;
  try {
    const info = await toClientUrlInfo(url);
    target = info.url;
    // 真远程 + 回环：转发失败时客户端打开 127.0.0.1 必然打不开，直接回退系统浏览器。
    if (!info.forwarded && needsPortForwarding() && isLoopbackUrl(url)) {
      notifyOpenLinkFailure('vscode');
      return openInSystemBrowser(url);
    }
  } catch {
    // toClientUrlInfo 内部已兜底；保持原地址继续尝试。
  }
  try {
    await vscode.commands.executeCommand('simpleBrowser.show', target);
    return true;
  } catch (e) {
    console.warn(tr('[DeepSeek Harness] VS Code 内置浏览器打不开链接：', '[DeepSeek Harness] The VS Code built-in browser could not open the link: ') + ((e && e.message) || e));
    notifyOpenLinkFailure('vscode');
    return openInSystemBrowser(url);
  }
}

/**
 * 处理页面转交的外链（spec 014）。
 *
 * kind 的语义：
 * - login：登录授权页（about:blank 桩导航），固定系统浏览器；
 * - popup：直接 window.open（含 DSH linkOpening=new-tab），off 时保持系统浏览器；
 * - link：`<a>` 新窗口/新标签点击，off 时不打开。
 * @param {string} rawUrl
 * @param {'login'|'popup'|'link'} [kind]
 * @returns {Promise<boolean>} 是否已交给某个浏览器
 */
async function routeOpenLink(rawUrl, kind) {
  const url = parseHttpUrl(rawUrl);
  if (!url) return false;
  const normalized = kind === 'login' ? 'login' : (kind === 'link' ? 'link' : 'popup');
  if (normalized === 'login') return openInSystemBrowser(url);

  const action = externalLinkAction();
  if (action === 'off') {
    // off 只关 `<a>` 点击桥；window.open 的既有行为（登录/新标签）保持不变。
    return normalized === 'popup' ? openInSystemBrowser(url) : false;
  }
  if (action === 'vscodeBrowser') return openInVSCodeBrowser(url);
  return openInSystemBrowser(url);
}

/**
 * 是否允许把**工作区外**文件交给 VS Code（默认关闭）。
 *
 * 默认关闭是因为它会扩大读盘面：links 里的路径来自模型，把这个路径直接交给编辑器
 * （stat/打开/git 对比）等同于把「工作区外任意路径」变成可达（宪法第五条）。
 * 但 DSH 的轮级变更记录只在内存里、重启即失，工作区外文件因此没有任何数据源，
 * 只能退回 DSH 侧栏——需要时由用户显式权衡后开启。
 * @returns {boolean}
 */
function allowOutOfWorkspaceAccess() {
  return cfg().get('dshPanel.outOfWorkspaceFileAccess', false) === true;
}

/**
 * 侧栏显示策略（配置值，非法值收敛为 auto）。
 * - auto：窄于 SIDEBAR_NARROW_WIDTH 隐藏（与 DSH 自身的折叠断点一致）；
 * - show：始终显示（不拦截任何东西，也不安装测量插件）；
 * - hide：始终隐藏。
 * @returns {'auto'|'show'|'hide'}
 */
function sidebarPolicy() {
  const raw = String(cfg().get(SIDEBAR_POLICY_KEY, 'auto') || '');
  return SIDEBAR_POLICIES.includes(raw) ? raw : 'auto';
}

/** 用户手动覆盖（null = 无覆盖，跟随策略）。 */
function sidebarOverride() {
  const v = gContext ? gContext.globalState.get(SIDEBAR_OVERRIDE_KEY) : null;
  return typeof v === 'boolean' ? v : null;
}

/** 面板渲染所需的侧栏状态（有效隐/显由页面内根据实际宽度计算）。 */
function sidebarUiState() {
  return { policy: sidebarPolicy(), override: sidebarOverride() };
}

/** 是否需要内置布局测量插件：show 策略（不启用隐藏）时不安装，保持零干预。 */
function shouldInstallLayoutPlugin() {
  return sidebarPolicy() !== 'show';
}

/**
 * 是否安装内置剪贴板插件（`dshPanel.installClipboardPlugin`，默认开）。
 * 关闭后不写插件文件，复制按钮恢复 DSH 原生行为（spec 007 AC-4）。
 * @returns {boolean}
 */
function shouldInstallClipboardPlugin() {
  return cfg().get('dshPanel.installClipboardPlugin', true) !== false;
}

/**
 * 是否安装内置轮级变更插件 `dsh-vscode-changes`（spec 026 AC-9）。
 * 旧门控只在 `diffAndOpen` 模式安装；变更卡片点击（spec 026）在**任何模式**下都要
 * 轮级数据开 diff，故放宽为「文件链接接管未关闭就装」——`off` 时文件链接插件本身
 * 也不安装（卡片无接管方），无需数据。
 * @returns {boolean}
 */
function shouldInstallChangesPlugin() {
  return fileLinkAction() !== 'off';
}

// =====================================================================
// 快捷键转发（spec 008）：面板内按下的工作台级快捷键转发给 VS Code
// 架构原因：webview 只把「自身文档」的 keydown 回传 workbench；内层 DSH 是跨源
// iframe，焦点在它里面时按键只派发给它自己的 document（microsoft/vscode#65452），
// 因此任何 contributes.keybindings / when 都不生效。只能由页面内插件识别后转发。
// 冲突策略：DSH 的快捷键目录是唯一真相——命中即让位，绝不抢 DSH 的键。
// =====================================================================

/** 状态栏提示（测试桩可能没有该 API，缺失时静默跳过）。 */
function statusBarMsg(text, ms) {
  try {
    if (vscode.window && typeof vscode.window.setStatusBarMessage === 'function') {
      vscode.window.setStatusBarMessage(text, ms || 8000);
    }
  } catch { /* 窗口已关闭：忽略 */ }
}

/** 是否启用快捷键转发（`dshPanel.forwardVSCodeKeys`，默认开）。 */
function shouldForwardVSCodeKeys() {
  return cfg().get(FORWARD_KEYS_KEY, true) !== false;
}

/** 是否贡献「聚焦 DSH 输入框」的默认快捷键（`dshPanel.focusInputEnabled`，默认开）。 */
function focusInputEnabled() {
  return cfg().get(FOCUS_INPUT_KEY, true) !== false;
}

/**
 * 把开关同步成 when 上下文（`dshPanelFocusInput`）。
 * 关闭时默认键位彻底失效，不占用用户的组合；而不是「按了但没反应」。
 */
function syncFocusInputContext() {
  try {
    if (!vscode.commands || typeof vscode.commands.executeCommand !== 'function') return Promise.resolve();
    return Promise.resolve(vscode.commands.executeCommand('setContext', FOCUS_INPUT_CONTEXT, focusInputEnabled()))
      .then(() => {}, () => {});
  } catch {
    return Promise.resolve();
  }
}

/** 等面板就绪：打开视图容器后，webview 是异步解析出来的。 */
function waitForPanel(timeoutMs, findView) {
  const read = typeof findView === 'function' ? findView : () => activeTab || activeView;
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      const target = read();
      if (target) return resolve(target);
      if (Date.now() - started >= timeoutMs) return resolve(null);
      setTimeout(tick, 100);
    };
    tick();
  });
}

/** 最近一次成功打开面板所用的命令 id（排障 / 测试用）。 */
function lastOpenedWith() {
  return lastOpenSucceeded;
}

/**
 * 待尝试的「打开 DSH 视图」命令，按精确度排序：
 * 1. `<viewId>.focus` —— VS Code 为每个视图生成的聚焦命令（最精确）；
 * 2. `workbench.view.extension.<容器 id>` —— 切到活动栏容器；
 * 3. `getCommands()` 里探测到的其它 `workbench.view.extension.*dsh*`（不同版本可能带命名空间）。
 * 注：不使用 `workbench.action.openView`——它打开的是视图选择器，会把焦点抬走。
 * @returns {Promise<string[]>}
 */
async function resolveContainerCommands() {
  const known = [VIEW_ID + '.focus', 'workbench.view.extension.dsh-panel'];
  let discovered = [];
  try {
    const all = await vscode.commands.getCommands(true);
    discovered = (Array.isArray(all) ? all : [])
      .filter((id) => typeof id === 'string' && /dsh/i.test(id))
      .filter((id) => /^workbench\.view\.extension\./.test(id) || /\.focus$/.test(id))
      .filter((id) => known.indexOf(id) === -1);
  } catch { /* getCommands 不可用：只用已知候选 */ }
  return known.concat(discovered);
}

/**
 * 打开并验证 DSH 视图。
 * 注意：「命令 resolve 成功」不等于「视图已经切过去」——必须用 `activeView` 真的解析出来
 * 作为成功信号。另外 **不能** 用 `workbench.action.openView` 兜底：它弹出的是视图选择器
 * （会把焦点抬走并要求用户再选一次），比什么都不做更差。
 * @param {number} [timeoutMs] 每条命令后的等待上限（测试用短值）
 * @param {() => object|null} [findView] 取当前视图（测试可注入）
 * @returns {Promise<object|null>} 解析出的视图，失败返回 null
 */
async function openDshPanel(timeoutMs, findView) {
  const wait = timeoutMs && timeoutMs > 0 ? timeoutMs : FOCUS_INPUT_OPEN_TIMEOUT_MS;
  const commands = await resolveContainerCommands();
  const tried = [];
  lastOpenCandidates = commands;
  for (const cmd of commands) {
    let failed = false;
    try {
      await vscode.commands.executeCommand(cmd);
      tried.push(cmd);
    } catch {
      failed = true;
    }
    if (failed) continue; // 命令不存在：换下一条
    const view = await waitForPanel(wait, findView);
    if (view) {
      // 记下真正生效的那条：不同 VS Code 环境的可用命令不一样（真机实测
      // `workbench.view.extension.*` 能 resolve 但不切换，`<viewId>.focus` 才生效）。
      lastOpenSucceeded = cmd;
      return view;
    }
  }
  lastOpenAttempted = tried;
  return null;
}

/** 简单延迟（等新创建的 webview 页面开始监听）。 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 请面板把光标放进 DSH 输入框：中继 → 页面插件（服务优先 / DOM 回退）。
 * 页面没回执（插件未生效）时超时返回 false，由调用方给可见提示。
 * @param {{webview?: {postMessage: Function}}} target
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
function requestInputFocus(target, timeoutMs) {
  const webview = target && target.webview;
  if (!webview || typeof webview.postMessage !== 'function') return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (focusInputWaiter === entry) focusInputWaiter = null;
      resolve(ok);
    };
    const entry = { ok: () => finish(true), fail: () => finish(false) };
    // 上一笔未结算的先失败掉，避免一个永不回应的面板把后续请求挂死。
    if (focusInputWaiter && focusInputWaiter !== entry) focusInputWaiter.fail();
    focusInputWaiter = entry;
    timer = setTimeout(() => finish(false), timeoutMs && timeoutMs > 0 ? timeoutMs : FOCUS_INPUT_TIMEOUT_MS);
    try {
      const posted = webview.postMessage({ type: 'dsh-focus-input' });
      if (posted && typeof posted.then === 'function') posted.then(() => {}, () => finish(false));
    } catch {
      finish(false);
    }
  });
}

/** 命令 dshPanel.focusInput：切到面板并把光标放进 DSH 输入框。 */
async function focusDshInput(openTimeoutMs) {
  let target = activeTab || activeView;
  let justOpened = false;
  if (!target) {
    // 面板从未打开：先用容器命令切过去，再用「activeView 真的出现」验证成功。
    target = await openDshPanel(openTimeoutMs);
    justOpened = true;
    if (!target) {
      // 把尝试过的命令写进提示：不同 VS Code 环境可用的打开命令不一样，看不清就无法排障。
      const tried = lastOpenAttempted.length > 0 ? lastOpenAttempted.slice(0, 3).join(tr('、', ', ')) : tr('无（命令均不存在）', 'none (no commands exist)');
      vscode.window.showWarningMessage(
        tr('未能自动打开 DSH 面板（已尝试：{tried}）。请在命令面板执行「View: Open View」选择 DeepSeek Harness，或直接点击活动栏图标。',
          'Could not open the DSH panel automatically (tried: {tried}). Run View: Open View in the Command Palette and pick DeepSeek Harness, or click the activity bar icon.',
          { tried })
      );
      return;
    }
  }
  if (activeTab === target) {
    // 标签页：reveal 到当前列并拿走焦点（preserveFocus=false）。
    try { target.reveal(target.viewColumn, false); } catch { /* 面板已销毁 */ }
  } else if (typeof target.show === 'function') {
    // 侧边栏视图：show(false) 才会把焦点给视图；show(true) 只展开、焦点仍在编辑器。
    try {
      await target.show(false);
    } catch (e) {
      // 不吞错：视图已销毁/容器被移走时，用户必须知道下一步干什么。
      statusBarMsg(tr('显示 DSH 面板失败：{msg}；请直接点击活动栏图标。', 'Failed to show the DSH panel: {msg}. Click the activity bar icon instead.', { msg: e && e.message ? e.message : tr('未知错误', 'unknown error') }), 8000);
      return;
    }
  } else {
    // 旧版 VS Code 没有 WebviewView.show：只能依赖容器命令，失败要说清楚（不静默）。
    statusBarMsg(tr('当前 VS Code 版本不支持自动聚焦面板视图，请手动点击侧边栏面板后再输入。', 'This VS Code version cannot focus the panel view automatically. Click the sidebar panel first, then type.'), 8000);
    return;
  }
  // 刚创建的 webview 页面可能还没开始监听：给它一拍，没回执再重试一次。
  if (justOpened) await delay(250);
  let ok = await requestInputFocus(target, FOCUS_INPUT_TIMEOUT_MS);
  if (!ok && justOpened) {
    await delay(400);
    ok = await requestInputFocus(target, FOCUS_INPUT_TIMEOUT_MS);
  }
  if (!ok) {
    statusBarMsg(tr('已切到 DSH 面板，但没能激活输入框（插件可能未生效：可点面板「重启 dsh web」后重试）。', 'Switched to the DSH panel, but the input box could not be focused (the plugin may not be active: click Restart dsh web in the panel and retry).'), 8000);
  }
}

/** 组合键主键 → DOM e.code；无法识别返回 null。 */
function keyToCode(key) {
  if (typeof key !== 'string' || key === '') return null;
  if (/^[a-z]$/.test(key)) return 'Key' + key.toUpperCase();
  if (/^[0-9]$/.test(key)) return 'Digit' + key;
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(key)) return key.toUpperCase();
  return Object.prototype.hasOwnProperty.call(FORWARD_KEY_CODES, key) ? FORWARD_KEY_CODES[key] : null;
}

/** DOM e.code → 组合键主键（用于把签名还原成可读组合）。 */
function codeToKey(code) {
  let m = /^Key([A-Z])$/.exec(code);
  if (m) return m[1].toLowerCase();
  m = /^Digit([0-9])$/.exec(code);
  if (m) return m[1];
  m = /^F([0-9]{1,2})$/.exec(code);
  if (m) return 'f' + m[1];
  for (const token of Object.keys(FORWARD_KEY_CODES)) {
    if (!/^[a-z]/.test(token)) continue;
    if (FORWARD_KEY_CODES[token] === code) return token;
  }
  return null;
}

/**
 * 解析单个组合键。返回规范化结果或 null（非法）。
 * 规则：修饰键 + 一个主键；必须带修饰键（F1-F24 例外）；**不支持两段式（chord）**，
 * 写成 `ctrl+k ctrl+s` 会因空格被判非法。
 * @param {unknown} raw
 * @param {string} platform process.platform
 * @returns {{combo: string, code: string, ctrl: boolean, meta: boolean, alt: boolean, shift: boolean}|null}
 */
function parseCombo(raw, platform) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (text === '' || text.length > COMBO_MAX_LENGTH) return null;
  if (/\s/.test(text)) return null; // 两段式（chord）：不支持
  const parts = text.toLowerCase().split('+');
  const mods = { ctrl: false, meta: false, alt: false, shift: false };
  let key = '';
  for (const part of parts) {
    if (part === '') return null;
    if (part === 'mod' || part === 'primary') mods[platform === 'darwin' ? 'meta' : 'ctrl'] = true;
    else if (part === 'ctrl' || part === 'control') mods.ctrl = true;
    else if (part === 'meta' || part === 'cmd' || part === 'command' || part === 'super' || part === 'win') mods.meta = true;
    else if (part === 'alt' || part === 'option' || part === 'opt') mods.alt = true;
    else if (part === 'shift') mods.shift = true;
    else if (key === '') key = part;
    else return null; // 两个主键：不是我们能表达的组合
  }
  if (key === '') return null;
  const code = keyToCode(key);
  if (code === null) return null;
  // 规范名：符号主键一律还原成 code 名（` → backquote），否则 `mod+`` 与
  // `ctrl+backquote` 会被当成两个不同的键，禁用/覆盖就对不上。
  const token = /^[a-z0-9]+$/.test(key) ? key : (codeToKey(code) || key);
  // 无修饰键只允许功能键：否则会抢走 DSH 输入框的打字/编辑按键。
  if (!mods.ctrl && !mods.meta && !mods.alt && !mods.shift && !/^f([1-9]|1[0-9]|2[0-4])$/.test(key)) return null;
  const order = [];
  if (mods.ctrl) order.push('ctrl');
  if (mods.meta) order.push('meta');
  if (mods.alt) order.push('alt');
  if (mods.shift) order.push('shift');
  order.push(token);
  return {
    combo: order.join('+'),
    code,
    ctrl: mods.ctrl,
    meta: mods.meta,
    alt: mods.alt,
    shift: mods.shift
  };
}

/** 组合键 → 规范化字符串（非法返回 null）。 */
function normalizeCombo(raw, platform) {
  const parsed = parseCombo(raw, platform);
  return parsed ? parsed.combo : null;
}

/** 组合键 → 物理键 gesture。 */
function comboToGesture(combo, platform) {
  const parsed = parseCombo(combo, platform);
  if (!parsed) return null;
  return { code: parsed.code, ctrl: parsed.ctrl, meta: parsed.meta, alt: parsed.alt, shift: parsed.shift };
}

/** 物理键 → 签名（必须与 dsh-vscode-keys/lib/client.js 的 signatureOf 一致）。 */
function gestureSignature(gesture) {
  const g = gesture || {};
  return String(g.code) + '|' + (g.ctrl ? 1 : 0) + '|' + (g.meta ? 1 : 0) + '|' + (g.alt ? 1 : 0) + '|' + (g.shift ? 1 : 0);
}

/** 签名 → 可读组合（无法还原返回空串）。 */
function signatureToCombo(sig) {
  if (typeof sig !== 'string' || !GESTURE_SIGNATURE.test(sig)) return '';
  const parts = sig.split('|');
  const key = codeToKey(parts[0]);
  if (!key) return '';
  const order = [];
  if (parts[1] === '1') order.push('ctrl');
  if (parts[2] === '1') order.push('meta');
  if (parts[3] === '1') order.push('alt');
  if (parts[4] === '1') order.push('shift');
  order.push(key);
  return order.join('+');
}

/**
 * 逐条校验 `dshPanel.forwardKeybindings`。非法条目单独收集（供一次性提示），
 * 其余条目照常生效——绝不因一条写错而让整张表失效。
 * @param {unknown} raw
 * @param {string} platform
 * @returns {{entries: Array<{combo: string, command: string}>, disabled: string[], invalid: string[]}}
 */
function parseForwardKeybindings(raw, platform) {
  const out = { entries: [], disabled: [], invalid: [] };
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    out.invalid.push(tr('（配置不是对象）', '(configuration is not an object)'));
    return out;
  }
  let accepted = 0;
  for (const key of Object.keys(raw)) {
    // 原型链相关键一律拒绝（配置来自 JSON，但 Windows/多窗口场景下仍要防万一）。
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      out.invalid.push(key);
      continue;
    }
    const parsed = parseCombo(key, platform);
    if (!parsed) {
      out.invalid.push(key);
      continue;
    }
    if (accepted >= FORWARD_MAX_ENTRIES) {
      out.invalid.push(key);
      continue;
    }
    const value = raw[key];
    if (value === false) {
      out.disabled.push(parsed.combo);
      accepted += 1;
      continue;
    }
    // 只接受明确的命令 id：`true` 之类「自动解析」不在这里承诺（见 spec 008 非目标）。
    if (typeof value === 'string' && value.length <= 128 && FORWARD_COMMAND_ID.test(value)) {
      out.entries.push({ combo: parsed.combo, command: value });
      accepted += 1;
      continue;
    }
    out.invalid.push(key);
  }
  return out;
}

/**
 * 合并默认表与用户配置，得到生效表。
 * 优先级：用户配置（字符串覆盖 / false 禁用）> 默认表；DSH 占用另在页面侧判定（更高优先）。
 * @param {string} platform
 * @param {unknown} raw
 * @returns {{active: Array<{combo: string, command: string, origin: 'default'|'config', gesture: object}>, disabled: string[], invalid: string[], table: Record<string, boolean>}}
 */
function buildForwardTable(platform, raw) {
  const parsed = parseForwardKeybindings(raw, platform);
  const byCombo = new Map();
  for (const item of DEFAULT_FORWARD_KEYS) {
    const g = parseCombo(item.combo, platform);
    if (g) byCombo.set(g.combo, { combo: g.combo, command: item.command, origin: 'default', gesture: { code: g.code, ctrl: g.ctrl, meta: g.meta, alt: g.alt, shift: g.shift } });
  }
  for (const item of parsed.entries) {
    const g = parseCombo(item.combo, platform);
    if (g) byCombo.set(g.combo, { combo: g.combo, command: item.command, origin: 'config', gesture: { code: g.code, ctrl: g.ctrl, meta: g.meta, alt: g.alt, shift: g.shift } });
  }
  for (const combo of parsed.disabled) byCombo.delete(combo);
  const active = Array.from(byCombo.values()).sort((a, b) => (a.combo < b.combo ? -1 : a.combo > b.combo ? 1 : 0));
  const table = {};
  for (const item of active) table[gestureSignature(item.gesture)] = true;
  return { active, disabled: parsed.disabled.slice().sort(), invalid: parsed.invalid, table };
}

/** 焦点交还键（`dshPanel.focusReleaseKey`，默认 F6；空串 = 关闭）。 */
function resolveFocusReleaseKey(platform) {
  const raw = String(cfg().get(FOCUS_RELEASE_KEY, FOCUS_RELEASE_DEFAULT) || '');
  const lower = raw.trim().toLowerCase();
  if (lower === '' || lower === 'off' || lower === 'none') return { combo: '', signature: null };
  const parsed = parseCombo(raw, platform);
  if (!parsed) {
    if (!releaseKeyInvalidNotified) {
      releaseKeyInvalidNotified = true;
      statusBarMsg(tr('无法识别 dshPanel.focusReleaseKey = {raw}，已回退为 {def}；置空可关闭焦点交还。', 'Unrecognized dshPanel.focusReleaseKey = {raw}; fell back to {def}. Clear it to turn focus release off.', { raw, def: FOCUS_RELEASE_DEFAULT }), 8000);
    }
    const fallback = parseCombo(FOCUS_RELEASE_DEFAULT, platform);
    return fallback ? { combo: fallback.combo, signature: gestureSignature(fallback) } : { combo: '', signature: null };
  }
  return { combo: parsed.combo, signature: gestureSignature(parsed) };
}

/**
 * 面板渲染与配置推送共用的状态：开关、下发给页面的转发表、焦点交还键。
 * @returns {{enabled: boolean, table: Record<string, boolean>, releaseKey: string|null, built: object, releaseCombo: string}}
 */
function forwardKeysState() {
  const built = buildForwardTable(process.platform, cfg().get(FORWARD_MAP_KEY, {}));
  const enabled = shouldForwardVSCodeKeys();
  if (!enabled) {
    return { enabled: false, table: {}, releaseKey: null, built, releaseCombo: '' };
  }
  const release = resolveFocusReleaseKey(process.platform);
  let releaseKey = release.signature;
  if (releaseKey !== null && built.table[releaseKey]) {
    // 焦点交还键与转发键重叠：两者语义冲突，交还优先会静默吞掉转发，所以拒绝交还。
    releaseKey = null;
    if (!releaseKeyConflictNotified) {
      releaseKeyConflictNotified = true;
      statusBarMsg(tr('dshPanel.focusReleaseKey（{combo}）与转发表重叠，已停用焦点交还；请换一个组合。', 'dshPanel.focusReleaseKey ({combo}) overlaps the forward table; focus release is disabled. Pick a different combo.', { combo: release.combo }), 8000);
    }
  }
  if (built.invalid.length > 0 && !keysInvalidNotified) {
    keysInvalidNotified = true;
    const sample = built.invalid.slice(0, 3).join(tr('、', ', '));
    statusBarMsg(tr('已忽略 {n} 条快捷键配置（{sample}）：键名或命令 id 不合法，可执行「DeepSeek Harness: 查看快捷键转发」核对。', 'Ignored {n} keybinding entries ({sample}): the key name or command id is invalid. Run DeepSeek Harness: Show Keybinding Forwarding to check.', { n: built.invalid.length, sample }), 10000);
  }
  return { enabled: true, table: built.table, releaseKey, built, releaseCombo: releaseKey ? release.combo : '' };
}

/** 页面发来的 gesture 是否合规（中继已校验一次，这里是纵深防御）。 */
function sanitizeGesture(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const allowed = { code: true, ctrl: true, meta: true, alt: true, shift: true };
  for (const key of Object.keys(raw)) {
    if (!allowed[key]) return null; // 多一个字段就整条丢弃（页面无法夹带命令 id）
  }
  if (typeof raw.code !== 'string' || !/^[A-Za-z][A-Za-z0-9]{0,15}$/.test(raw.code)) return null;
  for (const flag of ['ctrl', 'meta', 'alt', 'shift']) {
    if (typeof raw[flag] !== 'boolean') return null;
  }
  return { code: raw.code, ctrl: raw.ctrl, meta: raw.meta, alt: raw.alt, shift: raw.shift };
}

/**
 * 把一个 gesture 翻译成命令并执行。命令 id 只来自宿主自己的表——页面只能描述按键。
 * @param {unknown} raw
 */
function forwardGestureToCommand(raw) {
  if (!shouldForwardVSCodeKeys()) return;
  const gesture = sanitizeGesture(raw);
  if (!gesture) return;
  const sig = gestureSignature(gesture);
  const built = buildForwardTable(process.platform, cfg().get(FORWARD_MAP_KEY, {}));
  const hit = built.active.find((item) => gestureSignature(item.gesture) === sig);
  if (!hit) {
    // 页面表与宿主表不一致（配置刚改、消息乱序）：不猜，给一次可见提示。
    if (!forwardUnknownNotified.has(sig)) {
      forwardUnknownNotified.add(sig);
      const combo = signatureToCombo(sig) || sig;
      statusBarMsg(tr('快捷键 {combo} 未被转发：它不在当前转发表里（配置可能已变更）。', 'Keybinding {combo} was not forwarded: it is not in the current forward table (the configuration may have changed).', { combo }), 8000);
    }
    return;
  }
  Promise.resolve()
    .then(() => vscode.commands.executeCommand(hit.command))
    .then(() => {}, (e) => notifyForwardFailure(hit.command, e));
}

/** 命令执行失败（多为命令不存在）：每个命令只提示一次，并给出出路。 */
function notifyForwardFailure(command, error) {
  if (forwardFailureNotified.has(command)) return;
  forwardFailureNotified.add(command);
  const detail = error && error.message ? String(error.message).slice(0, 200) : tr('未知错误', 'unknown error');
  statusBarMsg(tr('快捷键转发失败：未找到命令 {command}（{detail}）。请检查 dshPanel.forwardKeybindings。', 'Keybinding forwarding failed: command {command} not found ({detail}). Check dshPanel.forwardKeybindings.', { command, detail }), 10000);
}

/** 页面回报的运行状态：只接受白名单字段，非法条目丢弃。 */
function normalizeKeysStatus(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const shadowed = [];
  const rows = Array.isArray(msg.shadowed) ? msg.shadowed : [];
  for (const row of rows.slice(0, 32)) {
    if (!row || typeof row.sig !== 'string' || !GESTURE_SIGNATURE.test(row.sig)) continue;
    const combo = signatureToCombo(row.sig);
    if (combo === '') continue;
    const command = typeof row.command === 'string' && row.command.length <= 128 && FORWARD_COMMAND_ID.test(row.command) ? row.command : '';
    shadowed.push({ combo, command });
  }
  return { degraded: msg.degraded === true, shadowed, at: Date.now() };
}

/** 配置变更 / 面板就绪后，把转发表推给 webview（不重载 iframe）。 */
function pushForwardKeysConfig() {
  keysRuntimeStatus = null;
  // 配置改过之后允许重新告警一次：否则用户改出新错误时永远看不到提示。
  keysInvalidNotified = false;
  releaseKeyInvalidNotified = false;
  releaseKeyConflictNotified = false;
  const target = activeTab || activeView;
  if (!target) return;
  const state = forwardKeysState();
  try {
    target.webview.postMessage({
      type: 'dsh-keys-config',
      // 转发关掉、但聚焦输入框还开着：仍然握手（空表），否则进面板就无法聚焦。
      enabled: state.enabled || focusInputEnabled(),
      table: state.enabled ? state.table : {},
      releaseKey: state.enabled ? state.releaseKey : null
    });
  } catch { /* 面板已销毁：忽略 */ }
}

/** 是否安装内置快捷键转发插件（转发或聚焦输入框任一开启就需要它）。 */
function shouldInstallKeysPlugin() {
  return shouldForwardVSCodeKeys() || focusInputEnabled();
}

/**
 * 确保内置快捷键转发插件已落盘并声明（不经 npm）。
 * 只有客户端半边干活：面板内识别按键后交给宿主执行命令。
 */
function ensureKeysPlugin(profileDir) {
  return ensureBundledPlugin(profileDir, KEYS_PLUGIN_NAME, tr('快捷键转发', 'keybinding forwarding'));
}

/** 把一条转发条目写进用户设置（Global）：UI 添加键位时用。 */
async function setForwardKey(combo, value) {
  const raw = cfg().get(FORWARD_MAP_KEY, {});
  const next = Object.assign({}, raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {});
  next[combo] = value === false ? false : String(value);
  await cfg().update(FORWARD_MAP_KEY, next, vscode.ConfigurationTarget.Global);
  pushForwardKeysConfig();
}

/** 「添加转发键」流程：先校验组合键，再从命令列表里挑一个命令。 */
async function addForwardKey(platform) {
  const input = await vscode.window.showInputBox({
    prompt: tr('要转发的组合键（mod = macOS 的 ⌘ / 其它平台的 Ctrl；不支持两段式）', 'The key combo to forward (mod = ⌘ on macOS / Ctrl elsewhere; two-step chords are not supported)'),
    placeHolder: tr('例如 ctrl+shift+y', 'for example ctrl+shift+y'),
    ignoreFocusOut: true,
    validateInput: (value) => (parseCombo(value, platform) ? '' : tr('无法解析：请写成 修饰键+主键（必须有修饰键），例如 ctrl+shift+y', 'Cannot parse: write modifier plus main key (a modifier is required), for example ctrl+shift+y'))
  });
  if (!input) return;
  const parsed = parseCombo(input, platform);
  if (!parsed) return;
  const all = await vscode.commands.getCommands(true);
  const items = (Array.isArray(all) ? all : [])
    .filter((id) => typeof id === 'string' && FORWARD_COMMAND_ID.test(id))
    .map((id) => ({ label: id }));
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: tr('选择要执行的 VS Code 命令（可输入过滤；也可在命令面板右键「复制命令 ID」后手写配置）', 'Pick the VS Code command to run (type to filter; you can also right-click in the command palette, copy the command id, and write the entry yourself)'),
    matchOnDescription: true,
    ignoreFocusOut: true
  });
  if (!picked) return;
  await setForwardKey(parsed.combo, picked.label);
  vscode.window.showInformationMessage(tr('已转发 {combo} → {cmd}（写入用户设置，立即生效）', 'Forwarding {combo} → {cmd} (written to your settings, effective immediately)', { combo: parsed.combo, cmd: picked.label }));
}

/** 把当前转发表导出成 Markdown（贴 issue / 文档用）。 */
function forwardKeysMarkdown(state, status) {
  const lines = [];
  lines.push(tr('# DSH 面板快捷键转发', '# DSH panel keybinding forwarding'));
  lines.push('');
  lines.push(tr('- 开关：', '- Toggle: ') + (state.enabled ? tr('开启', 'on') : tr('关闭', 'off')));
  lines.push(tr('- 焦点交还键：', '- Focus release key: ') + (state.releaseCombo || tr('已关闭', 'off')));
  if (!state.enabled) lines.push(tr('- 说明：`dshPanel.forwardVSCodeKeys = false` 时不安装插件、不转发。', '- Note: with dshPanel.forwardVSCodeKeys = false the plugin is not installed and nothing is forwarded.'));
  if (status && status.degraded) lines.push(tr('- ⚠️ 降级模式：无法读取 DSH 键位表，是否让位未知。', '- Degraded mode: the DSH key table cannot be read, so yielding is unknown.'));
  lines.push('');
  lines.push(tr('## 生效中', '## Active'));
  lines.push('');
  lines.push(tr('| 组合 | 命令 | 来源 |', '| Combo | Command | Source |'));
  lines.push('| --- | --- | --- |');
  for (const item of state.built.active) lines.push(`| ${item.combo} | \`${item.command}\` | ${item.origin === 'config' ? tr('设置', 'settings') : tr('默认', 'default')} |`);
  if (state.built.disabled.length > 0) {
    lines.push('');
    lines.push(tr('## 已禁用（设置里写 false）', '## Disabled (set to false in settings)'));
    lines.push('');
    for (const combo of state.built.disabled) lines.push('- ' + combo);
  }
  if (state.built.invalid.length > 0) {
    lines.push('');
    lines.push(tr('## 已忽略（格式不合法）', '## Ignored (invalid format)'));
    lines.push('');
    for (const raw of state.built.invalid) lines.push('- ' + raw);
  }
  lines.push('');
  lines.push(tr('## 让位给 DSH', '## Yielded to DSH'));
  lines.push('');
  if (!status) lines.push(tr('打开面板后可读取 DSH 键位表，这里才会出现让位清单。', 'The DSH key table is readable once the panel is open; the yielded list appears here then.'));
  else if (status.shadowed.length === 0) lines.push(tr('（无）', '(none)'));
  else {
    lines.push(tr('| 组合 | DSH 命令 |', '| Combo | DSH command |'));
    lines.push('| --- | --- |');
    for (const row of status.shadowed) lines.push(`| ${row.combo} | ${row.command || tr('（未知）', '(unknown)')} |`);
  }
  return lines.join('\n') + '\n';
}

/** 「查看快捷键转发」：四分组清单 + 添加 / 复制 / 打开设置。 */
async function showKeyStatus() {
  const platform = process.platform;
  const state = forwardKeysState();
  const status = keysRuntimeStatus;
  const items = [];
  const sep = (label) => {
    const kind = vscode.QuickPickItemKind && vscode.QuickPickItemKind.Separator;
    items.push(kind === undefined ? { label: '—— ' + label + ' ——', action: 'noop' } : { label, kind, action: 'noop' });
  };
  const push = (label, description, action, extra) => {
    items.push(Object.assign({ label, description, action }, extra || {}));
  };

  if (!state.enabled) {
    push('$(circle-slash) ' + tr('已关闭：dshPanel.forwardVSCodeKeys = false', 'Off: dshPanel.forwardVSCodeKeys = false'), tr('开启后才会安装插件并转发快捷键', 'The plugin is installed and keys are forwarded only after you turn it on'), 'noop');
  } else if (!status) {
    push('$(sync) ' + tr('快捷键转发尚未确认生效', 'Keybinding forwarding is not confirmed yet'), tr('插件需重启 dsh web 才会加载；打开面板后可读取运行状态', 'The plugin loads only after a dsh web restart; open the panel to read the runtime status'), 'noop');
  } else if (status.degraded) {
    push('$(warning) ' + tr('降级模式：无法读取 DSH 键位表', 'Degraded mode: cannot read the DSH key table'), tr('可能与 DSH 快捷键冲突（是否让位未知）', 'It may conflict with DSH keybindings (yielding is unknown)'), 'noop');
  } else {
    push('$(check) ' + tr('快捷键转发生效中', 'Keybinding forwarding is active'), tr('焦点交还：', 'Focus release: ') + (state.releaseCombo || tr('已关闭', 'off')), 'noop');
  }
  if (lastOpenSucceeded) {
    push('$(plug) ' + tr('面板打开方式：', 'Panel opened by: ') + lastOpenSucceeded, tr('最近一次自动打开面板所用的命令（排障：不同 VS Code 环境可用的命令不同）', 'The command used to open the panel last time (for troubleshooting: available commands differ between VS Code environments)'), 'noop');
  }
  sep(tr('生效中', 'Active'));
  if (state.built.active.length === 0) push(tr('（无）', '(none)'), '', 'noop');
  for (const item of state.built.active) {
    push(item.combo, `${item.command}${item.origin === 'config' ? tr('（来自设置）', ' (from settings)') : tr('（默认）', ' (default)')}`, 'disable', { combo: item.combo });
  }
  if (state.built.disabled.length > 0) {
    sep(tr('已禁用', 'Disabled'));
    for (const combo of state.built.disabled) push(combo, tr('设置里写 false，永不被转发', 'Set to false in settings, never forwarded'), 'noop');
  }
  if (state.built.invalid.length > 0) {
    sep(tr('已忽略（格式不合法）', 'Ignored (invalid format)'));
    for (const combo of state.built.invalid) push(combo, tr('键名或命令 id 不合法，已忽略', 'The key name or command id is invalid, so it was ignored'), 'noop');
  }
  sep(tr('让位给 DSH', 'Yielded to DSH'));
  if (!status) push(tr('（打开面板后可读取）', '(readable once the panel is open)'), tr('DSH 键位表在页面里，只有面板加载后才拿得到', 'The DSH key table lives in the page and is available only after the panel loads'), 'noop');
  else if (status.shadowed.length === 0) push(tr('（无）', '(none)'), tr('当前转发表与 DSH 键位不重叠', 'The current forward table does not overlap DSH keybindings'), 'noop');
  else for (const row of status.shadowed) push(row.combo, tr('DSH 已占用：', 'Taken by DSH: ') + (row.command || tr('（未知）', '(unknown)')), 'noop');
  sep(tr('操作', 'Actions'));
  push('$(add) ' + tr('添加转发键…', 'Add a forwarded key...'), tr('选择组合键与命令，写入用户设置，立即生效', 'Pick a combo and a command; written to your settings, effective immediately'), 'add');
  push('$(keyboard) ' + tr('修改「聚焦 DSH 输入框」快捷键', 'Change the focus DSH input keybinding'), tr('在键盘快捷方式里搜索 dshPanel.focusInput（默认 Ctrl+Shift+J）', 'Search for dshPanel.focusInput in keyboard shortcuts (default Ctrl+Shift+J)'), 'keybindings');
  push('$(clippy) ' + tr('复制为 Markdown', 'Copy as Markdown'), tr('把四类清单贴到 issue / 文档', 'Paste the four lists into an issue or document'), 'copy');
  push('$(gear) ' + tr('打开设置', 'Open settings'), FORWARD_MAP_KEY, 'settings');

  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: tr('DSH 面板内转发的 VS Code 快捷键', 'VS Code keybindings forwarded inside the DSH panel'),
    matchOnDescription: true,
    ignoreFocusOut: true
  });
  if (!picked || !picked.action || picked.action === 'noop') return;
  if (picked.action === 'add') return addForwardKey(platform);
  if (picked.action === 'keybindings') {
    // VS Code 不允许扩展动态注册键位：改键就走官方 UI（搜到我们的命令即可，立即生效）。
    vscode.commands.executeCommand('workbench.action.openGlobalKeybindings', 'dshPanel.focusInput');
    return;
  }
  if (picked.action === 'settings') {
    vscode.commands.executeCommand('workbench.action.openSettings', FORWARD_MAP_KEY);
    return;
  }
  if (picked.action === 'copy') {
    const text = forwardKeysMarkdown(state, status);
    await vscode.env.clipboard.writeText(text);
    vscode.window.showInformationMessage(tr('快捷键转发表已复制到剪贴板', 'The keybinding forward table has been copied to the clipboard'));
    return;
  }
  if (picked.action === 'disable') {
    await setForwardKey(picked.combo, false);
    vscode.window.showInformationMessage(tr('已停止转发 {combo}（设置项 dshPanel.forwardKeybindings）', 'Stopped forwarding {combo} (setting dshPanel.forwardKeybindings)', { combo: picked.combo }));
  }
}

/**
 * 确保 DSH web profile 已安装并声明 dsh-drop-caret 插件。
 * @returns {Promise<boolean>} 本次是否发生了新增/升级安装（true 时通常需重启 dsh web 生效）。
 */
async function ensureDshPlugins() {
  const profileDir = dshWebProfileDir();
  try {
    const installed = await installedPluginVersion(profileDir, DSH_PLUGIN_NAME);
    await ensureProfileDeclaration(profileDir, DSH_PLUGIN_NAME, `^${DSH_PLUGIN_MIN}`);
    let changed = false;
    if (installed && compareVersions(installed, DSH_PLUGIN_MIN) >= 0) {
      // dsh-drop-caret 已满足，无需安装
    } else {
      // 未安装或版本过低：先试官方 dsh plugin add，失败回退 npm pack。
      const viaCli = await tryDshPluginAdd(DSH_PLUGIN_NAME);
      if (!viaCli) {
        await installPluginViaNpm(profileDir, DSH_PLUGIN_NAME);
      }
      await ensureProfileDeclaration(profileDir, DSH_PLUGIN_NAME, `^${DSH_PLUGIN_MIN}`);
      changed = true;
    }
    // 内置剪贴板兼容插件（文件随扩展直接写入，不走 npm）：全平台接管复制按钮，
    // macOS 额外修 ⌘C/⌘V/⌘X；可经 dshPanel.installClipboardPlugin 关闭。
    if (shouldInstallClipboardPlugin()) {
      if (await ensureClipboardPlugin(profileDir)) {
        changed = true;
      }
    }
    // 内置工作区文件链接插件（文件随扩展直接写入，不走 npm）：
    // 让 DSH 对话里的工作区文件/文件夹链接改在 VS Code 资源管理器中定位并打开。
    // 配置为 off（不接管）时不安装/不更新，插件不动 DSH 既有行为。
    if (fileLinkAction() !== 'off') {
      if (await ensureFileLinkPlugin(profileDir)) {
        changed = true;
      }
    }
    // 内置布局测量插件（文件随扩展直接写入，不走 npm）：只读上报左侧栏宽度，
    // 供面板做视口裁剪；show 策略（不启用隐藏）时不安装/不更新。
    if (shouldInstallLayoutPlugin()) {
      if (await ensureLayoutPlugin(profileDir)) {
        changed = true;
      }
    }
    // 内置轮级变更插件（仅宿主半边）：为 diffAndOpen 模式与变更卡片点击（spec 026）
    // 提供「该轮两侧全文」。off（不接管）时不安装——没有消费方。
    if (shouldInstallChangesPlugin()) {
      if (await ensureChangesPlugin(profileDir)) {
        changed = true;
      }
    }
    // 内置工作区钉住插件：面板加载后把 DSH 当前工作区切到 VS Code 文件夹。
    // 开关关闭时不安装/不更新——插件不握手，面板行为与本能力之前完全一致。
    if (workspacePinEnabled()) {
      if (await ensureWorkspacePlugin(profileDir)) {
        changed = true;
      }
    }
    // 内置外链/登录链接插件（文件随扩展直接写入，不走 npm）：
    // 面板内 window.open（典型：DeepSeek 账号登录的授权页）改为在客户端系统浏览器打开。
    // 可经 dshPanel.installOpenExternalPlugin 关闭。
    if (cfg().get('dshPanel.installOpenExternalPlugin', true)) {
      if (await ensureOpenExternalPlugin(profileDir)) {
        changed = true;
      }
    }
    // 内置快捷键转发插件：面板内按下的工作台级快捷键交给宿主执行。
    // 总开关关闭时不安装/不更新——页面拿不到 keys-ack，行为与本能力之前完全一致。
    if (shouldInstallKeysPlugin()) {
      if (await ensureKeysPlugin(profileDir)) {
        changed = true;
      }
    }
    return changed;
  } catch (e) {
    console.error(tr('[DeepSeek Harness] 自动安装 {name} 失败：', '[DeepSeek Harness] Auto-install of {name} failed: ', { name: DSH_PLUGIN_NAME }), e);
    vscode.window.showWarningMessage(tr('自动安装 DSH 插件 {name} 失败：{msg}', 'Failed to auto-install the DSH plugin {name}: {msg}', { name: DSH_PLUGIN_NAME, msg: e.message }));
    return false;
  }
}

/**
 * 规范化链接里的路径文本：去成对引号与首尾空白、反斜杠统一为 `/`、去掉 `./` 前缀。
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeLinkPath(raw) {
  let s = typeof raw === 'string' ? raw.trim() : '';
  if (s.length === 0) return '';
  if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/\\/g, '/');
  return s.replace(/^(?:\.\/)+/, '');
}

/** 是否绝对路径（POSIX `/`、Windows 盘符 `C:/` 或 `C:\\`、UNC `\\\\server`）。 */
function isAbsoluteLinkPath(p) {
  // Windows 下模型/工具常给 `D:\a\b` 与 `\\server\share`；不认反斜杠会被当相对路径
  // 拼到工作区根下，导致轮级 diff / 文件链接在 Windows 上匹配不到（CI 真机暴露）。
  const s = String(p == null ? '' : p);
  return s.startsWith('/') || s.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(s);
}

/**
 * 去掉链接尾部行号（`:12` / `#L12` / `:12-20`）。
 * 路径匹配先试原文、再试去掉行号的形式：模型写的行号不属于文件名。
 * @param {unknown} p
 * @returns {string}
 */
function stripLinkLineSuffix(p) {
  return String(p == null ? '' : p).replace(/[:#]L?\d+(?:-\d+)?$/i, '');
}

/**
 * 净化链接行号（spec 025）：只接受 [1, LINK_LINE_MAX] 的整数，其余（0/负/小数/
 * NaN/Infinity/字符串/超上限）一律返回 null——调用方按「无行号」降级，绝不抛错。
 * 上限 1e8 远超真实文件行数，同时让中继与宿主两侧用同一把尺子（AC-5）。
 * @param {unknown} raw
 * @returns {number | null}
 */
function sanitizeLinkLine(raw) {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) return null;
  if (raw < 1 || raw > LINK_LINE_MAX) return null;
  return raw;
}

/** 路径比较用规范形式：统一分隔符、去尾斜杠，Windows/macOS 下大小写不敏感。 */
function normalizePathForCompare(p) {
  let s = path.normalize(String(p)).replace(/\\/g, '/');
  if (process.platform === 'win32' || process.platform === 'darwin') s = s.toLowerCase();
  return s.replace(/\/+$/, '');
}

/** abs 是否位于 folder（含 folder 自身）之内。 */
function isInsideFolder(abs, folder) {
  const a = normalizePathForCompare(abs);
  const f = normalizePathForCompare(folder);
  if (f === '') return false;
  return a === f || a.startsWith(f + '/');
}

/**
 * 由链接路径生成候选 Uri：绝对路径按原样；相对路径优先按 DSH 会话 cwd 拼，
 * 拿不到 cwd 时才对每个工作区文件夹各拼一个。
 *
 * 为什么不能只按工作区文件夹拼：DSH 渲染的链接是「相对它的当前会话 cwd」，DSH 工作区
 * 与 VS Code 文件夹不一致时，同一个 `src/a.ts` 在两边指向不同文件——按 VS Code 根拼
 * 会定位到同名的另一个文件（真机踩坑，规格 011）。
 * @param {string} p 已净化的链接路径
 * @param {any[]} folders VS Code 工作区文件夹
 * @param {string} [dshCwd] DSH 当前会话 cwd（可选）
 * @returns {any[]}
 */
function candidateLinkUris(p, folders, dshCwd) {
  const out = [];
  if (isAbsoluteLinkPath(p)) {
    try {
      out.push(vscode.Uri.file(p));
    } catch {
      // 非法路径：无候选
    }
    return out;
  }
  const segments = p.split('/').filter((s) => s !== '');
  const base = typeof dshCwd === 'string' ? normalizeLinkPath(dshCwd) : '';
  if (base !== '' && base.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(base) && isAbsoluteLinkPath(base)) {
    try {
      // joinPath 会规范化 `.` / `..`；越出工作区的候选稍后被 isInsideFolder 拒掉。
      out.push(vscode.Uri.joinPath(vscode.Uri.file(base), ...segments));
    } catch {
      // 非法 cwd：退回按工作区文件夹拼
    }
    if (out.length > 0) return out;
  }
  for (const folder of folders) {
    try {
      out.push(vscode.Uri.joinPath(folder.uri, ...segments));
    } catch {
      // 非法路径：跳过该候选
    }
  }
  return out;
}

/**
 * 把链接里的路径解析为「当前 VS Code 工作区内真实存在的文件/文件夹」。
 * 解析顺序：原样 → 去掉尾部行号（`:12` / `#L12`）再试；相对路径按 DSH 会话 cwd 拼
 * （无 cwd 时才对每个工作区文件夹各拼一个），绝对路径按原样；候选一律要求落在某个
 * 工作区文件夹内且 stat 成功。这是「前提：VS Code 打开的工作区里包含该文件」的落点。
 * @param {unknown} raw 链接里的路径文本
 * @param {unknown} [dshCwd] DSH 当前会话 cwd（客户端上报，可缺）
 * @returns {Promise<{uri: any, kind: 'file'|'folder'} | null>}
 */
async function resolveWorkspaceTarget(raw, dshCwd) {
  const folders = (vscode.workspace.workspaceFolders || []).filter((f) => f.uri && f.uri.scheme === 'file');
  if (folders.length === 0) return null;
  const cleaned = normalizeLinkPath(raw);
  if (cleaned === '' || cleaned.length > 4096 || /[\u0000-\u001f\u007f]/.test(cleaned)) return null;
  const variants = [cleaned];
  const withoutLine = stripLinkLineSuffix(cleaned);
  if (withoutLine !== cleaned && withoutLine !== '') variants.push(withoutLine);
  for (const v of variants) {
    for (const uri of candidateLinkUris(v, folders, dshCwd)) {
      if (!folders.some((f) => isInsideFolder(uri.fsPath, f.uri.fsPath))) continue;
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        return { uri, kind: stat.type === vscode.FileType.Directory ? 'folder' : 'file' };
      } catch {
        // 该候选不存在：试下一个
      }
    }
  }
  return null;
}

/**
 * 把处理结果回执给 webview（由 webview 转发回 DSH 页面里的插件）。
 * `reason` 是失败的短原因码（供页面侧日志定位），只允许短字符串。
 * @param {any} webview
 * @param {string} token
 * @param {boolean} ok
 * @param {string} [reason]
 */
function replyRevealResult(webview, token, ok, reason) {
  if (!webview || typeof webview.postMessage !== 'function') return;
  try {
    const message = { type: 'dsh-reveal-result', token: token, ok: ok === true };
    if (!ok && typeof reason === 'string' && reason !== '') message.reason = reason.slice(0, 32);
    webview.postMessage(message);
  } catch {
    // webview 已销毁：忽略
  }
}

/**
 * 打开文件并把光标定位到指定行（spec 025，1-based 行号）。
 * selection 用 0-based Range；行号越界时 VS Code 自行收敛（不抛错）。
 * 打开失败向上抛，由 revealWorkspaceTarget 的调用点统一回执失败（插件回放）。
 * @param {any} uri 目标文件 Uri
 * @param {number} line 1-based 行号（调用方已过 sanitizeLinkLine）
 * @returns {Promise<void>}
 */
async function openFileAtLine(uri, line) {
  await vscode.commands.executeCommand('vscode.open', uri, {
    preview: false,
    preserveFocus: false,
    selection: new vscode.Range(line - 1, 0, line - 1, 0)
  });
}

// =====================================================================
// 轮级变更 diff（规格 005）
// 三级降级：P1 轮级（dsh-vscode-changes 路由取两侧全文）→ P0 git HEAD ↔
// 工作树 → L0 普通打开（1.1.x 行为）。任何一级失败都不阻断点击，只降级并提示。
// =====================================================================

let diffDocSeq = 0;
let diffDocBytes = 0;
const diffDocs = new Map(); // 'dsh-diff:/<n>/<name>' -> { text, bytes }
let diffProviderRegistered = false;
// 仅测试钩子：替换「取轮级变更」与「取 HEAD 基线」两处外部依赖。
let diffDepsOverride = null;

/** 是否 diff 模式（定位 + 展示变更）。 */
function isDiffMode(action) {
  return action === 'diffAndOpen';
}

/** 文本/字节里是否含 NUL（二进制信号）；只看前 8 KiB。 */
function hasNulByte(value) {
  if (typeof value === 'string') return value.indexOf('\u0000') >= 0;
  if (!value || typeof value.length !== 'number') return false;
  const n = Math.min(value.length, 8192);
  for (let i = 0; i < n; i += 1) {
    if (value[i] === 0) return true;
  }
  return false;
}

/**
 * 净化插件发来的轮坐标：只接受「会话 id + 正整数轮次」（点击所属轮），其余一律丢弃。
 *
 * `{sessionId, latest:true}` 也在这里被拒绝（规格 013）：那是 011 的跨轮兜底坐标，
 * 会让宿主展示「本会话最后一次改动」（往往是最新一轮）的变更，与点击所属轮对不上
 * （真机 2026-11-02：老会话续问后点先前轮次的链接，标题与内容都是最新一轮）。
 * 丢弃后调用方按「无坐标」降级——005 AC-7：不带 change → P0 → L0，不猜、不跨轮。
 * 坐标只用于在已记录清单里查，不参与任何路径拼接。
 * @param {unknown} raw
 * @returns {{sessionId: string, turn: number} | null}
 */
function sanitizeChangeCoord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  // 控制字符检查看原文（trim 会把 \n 裁掉，不能因此放过）。
  const rawSid = typeof raw.sessionId === 'string' ? raw.sessionId : '';
  const sid = rawSid.trim();
  if (sid === '' || sid.length > 128 || /[\u0000-\u001f\u007f]/.test(rawSid)) return null;
  const turn = Number(raw.turn);
  if (!Number.isSafeInteger(turn) || turn < 1 || turn > 1000000) return null;
  return { sessionId: sid, turn: turn };
}

/**
 * 路径匹配候选：相对/绝对写法都试一遍（DSH 记录的 path 相对 cwd，display 可能带 ~/../）。
 * 与插件 side 的 `changeCandidates` 同源；插件侧另补「折叠 `.`/`..` 的绝对路径」与
 * 「相对 cwd 的 `../x`」两种候选（工作区外文件靠它们对上记录，见 spec 010）。
 * @param {string} cwd
 * @param {string} p
 * @returns {string[]}
 */
function normalizeChangeCandidates(cwd, p) {
  const out = [];
  const push = (v) => {
    if (typeof v !== 'string') return;
    const s = v.replace(/\\/g, '/').replace(/^\.\//, '');
    // 不丢 `..` 开头的候选：工作区上方文件在 DSH 的记录里正是以 `../x` 作 display。
    if (s === '' || out.includes(s)) return;
    out.push(s);
  };
  const raw = typeof p === 'string' ? p : '';
  push(raw);
  const abs = isAbsoluteLinkPath(raw) ? raw : (cwd ? path.resolve(cwd, raw) : '');
  if (abs) {
    push(abs.replace(/\\/g, '/'));
    if (cwd) {
      const rel = path.relative(cwd, abs).replace(/\\/g, '/');
      if (rel !== '' && !rel.startsWith('..')) push(rel);
    }
  }
  return out.slice(0, 8);
}

/**
 * diff 标签页标题：两种数据源必须一眼可区分（避免把「与 HEAD」误当成该轮）。
 * 轮次文案对外统一为「第 N 轮」（对应 DSH 协议里的 `turn`）。
 * @param {string} label 文件路径或 display
 * @param {'turn'|'head'} kind
 * @param {number} [turn]
 * @returns {string}
 */
function buildDiffTitle(label, kind, turn) {
  const base = String(label || '').replace(/\\/g, '/').split('/').pop();
  const name = (base && base.slice(0, 80)) || tr('文件', 'file');
  if (kind === 'turn') return tr('{name} · 第 {n} 轮', '{name} · turn {n}', { name, n: Number(turn) || 0 });
  return tr('{name} · 与 HEAD 的差异', '{name} · diff vs HEAD', { name });
}

/** 路由响应里的一侧：text / absent（空）/ binary / oversized。 */
function readChangeSide(side) {
  if (!side || typeof side !== 'object') return { kind: 'invalid' };
  if (side.kind === 'absent') return { kind: 'text', text: '' };
  if (side.kind === 'text' && typeof side.text === 'string') return { kind: 'text', text: side.text };
  if (side.kind === 'binary') return { kind: 'binary' };
  if (side.kind === 'oversized') return { kind: 'oversized' };
  return { kind: 'invalid' };
}

/**
 * 校验插件路由的响应体；任何字段不合规都当作「不可用」交给降级链。
 * @param {unknown} body
 * @returns {{ok: true, turn: number, display: string, before: string, after: string} | {ok: false, reason: string, turn?: number}}
 */
function parseTurnChangeResponse(body) {
  if (!body || typeof body !== 'object') return { ok: false, reason: 'invalid' };
  const turn = Number(body.turn);
  const turnOk = Number.isSafeInteger(turn) && turn >= 1;
  if (body.matched !== true) return { ok: false, reason: 'no-change', turn: turnOk ? turn : undefined };
  if (!turnOk) return { ok: false, reason: 'invalid' };
  // 插件确认该轮改过它、但拿不到两侧全文（典型：shell 直接改动，没有文件工具钩子）。
  if (body.unavailable === 'no-text') return { ok: false, reason: 'no-text', turn: turn };
  // AC-12：清单旗标（git/捕获判定的二进制与超大）→ 直落对应降级，不再空转 P0——
  // untracked 二进制走 P0 会被 AC-10 误开成「空 vs 乱码」的 diff。
  if (body.binary === true) return { ok: false, reason: 'binary', turn: turn };
  if (body.oversized === true) return { ok: false, reason: 'oversized', turn: turn };
  const before = readChangeSide(body.before);
  const after = readChangeSide(body.after);
  if (before.kind === 'binary' || after.kind === 'binary') return { ok: false, reason: 'binary', turn: turn };
  if (before.kind === 'oversized' || after.kind === 'oversized') return { ok: false, reason: 'oversized', turn: turn };
  if (before.kind !== 'text' || after.kind !== 'text') return { ok: false, reason: 'invalid', turn: turn };
  if (Buffer.byteLength(before.text) > MAX_DIFF_SIDE_BYTES || Buffer.byteLength(after.text) > MAX_DIFF_SIDE_BYTES) {
    return { ok: false, reason: 'oversized', turn: turn };
  }
  return {
    ok: true,
    turn: turn,
    display: typeof body.display === 'string' ? body.display.slice(0, 512) : '',
    before: before.text,
    after: after.text
  };
}

/**
 * 从轮快照 tree 还原两侧全文（spec 026 AC-11）：让 no-text 的 shell 改动也能开轮级 diff。
 *
 * 数据与 DSH 侧栏同源：recorder 在轮开始/结束 `git write-tree`（对象写进仓库自己的
 * 对象库），tree id 经公开的 `summary(seq).snapshot` 暴露。这里用既有 git runner 读
 * blob——路径按 summary.cwd 折算成仓库相对；文件不在某个 tree（新文件 / 轮末删除）
 * 按 absent；两侧都 absent 视为数据不一致，交回 no-text 降级（不造空 diff）；
 * rev-parse 失败 / 路径出库 / 读取不确定一律返回 null，让调用方走既有 P0 → L0。
 * @param {{cwd?: unknown, path?: unknown, snapshot?: {before?: unknown, after?: unknown}, turn?: unknown, display?: unknown}} body 插件的快照形态响应
 * @param {{run?: (args: string[]) => Promise<{code: number, stdout: string}>}} [deps] 测试注入的 git runner
 * @returns {Promise<object | null>} 可直接交给 parseTurnChangeResponse 的响应体；null = 不可用
 */
async function materializeSnapshotSides(body, deps) {
  const d = deps || {};
  const run = typeof d.run === 'function' ? d.run : (args) => gitRunCode(args);
  const cwd = body.cwd;
  const rel = body.path;
  const snap = body.snapshot;
  if (typeof cwd !== 'string' || cwd === '' || typeof rel !== 'string' || rel === '') return null;
  if (!snap || typeof snap.before !== 'string' || snap.before === ''
      || typeof snap.after !== 'string' || snap.after === '') return null;
  const top = await run(['-C', cwd, 'rev-parse', '--show-toplevel']);
  if (!top || top.code !== 0) return null;
  const root = String(top.stdout || '').trim();
  if (root === '') return null;
  const abs = path.resolve(cwd, rel);
  const repoRel = path.relative(root, abs).replace(/\\/g, '/');
  // 路径折算出仓库根（../ 越界 / 落在别处）→ 不在 tree 里，按 no-text 交回降级链。
  if (repoRel === '' || repoRel.startsWith('..') || path.isAbsolute(repoRel)) return null;
  const readSide = async (tree) => {
    const spec = tree + ':' + repoRel;
    const size = await run(['-C', root, 'cat-file', '-s', spec]);
    if (!size) return null;
    // 128 = 对象/路径不在该 tree（新文件、轮末删除）；rev-parse 已过，仓库本身是好的。
    if (size.code !== 0) return { kind: 'absent' };
    const bytes = Number(String(size.stdout || '').trim());
    if (!Number.isFinite(bytes) || bytes < 0) return null;
    // 先看大小再读：绝不把超大 blob 整个拉进内存（与既有 1 MiB 单侧上限一致）。
    if (bytes > MAX_DIFF_SIDE_BYTES) return { kind: 'oversized' };
    const blob = await run(['-C', root, 'cat-file', 'blob', spec]);
    if (!blob || blob.code !== 0) return null; // size 过了但读失败：不确定，不造 diff
    const text = blob.stdout;
    if (hasNulByte(text)) return { kind: 'binary' };
    return { kind: 'text', text };
  };
  const before = await readSide(snap.before);
  if (before === null) return null;
  const after = await readSide(snap.after);
  if (after === null) return null;
  if (before.kind === 'absent' && after.kind === 'absent') return null; // 两侧都不在：数据不一致
  return { turn: body.turn, matched: true, display: body.display, before, after };
}

/**
 * 把插件路由的响应体解析成取数结果（spec 026 AC-11/12）。
 * 快照形态（`snapshot` tree id）先还原两侧全文再走既有解析；还原不出来按 no-text
 * 交回降级链（P0 → L0）——新形态只可能让结果更接近轮级，绝不崩、绝不误报「没变更」。
 * 老插件不发 snapshot → 行为与 026 前逐字节一致。
 * @param {unknown} body 插件路由的 JSON 响应体
 * @param {{run?: (args: string[]) => Promise<{code: number, stdout: string}>}} [deps] 测试注入的 git runner
 * @returns {Promise<{ok: true, turn: number, display: string, before: string, after: string} | {ok: false, reason: string, turn?: number}>}
 */
async function resolveTurnChangeBody(body, deps) {
  if (body && typeof body === 'object' && body.snapshot) {
    let materialized = null;
    try {
      materialized = await materializeSnapshotSides(body, deps);
    } catch {
      materialized = null;
    }
    if (materialized) return parseTurnChangeResponse(materialized);
    return parseTurnChangeResponse({ turn: body.turn, matched: true, display: body.display, unavailable: 'no-text' });
  }
  return parseTurnChangeResponse(body);
}

/** 注册 dsh-diff 虚拟文档 provider（幂等；老 VS Code 缺 API 时静默跳过）。 */
function ensureDiffProvider() {
  if (diffProviderRegistered) return;
  if (!vscode.workspace || typeof vscode.workspace.registerTextDocumentContentProvider !== 'function') return;
  diffProviderRegistered = true;
  const emitter = typeof vscode.EventEmitter === 'function' ? new vscode.EventEmitter() : null;
  const provider = {
    provideTextDocumentContent: (uri) => {
      const hit = diffDocs.get(String(uri));
      return hit ? hit.text : '';
    }
  };
  if (emitter) provider.onDidChange = emitter.event;
  try {
    vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, provider);
  } catch {
    diffProviderRegistered = false;
  }
}

/** 超过条目/字节上限时淘汰最旧内容（diff 只活到用户看完，不需要持久）。 */
function evictDiffDocs() {
  while (diffDocs.size > DIFF_DOC_MAX_ENTRIES || diffDocBytes > DIFF_DOC_MAX_BYTES) {
    const first = diffDocs.keys().next();
    if (first.done) break;
    const entry = diffDocs.get(first.value);
    diffDocBytes -= entry ? entry.bytes : 0;
    diffDocs.delete(first.value);
  }
}

/** 把一段文本存进虚拟文档，返回可交给 vscode.diff 的 Uri。 */
function storeDiffDoc(label, text) {
  ensureDiffProvider();
  const value = typeof text === 'string' ? text : '';
  diffDocSeq += 1;
  const safe = String(label || 'file').replace(/[^\w.\-]/g, '_').slice(0, 80);
  const key = DIFF_SCHEME + ':/' + diffDocSeq + '/' + safe;
  const bytes = Buffer.byteLength(value);
  diffDocs.set(key, { text: value, bytes: bytes });
  diffDocBytes += bytes;
  evictDiffDocs();
  return vscode.Uri.parse(key);
}

/** 当前缓存的虚拟文档条目数（测试用）。 */
function diffDocCount() {
  return diffDocs.size;
}

/** 测试钩子：替换外部取数依赖（传 null 恢复真实实现）。 */
function setDiffDeps(deps) {
  diffDepsOverride = deps || null;
}

/** 当前生效的外部取数依赖。 */
function diffDeps() {
  return diffDepsOverride || {};
}

/**
 * 向 dsh 取「某会话某轮里某文件的变更」。
 * 失败返回原因码：unavailable（路由不存在/旧 dsh/插件未装/会话已释放）、
 * no-change（该轮没改这个文件）、binary/oversized、timeout/error。
 * @param {{sessionId: string, turn: number}} coord
 * @param {string} fsPath
 * @returns {Promise<{ok: true, turn: number, display: string, before: string, after: string} | {ok: false, reason: string}>}
 */
async function fetchTurnChange(coord, fsPath) {
  let base;
  try {
    base = await apiBase();
  } catch {
    return { ok: false, reason: 'error' };
  }
  const query = '?sessionId=' + encodeURIComponent(coord.sessionId)
    + '&turn=' + encodeURIComponent(String(coord.turn))
    + '&path=' + encodeURIComponent(fsPath);
  let body;
  try {
    body = await httpGetJson(base + CHANGES_ROUTE + query, TURN_CHANGE_TIMEOUT_MS);
  } catch (e) {
    if (e && e.status === 404) return { ok: false, reason: change404Reason(e.body) };
    if (e && e.message === 'timeout') return { ok: false, reason: 'timeout' };
    return { ok: false, reason: 'error' };
  }
  // spec 026 AC-11：快照形态先还原两侧全文（shell 改动的轮级 diff），其余原样解析。
  return resolveTurnChangeBody(body);
}

/**
 * 解析轮级路由 404 的 error 码，映射成降级原因（文案各不相同，见 spec 005 第 8 节）。
 * 没有可解析的 JSON（插件未安装/旧插件）时按「不可用」处理——那才是「重启 dsh web」的场景。
 * @param {unknown} raw httpGetJson 附带的响应体
 * @returns {'released'|'no-record'|'unavailable'}
 */
function change404Reason(raw) {
  if (typeof raw !== 'string' || raw === '') return 'unavailable';
  try {
    const parsed = JSON.parse(raw);
    if (parsed && parsed.error === 'released') return 'released';
    if (parsed && parsed.error === 'no-record') return 'no-record';
  } catch { /* 非 JSON（如插件缺失时的兜底页）→ 不可用 */ }
  return 'unavailable';
}

/**
 * 执行 git 并保留退出码与原始输出（POSIX/Windows 都不经 shell，参数按数组直达）。
 * @param {string[]} args
 * @returns {Promise<{code: number, stdout: string, stderr: string}>}
 */
function gitRunCode(args) {
  return new Promise((resolve) => {
    try {
      execFile('git', args, {
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
        encoding: 'buffer',
        maxBuffer: 4 * MAX_DIFF_SIDE_BYTES
      }, (err, stdout) => {
        const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout || ''), 'utf8');
        const code = err && typeof err.code === 'number' ? err.code : (err ? 1 : 0);
        resolve({ code: code, stdout: buf.toString('utf8'), stderr: err && err.stderr ? String(err.stderr) : '' });
      });
    } catch (e) {
      resolve({ code: 1, stdout: '', stderr: String(e && e.message) });
    }
  });
}

/**
 * 取「HEAD 版本」作为 diff 左侧基线（P0）。
 * 只有「确实是 git 仓库且该文件有未提交改动」才有意义；其余一律 null（退回普通打开）。
 * @param {any} uri 工作区内的文件 Uri
 * @param {{run?: Function}} [deps] 测试可注入的 git 执行器
 * @returns {Promise<{kind: 'text'|'absent', text: string} | null>}
 */
async function readGitHeadBaseline(uri, deps) {
  const d = deps || {};
  const run = typeof d.run === 'function' ? d.run : (args) => gitRunCode(args);
  const file = uri && uri.fsPath ? String(uri.fsPath) : '';
  if (file === '') return null;
  const top = await run(['-C', path.dirname(file), 'rev-parse', '--show-toplevel']);
  if (!top || top.code !== 0) return null;
  const root = String(top.stdout || '').trim();
  if (root === '') return null;
  const rel = path.relative(root, file).replace(/\\/g, '/');
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const diff = await run(['-C', root, 'diff', '--quiet', 'HEAD', '--', rel]);
  if (!diff) return null;
  // 0 = 无未提交改动；1 = 有改动；128 = 没有 HEAD（空仓库，整份算新增）。
  if (diff.code !== 1 && diff.code !== 128) {
    if (diff.code !== 0) return null;
    // spec 026 AC-10（真机 2026-12-10）：`git diff HEAD` **不比较未跟踪文件**——
    // untracked 新文件恒返回 0（假阴性），旧代码据此判「与 HEAD 无差异」return null，
    // 于是「轮级 no-text → 降级 P0」对新增文件必然再失败、落 L0 只开原文件。
    // 追加 cat-file -e 探测：真在 HEAD 中 → 确无改动 null；不在（新增未跟踪）→
    // 按「左侧空」的新增处理，开出空 vs 当前的完整新增 diff。
    const probe = await run(['-C', root, 'cat-file', '-e', 'HEAD:' + rel]);
    if (!probe) return null;
    if (probe.code === 0) return null;
    // 只认 128（实测：fatal: path … not in 'HEAD' → 128 = HEAD 中确实没有该对象）
    // 才按新增处理；其它意外错误码保守 return null——宁可退回打开原文件，
    // 也不凭不明错误造出一份可能错的 diff。
    if (probe.code !== 128) return null;
    // AC-12 二进制加固：新增未跟踪文件按 absent 造 diff 前，先看工作区文件前 8 KiB——
    // 含 NUL（图片等二进制）→ null 落 L0 普通打开，绝不开出「空 vs 乱码」的 diff。
    let head = null;
    try {
      const fh = await fs.promises.open(file, 'r');
      try {
        const buf = Buffer.alloc(8192);
        const rd = await fh.read(buf, 0, 8192, 0);
        head = buf.subarray(0, rd.bytesRead);
      } finally {
        await fh.close().catch(() => {});
      }
    } catch {
      return null;
    }
    if (head.includes(0)) return null;
    return { kind: 'absent', text: '' };
  }
  const blob = await run(['-C', root, 'show', 'HEAD:' + rel]);
  if (!blob) return null;
  if (blob.code !== 0) return { kind: 'absent', text: '' };
  const text = typeof blob.stdout === 'string' ? blob.stdout : '';
  if (hasNulByte(text) || Buffer.byteLength(text) > MAX_DIFF_SIDE_BYTES) return null;
  return { kind: 'text', text: text };
}

/** 打开「两段内存文本」的并排 diff（轮级：左右都不依赖磁盘当前内容）。 */
async function openVirtualDiff(before, after, label, title) {
  const name = path.basename(String(label || 'file'));
  const left = storeDiffDoc('before-' + name, before);
  const right = storeDiffDoc('after-' + name, after);
  await vscode.commands.executeCommand('vscode.diff', left, right, title, { preview: false, preserveFocus: false });
}

/** 把降级原因变成用户可见的一句话（失败必须写「怎么办」）。 */
function notifyDiffFallback(reason) {
  const messages = {
    'no-change': tr('DSH：本轮没有该文件的变更，已打开原文件', 'DSH: this turn has no changes for that file; the original file was opened'),
    'no-record': tr('DSH：该轮还没有对比数据（可能尚未结束），已退回与 HEAD 对比', 'DSH: that turn has no comparison data yet (it may still be running); fell back to the diff against HEAD'),
    released: tr('DSH：该轮的对比数据已随会话释放，已退回与 HEAD 对比（可在 DSH 侧栏查看该轮）', 'DSH: that turn comparison data was released with the session; fell back to the diff against HEAD (you can view the turn in the DSH sidebar)'),
    'no-text': tr('DSH：该轮的改动取不到全文（多为 shell 直接改动），已退回与 HEAD 对比', 'DSH: full text for that turn is unavailable (usually direct shell edits); fell back to the diff against HEAD'),
    unavailable: tr('DSH：轮级对比需要重启 dsh web 后生效，已退回与 HEAD 对比（命令面板：DeepSeek Harness: 重启 dsh web）', 'DSH: turn-level comparison needs a dsh web restart to take effect; fell back to the diff against HEAD (command palette: DeepSeek Harness: Restart dsh web)'),
    binary: tr('DSH：该文件是二进制，无法并排对比，已打开原文件', 'DSH: that file is binary, so a side-by-side diff is not possible; the original file was opened'),
    oversized: tr('DSH：文件超过 1 MiB，无法并排对比，已打开原文件', 'DSH: the file is over 1 MiB, so a side-by-side diff is not possible; the original file was opened'),
    timeout: tr('DSH：轮级变更取数超时，已退回与 HEAD 对比', 'DSH: fetching the turn changes timed out; fell back to the diff against HEAD'),
    error: tr('DSH：轮级变更取数失败，已退回与 HEAD 对比', 'DSH: fetching the turn changes failed; fell back to the diff against HEAD')
  };
  const text = messages[reason] || messages.error;
  const sticky = reason === 'unavailable' || reason === 'released';
  vscode.window.setStatusBarMessage(text, sticky ? 8000 : 6000);
}

/**
 * 尝试为本次点击打开 diff：P1（轮级）→ P0（HEAD ↔ 工作树）。
 * @param {any} uri 已确认在工作区内且存在的文件 Uri
 * @param {unknown} changeRaw 插件发来的轮坐标（可缺）
 * @param {{fetchTurnChange?: Function, readGitHeadBaseline?: Function}} [deps]
 * @returns {Promise<boolean>} 是否已打开 diff（false 时由调用方普通打开）
 */
async function openDiffFor(uri, changeRaw, deps) {
  const d = deps || diffDeps();
  const fetchChange = typeof d.fetchTurnChange === 'function' ? d.fetchTurnChange : fetchTurnChange;
  const readHead = typeof d.readGitHeadBaseline === 'function' ? d.readGitHeadBaseline : readGitHeadBaseline;
  const coord = sanitizeChangeCoord(changeRaw);
  if (coord) {
    let result;
    try {
      result = await fetchChange(coord, uri.fsPath);
    } catch {
      result = { ok: false, reason: 'error' };
    }
    if (result && result.ok === true) {
      const label = result.display || uri.fsPath;
      // coord 已被 sanitize 限定为「点击所属轮」（latest 被拒，013）：标题里的轮次必是点击的那一轮。
      await openVirtualDiff(result.before, result.after, label, buildDiffTitle(label, 'turn', result.turn));
      return true;
    }
    const reason = result && result.reason ? result.reason : 'error';
    notifyDiffFallback(reason);
    // 二进制/超大：再拿 HEAD 对比同样没意义（内容本身不可读），直接交回调用方普通打开。
    if (reason === 'binary' || reason === 'oversized') return false;
  }
  let base = null;
  try {
    base = await readHead(uri, d);
  } catch {
    base = null;
  }
  if (!base) {
    // spec 026 AC-10：P0 也失败落 L0 时必须说明原因与结果——P1 的提示是「已退回与
    // HEAD 对比」，若到这里静默打开原文件，提示与最终结果不符，用户不知道为什么没 diff
    // （真机 2026-12-10：untracked 新文件两级连败，只见「打开了文件」不见任何解释）。
    vscode.window.setStatusBarMessage(
      tr('与 HEAD 对比也不可用（没有未提交改动或不是 git 仓库），已打开原文件',
        'A diff against HEAD is also unavailable (no uncommitted changes, or not a git repo); the original file was opened'),
      8000
    );
    return false;
  }
  const text = base.kind === 'absent' ? '' : String(base.text || '');
  const left = storeDiffDoc('head-' + path.basename(uri.fsPath), text);
  await vscode.commands.executeCommand('vscode.diff', left, uri, buildDiffTitle(uri.fsPath, 'head'), { preview: false, preserveFocus: false });
  return true;
}

/**
 * 取数失败里「换一种路径写法可能命中」的原因码（坐标固定为点击所属轮，不再换轮——013）。
 * - `no-change`：该轮按这种写法在已记录数据里没有这个文件（换种写法可能对上记录键）；
 * - `no-record`：该轮在插件里没有记录（DOM 轮号与事件轮号可能不同源）；
 * - `no-text`：清单里有但本轮没捕获到全文（换种写法可能对上自捕获记录）。
 * 其余（unavailable/released/timeout/error/binary/oversized/invalid）换什么都一样。
 * @param {unknown} reason
 * @returns {boolean}
 */
function isRetryableChangeReason(reason) {
  return reason === 'no-change' || reason === 'no-record' || reason === 'no-text';
}

/**
 * 把相对路径按 DSH 会话 cwd 折成绝对写法（重定向 diff 取数用）。
 * 拿不到 cwd、或本来就是绝对路径时返回空串（不猜）。
 * @param {string} p
 * @param {unknown} dshCwd
 * @returns {string}
 */
function absoluteFromCwd(p, dshCwd) {
  const s = normalizeLinkPath(p);
  if (s === '' || isAbsoluteLinkPath(s)) return '';
  const base = typeof dshCwd === 'string' ? normalizeLinkPath(dshCwd) : '';
  if (base === '' || base.length > 4096 || /[\u0000-\u001f\u007f]/.test(base) || !isAbsoluteLinkPath(base)) return '';
  try {
    return path.resolve(base, s).replace(/\\/g, '/');
  } catch {
    return '';
  }
}

/**
 * 工作区外（或已被删除）的文件：只用 DSH 自己记录的轮级两侧全文打开 diff（规格 010）。
 *
 * 为什么只做 P1：两侧内容全部来自 `dsh-vscode-changes` 的记录，宿主不读盘、不在资源管理器
 * 定位；而 P0（git HEAD ↔ 工作树）必须在该文件所在目录跑 git，等于把读盘扩展到工作区外，
 * 所以这里**不退 P0**，取不到就交回 DSH 自己。
 *
 * 取数尝试链（规格 010/011，013 收敛为单坐标）：**只**按点击所属轮查，路径写法
 * [原文 → 去行号 → 按 DSH cwd 拼的绝对路径] 逐个试；**不换轮**——拿不到所属轮的变更
 * 就交回 DSH（`latest` 跨轮兜底已移除：绝不展示别的轮、尤其最新一轮的变更冒充点击所属轮）。
 * 只有「换一种写法可能命中」的原因（见 `isRetryableChangeReason`）才继续；
 * 不可用/超时之类换什么都一样，直接收工。
 *
 * @param {unknown} rawPath 链接里的原始路径文本
 * @param {unknown} changeRaw 轮坐标（可缺）
 * @param {unknown} [dshCwd] DSH 当前会话 cwd（客户端上报，可缺）
 * @returns {Promise<{ok: true} | {ok: false, reason: string}>}
 */
async function openOutOfWorkspaceDiff(rawPath, changeRaw, dshCwd) {
  const cleaned = normalizeLinkPath(rawPath);
  if (cleaned === '' || cleaned.length > 4096 || /[\u0000-\u001f\u007f]/.test(cleaned)) {
    return { ok: false, reason: 'invalid' };
  }
  const coord = sanitizeChangeCoord(changeRaw);
  // 无坐标（无会话 / 历史消息无轮标记 / 旧插件发来的 latest）：不猜、不跨轮，交回 DSH 侧栏。
  if (!coord) return { ok: false, reason: 'no-coord' };
  const paths = [cleaned];
  const withoutLine = stripLinkLineSuffix(cleaned);
  if (withoutLine !== cleaned && withoutLine !== '') paths.push(withoutLine);
  const abs = absoluteFromCwd(cleaned, dshCwd);
  if (abs !== '' && !paths.includes(abs)) paths.push(abs);
  const d = diffDeps();
  const fetchChange = typeof d.fetchTurnChange === 'function' ? d.fetchTurnChange : fetchTurnChange;
  let last = { ok: false, reason: 'error', turn: 0 };
  for (const p of paths) {
    let result;
    try {
      result = await fetchChange(coord, p);
    } catch {
      result = { ok: false, reason: 'error' };
    }
    if (result && result.ok === true) {
      const label = result.display || p;
      try {
        await openVirtualDiff(result.before, result.after, label, buildDiffTitle(label, 'turn', result.turn));
      } catch {
        return { ok: false, reason: 'error' };
      }
      // 坐标固定是点击所属轮：命中即该轮（013 移除 latest 后不可能再展示别的轮）。
      return { ok: true };
    }
    last = result && typeof result === 'object' ? result : { ok: false, reason: 'error' };
    if (!isRetryableChangeReason(last.reason)) break;
  }
  return { ok: false, reason: last.reason || 'error' };
}

/**
 * 工作区外目标的「对比 → 打开」兜底（只在 `dshPanel.outOfWorkspaceFileAccess` 开启时生效）。
 *
 * 为什么需要：DSH 的轮级变更记录只在进程内存里，`dsh web` 重启后（或会话被卸载后）
 * 就拿不到，而工作区外文件本来就没有 P0/L0 兜底，于是只剩「退回 DSH 侧栏」一条路。
 * 开启后按与工作区内一致的顺序降级：git HEAD ↔ 当前内容 → 普通打开（`revealOnly` 只定位）。
 * 红线：仅在用户显式开启时执行，因为这是把模型给的路径交给编辑器/ git。
 * 行号链接（spec 025，line 非 null）不看 diff：跳过 HEAD 对比，直接打开并跳到该行。
 * @param {unknown} rawPath 链接里的路径文本
 * @param {unknown} dshCwd DSH 会话 cwd（相对路径的基准）
 * @param {string} [action] 当前点击行为
 * @param {number | null} [line] 1-based 行号（spec 025）；null/缺省 = 无行号
 * @returns {Promise<boolean>} 是否已在 VS Code 里处理
 */
async function openOutOfWorkspaceFallback(rawPath, dshCwd, action, line) {
  const mode = typeof action === 'string' && FILE_LINK_ACTIONS.includes(action) ? action : 'revealAndOpen';
  const lineNo = sanitizeLinkLine(line);
  const cleaned = normalizeLinkPath(rawPath);
  if (cleaned === '' || cleaned.length > 4096 || /[\u0000-\u001f\u007f]/.test(cleaned)) return false;
  const abs = isAbsoluteLinkPath(cleaned) ? cleaned : absoluteFromCwd(cleaned, dshCwd);
  if (abs === '') return false;
  let uri;
  try {
    uri = vscode.Uri.file(abs);
  } catch {
    return false;
  }
  // 必须真实存在才交给 VS Code：不存在的路径（模型看错/已删除）没有任何可看的东西。
  let isDir = false;
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    isDir = stat.type === vscode.FileType.Directory;
  } catch {
    return false;
  }
  if (mode === 'revealOnly') {
    await vscode.commands.executeCommand('revealInExplorer', uri);
    return true;
  }
  if (isDir) {
    await vscode.commands.executeCommand('revealInExplorer', uri);
    return true;
  }
  if (lineNo !== null) {
    // 行号链接（spec 025 AC-3）：不开 HEAD diff，直接打开并跳到该行。
    await openFileAtLine(uri, lineNo);
    return true;
  }
  if (isDiffMode(mode)) {
    let base = null;
    try {
      const deps = diffDeps();
      const readHead = typeof deps.readGitHeadBaseline === 'function' ? deps.readGitHeadBaseline : readGitHeadBaseline;
      base = await readHead(uri, deps);
    } catch {
      base = null;
    }
    if (base) {
      const text = base.kind === 'absent' ? '' : String(base.text || '');
      const left = storeDiffDoc('head-' + path.basename(uri.fsPath), text);
      await vscode.commands.executeCommand('vscode.diff', left, uri, buildDiffTitle(uri.fsPath, 'head'), { preview: false, preserveFocus: false });
      return true;
    }
  }
  await vscode.commands.executeCommand('vscode.open', uri, { preview: false, preserveFocus: false });
  return true;
}

/**
 * 工作区外链接没能接管时的一句话（失败必须可见，并写清「怎么办」）。
 * @param {unknown} rawPath
 * @param {string} reason openOutOfWorkspaceDiff 的原因码，或 `not-diff-mode`
 */
function notifyOutOfWorkspaceLink(rawPath, reason) {
  const shown = typeof rawPath === 'string' ? rawPath : '';
  const short = shown.length > 60 ? shown.slice(0, 57) + '…' : shown;
  if (reason === 'line-link') {
    // 行号链接（spec 025 AC-7）：出路是 outOfWorkspaceFileAccess（行号链接不看 diff，
    // 不能像 not-diff-mode 那样建议 diffAndOpen——那会把用户引到错误的开关上）。
    vscode.window.setStatusBarMessage(
      tr('链接不在当前 VS Code 工作区内（或文件不存在），无法跳转到该行：已在 DSH 侧栏打开', 'The link is not inside the current VS Code workspace (or the file does not exist), so it cannot jump to that line: it was opened in the DSH sidebar')
      + tr('；把 dshPanel.outOfWorkspaceFileAccess 设为 true 可直接在 VS Code 打开该文件', '; set dshPanel.outOfWorkspaceFileAccess to true to open the file directly in VS Code')
      + (short === '' ? '' : tr('：', ': ') + short),
      8000
    );
    return;
  }
  if (reason === 'not-diff-mode') {
    vscode.window.setStatusBarMessage(
      tr('链接不在当前 VS Code 工作区内（或文件不存在），无法在资源管理器中定位：已在 DSH 侧栏打开。', 'The link is not inside the current VS Code workspace (or the file does not exist), so it cannot be revealed in the explorer: it was opened in the DSH sidebar.')
      + tr('把 dshPanel.workspaceFileLinkAction 设为 diffAndOpen 可看该轮变更', 'Set dshPanel.workspaceFileLinkAction to diffAndOpen to view that turn of changes')
      + (short === '' ? '' : tr('：', ': ') + short),
      8000
    );
    return;
  }
  const reasons = {
    invalid: tr('路径无法识别', 'the path cannot be recognized'),
    'no-coord': tr('且无法确定它属于哪一轮', 'and it cannot be determined which turn it belongs to'),
    'no-change': tr('该轮没有它的变更记录', 'that turn has no change record for it'),
    'no-record': tr('该轮的对比数据还没准备好（可能尚未结束）', 'the comparison data for that turn is not ready yet (it may still be running)'),
    released: tr('该轮的对比数据已随会话释放', 'the comparison data for that turn was released with the session'),
    'no-text': tr('该轮的改动取不到全文（多为 shell 直接改动）', 'full text for that turn is unavailable (usually direct shell edits)'),
    binary: tr('文件是二进制，无法并排对比', 'the file is binary, so a side-by-side diff is not possible'),
    oversized: tr('文件超过 1 MiB，无法并排对比', 'the file is over 1 MiB, so a side-by-side diff is not possible'),
    timeout: tr('取数超时', 'fetching timed out'),
    unavailable: tr('轮级对比需要重启 dsh web 后生效', 'turn-level comparison needs a dsh web restart to take effect'),
    error: tr('取数失败', 'fetching failed')
  };
  let text = tr('该文件在 VS Code 工作区外，', 'This file is outside the VS Code workspace, ') + (reasons[reason] || reasons.error) + tr('：已在 DSH 侧栏打开', ': opened in the DSH sidebar');
  if (reason === 'released' || reason === 'no-record') {
    text += tr('（该会话的变更记录已随 dsh web 重启丢失）', ' (change records for that session were lost when dsh web restarted)');
  }
  if (reason === 'unavailable') text += tr('（命令面板：DeepSeek Harness: 重启 dsh web）', ' (command palette: DeepSeek Harness: Restart dsh web)');
  if (!allowOutOfWorkspaceAccess()) {
    text += tr('；把 dshPanel.outOfWorkspaceFileAccess 设为 true 可直接在 VS Code 打开该文件', '; set dshPanel.outOfWorkspaceFileAccess to true to open the file directly in VS Code');
  }
  vscode.window.setStatusBarMessage(text, reason === 'unavailable' || reason === 'released' ? 10000 : 8000);
}

/**
 * 处理「DSH 对话里点击工作区文件/文件夹链接」：在当前窗口的 VS Code 资源管理器中
 * 定位并打开，再把结果回执给 webview。
 *
 * 只有确认能打开（目标在当前工作区内且真实存在）才走「定位 + 打开」主链路；否则回执失败，
 * DSH 页面里的插件会回放原始点击，保持 DSH 自身行为（在 DSH 侧边栏打开）——不会出现点了没反应。
 * 唯一例外是 diff 模式且目标是工作区外/已删除文件：这时用 DSH 的轮级记录开 diff（spec 010），
 * 因为它不读盘、不定位，不扩大 001 的安全边界。
 *
 * 行号链接（spec 025）：msg.line 合法时打开并选中该行，且**跳过一切 diff 分支**
 * （即使 diffAndOpen、即使带 change 坐标）——「跳到那一行」与「看这轮变更」是两种意图，
 * 行号链接只承诺前者。line 非法按无行号降级，行为与 025 前逐字节一致。
 *
 * 变更卡片（spec 026）：msg.card === true 时**无条件开本轮 diff**（与模式解耦——
 * 卡片语义本就是「查看改动」），P1 轮级 → P0 git → L0 打开原文件三级降级；工作区外
 * 优先走 010 的「DSH 记录出 diff、不读盘」。失败回执 → 插件回放 = DSH 右侧栏 review。
 * @param {{token?: unknown, path?: unknown, change?: unknown, line?: unknown, card?: unknown}} msg
 * @param {any} webview 发起请求的 webview（侧边栏视图或编辑器标签页）
 */
async function revealWorkspaceTarget(msg, webview) {
  const token = typeof msg.token === 'string' ? msg.token.slice(0, 64) : '';
  const action = fileLinkAction();
  // 客户端上报的 DSH 会话 cwd：相对链接的基准（规格 011）。缺了就退回旧的多根猜测。
  const dshCwd = typeof msg.cwd === 'string' ? msg.cwd : '';
  // 行号（spec 025）：中继已净化过一次，这里再净化一次（双重防线）；null = 无行号。
  const line = sanitizeLinkLine(msg.line);
  // 变更卡片（spec 026）：只认严格 true（中继已净化，这里二次防线）。
  const card = msg.card === true;
  let target = null;
  if (action !== 'off') {
    target = await resolveWorkspaceTarget(msg.path, dshCwd);
  }
  if (!target) {
    if (action === 'off') {
      // 用户显式要求不接管：连提示都不给，静默交回 DSH。
      replyRevealResult(webview, token, false);
      return;
    }
    // 卡片与 diff 模式都要轮级 diff（卡片语义 = 查看改动，与模式解耦，spec 026 AC-5）。
    if (card || (line === null && isDiffMode(action))) {
      const attempt = await openOutOfWorkspaceDiff(msg.path, msg.change, dshCwd);
      if (attempt.ok === true) {
        replyRevealResult(webview, token, true);
        return;
      }
      // 显式开启「工作区外文件也交给 VS Code」时，继续走 P0 → L0（轮级数据没了也能看）。
      if (allowOutOfWorkspaceAccess() && (await openOutOfWorkspaceFallback(msg.path, dshCwd, action, line))) {
        replyRevealResult(webview, token, true);
        return;
      }
      replyRevealResult(webview, token, false, attempt.reason);
      notifyOutOfWorkspaceLink(msg.path, attempt.reason);
      return;
    }
    if (allowOutOfWorkspaceAccess() && (await openOutOfWorkspaceFallback(msg.path, dshCwd, action, line))) {
      replyRevealResult(webview, token, true);
      return;
    }
    replyRevealResult(webview, token, false);
    // 行号链接的失败提示走专用文案（spec 025 AC-7）：出路是 outOfWorkspaceFileAccess，
    // 不是 diffAndOpen——行号链接本来就不看 diff。
    notifyOutOfWorkspaceLink(msg.path, line !== null ? 'line-link' : 'not-diff-mode');
    return;
  }
  await vscode.commands.executeCommand('revealInExplorer', target.uri);
  if (target.kind === 'file') {
    if (card) {
      // 变更卡片（spec 026 AC-1/AC-6）：无条件开本轮 diff；三级全失败才退回打开原文件
      //（L0 也算成功——回执 ok=true，插件不回放）。
      const opened = await openDiffFor(target.uri, msg.change);
      if (!opened) {
        await vscode.commands.executeCommand('vscode.open', target.uri, { preview: false, preserveFocus: false });
      }
    } else if (line !== null && fileLinkAction() !== 'revealOnly') {
      // 行号链接（spec 025 AC-1/AC-3）：定位 + 打开跳行，不进 diff 分支。
      await openFileAtLine(target.uri, line);
    } else if (isDiffMode(fileLinkAction())) {
      // 定位 + 变更视图：拿不到 diff 才退回原文件（三级降级的最末一级）。
      const opened = await openDiffFor(target.uri, msg.change);
      if (!opened) {
        await vscode.commands.executeCommand('vscode.open', target.uri, { preview: false, preserveFocus: false });
      }
    } else if (fileLinkAction() === 'revealAndOpen') {
      // 用 vscode.open 交给 VS Code 自己挑编辑器（文本/图片/PDF 都能打开）。
      await vscode.commands.executeCommand('vscode.open', target.uri, { preview: false, preserveFocus: false });
    }
  }
  replyRevealResult(webview, token, true);
}

/**
 * 复制失败提示（每窗口一次）：DSH 的复制按钮失败时不会透出原因，宿主必须让用户看见。
 * @param {string} [reason]
 */
function notifyClipboardFailure(reason) {
  if (clipboardFailureNotified) return;
  clipboardFailureNotified = true;
  const detail = reason ? tr('（{reason}）', ' ({reason})', { reason }) : '';
  vscode.window.setStatusBarMessage(
    tr('复制失败{detail}。可在编辑器里选中文本后按 Ctrl+C（⌘C）复制', 'Copy failed{detail}. Select the text in the editor and press Ctrl+C (⌘C) to copy', { detail }),
    8000
  );
}

// =====================================================================
// 复制 DSH 链接（spec 024）：命令 dshPanel.copyLink 的唯一实现（标题栏图标与
// 命令面板共用）。地址与「在浏览器中打开」同源（resolveBrowserUrl：认证代理地址 /
// 启动令牌 / 客户端转发），只经 vscode.env.clipboard 写系统剪贴板——
// 不进 spawn、不进 HTML 插值、不经过 webview。
// =====================================================================
/** 测试注入点（同 setDiffDeps 模式）：默认走真实 resolveBrowserUrl + 宿主剪贴板。 */
let copyDepsOverride = null;
function setCopyDeps(deps) { copyDepsOverride = deps || null; }
function copyDeps() { return copyDepsOverride || {}; }

/**
 * 把当前 DSH 链接复制到系统剪贴板（按钮与命令共用）。
 * @param {{resolveUrl?: () => Promise<string>, writeText?: (t: string) => Promise<void>}} [deps] 测试注入
 * @returns {Promise<{ok: true} | {ok: false, reason: string}>} reason 已脱敏（token=***）
 */
async function copyDshLinkToClipboard(deps) {
  const d = deps || copyDeps();
  const resolveUrl = typeof d.resolveUrl === 'function' ? d.resolveUrl : resolveBrowserUrl;
  const writeText = typeof d.writeText === 'function' ? d.writeText : null;
  try {
    const url = await resolveUrl();
    if (typeof url !== 'string' || url === '') {
      return { ok: false, reason: tr('未能解析 DSH 地址', 'Could not resolve the DSH address') };
    }
    if (writeText) {
      await writeText(url);
    } else if (!vscode.env || !vscode.env.clipboard || typeof vscode.env.clipboard.writeText !== 'function') {
      return { ok: false, reason: tr('当前 VS Code 不支持剪贴板 API', 'This VS Code instance does not support the clipboard API') };
    } else {
      await vscode.env.clipboard.writeText(url);
    }
    return { ok: true };
  } catch (e) {
    // reason 里可能带 ?token=：复用日志脱敏规则，绝不把令牌透给用户可见提示。
    return { ok: false, reason: scrubDebugText(e && e.message ? e.message : tr('未知错误', 'unknown error')) };
  }
}

/**
 * 命令 `dshPanel.copyLink`：复制成功/失败都必须用户可见（红线三）。
 * @param {Parameters<typeof copyDshLinkToClipboard>[0]} [deps] 测试注入
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
async function copyDshLinkCmd(deps) {
  const r = await copyDshLinkToClipboard(deps);
  if (r.ok) {
    vscode.window.showInformationMessage(tr('已复制 DSH 链接到剪贴板', 'The DSH link has been copied to the clipboard'));
  } else {
    vscode.window.showErrorMessage(tr('复制 DSH 链接失败（{reason}）。可改用命令「在浏览器中打开」后从地址栏复制',
      'Failed to copy the DSH link ({reason}). Run the Open in Browser command and copy from the address bar instead',
      { reason: r.reason || tr('未知错误', 'unknown error') }));
  }
  return r;
}

// =====================================================================
// 调试日志落盘（spec 018）：默认关闭（`dshPanel.debugLogToFile`）。开启后把
// 侧栏诊断包与关键事件追加到 <用户主目录>/.dsh-debug/dsh-vscode-debug.log，
// 超过 2MB 轮转为 .log.1（只留一份备份）。为什么落盘：输出面板/控制台在用户
// 重启窗口后就没了，而排障往往要跨会话看时间线；文件也方便用户直接回传。
// 三条底线：只写布局数值与短枚举（不写 token/路径/对话内容）；落盘前统一脱敏；
// 任何 IO 失败都只提示一次、绝不影响面板功能。
// =====================================================================
const DEBUG_LOG_KEY = 'dshPanel.debugLogToFile';
const DEBUG_LOG_MAX_BYTES = 2 * 1024 * 1024;
const DEBUG_LOG_FILE = 'dsh-vscode-debug.log';
/** 调试日志文件的初始化状态与累计字节数（避免每行都 stat）。 */
const debugLogState = { ready: false, path: '', size: 0 };
/** 开启提示只弹一次（每窗口）。 */
let debugLogNotified = false;
/** IO 失败提示只给一次（不刷屏；仍继续尝试后续写入）。 */
let debugLogWarned = false;

/** 调试日志是否开启（配置读取失败按关闭处理）。 */
function debugLogEnabled() {
  try {
    return cfg().get(DEBUG_LOG_KEY, false) === true;
  } catch (e) {
    return false;
  }
}

/** 调试日志文件名（不含目录）。 */
function debugLogFileName() {
  return DEBUG_LOG_FILE;
}

/**
 * 由扩展上下文取日志目录：优先 `globalStorageUri`（VS Code 规范的扩展私有目录，
 * 跨会话保留、随扩展安装/卸载管理），取不到时回退用户主目录的 `.dsh-debug`
 * （早期版本位置 / 非 VS Code 宿主 / 测试环境）。
 * @param {any} ctx 扩展上下文（可为 null）
 * @returns {string} 目录绝对路径
 */
function debugLogDirFrom(ctx) {
  try {
    if (ctx && ctx.globalStorageUri && typeof ctx.globalStorageUri.fsPath === 'string'
      && ctx.globalStorageUri.fsPath !== '') {
      return path.join(ctx.globalStorageUri.fsPath, 'logs');
    }
  } catch (e) { /* 忽略：回退 */ }
  return path.join(os.homedir(), '.dsh-debug');
}

/** 调试日志目录（当前扩展实例的）。 */
function debugLogDir() {
  return debugLogDirFrom(gContext);
}

/** 纯函数：由存储根算日志路径（便于测试/文档说明）。 */
function debugLogPathFor(baseDir) {
  return path.join(baseDir || path.join(os.homedir(), '.dsh-debug'), DEBUG_LOG_FILE);
}

/** 调试日志文件绝对路径。 */
function debugLogPath() {
  return debugLogPathFor(debugLogDir());
}

/**
 * 首次迁移：早期版本把日志写在 `~/.dsh-debug/`，挪到 globalStorage 后把历史文件复制过来一次
 * （目标已存在则不动，绝不覆盖用户已有日志）。
 * @param {string} targetPath 新位置的日志文件路径
 * @returns {boolean} 是否发生了迁移
 */
function migrateLegacyDebugLog(targetPath) {
  const legacyPath = path.join(os.homedir(), '.dsh-debug', DEBUG_LOG_FILE);
  if (!targetPath || targetPath === legacyPath) return false;
  try {
    if (!fs.existsSync(legacyPath)) return false;
    if (fs.existsSync(targetPath)) return false;
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.copyFileSync(legacyPath, targetPath);
    const legacyBak = legacyPath + '.1';
    if (fs.existsSync(legacyBak)) fs.copyFileSync(legacyBak, targetPath + '.1');
    return true;
  } catch (e) {
    console.warn(tr('[DeepSeek Harness] 迁移旧调试日志失败：', '[DeepSeek Harness] Failed to migrate the old debug log: ') + ((e && e.message) || e));
    return false;
  }
}

/**
 * 落盘前脱敏：DSH 的地址/回执里可能带 `?token=…`，日志绝不能把它写出去。
 * 同时统一换行，避免一行日志被拆成多行后时间戳错位。
 * @param {string} text
 * @returns {string}
 */
function scrubDebugText(text) {
  return String(text === undefined || text === null ? '' : text)
    .replace(/([?&]token=)[^&\s"']+/gi, '$1***')
    .replace(/\btoken=[^&\s"']+/gi, 'token=***')
    .replace(/\r\n?/g, '\n');
}

/** 确保目录与文件状态就绪（幂等）；失败返回 false，由调用方决定是否提示。 */
/** 重置缓冲状态（设置变更/测试用）：下次写入重新探测目录与文件大小。 */
function resetDebugLogState() {
  debugLogState.ready = false;
  debugLogState.path = '';
  debugLogState.size = 0;
}

function ensureDebugLog() {
  if (debugLogState.ready) return true;
  const p = debugLogPath();
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    // 旧位置有历史日志、新位置还没有 → 复制一次（不覆盖）。
    migrateLegacyDebugLog(p);
    let size = 0;
    try {
      const st = fs.statSync(p);
      if (st && typeof st.size === 'number') size = st.size;
    } catch (e) { /* 文件还不存在：从 0 开始 */ }
    debugLogState.path = p;
    debugLogState.size = size;
    debugLogState.ready = true;
    return true;
  } catch (e) {
    console.warn(tr('[DeepSeek Harness] 准备调试日志目录失败：', '[DeepSeek Harness] Failed to prepare the debug log directory: ') + ((e && e.message) || e));
    return false;
  }
}

/** 轮转：把当前文件改名为 .1（覆盖旧备份），从空文件继续。 */
function rotateDebugLog() {
  const p = debugLogState.path || debugLogPath();
  try {
    fs.renameSync(p, p + '.1');
  } catch (e) { /* 改名失败就继续追加（宁可文件大也别丢日志） */ }
  debugLogState.size = 0;
}

/**
 * 追加一行调试日志（带时间戳与标签）。
 * @param {string} tag 事件标签（如 sidebar-diag / config / activate）
 * @param {string} text 正文（可含换行；落盘前脱敏）
 */
function debugLog(tag, text) {
  if (!debugLogEnabled()) return;
  if (!ensureDebugLog()) {
    if (!debugLogWarned) {
      debugLogWarned = true;
      vscode.window.setStatusBarMessage(
        tr('调试日志写入失败：无法创建 {path}（请检查目录权限，或在设置里关闭 dshPanel.debugLogToFile）',
          'Debug log write failed: cannot create {path} (check the directory permissions, or turn off dshPanel.debugLogToFile in settings)',
          { path: debugLogPath() }),
        8000
      );
    }
    return;
  }
  try {
    const body = scrubDebugText(text);
    const line = '[' + new Date().toISOString() + '] [' + tag + '] ' + body + '\n';
    const bytes = Buffer.byteLength(line, 'utf8');
    if (debugLogState.size + bytes > DEBUG_LOG_MAX_BYTES) rotateDebugLog();
    fs.appendFileSync(debugLogState.path, line, 'utf8');
    debugLogState.size += bytes;
    if (!debugLogNotified) {
      debugLogNotified = true;
      // 开启必须用户可见（否则「开了却没输出」又是一团谜）。
      vscode.window.setStatusBarMessage(tr('调试日志已开启：{path}（超过 2MB 自动轮转为 .1）', 'Debug log enabled: {path} (auto-rotates to .1 past 2 MB)', { path: debugLogState.path }), 10000);
    }
  } catch (e) {
    console.warn(tr('[DeepSeek Harness] 写调试日志失败：', '[DeepSeek Harness] Failed to write the debug log: ') + ((e && e.message) || e));
    debugLogState.ready = false;
  }
}

/** 设置项变化：开启时立即建目录并提示路径；关闭时复位一次性提示。 */
function onDebugLogSettingChanged() {
  resetDebugLogState();
  const target = activeTab || activeView;
  const enabled = debugLogEnabled();
  if (!enabled) {
    debugLogNotified = false;
    // 通知面板停止推送事件流（关闭后热路径只留一次布尔判断）。
    if (target) {
      try { target.webview.postMessage({ type: 'dsh-debug-log-file', enabled: false }); } catch (e) { /* 面板已销毁 */ }
    }
    return;
  }
  debugLog('config', 'debugLogToFile=1 path=' + debugLogPath());
  // 环境行（缩放/字号）是复盘错位问题的必要信息，开启时写一次。
  debugLog('env', sidebarDiagEnvLine());
  if (target) {
    try { target.webview.postMessage({ type: 'dsh-debug-log-file', enabled: true }); } catch (e) { /* 面板已销毁 */ }
  }
}

/** 命令：在编辑器里打开调试日志（未生成时给出开启指引，禁止「点了没反应」）。 */
function openDebugLog() {
  const p = debugLogPath();
  try {
    if (!fs.existsSync(p)) {
      vscode.window.showInformationMessage(
        tr('调试日志尚未生成：请在设置里打开「dshPanel.debugLogToFile」（默认关闭），复现问题后再执行本命令。路径：{path}',
          'No debug log yet: turn on dshPanel.debugLogToFile in settings (off by default), reproduce the issue, then run this command again. Path: {path}',
          { path: p })
      );
      return;
    }
    return vscode.window.showTextDocument(vscode.Uri.file(p), { preview: false });
  } catch (e) {
    vscode.window.showErrorMessage(tr('打开调试日志失败：{msg}（路径：{path}）', 'Failed to open the debug log: {msg} (path: {path})', { msg: (e && e.message) || e, path: p }));
    return undefined;
  }
}

// =====================================================================
// 侧栏抖动诊断（spec 016）：页面插件 + webview 中继把两侧时间线合成一包，
// 这里做**最后一道净化**并写入输出面板；风暴自动上报与手动导出共用同一条出口。
// 输出面板立即可见、一键复制即可回传（004 §10 取证需求）；需要跨会话留档时，
// 打开 dshPanel.debugLogToFile 会同时追加到文件（spec 018）。
// =====================================================================
/** 诊断输出面板（懒创建；不可用时只提示一次，不抛给调用方）。 */
let sidebarDiagChannel = null;
/** 抖动风暴的状态栏提示每窗口只给一次（不刷屏）。 */
let sidebarDiagNotified = false;
/** 导出命令在途标志（重复触发即忽略）。 */
let sidebarDiagPending = false;
let sidebarDiagTimer = null;
/** 扩展侧兜底等待：webview 连回包都没有（脚本未加载）时说明情况。 */
const SIDEBAR_DIAG_WATCHDOG_MS = 1500;
/** 诊断载荷上限（条数/单条长度），与 webview 侧一致。 */
const SIDEBAR_DIAG_MAX_ENTRIES = 200;
const SIDEBAR_DIAG_MAX_VALUE = 160;

/** 取/建诊断输出面板；创建失败返回 null（调用方提示，不静默）。 */
function sidebarDiagOutput() {
  if (sidebarDiagChannel) return sidebarDiagChannel;
  try {
    sidebarDiagChannel = vscode.window.createOutputChannel('DeepSeek Harness');
  } catch (e) {
    console.warn(tr('[DeepSeek Harness] 创建诊断输出面板失败：', '[DeepSeek Harness] Failed to create the diagnostics output channel: ') + ((e && e.message) || e));
    return null;
  }
  return sidebarDiagChannel;
}

/**
 * 净化诊断载荷（宪法第五条）：`reason` 只认小写短横线形状；条目只认
 * `{t:number≥0, ev:小写短枚举, v:可打印串}`，`v` 去控制字符并截断 160，条数 ≤200；
 * 任一条不合规整条丢弃，绝不让任意字符串进输出面板。
 * @param {any} raw webview 发来的 `dsh-sidebar-diag`
 * @returns {{reason:string, host:Array, plugin:Array, pluginUnavailable:boolean}|null}
 */
function normalizeDiagEntries(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list.slice(0, SIDEBAR_DIAG_MAX_ENTRIES)) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.t !== 'number' || !isFinite(item.t) || item.t < 0) continue;
    if (typeof item.ev !== 'string' || !/^[a-z][a-z0-9-]{0,23}$/.test(item.ev)) continue;
    if (typeof item.v !== 'string') continue;
    out.push({
      t: Math.round(item.t),
      ev: item.ev,
      v: item.v.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, SIDEBAR_DIAG_MAX_VALUE)
    });
  }
  return out;
}

function normalizeSidebarDiag(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const reason = typeof raw.reason === 'string' ? raw.reason : '';
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(reason)) return null;
  return {
    reason,
    host: normalizeDiagEntries(raw.host),
    plugin: normalizeDiagEntries(raw.plugin),
    pluginUnavailable: raw.pluginUnavailable === true
  };
}

/** 事件条目时间戳 → 本地可读的 `HH:MM:SS.mmm`（写文件用，避免每行再带 ISO 前缀）。 */
function diagClock(t) {
  try {
    return new Date(t).toISOString().slice(11, 23);
  } catch (e) {
    return '--:--:--.---';
  }
}

/** 环境行：把「缩放/字号」写进日志——残留错位最常由它们引起（004 §10/§12）。 */
function sidebarDiagEnvLine() {
  try {
    const zoom = vscode.workspace.getConfiguration('window').get('zoomLevel', 0);
    const fontSize = vscode.workspace.getConfiguration('editor').get('fontSize', 16);
    const scale = Math.round(getFontScale() * 1000) / 1000;
    return `window.zoomLevel=${zoom} editor.fontSize=${fontSize} fontScale=${scale}`;
  } catch (e) {
    return tr('环境读取失败', 'Failed to read the environment');
  }
}

/**
 * 把一包净化后的诊断写进输出面板（含两侧时间线与相对时间）。
 * @param {{reason:string, host:Array, plugin:Array, pluginUnavailable:boolean}} diag
 * @returns {boolean} 是否写入成功
 */
function writeSidebarDiag(diag) {
  const out = [];
  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 23);
  out.push(tr('── DSH 侧栏诊断 {stamp} 原因={reason} ──', '── DSH sidebar diagnostics {stamp} reason={reason} ──', { stamp, reason: diag.reason }));
  out.push(tr('环境: ', 'Env: ') + sidebarDiagEnvLine()
    + (diag.pluginUnavailable ? tr('｜页面日志未回包（插件未生效？可点「重启 dsh web」）', ' | page log did not reply (plugin not active? click Restart dsh web)') : ''));
  out.push(tr('页面日志 {plugin} 条 / 宿主日志 {host} 条', 'Page log {plugin} entries / host log {host} entries', { plugin: diag.plugin.length, host: diag.host.length }));
  const all = diag.host.concat(diag.plugin);
  let base = 0;
  if (all.length > 0) base = Math.min.apply(null, all.map((e) => e.t));
  const line = (side, e) => out.push(`  [${side}] +${e.t - base}ms ${e.ev} ${e.v}`);
  for (const e of diag.host) line(tr('宿主', 'host'), e);
  for (const e of diag.plugin) line(tr('页面', 'page'), e);
  out.push('');
  // 输出面板（立即可见）+ 可选落盘（跨会话留档，spec 018）走同一份文本。
  debugLog('sidebar-diag', out.join('\n'));
  const ch = sidebarDiagOutput();
  if (!ch) {
    vscode.window.setStatusBarMessage(tr('DSH 侧栏诊断写入失败：输出面板不可用（请重试导出命令）', 'Failed to write the DSH sidebar diagnostics: the output channel is unavailable (run the export command again)'), 8000);
    return false;
  }
  for (const l of out) ch.appendLine(l);
  return true;
}

/** 扩展侧兜底：webview 连回包都没有（脚本未加载/面板已销毁）时，明确告知并给出出口。 */
function writeSidebarDiagMissing() {
  const ch = sidebarDiagOutput();
  if (!ch) {
    vscode.window.setStatusBarMessage(tr('DSH 侧栏诊断写入失败：输出面板不可用（请重试导出命令）', 'Failed to write the DSH sidebar diagnostics: the output channel is unavailable (run the export command again)'), 8000);
    return;
  }
  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 23);
  const out = [
    tr('── DSH 侧栏诊断 {stamp} 原因=timeout ──', '── DSH sidebar diagnostics {stamp} reason=timeout ──', { stamp }),
    tr('环境: ', 'Env: ') + sidebarDiagEnvLine(),
    tr('未收到页面回包：面板可能仍在加载，或布局测量插件未生效（点面板顶部「重启 dsh web」后重试）。',
      'No reply from the page: the panel may still be loading, or the layout measurement plugin is not active (click Restart dsh web at the top of the panel and retry).'),
    ''
  ];
  debugLog('sidebar-diag', out.join('\n'));
  for (const l of out) ch.appendLine(l);
  try { ch.show(true); } catch (e) { /* 面板不可用 */ }
}

/**
 * 命令 `dshPanel.diagnoseSidebar`：向当前面板要一包现场日志（spec 016 AC-3）。
 * 页面/中继在 600ms 内合并回包；扩展侧 1.5s 兜底（连回包都没有时写说明）。
 */
function diagnoseSidebarCmd() {
  const target = activeTab || activeView;
  if (!target) {
    vscode.window.showInformationMessage(tr('DeepSeek Harness 面板尚未打开，请先点击侧边栏图标。', 'The DeepSeek Harness panel is not open yet; click the activity bar icon first.'));
    return;
  }
  if (sidebarDiagPending) return; // 在途即忽略重复
  debugLog('diagnose', tr('request（手动导出侧栏诊断）', 'request (manual sidebar diagnostics export)'));
  sidebarDiagPending = true;
  try {
    target.webview.postMessage({ type: 'dsh-sidebar-diag-request' });
  } catch (e) {
    sidebarDiagPending = false;
    return;
  }
  if (sidebarDiagTimer !== null) clearTimeout(sidebarDiagTimer);
  sidebarDiagTimer = setTimeout(() => {
    sidebarDiagTimer = null;
    if (!sidebarDiagPending) return;
    sidebarDiagPending = false;
    writeSidebarDiagMissing();
  }, SIDEBAR_DIAG_WATCHDOG_MS);
}

/**
 * 处理 webview 消息：DSH 页面内点击外部链接时，按 dshPanel.externalLinkAction 用
 * 系统浏览器 / VS Code 内置浏览器打开；点击工作区文件链接在 VS Code 资源管理器中
 * 定位并打开；发送选中内容回执提示。侧边栏面板与编辑器标签页共用。
 * @param {any} msg
 * @param {any} [webview] 发起消息的 webview（用于回执；老调用点可省略）
 */
function handleWebviewMessage(msg, webview) {
  if (msg && msg.type === 'dsh-open-link' && typeof msg.url === 'string') {
    // kind 只认三种：login（登录授权页，固定系统浏览器）/ popup（window.open）/
    // link（<a> 新窗口点击）。缺省按 popup，兼容 0.1.0 插件。
    const kind = msg.kind === 'login' ? 'login' : (msg.kind === 'link' ? 'link' : 'popup');
    routeOpenLink(msg.url, kind).catch((e) => {
      console.warn(tr('[DeepSeek Harness] 打开外链失败：', '[DeepSeek Harness] Failed to open the external link: ') + ((e && e.message) || e));
    });
  } else if (msg && msg.type === 'dsh-clipboard-write') {
    // 面板内 DSH 的复制按钮：navigator.clipboard 被 VS Code 权限策略拒绝，
    // 改由宿主写入系统剪贴板（spec 007）。文本只在内存中路过，不记录、不落盘。
    const token = typeof msg.token === 'string' ? msg.token.slice(0, 64) : '';
    const reply = (ok) => {
      if (webview && typeof webview.postMessage === 'function') {
        try { webview.postMessage({ type: 'dsh-clipboard-result', token: token, ok: ok }); } catch { /* 面板已销毁 */ }
      }
    };
    if (typeof msg.text !== 'string' || msg.text.length > CLIPBOARD_MAX_TEXT) {
      reply(false);
      notifyClipboardFailure(tr('文本超出可复制范围', 'Text exceeds the copyable limit'));
    } else if (!vscode.env || !vscode.env.clipboard || typeof vscode.env.clipboard.writeText !== 'function') {
      reply(false);
      notifyClipboardFailure(tr('当前 VS Code 不支持剪贴板 API', 'This VS Code instance does not support the clipboard API'));
    } else {
      Promise.resolve()
        .then(() => vscode.env.clipboard.writeText(msg.text))
        .then(() => reply(true), (e) => {
          reply(false);
          notifyClipboardFailure(e && e.message ? e.message : tr('未知错误', 'unknown error'));
        });
    }
  } else if (msg && msg.type === 'dsh-reveal-path') {
    const token = typeof msg.token === 'string' ? msg.token.slice(0, 64) : '';
    // 卡片点击（spec 026）同样可能走轮级取数（P1 1.5s + P0 git 4s > 插件默认 2.5s 等待），
    // 与 diff 模式一样先回「已接单」，页面据此放宽到 DIFF_TIMEOUT_MS。
    if ((isDiffMode(fileLinkAction()) || msg.card === true) && webview && typeof webview.postMessage === 'function') {
      // 轮级取数可能超过插件默认的 2.5 s 等待：先回「已接单」，页面据此放宽到
      // DIFF_TIMEOUT_MS，避免超时回放导致「diff 与 DSH 侧栏同时打开」。
      try { webview.postMessage({ type: 'dsh-reveal-accepted', token: token }); } catch { /* 面板已销毁 */ }
    }
    revealWorkspaceTarget(msg, webview).catch(() => replyRevealResult(webview, token, false));
  } else if (msg && msg.type === 'insert-selection-ack') {
    if (msg.status === 'forwarded') {
      vscode.window.showInformationMessage(tr('已转发到 DSH 对话框', 'Forwarded to the DSH dialog'));
    } else if (msg.status === 'no-frame') {
      vscode.window.showErrorMessage(tr('转发失败：面板未加载 DSH iframe，请点「刷新」后重试', 'Forward failed: the panel has not loaded the DSH iframe; click Refresh and retry'));
    } else {
      vscode.window.showErrorMessage(tr('转发失败：未知错误', 'Forward failed: unknown error'));
    }
  } else if (msg && msg.type === 'dsh-sidebar-state') {
    // 用户手动切换：记住覆盖值，窗口重载/切换视图后保持（配置变更时清除）。
    // 日志不依赖 gContext（持久化不可用时也要能留档）。
    if (typeof msg.hidden === 'boolean' && msg.reason === 'user') {
      debugLog('sidebar-state', 'hidden=' + (msg.hidden ? 1 : 0) + ' policy=' + sidebarPolicy());
      if (gContext) gContext.globalState.update(SIDEBAR_OVERRIDE_KEY, msg.hidden).then(() => {}, () => {});
    }
  } else if (msg && msg.type === 'dsh-sidebar-unavailable') {
    // 隐藏了却拿不到侧栏宽度：不静默，给一次可见提示（每窗口一次）。
    if (!sidebarUnavailableNotified) {
      sidebarUnavailableNotified = true;
      vscode.window.setStatusBarMessage(
        tr('DSH 侧栏宽度不可用：本次未隐藏（布局测量插件未生效，可点「重启 dsh web」后重试）',
          'DSH sidebar width unavailable: not hidden this time (the layout measurement plugin is not active; click Restart dsh web and retry)'),
        8000
      );
    }
  } else if (msg && msg.type === 'dsh-sidebar-toggle-failed') {
    // 抽屉态转调失败（spec 015 AC-4）：reason 只认白名单，未知值整条丢弃；
    // unsupported / failed 各提示一次（避免每次点击刷屏），文案必须带出口动作。
    const failReason = msg.reason === 'unsupported' ? 'unsupported'
      : (msg.reason === 'failed' ? 'failed' : null);
    if (failReason !== null && !sidebarToggleFailedNotified[failReason]) {
      sidebarToggleFailedNotified[failReason] = true;
      vscode.window.setStatusBarMessage(
        failReason === 'unsupported'
          ? tr('无法切换 DSH 侧栏：DSH 页面布局服务不可用（请点面板顶部「重启 dsh web」，仍无效则升级 dsh 后重试）',
            'Cannot toggle the DSH sidebar: the DSH page layout service is unavailable (click Restart dsh web at the top of the panel; if that fails, upgrade dsh and retry)')
          : tr('切换 DSH 侧栏失败：DSH 页面返回错误（请点面板顶部「重启 dsh web」后重试）',
            'Failed to toggle the DSH sidebar: the DSH page returned an error (click Restart dsh web at the top of the panel and retry)'),
        8000
      );
    }
  } else if (msg && msg.type === 'dsh-sidebar-trace') {
    // 面板侧事件流（spec 019）：只在开启落盘时由中继批量推送，1 包 1 次追加（不逐条写）。
    if (!debugLogEnabled()) return;
    const entries = normalizeDiagEntries(msg.entries);
    if (entries.length === 0) return;
    debugLog('sidebar-trace', entries.map((e) => diagClock(e.t) + ' ' + e.ev + ' ' + e.v).join('\n'));
  } else if (msg && msg.type === 'dsh-sidebar-diag') {
    // 侧栏抖动诊断包（spec 016）：净化后写输出面板；风暴给一次状态栏提示，
    // 手动导出（reason=request）自动展开面板；两者都清掉扩展侧兜底等待。
    const diag = normalizeSidebarDiag(msg);
    if (diag === null) return;
    sidebarDiagPending = false;
    if (sidebarDiagTimer !== null) {
      clearTimeout(sidebarDiagTimer);
      sidebarDiagTimer = null;
    }
    writeSidebarDiag(diag);
    if (diag.reason === 'request') {
      const ch = sidebarDiagOutput();
      if (ch && typeof ch.show === 'function') {
        try { ch.show(true); } catch (e) { /* 面板不可用 */ }
      }
    } else if (diag.reason === 'flip-storm' && !sidebarDiagNotified) {
      sidebarDiagNotified = true;
      vscode.window.setStatusBarMessage(
        tr('检测到 DSH 侧栏抖动，诊断已写入输出面板「DeepSeek Harness」（命令：DeepSeek Harness: 导出 DSH 侧栏诊断）',
          'DSH sidebar jitter detected; the diagnostics were written to the DeepSeek Harness output channel (command: DeepSeek Harness: Export DSH Sidebar Diagnostics)'),
        10000
      );
    }
  } else if (msg && msg.type === 'dsh-workspace-pin-unavailable') {
    // 插件没回执：通常意味着「刚装上但没重启 dsh web」或旧版 dsh 不加载客户端插件。
    if (!workspacePinUnavailableNotified) {
      workspacePinUnavailableNotified = true;
      vscode.window.setStatusBarMessage(
        tr('未能自动切换到当前工作区（dsh 插件未生效，可点「重启 dsh web」后重试；也可在 DSH 侧栏手动选择工作区）',
          'Could not switch to the current workspace automatically (the dsh plugin is not active; click Restart dsh web and retry, or pick the workspace by hand in the DSH sidebar)'),
        8000
      );
    }
  } else if (msg && msg.type === 'dsh-forwarded-key') {
    // 面板内按下的快捷键（spec 008）：页面只上报物理键事实，命令 id 由宿主的表决定。
    forwardGestureToCommand(msg.gesture);
  } else if (msg && msg.type === 'dsh-focus-released') {
    // 焦点已交还 VS Code：告知一次，并说明怎么回到面板（键盘党唯一不清楚的地方）。
    if (!focusReleasedNotified) {
      focusReleasedNotified = true;
      statusBarMsg(tr('焦点已交给 VS Code：可直接按快捷键；回到 DSH 请点击面板。', 'Focus is back with VS Code: press your shortcut keys directly; click the panel to return to DSH.'), 6000);
    }
  } else if (msg && msg.type === 'dsh-keys-status') {
    // 页面回报运行时状态（降级 / 让位清单）：供「查看快捷键转发」展示，不参与转发判定。
    const status = normalizeKeysStatus(msg);
    if (status) {
      keysRuntimeStatus = status;
      if (status.degraded && !keysDegradedNotified) {
        keysDegradedNotified = true;
        statusBarMsg(tr('快捷键转发处于降级模式：无法读取 DSH 键位表，可能与 DSH 快捷键冲突。',
          'Key forwarding is degraded: the DSH key table cannot be read, so shortcuts may clash with DSH keybindings.'), 8000);
      }
    }
  } else if (msg && msg.type === 'dsh-focus-input-result') {
    // 页面插件已尝试（或明确告知找不到输入框）：结算在途请求，避免等满超时。
    if (focusInputWaiter) {
      if (msg.ok === true) focusInputWaiter.ok();
      else focusInputWaiter.fail();
    }
  } else if (msg && msg.type === 'dsh-workspace-pin-result' && msg.status !== 'done' && msg.status !== 'already') {
    // 切换失败 / 旧版 dsh：必须让用户看见，并给出下一步（禁止静默降级）。
    if (!workspacePinFailureNotified) {
      workspacePinFailureNotified = true;
      const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, WORKSPACE_PIN_REASON_MAX) : '';
      const reasonCode = typeof msg.reasonCode === 'string' ? msg.reasonCode : '';
      vscode.window.setStatusBarMessage(workspacePinResultText(msg.status, reason, reasonCode), 8000);
    }
  }
}

/**
 * 侧栏策略变更（`dshPanel.dshSidebar`）：清除手动覆盖、通知面板即时重算、必要时补装测量插件。
 * 注意不能走整页 reload——那会丢失 DSH 的滚动位置与输入内容。
 */
function applySidebarPolicyChange() {
  debugLog('sidebar-policy', 'policy=' + sidebarPolicy());
  if (gContext) {
    gContext.globalState.update(SIDEBAR_OVERRIDE_KEY, undefined).then(() => {}, () => {});
  }
  const target = activeTab || activeView;
  if (target) {
    try {
      target.webview.postMessage({ type: 'dsh-sidebar-config', policy: sidebarPolicy() });
    } catch { /* 面板已销毁：忽略 */ }
  }
  // show → 其它策略时需要测量插件；安装/升级后需重启 dsh web 才会加载。
  ensureDshPlugins().catch(() => {});
}

/**
 * 配套插件新增/升级后的统一提示：新的客户端 bundle 要重启 dsh web 才会加载。
 */
function notifyDshPluginsChanged() {
  // 文案吸收上游 Issue #31 的关键信息：这些插件可能被 `dsh plugin` 命令清理过，
  // 让用户知道「为什么会突然失效」而不只是「重启一下」。
  vscode.window.showInformationMessage(tr('已自动安装/更新或修复 DSH 配套插件（dsh-drop-caret / dsh-webview-clipboard / dsh-vscode-file-links / dsh-vscode-layout / dsh-vscode-workspace / dsh-vscode-keys / dsh-vscode-open-external）。这些插件可能被 dsh plugin 命令清理过，请点击面板顶部的「重启 dsh web」使其生效。',
    'Installed, updated, or repaired the DSH companion plugins (dsh-drop-caret / dsh-webview-clipboard / dsh-vscode-file-links / dsh-vscode-layout / dsh-vscode-workspace / dsh-vscode-keys / dsh-vscode-open-external). These plugins may have been cleaned up by the dsh plugin command; click Restart dsh web at the top of the panel to apply them.'));
  debugLog('plugins', tr('内置插件有变更 → 需重启 dsh web 生效', 'built-in plugins changed, a dsh web restart is needed to apply them'));
}

/**
 * 外链点击开关热更新（`dshPanel.externalLinkAction`）：只推消息让页面重发 ack，
 * 不重载 iframe——DSH 对话、滚动位置与输入草稿都不丢。
 */
function pushExternalLinksConfig() {
  const enabled = externalLinkAction() !== 'off';
  for (const target of [activeView, activeTab]) {
    if (!target) continue;
    try {
      target.webview.postMessage({ type: 'dsh-external-links-config', enabled });
    } catch { /* 面板已销毁：忽略 */ }
  }
  // off → 其它值可能需要在升级后补装/更新插件；装上仍需重启 dsh web 才会加载。
  ensureDshPlugins().then((changed) => {
    if (changed && (activeView || activeTab)) notifyDshPluginsChanged();
  }).catch(() => {});
}

/**
 * 标签页专用显示地址：本地场景把 host 在 127.0.0.1 与 localhost 之间互换，
 * 制造与侧边栏不同的 origin，避免两个 webview 同 origin 时 DSH 前端的插件加载互斥。
 * 仅当 host 为 127.0.0.1 或 localhost 时互换；其它地址（如远程转发域名）原样返回。
 * @param {string} displayUrl
 * @returns {string}
 */
function getTabDisplayUrl(displayUrl) {
  try {
    const u = new URL(displayUrl);
    if (u.hostname === '127.0.0.1') {
      u.hostname = 'localhost';
      return u.toString();
    }
    if (u.hostname === 'localhost') {
      u.hostname = '127.0.0.1';
      return u.toString();
    }
    return displayUrl;
  } catch {
    return displayUrl;
  }
}

/**
 * 准备面板内容 HTML：确保 dsh 已安装、配套插件在位、服务就绪，
 * 返回 iframe HTML 或错误。侧边栏视图与编辑器标签页共用。
 * @param {boolean} [isTab] 是否为标签页模式（标签页用不同 origin 以与侧边栏隔离）。
 * @returns {Promise<{ok: true, html: string} | {ok: false, kind: 'not-installed'|'unreachable'|'unloadable'|'unauthorized', reason: string}>}
 */
async function preparePanelHtml(isTab) {
  // 先确保 dsh 已安装（远程场景即在服务器上检查/安装）。
  const installed = await ensureDshInstalled();
  if (!installed) {
    return {
      ok: false,
      kind: 'not-installed',
      reason: process.platform === 'win32'
        ? tr('未检测到 DeepSeek Harness（npm 版 dsh 或官网 Windows 桌面版），且已取消安装。请安装后点击“刷新”。',
          'DeepSeek Harness (npm dsh or the official Windows desktop version) was not found, and the install was cancelled. Install it, then click Refresh.')
        : tr('未检测到 DeepSeek Harness (dsh)，且已取消安装。请手动安装后点击“刷新”。',
          'DeepSeek Harness (dsh) was not found, and the install was cancelled. Install it manually, then click Refresh.')
    };
  }

  // 自动确保 DSH 侧配套插件（dsh-drop-caret + 三个内置兼容插件）在位。
  // v1.1.3 起还会修复被 `dsh plugin` 命令清理进 node_modules/.ignored 的插件（Issue #31）。
  const pluginInstalled = await ensureDshPlugins();
  if (pluginInstalled && (await checkUrl(getUrl()))) {
    // 服务已在运行但插件刚装上/被清理后修复，需重启 dsh web 才加载（Issue #31）。
    notifyDshPluginsChanged();
  }

  const ok = await ensureRunningOnce();
  if (!ok) {
    const endpoint = dshConnectionHint(getUrl());
    return {
      ok: false,
      kind: 'unreachable',
      reason: tr('无法连接 {url}，且自动启动未成功（或已关闭自动启动）。', 'Cannot reach {url}, and auto start did not succeed (or auto start is off).', { url: endpoint }) +
        (needsPortForwarding()
          ? tr('请在 VS Code 的 Remote 设置中核对 dshPanel.url 与远程 DSH 实际监听地址；若使用自动启动，也请核对 dshPanel.port。', 'Check dshPanel.url and the remote DSH listening address in VS Code Remote settings; if auto start is used, also verify dshPanel.port.')
          : '')
    };
  }

  // 服务就绪后，尽力把 VSCode 当前工作区注册进 DSH 工作区列表（不阻塞渲染）。
  registerWorkspace().catch(() => {});
  // 解析最终展示地址：回环目标走受管认证代理（无感通过 dsh web 浏览器认证）；
  // 真远程（Remote-SSH / Dev Containers）再把地址经 asExternalUri 转发到客户端。
  const target = await resolvePanelTarget(isTab);
  if (target.forwardFailed) {
    return { ok: false, kind: 'unreachable', reason: target.reason };
  }
  if (target.unauthorized) {
    maybeGuideAuth(isTab);
    const hasProxy = !!authProxy;
    return {
      ok: false,
      kind: 'unauthorized',
      reason: hasProxy
        ? tr('dsh web 新版启用了浏览器认证，当前实例不是由本窗口启动，无法静默认证。点击面板顶部的「重启 dsh web」，由扩展接管并自动完成认证。',
          'The new dsh web uses browser authentication. This instance was not started by this window, so silent authentication is not possible. Click Restart dsh web at the top of the panel so the extension takes over and authenticates automatically.')
        : tr('dsh web 新版需要浏览器认证，当前 Remote/非回环场景无法在面板内自动代理认证。请查看通知：在浏览器中打开携带令牌的链接完成认证，或粘贴 dsh web 打印的认证链接。',
          'The new dsh web requires browser authentication, and this Remote or non-loopback scenario cannot proxy it inside the panel. Check the notifications: open the token link in a browser to finish, or paste the authentication link printed by dsh web.')
    };
  }
  try {
    return { ok: true, html: buildIframeHtml(target.displayUrl, getFontScale(), fileLinkAction(), sidebarUiState(), workspacePinPath()) };
  } catch (e) {
    // 显示地址无法解析或协议不是 http/https 时，拒绝加载 iframe 并展示错误页。
    return { ok: false, kind: 'unloadable', reason: e.message };
  }
}

async function render(view) {
  // 标签页已接管 DSH 时，侧边栏不再重复加载（避免双 webview 插件加载互斥），显示占位。
  if (activeTab) {
    view.description = tr('在标签页中打开', 'Open in a tab');
    view.webview.html = buildSuspendedHtml();
    return;
  }
  view.description = dshConnectionHint(getUrl());
  view.webview.html = buildLoadingHtml();
  let r;
  try {
    r = await preparePanelHtml(false);
  } catch {
    r = { ok: false, kind: 'unloadable', reason: tr('面板加载失败。请核对 DSH 地址及远程端口转发后刷新。', 'Failed to load the panel. Check the DSH address and remote port forwarding, then refresh.') };
  }
  // await 期间视图可能已被关闭；只有仍是当前活动视图时才继续渲染。
  if (activeView !== view || activeTab) return;
  if (!r.ok) {
    view.description = r.kind === 'not-installed' ? tr('未安装 dsh', 'dsh not installed') : (r.kind === 'unloadable' ? tr('无法加载', 'cannot load') : tr('未连接', 'not connected'));
    view.webview.html = buildErrorHtml(r.reason);
    return;
  }
  view.description = dshConnectionHint(getUrl());
  view.webview.html = r.html;
}

// dsh 0.1.2-rc 起把 /api RPC 端点从「点号」改为「命名空间/方法」斜杠规范
// （如 workspace.create → workspace/create）。这里维护新旧名字映射：
// 先请求新端点，得到 404（老版本 dsh 无此路由）时自动回退旧点号端点。
const DSH_RPC_ENDPOINT_RENAME = {
  'workspace.create': 'workspace/create',
  'session.create': 'session/create',
  'session.prompt': 'session/prompt',
  'session.selectModel': 'session/selectModel',
  'session.page': 'session/page'
};

/** 响应是否为「路由不存在」（用于新旧端点回退判断）。 */
function isRpcRouteMissing(resp) {
  return !!resp && (resp.__httpStatus === 404 || resp.raw === 'not found');
}

/**
 * 执行 DSH RPC（client-request 信封），成功返回 result.value，失败抛错。
 * 兼容两代 dsh：
 * - 新版（0.1.2-rc.x）：斜杠端点（如 workspace/create），payload 必须为
 *   「恰好一个普通对象字段」的命名参数包裹 { args: { request: <业务参数> } }；
 * - 老版本：点号端点（workspace.create），payload 即业务参数本体。
 * 先按新格式请求，路由不存在（404）时自动回退旧格式。
 * @param {string} base
 * @param {string} method
 * @param {object} payload
 * @param {number} timeoutMs
 * @returns {Promise<any>}
 */
async function dshRpc(base, method, payload, timeoutMs) {
  const renamed = DSH_RPC_ENDPOINT_RENAME[method];
  const rpcId = 'dsh-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  const attempts = [];
  if (renamed) {
    attempts.push({
      path: '/api/' + renamed,
      body: {
        type: 'client-request',
        rpcId,
        method: renamed,
        payload: { args: { request: payload } }
      }
    });
  }
  attempts.push({
    path: '/api/' + method,
    body: { type: 'client-request', rpcId, method, payload }
  });

  let resp = null;
  for (const attempt of attempts) {
    resp = await httpPostJson(base + attempt.path, attempt.body, timeoutMs || 15000);
    if (!isRpcRouteMissing(resp)) break;
  }
  const result = resp && resp.result;
  if (result && result.ok) {
    return result.value;
  }
  const err = result && result.error;
  const msg = (err && (err.message || err.code)) || tr('DSH RPC 失败: {method}', 'DSH RPC failed: {method}', { method });
  const error = new Error(msg);
  error.routeMissing = resp?.__httpStatus === 404;
  throw error;
}

/**
 * 从 dsh 的「游标越界」报错里解析当前游标。
 * 两代文案：
 * - 0.1.2-rc.x ~ 0.2.1：`past cursor N`（N 即当前游标）；
 * - 0.2.2+：`session history cut N exceeds M`（N 是请求值、M 才是当前游标）。
 * @param {string} message 错误文案
 * @returns {number|null} 解析到返回游标，否则 null
 */
function sessionCursorFromError(message) {
  const s = String(message || '');
  const legacy = /past cursor (-?\d+)/.exec(s);
  if (legacy) return Number.parseInt(legacy[1], 10);
  const current = /session history cut (-?\d+) exceeds (-?\d+)/.exec(s);
  if (current) return Number.parseInt(current[2], 10);
  return null;
}

/** 历史拉取路径留痕（同一会话同一路径只写一次，避免轮询把日志刷满）。 */
const historyPathSeen = new Map();
/**
 * @param {string} sid 会话 id
 * @param {string} route 走了哪条路径（page-tail / page-probe / empty / legacy）
 * @param {string} [detail] 附带信息（游标、条数、错误）
 */
function noteHistoryPath(sid, route, detail) {
  const key = String(sid || '');
  if (historyPathSeen.get(key) === route) return;
  if (historyPathSeen.size > 64) historyPathSeen.clear();
  historyPathSeen.set(key, route);
  debugLog('history', 'path=' + route + ' sid=' + key.slice(0, 12) + (detail ? ' ' + detail : ''));
}

/**
 * 拉取 DSH 会话历史（供流式回放轮询）。
 * 两代契约：
 * - dsh 0.2.2+：`session/page` **省略 throughSeq** 即「到最新游标为止的尾部一页」，
 *   返回体自带 `{ cursor, records, hasMore }`；
 * - dsh 0.1.2-rc.x ~ 0.2.1：必须显式 `throughSeq`，越界时报错里带当前游标。
 * 因此先走新语义（不依赖错误文案），再回落旧探测（两种文案都认），最后回落
 * 老版本 `session.history`。归一化为旧 `{ events: [...] }` 形态。
 * @param {string} base DSH 基地址
 * @param {string} sid 会话 id
 * @returns {Promise<{events: any[]}>}
 */
async function fetchSessionHistory(base, sid) {
  return fetchSessionHistoryWith(dshRpc, base, sid);
}

/**
 * 同 fetchSessionHistory，但 RPC 可注入（离线测试用）。
 * @param {Function} rpc (base, method, payload, timeoutMs) => Promise<any>
 * @param {string} base
 * @param {string} sid
 * @returns {Promise<{events: any[]}>}
 */
async function fetchSessionHistoryWith(rpc, base, sid) {
  const pagePayload = (extra) => Object.assign({
    address: { kind: 'session', sessionId: sid }
  }, extra);
  const toEvents = (page) => {
    const records = Array.isArray(page && page.records) ? page.records : [];
    return records.map((x) => (x && x.event) ? x.event : x);
  };
  try {
    // 1) 新语义：省略 throughSeq = 取尾部一页（0.2.2 起也不再需要「从报错里读游标」）。
    const page = await rpc(base, 'session.page', pagePayload({ maxMessages: 4000 }), 15000);
    if (!page || !Array.isArray(page.records)) throw new Error(tr('session.page 返回缺少 records', 'The session.page response is missing records'));
    const events = toEvents(page);
    noteHistoryPath(sid, 'page-tail', 'cursor=' + (Number.isFinite(page.cursor) ? page.cursor : '?') + ' n=' + events.length);
    return { events };
  } catch (eTail) {
    // 2) 旧语义：越界探一次，把报错里的游标当作「最新游标」再取尾部一页。
    try {
      let cursor = 0;
      try {
        await rpc(base, 'session.page', pagePayload({ throughSeq: Number.MAX_SAFE_INTEGER, maxMessages: 1 }), 15000);
      } catch (eProbe) {
        const parsed = sessionCursorFromError(eProbe && eProbe.message);
        if (parsed === null) throw eProbe;
        cursor = parsed;
      }
      if (cursor < 0) {
        noteHistoryPath(sid, 'empty', 'cursor=' + cursor);
        return { events: [] }; // 空会话
      }
      const page = await rpc(base, 'session.page', pagePayload({ throughSeq: cursor, maxMessages: 4000 }), 15000);
      const events = toEvents(page);
      noteHistoryPath(sid, 'page-probe', 'cursor=' + cursor + ' n=' + events.length);
      return { events };
    } catch (ePage) {
      // 3) 老版本 dsh：旧端点 + 旧入参。
      noteHistoryPath(sid, 'legacy', 'err=' + String((ePage && ePage.message) || ePage).slice(0, 80));
      const hist = await rpc(base, 'session.history', { sessionId: sid }, 15000);
      return hist;
    }
  }
}

// =====================================================================
// 磁盘直读：解析 VS Code 私有的 chatSessions/*.jsonl 会话文件
// 优点：不动任何模型配置（无代理依赖），卸载扩展零残留
// =====================================================================

/**
 * 解析一个会话 .jsonl 文件，回放 kind:0/kind:2 补丁。
 * 轮次结构：{ ts, agent, model, user, assistant }
 * @param {string} filePath
 * @returns {{ sessionId: string|null, turns: any[] }}
 */
function parseChatSessionText(text) {
  const turns = [];
  let sessionId = null;
  try {
    const lines = String(text || '').split(/\r?\n/).filter(Boolean);
    let state = null;
    const seen = new Set();
    for (const line of lines) {
      let j;
      try { j = JSON.parse(line); } catch (_) { continue; }
      if (j && j.kind === 0 && j.v) {
        state = j.v;
        sessionId = (j.v && typeof j.v.sessionId === 'string') ? j.v.sessionId : null;
      }
      if (!state) continue;
      if (!Array.isArray(state.requests)) state.requests = [];
      if (j && j.kind === 2 && Array.isArray(j.k) && j.k[0] === 'requests') {
        if (j.k.length === 1 && Array.isArray(j.v)) {
          // k:["requests"] → 追加新请求
          for (const r of j.v) {
            if (r && r.requestId) state.requests.push(r);
          }
        } else if (j.k.length === 3 && typeof j.k[1] === 'number' && j.k[2] === 'response' && Array.isArray(j.v)) {
          // k:["requests",i,"response"] → 把回复补进第 i 个请求
          const idx = j.k[1];
          if (state.requests[idx]) state.requests[idx].response = j.v;
        }
      }
    }
    for (const req of state.requests || []) {
      if (!req || !req.requestId || seen.has(req.requestId)) continue;
      seen.add(req.requestId);
      const user = (req.message && (typeof req.message.text === 'string'
        ? req.message.text
        : (Array.isArray(req.message.parts)
          ? req.message.parts.map((pp) => (pp && typeof pp.text === 'string' ? pp.text : '')).join('\n')
          : ''))) || '';
      const assistant = ((req.response || [])
        .map((p) => (p && typeof p.value === 'string' ? p.value : ''))
        .filter(Boolean))
        .join('\n');
      turns.push({
        ts: typeof req.timestamp === 'number' ? req.timestamp : 0,
        agent: (req.agent && req.agent.id) || '',
        model: req.modelId || '',
        user,
        assistant
      });
    }
  } catch (e) {
    console.warn(tr('[DeepSeek Harness] 解析会话文本失败：', '[DeepSeek Harness] Failed to parse the session text: '), e && e.message);
  }
  return { sessionId, turns };
}

/**
 * 同步解析一个会话 .jsonl 文件（读盘 + 解析）。
 * @param {string} filePath
 * @returns {{sessionId: string|null, turns: any[]}}
 */
function parseChatSessionFile(filePath) {
  try {
    return parseChatSessionText(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    console.warn(tr('[DeepSeek Harness] 解析会话文件失败：', '[DeepSeek Harness] Failed to parse the session file: '), filePath, e && e.message);
    return { sessionId: null, turns: [] };
  }
}

/**
 * 异步 + 缓存的会话文件读取（mtime+size 不变则 10 秒内命中缓存）：
 * 并发聊天时避免每个请求重复全量读盘/解析，减少扩展宿主阻塞。
 * @param {string} file
 * @returns {Promise<{sessionId: string|null, turns: any[]}|null>}
 */
const chatFileReadCache = new Map();
async function readChatSessionCached(file) {
  let st;
  try { st = fs.statSync(file); } catch (_) { return null; }
  const hit = chatFileReadCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && (Date.now() - hit.ts) < 10000) {
    return hit.value;
  }
  let text;
  try { text = await fs.promises.readFile(file, 'utf8'); } catch (_) { return null; }
  const value = parseChatSessionText(text);
  chatFileReadCache.set(file, { ts: Date.now(), mtimeMs: st.mtimeMs, size: st.size, value });
  if (chatFileReadCache.size > 40) {
    const oldest = chatFileReadCache.keys().next().value;
    if (oldest) chatFileReadCache.delete(oldest);
  }
  return value;
}

/**
 * 枚举 VS Code 用户数据目录（跨平台 + 远程）：
 * - Windows: %APPDATA%\Code\User
 * - macOS: ~/Library/Application Support/Code/User
 * - Linux 桌面: ~/.config/Code/User
 * - vscode-server（Remote-SSH / WSL / 容器）: ~/.vscode-server/data/User
 * - 旧版 vscode-remote: ~/.vscode-remote/data/User
 * 全部候选都会尝试，不存在的自动跳过（存在性由调用方检查）。
 * @returns {string[]}
 */
function chatUserDataDirs() {
  const home = os.homedir();
  const dirs = [];
  if (process.platform === 'win32') dirs.push(path.join(home, 'AppData', 'Roaming', 'Code', 'User'));
  if (process.platform === 'darwin') dirs.push(path.join(home, 'Library', 'Application Support', 'Code', 'User'));
  dirs.push(path.join(home, '.config', 'Code', 'User'));
  dirs.push(path.join(home, '.vscode-server', 'data', 'User'));
  dirs.push(path.join(home, '.vscode-remote', 'data', 'User'));
  const seen = new Set();
  return dirs.filter((d) => { if (seen.has(d)) return false; seen.add(d); return true; });
}

/**
 * 从 workspace.json 的 folder 字段提取本地路径（file:/// 与 vscode-remote:// 均支持），
 * 用于判断某个 workspaceStorage 哈希目录是否属于当前工作区。
 * @param {string} folderUri
 * @returns {string|null}
 */
function folderPathFromWorkspaceJson(folderUri) {
  if (!folderUri || typeof folderUri !== 'string') return null;
  try {
    const u = new URL(folderUri);
    let p = decodeURIComponent(u.pathname || '');
    if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(p)) p = p.slice(1);
    return path.normalize(p);
  } catch (_) {
    return null;
  }
}

/**
 * 枚举最近修改的会话文件（工作区窗口 + 空窗口），当前工作区优先、其余工作区兜底。
 * @param {number} [lookbackMinOverride]
 * @returns {{file: string, mtimeMs: number}[]} 按（当前工作区优先 →）修改时间倒序。
 */
function listChatSessionFiles(lookbackMinOverride) {
  const out = [];
  const now = Date.now();
  const lookbackMs = ((lookbackMinOverride != null ? lookbackMinOverride : (Number(cfg().get('dshPanel.chatSyncLookbackMin', 60)) || 60))) * 60 * 1000;
  const localDir = getWorkspaceDir();
  const normLocal = (() => {
    try {
      const n = path.normalize(String(localDir || ''));
      return process.platform === 'win32' ? n.toLowerCase() : n;
    } catch (_) { return String(localDir || ''); }
  })();
  const roots = []; // { dir, pri } pri=1 当前工作区，0 其他
  for (const u of chatUserDataDirs()) {
    const ws = path.join(u, 'workspaceStorage');
    try {
      for (const d of fs.readdirSync(ws)) {
        let pri = 0;
        try {
          const wj = JSON.parse(fs.readFileSync(path.join(ws, d, 'workspace.json'), 'utf8'));
          const folder = (wj && (wj.folder || (wj.workspace && typeof wj.workspace === 'string' ? wj.workspace : null))) || null;
          const fp = folderPathFromWorkspaceJson(folder);
          if (fp) {
            const n = process.platform === 'win32' ? fp.toLowerCase() : fp;
            if (n === normLocal || n.startsWith(normLocal + path.sep) || normLocal.startsWith(n + path.sep)) pri = 1;
          }
        } catch (_) { /* workspace.json 缺失/异常则视为其他工作区 */ }
        const p = path.join(ws, d, 'chatSessions');
        if (fs.existsSync(p)) roots.push({ dir: p, pri });
      }
    } catch (_) { /* 不存在则跳过 */ }
    const empty = path.join(u, 'globalStorage', 'emptyWindowChatSessions');
    if (fs.existsSync(empty)) roots.push({ dir: empty, pri: 1 });
  }
  for (const r of roots) {
    let files = [];
    try { files = fs.readdirSync(r.dir).filter((f) => f.endsWith('.jsonl')); } catch (_) { continue; }
    for (const f of files) {
      const fp = path.join(r.dir, f);
      let st;
      try { st = fs.statSync(fp); } catch (_) { continue; }
      if (now - st.mtimeMs < lookbackMs) out.push({ file: fp, mtimeMs: st.mtimeMs, pri: r.pri });
    }
  }
  out.sort((a, b) => (b.pri - a.pri) || (b.mtimeMs - a.mtimeMs));
  return out;
}

// =====================================================================
// DSH 语言模型提供方（v0.7.0）：把 DSH 注册为 VS Code 聊天模型，
// 模型选择器中出现「DSH (DeepSeek Harness)」——选中它，VS Code 会把
// 组织好的完整对话直接交给扩展（含 VS Code 负责的 compact），
// 过滤杂音后转发 DSH 执行，流式回写。卸载扩展零残留。
// =====================================================================

const DSH_MODEL_MAP_KEY = 'dsh.modelSessions';

/**
 * 提取消息列表里第一个/最后一个/倒数第二个真实用户提问。
 * 注意：记忆块消息（【Copilot 记忆】开头）不是提问，跳过。
 */
function firstLmQuestionText(messages) {
  for (const m of messages || []) {
    const role = m && m.role;
    if (role !== 1 && role !== 'user' && role !== 'User') continue;
    const full = lmMessageText(m);
    if (full.startsWith('用户：')) return stripAttachSuffix(full.slice(3));
  }
  return '';
}

function lastLmUserText(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    const role = m && m.role;
    if (role !== 1 && role !== 'user' && role !== 'User') continue;
    const full = lmMessageText(m);
    if (full.startsWith('用户：')) return stripAttachSuffix(full.slice(3));
  }
  return '';
}

function prevLmUserText(messages) {
  let seen = 0;
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    const role = m && m.role;
    if (role !== 1 && role !== 'user' && role !== 'User') continue;
    const full = lmMessageText(m);
    if (!full.startsWith('用户：')) continue;
    const t = stripAttachSuffix(full.slice(3));
    if (!t) continue;
    seen++;
    if (seen === 2) return t;
  }
  return '';
}

function findLmUserIndex(messages, lastUserText) {
  if (!lastUserText) return -1;
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    const role = m && m.role;
    if (role !== 1 && role !== 'user' && role !== 'User') continue;
    const full = lmMessageText(m);
    if (full.startsWith('用户：') && stripAttachSuffix(full.slice(3)) === lastUserText) return i;
  }
  return -1;
}

/**
 * 归一化聊天文件里记录的原始用户提问（去掉 <prompt>/<userRequest>/instructions 包裹），
 * 与 lmMessageText 对 VS Code 消息的清洗规则对齐。
 * @param {string} u
 * @returns {string}
 */
function normalizeFileUserText(u) {
  const raw = String(u || '').trim();
  if (!raw) return '';
  const inner = extractUserRequest(raw);
  if (inner !== null) return stripAttachSuffix(inner);
  const cleaned = stripCopilotContext(raw);
  if (!cleaned) return '';
  const inner2 = extractUserRequest(cleaned);
  if (inner2 !== null) return stripAttachSuffix(inner2);
  return stripAttachSuffix(cleaned);
}

/**
 * 定位当前 Copilot 聊天的 sessionId（聊天文件名）。
 * 主路径（零竞态）：当前请求落盘有几秒延迟，但「上一轮提问」早已落盘——
 * 用「文件最后一条提问（归一化）== 当前转录里的上一个提问（prevPrompt）」认领聊天文件；
 * 多个候选（多聊天同开、镜像聊天）时取「最后提问时间戳最大」者 = 最近活跃的那个聊天。
 * 兜底：首轮（无 prevPrompt）或历史被编辑时，轮询等当前请求落盘（文本全等 + ts 新鲜）。
 * @param {string} currentPrompt
 * @param {any[]} messages
 * @returns {Promise<string|null>}
 */
async function locateModelChatSessionId(currentPrompt, messages) {
  const q = String(currentPrompt || '').trim();
  const prevPrompt = prevLmUserText(messages);
  if (!q && !prevPrompt) return null;
  const FRESH_TURN_MS = 3 * 60 * 1000;
  const FRESH_EMPTY_MS = 60 * 1000;
  // 单次扫描：宽回看（24h）+ 最近 12 文件（当前工作区优先 + mtime 倒序）。
  // - hitPrev：文件最后一条提问（归一化）== 上一轮提问（无 ts 门控，老聊天恢复兼容）；
  // - hitCur：文件最后一条提问 == 当前提问且 ts 新鲜（请求已落盘的快路径）；
  // - 空聊天文件（只有 kind:0 元数据、无任何请求）：新建聊天在第一问期间就是这种状态
  //   （实测请求在回答完成后才写入文件），记录最近 60 秒内最新的一个作为首轮候选。
  const scanOnce = async () => {
    const now = Date.now();
    let bestId = null;
    let bestTs = 0;
    let newestEmptyId = null;
    let newestEmptyMtime = 0;
    try {
      const files = listChatSessionFiles(60 * 24).slice(0, 12);
      for (const f of files) {
        const p = await readChatSessionCached(f.file);
        if (!p || !p.sessionId) continue;
        if (!Array.isArray(p.turns) || !p.turns.length) {
          if ((now - f.mtimeMs) < FRESH_EMPTY_MS && f.mtimeMs > newestEmptyMtime) {
            newestEmptyMtime = f.mtimeMs;
            newestEmptyId = p.sessionId;
          }
          continue;
        }
        const last = p.turns[p.turns.length - 1];
        if (!last || !last.user) continue;
        const nu = normalizeFileUserText(last.user);
        const lastTs = (typeof last.ts === 'number' && last.ts > 0) ? last.ts : 0;
        const hitPrev = prevPrompt ? (nu === prevPrompt) : false;
        const hitCur = q ? (nu === q && (now - lastTs) < FRESH_TURN_MS) : false;
        if ((hitPrev || hitCur) && lastTs > bestTs) {
          bestTs = lastTs;
          bestId = p.sessionId;
        }
      }
    } catch (_) { /* 定位失败回退哈希键 */ }
    return { bestId, newestEmptyId };
  };
  if (prevPrompt) {
    // 非首轮：上一轮必已落盘，通常一次命中；仍轻量重试两次覆盖「恢复很久没聊的聊天」
    // （当前请求一落盘即可通过 hitCur 命中）。
    for (let i = 0; i < 3; i++) {
      if (i > 0) await sleep(i === 1 ? 600 : 1500);
      const { bestId } = await scanOnce();
      if (bestId) return bestId;
    }
    return null;
  }
  // 首轮：不轮询等落盘（实测请求在回答完成后才写入文件，等待只会白耗约 8 秒、
  // 拖慢新聊天第一问并造成并发聊天「串行」观感）。先试 hitCur 快路径，
  // 再取「最近 60 秒内新建的空聊天文件」= 当前新聊天（零等待）。
  const { bestId, newestEmptyId } = await scanOnce();
  return bestId || newestEmptyId || null;
}

/**
 * 构造文本响应 part（优先用官方类，兼容旧版本回落普通对象）。
 * @param {string} text
 * @returns {any}
 */
function makeTextPart(text) {
  try {
    if (vscode.LanguageModelTextPart) {
      return new vscode.LanguageModelTextPart(String(text));
    }
  } catch (_) { /* 回落 */ }
  return { type: 'text', value: String(text) };
}

/**
 * 单条消息 → 纯对话文本（过滤系统提示词/工具/环境等 harness 噪音）。
 * @param {any} m
 * @returns {string}
 */
/**
 * 提取 Copilot 记忆注入块（userMemory/sessionMemory/repoMemory）的正文——
 * 这些是 Copilot 侧独有的有效记忆，只去掉 XML 包装与"空"提示，转纯文本保留。
 * @param {string} t
 * @returns {string}
 */
function extractMemoryBlocks(t) {
  const re = /<(userMemory|sessionMemory|repoMemory)>\s*([\s\S]*?)\s*<\/\1>/g;
  const parts = [];
  let m;
  while ((m = re.exec(t))) {
    let inner = m[2].trim();
    // 去掉 Copilot 的说明性引言（如 "The following are your persistent user memory notes..."），
    // 只保留实际记忆正文（从第一个 markdown 标题开始）
    const lines = inner.split('\n');
    const headIdx = lines.findIndex((l) => /^\s*#{1,6}\s/.test(l));
    if (headIdx > 0) inner = lines.slice(headIdx).join('\n').trim();
    if (!inner) continue;
    if (/is empty\.|no [^.]+ notes have been created/i.test(inner)) continue; // 跳过"空"提示
    parts.push(inner);
  }
  return parts.join('\n\n');
}

/**
 * 剥离 VS Code 注入的垃圾块前缀（context/reminderInstructions/environment 等），
 * 保留其后的真实内容（用户提问可能混在同一条消息的尾部）。
 * @param {string} t
 * @returns {string}
 */
function stripJunkPrefix(t) {
  const markers = ['</reminderInstructions>', '</editorContext>', '</context>', '</environment_info>', '</workspace_info>', '</instructions>', '</skills>', '</agents>', '</user_info>', '</userMemory>', '</sessionMemory>', '</repoMemory>'];
  let idx = -1;
  for (const marker of markers) {
    const i = t.lastIndexOf(marker);
    if (i >= 0 && i + marker.length > idx) idx = i + marker.length;
  }
  if (idx > 0) {
    const rest = t.slice(idx).trim();
    // 尾注本身就是 VS Code 元信息（如 "This is the state of the context..."）→ 丢弃
    if (/^This is the state of the context/i.test(rest)) return '';
    if (rest) return rest;
  }
  return '';
}

/**
 * 解析一条「附件消息」（VS Code 把拖进聊天框的文件作为独立的 user 消息投递，
 * 整条消息形如 <attachment id="...">…文件内容…</attachment>）并提取文件路径。
 * 路径来源（按优先级）：
 *  1) 正文 filepath 注释（三种实测变体：<!-- filepath: p --> / // filepath: p / # filepath: p）；
 *  2) 开标签 filePath/path/uri 属性（file:// URI 归一化为本地路径）；
 *  3) id 属性（"file:NAME" 或 "NAME"，仅文件名——拼接当前工作区路径，找不到就原样传）。
 * 注意不能用「<attachment …>…</attachment>」内部配对正则剥离：文件内容里可能有
 * 字面 <attachment> 文本（比如拖进本扩展的源码），配对会被内容里的字面量击穿。
 * @param {string} t 整条消息文本
 * @returns {string[]}
 */
function stripAndExtractAttachments(t) {
  const s = String(t || '');
  const paths = [];
  const push = (p) => { if (p && !paths.includes(p)) paths.push(p); };
  // 路径提取：优先开标签 filePath 属性（实测主格式 <attachment id=... filePath="...">），
  // 其次正文 filepath 注释（<!-- --> / // / # 变体），最后 id 属性兜底（拼工作区）。
  const attrRe = /<attachment\b[^>]*\bfilePath\s*=\s*"([^"]+)"/gi;
  let m;
  while ((m = attrRe.exec(s))) push(m[1].trim());
  if (!paths.length) {
    const attrRe2 = /<attachment\b[^>]*\b(?:path|uri)\s*=\s*"([^"]+)"/gi;
    while ((m = attrRe2.exec(s))) {
      let p = m[1].trim();
      if (/^file:\/\//i.test(p)) {
        try { p = decodeURIComponent(new URL(p).pathname); } catch (_) { /* 保持原样 */ }
        if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(p)) p = p.slice(1);
      }
      push(p);
    }
  }
  if (!paths.length) {
    const cm = s.match(/<!--\s*filepath:\s*([^>\r\n]+?)\s*-->/i)
      || s.match(/(?:^|\n)\s*(?:\/\/|#)\s*filepath:\s*(.+?)(?:\r?\n|$)/i);
    if (cm) push(cm[1].trim());
  }
  if (!paths.length) {
    const im = s.match(/<attachment\b[^>]*\bid\s*=\s*"([^"]+)"/i);
    if (im) {
      let name = im[1].trim().replace(/^file:/i, '').replace(/^active editor:/i, '').trim();
      if (name && !/^[A-Za-z]:[\\/]/.test(name) && !/^[\\/]/.test(name)) {
        const ws = getWorkspaceDir();
        if (ws) name = path.join(ws, name);
      }
      push(name);
    }
  }
  // 容器剥离：优先 <attachments>…</attachments>（复数包裹是 VS Code 专用，
  // 文件内容里几乎不可能出现 </attachments>，可安全取最后一个）；
  // 回退 <attachment>…</attachment>（首个开标签到最后一个闭标签，内容里的
  // 字面 <attachment> 文本位于中间，不影响首尾定位）。
  let cleaned = s;
  const a1 = s.search(/<attachments\b/i);
  const z1 = s.lastIndexOf('</attachments>');
  if (a1 >= 0 && z1 > a1) {
    cleaned = s.slice(0, a1) + s.slice(z1 + '</attachments>'.length);
  } else {
    const a2 = s.search(/<attachment\b/i);
    const z2 = s.lastIndexOf('</attachment>');
    if (a2 >= 0 && z2 > a2) {
      cleaned = s.slice(0, a2) + s.slice(z2 + '</attachment>'.length);
    }
  }
  return { cleaned: cleaned.trim(), paths };
}

/**
 * 身份键清洗：把「用户：提问」末尾的【文件引用】段截掉，
 * 让 lastLmUserText/prevLmUserText/findLmUserIndex 等身份判定只比对真实提问文本。
 * @param {string} t
 * @returns {string}
 */
function stripAttachSuffix(t) {
  const idx = String(t || '').indexOf('\n\n【文件引用】');
  return idx >= 0 ? t.slice(0, idx).trim() : t;
}

function lmMessageText(m) {
  const role = m && m.role;
  const isUser = role === 'user' || role === 1 || role === 'User';
  const isAssistant = role === 'assistant' || role === 2 || role === 'Assistant';
  if (!isUser && !isAssistant) return ''; // system(role=3)/tool 等一律忽略（DSH 有自己的 harness）
  let text = '';
  if (typeof m.content === 'string') {
    text = m.content;
  } else if (Array.isArray(m.content)) {
    text = m.content
      .map((p) => {
        if (!p) return '';
        if (typeof p === 'string') return p;
        if (typeof p.value === 'string') return p.value;
        if (typeof p.content === 'string') return p.content;
        if (typeof p.text === 'string') return p.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (!text.trim()) return '';
  if (isUser) {
    // 环境/工作区快照消息：整条丢弃（DSH 有实时文件访问，静态快照无用；尾注也是 VS Code 元信息）
    if (/^\s*<(environment_info|workspace_info)>/.test(text)) return '';
    // 文件引用处理：VS Code 把拖进聊天框的文件以 <attachments>/<attachment> 容器包裹在
    // user 消息里（独立消息或与 <userRequest> 提问同消息两种形态均有）。统一先剥离
    // 附件容器、提取 filePath 路径，再对剩余文本走提问解析——只透传路径不传内容。
    const noInstr0 = text.replace(/<instructions>[\s\S]*?<\/instructions>/gi, '').trim();
    const { cleaned: noAttach, paths: attachPaths } = stripAndExtractAttachments(noInstr0);
    const attachSuffix = attachPaths.length ? ('\n\n【文件引用】\n' + attachPaths.map((p) => '- ' + p).join('\n')) : '';
    if (!noAttach) {
      // 整条消息只有附件：输出引用块（不带「用户：」前缀，身份键会自动跳过，
      // 引用块与其后真正的问题消息一起序列化发给 DSH）
      return attachPaths.length ? ('【文件引用】\n' + attachPaths.map((p) => '- ' + p).join('\n')) : '';
    }
    text = noAttach; // 后续解析都基于剥离附件后的文本，文件内容绝不透传
    // 保留 Copilot 独有记忆（userMemory/sessionMemory/repoMemory 的正文，去掉 XML 包装）
    const memText = extractMemoryBlocks(text);
    if (memText) {
      const rest = text.replace(/<(userMemory|sessionMemory|repoMemory)>\s*[\s\S]*?\s*<\/\1>/g, '').trim();
      if (rest) {
        const innerQ = extractUserRequest(rest);
        return '【Copilot 记忆】\n' + memText + '\n\n用户：' + (innerQ !== null ? innerQ : rest) + attachSuffix;
      }
      return '【Copilot 记忆】\n' + memText + attachSuffix;
    }
    // 优先提取 <userRequest> / <prompt> 内的真实提问（VS Code 会把提问包在 <prompt> 里，
    // 前面是 instructions/AGENTS.md 等上下文——只保留提问本身，避免污染会话与身份键）
    const inner = extractUserRequest(text);
    if (inner !== null) return '用户：' + inner + attachSuffix;
    // 剥掉 Copilot instructions 前置说明与 <instructions> 块后，若还有真实内容则继续
    const cleaned = stripCopilotContext(text);
    if (cleaned !== text) {
      if (!cleaned) return ''; // 纯 instructions/上下文 → 丢弃
      text = cleaned;
      const inner2 = extractUserRequest(text);
      if (inner2 !== null) return '用户：' + inner2 + attachSuffix;
    }
    // 垃圾块开头：剥离前缀保留尾部真实内容，而不是整条丢弃
    if (isJunkUserText(text)) {
      const stripped = stripJunkPrefix(text);
      if (stripped) return '用户：' + stripped + attachSuffix;
      return '';
    }
    return '用户：' + text + attachSuffix;
  }
  // 助手消息：剥掉我们上一轮发出的产地/占位前缀，避免它作为对话上下文回传给 DSH。
  // 新回答使用不可见标记（DSH_ANSWER_MARKER）；旧会话/旧版本可能还留着历史版本的
  // 可见双语 ⏳ 前缀（i18n.DSH_ANSWER_MARKERS，中英都认，见 findDshAnswerMarker）。
  // 两种都清理，保留其后真正的回答内容。
  {
    text = text.split(DSH_ANSWER_MARKER).join('');
    const hit = findDshAnswerMarker(text);
    if (hit) {
      const nl = text.indexOf('\n\n', hit.index + hit.length);
      text = nl >= 0 ? text.slice(nl + 2) : '';
    }
  }
  // 助手消息里的 VS Code 注入块（<system-reminder> 等）：剥离前缀只留回答正文，
  // 避免 system 提示词作为「已答内容」重复回传给 DSH
  {
    const sm = text.match(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/i);
    if (sm) text = text.replace(sm[0], '');
  }
  if (!text.trim()) return '';
  return '助手：' + text;
}

/**
 * DSH 答案在 VS Code 转录里的不可见产地标记。
 * 使用不可见 Unicode 序列，避免把「⏳ 已提交给 DeepSeek Harness…」这类提示词留在
 * 用户看到的回答开头；同时仍能让桥接识别哪些助手消息由 DSH 产出，做增量上下文边界。
 * 旧版本留下的可见前缀由 LEGACY_DSH_ANSWER_MARKER / findDshAnswerMarker 兼容清理。
 */
const DSH_ANSWER_MARKER = '\u200B\u2063\u200B';
const LEGACY_DSH_ANSWER_MARKER = '⏳ 已提交给 DeepSeek Harness';

/** DSH 答案在 VS Code 转录里的双语可见标记：写入按当前语言（i18n.DSH_ANSWER_MARKERS 托管成对文案）。 */
function dshAnswerMarker() {
  return trPair(DSH_ANSWER_MARKERS);
}

/**
 * 在文本里定位产地标记（两种语言都认）。
 * 为什么两种都认：标记写进转录后还要在下一轮读回（剥占位前缀 / 判定 DSH 产出），
 * 而语言可能在两轮之间被切换、历史消息也可能是另一种语言写入的——只认当前语言会失配
 * （症状：占位前缀回传给 DSH、或边界判定找不到 DSH 的回答）。
 * @param {string} text
 * @returns {{index:number, length:number}|null} 没有标记返回 null
 */
function findDshAnswerMarker(text) {
  if (typeof text !== 'string') return null;
  const zh = text.indexOf(DSH_ANSWER_MARKERS.zh);
  if (zh >= 0) return { index: zh, length: DSH_ANSWER_MARKERS.zh.length };
  const en = text.indexOf(DSH_ANSWER_MARKERS.en);
  if (en >= 0) return { index: en, length: DSH_ANSWER_MARKERS.en.length };
  return null;
}

/**
 * 提取单条消息的原始文本（不做任何清洗），用于产地标记检测。
 * @param {any} m
 * @returns {string}
 */
function lmRawText(m) {
  if (!m) return '';
  let text = '';
  if (typeof m.content === 'string') {
    text = m.content;
  } else if (Array.isArray(m.content)) {
    text = m.content
      .map((p) => {
        if (!p) return '';
        if (typeof p === 'string') return p;
        if (typeof p.value === 'string') return p.value;
        if (typeof p.content === 'string') return p.content;
        if (typeof p.text === 'string') return p.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return text;
}

// DSH 会话 prompt 接受的图片媒体类型（见 dsh-attachment 的 ImageMediaType）。
const DSH_IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const DSH_IMAGE_MAX_BASE64_BYTES = 24 * 1024 * 1024;

function isLmImagePart(p) {
  if (!p || typeof p !== 'object') return false;
  const src = (p.value && typeof p.value === 'object') ? p.value : p;
  return typeof src.mimeType === 'string' && src.data != null;
}

function lmImageDataToBase64(data) {
  try {
    if (typeof data === 'string') return data; // 透传已经是 base64 的实现
    if (Buffer.isBuffer(data)) return data.toString('base64');
    if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64');
    if (data instanceof ArrayBuffer) return Buffer.from(data).toString('base64');
    if (Array.isArray(data)) return Buffer.from(data).toString('base64');
  } catch (_) { /* 非法二进制数据按无图片处理 */ }
  return '';
}

/**
 * 从单条 Copilot 模型消息中提取可转发给 DSH 的图片。
 * VS Code 模型协议的图片是 LanguageModelDataPart（mimeType + Uint8Array data）；
 * 这里同时兼容普通对象形态，便于测试和不同 VS Code 版本。
 * @param {any} m
 * @returns {{mediaType:string, base64:string, name?:string}[]}
 */
function lmImagesFromMessage(m) {
  if (!m || !Array.isArray(m.content)) return [];
  const out = [];
  for (const p of m.content) {
    if (!isLmImagePart(p)) continue;
    const src = (p.value && typeof p.value === 'object') ? p.value : p;
    let mediaType = String(src.mimeType || '').toLowerCase();
    if (mediaType === 'image/jpg') mediaType = 'image/jpeg';
    if (!DSH_IMAGE_MEDIA_TYPES.has(mediaType)) continue;
    const base64 = lmImageDataToBase64(src.data);
    if (!base64 || base64.length > DSH_IMAGE_MAX_BASE64_BYTES) continue;
    const name = typeof src.name === 'string' && src.name
      ? src.name
      : (typeof src.fileName === 'string' && src.fileName ? src.fileName : undefined);
    out.push(name ? { mediaType, base64, name } : { mediaType, base64 });
  }
  return out;
}

/**
 * 收集「当前这一轮」用户消息里的图片（从末尾回溯到上一条 assistant 为止）。
 * 之前轮次的图片已经在 DSH 会话中，无需重复提交；这也给去重签名提供图片内容哈希。
 * @param {any[]} messages
 * @returns {{mediaType:string, base64:string, name?:string}[]}
 */
function collectCurrentLmImages(messages) {
  const out = [];
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    const role = m && m.role;
    const isAssistant = role === 'assistant' || role === 2 || role === 'Assistant';
    if (isAssistant) break;
    const isUser = role === 'user' || role === 1 || role === 'User';
    if (!isUser) continue;
    out.unshift(...lmImagesFromMessage(m));
  }
  return out;
}

function lmImagesSignature(images) {
  if (!images || images.length === 0) return '';
  const h = crypto.createHash('sha1');
  for (const img of images) {
    h.update(img.mediaType || '');
    h.update(':');
    h.update(img.base64 || '');
    h.update('|');
  }
  return h.digest('hex').slice(0, 16);
}

function buildLmPromptContent(text, images) {
  const content = [{ type: 'text', text: String(text) }];
  for (const img of images || []) {
    const part = { type: 'image', mediaType: img.mediaType, data: img.base64 };
    if (img.name) part.name = img.name;
    content.push(part);
  }
  return content;
}

function isDshImageRejectedError(e) {
  const s = String((e && (e.message || e.code)) || e || '');
  return /session\/attachment-invalid|UNSUPPORTED_IMAGE_TYPE|image (?:type|.*not accepted)|attachment-invalid|mediaType/i.test(s);
}

function isMissingDshSessionError(e) {
  if (e && e.routeMissing) return false;
  const s = String((e && (e.message || e.code)) || e || '');
  return /session\/not-found|session\s+"[^"]+"\s+not found|session\s+not found|会话不存在|session\/archived|session\s+is archived/i.test(s);
}

/**
 * 判断一条消息是否为 DSH 自己产出的回答（带 ⏳ 产地标记的 assistant 消息）。
 * @param {any} m
 * @returns {boolean}
 */
function isDshProducedAnswer(m) {
  const role = m && m.role;
  const isAssistant = role === 'assistant' || role === 2 || role === 'Assistant';
  if (!isAssistant) return false;
  // 新答案用不可见标记；旧答案/旧版本可能用的是可见双语 ⏳ 前缀——两种都认。
  const raw = lmRawText(m);
  return raw.indexOf(DSH_ANSWER_MARKER) >= 0 || findDshAnswerMarker(raw) !== null;
}

/**
 * 找到 messages 里最后一条「DSH 已知」消息的下标（边界）。
 * - 主信号：最后一条带 ⏳ 产地标记的 assistant（DSH 自己流式产出的答案），最可靠；
 * - 辅信号（无标记时兜底）：lastUserText 对应的用户提问，紧邻其后的 assistant 即 DSH 同轮答案；
 * 找不到返回 -1。
 * 边界之后 = 切走期间其他模型的问答（外来段）+ 当前提问，是 DSH 唯一需要接收的增量。
 */
function findDshKnownBoundary(messages, lastUserText) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    if (isDshProducedAnswer(messages[i])) return i;
  }
  // 辅信号（无 ⏳ 标记时兜底）：从末尾扫描所有与 lastUserText 同文本的提问，
  // 取第一个「其后紧跟 assistant」的——支持用户重复提问同一文本的场景
  //（最后一次提问尚无答案，会被跳过，取上一组问答的答案为边界）。
  if (lastUserText) {
    for (let i = (messages || []).length - 1; i >= 0; i--) {
      const m = messages[i];
      const role = m && m.role;
      if (role !== 1 && role !== 'user' && role !== 'User') continue;
      const full = lmMessageText(m);
      if (!full.startsWith('用户：') || stripAttachSuffix(full.slice(3)) !== lastUserText) continue;
      for (let j = i + 1; j < (messages || []).length; j++) {
        const mm = messages[j];
        const r2 = mm && mm.role;
        const isUser = r2 === 'user' || r2 === 1 || r2 === 'User';
        const isAssistant = r2 === 'assistant' || r2 === 2 || r2 === 'Assistant';
        if (isAssistant) return j;
        if (isUser) break; // 答案被编辑/丢失 → 该组问答不完整，继续找更早的同文本提问
      }
    }
  }
  return -1;
}

/**
 * 把 VS Code 交给模型的消息列表序列化为纯对话文本。
 * @param {any[]} messages
 * @param {{markForeignAssistant?: boolean}} [opts] markForeignAssistant=true 时给外来 assistant 打产地标签
 * @returns {string}
 */
function serializeLmMessages(messages, opts) {
  const markForeign = !!(opts && opts.markForeignAssistant);
  const out = [];
  const emittedBlocks = new Set();
  for (const m of messages || []) {
    const s = lmMessageText(m);
    if (!s) continue;
    if (s.startsWith('【文件引用】')) {
      // 引用块消息：跨消息去重——VS Code 会把同一文件以 active file 与附件各传一次
      if (emittedBlocks.has(s)) continue;
      emittedBlocks.add(s);
      out.push(s);
      continue;
    }
    if (markForeign && s.startsWith('助手：')) {
      out.push('【Copilot 其他模型回答】' + s);
    } else {
      out.push(s);
    }
  }
  return out.join('\n\n');
}

/**
 * 给 DSH 的 prompt 文本：普通续聊只发干净的当前提问，不把「用户：」前缀塞进 DSH 会话；
 * 只有当增量/新会话需要带上历史或其他模型的回答时，才用一次明确的「历史上下文」包起来。
 * 这样 Copilot（上下文通道）与 DSH（会话展示）两边看到的问答都更干净。
 * @param {any[]} messages
 * @param {{markForeignAssistant?: boolean}} [opts]
 * @returns {string}
 */
function buildDshTaskText(messages, opts) {
  const markForeign = !!(opts && opts.markForeignAssistant);
  const blocks = [];
  for (const m of messages || []) {
    const s = lmMessageText(m);
    if (!s) continue;
    if (s.startsWith('用户：')) blocks.push({ role: 'user', text: s.slice(3) });
    else if (s.startsWith('助手：')) blocks.push({ role: 'assistant', text: s.slice(3) });
    else blocks.push({ role: 'context', text: s });
  }
  if (blocks.length === 0) return '';
  let current = null;
  if (blocks[blocks.length - 1].role === 'user') current = blocks.pop();
  // 常见续聊：只有当前用户问题 → 原样发送，去掉所有桥接标签。
  if (blocks.length === 0 && current) return current.text;
  // 只有文件引用/记忆等上下文块、没有历史助手回答：直接拼接，不额外包一层标题。
  if (!blocks.some((b) => b.role === 'assistant')) {
    const plain = blocks.map((b) => b.text);
    if (current) plain.push(current.text);
    return plain.join('\n\n');
  }
  const parts = [];
  if (blocks.length > 0) {
    parts.push('【历史对话上下文】');
    for (const b of blocks) {
      if (b.role === 'assistant') {
        parts.push((markForeign ? '【其他模型回答】\n' : '') + b.text);
      } else if (b.role === 'user') {
        parts.push('用户：\n' + b.text);
      } else {
        parts.push(b.text);
      }
    }
  }
  if (current) {
    parts.push(parts.length > 0 ? '【当前提问】\n' + current.text : current.text);
  }
  return parts.join('\n\n');
}

/**
 * 识别 VS Code 的 UI 辅助合成请求（进度文案/标题生成等），返回 { kind, count, scenario, titleSeed } 或 null。
 * 这些请求不是用户提问，不应转发给 DSH。
 * @param {any[]} messages
 * @returns {any|null}
 */
function detectSyntheticRequest(messages) {
  const q = lastLmUserText(messages);
  if (!q) return null;
  let m = q.match(/generate exactly (\d+) unique progress messages for the "([^"]+)" scenario/i);
  if (m) return { kind: 'progress', count: parseInt(m[1], 10) || 10, scenario: m[2] || 'task' };
  m = q.match(/write a brief title for the following request[:：]\s*([\s\S]*)/i);
  if (m) return { kind: 'title', titleSeed: (m[1] || '').trim() };
  if (/^Please generate/i.test(q) || /^Return only a JSON array/i.test(q)) {
    return { kind: 'generic' };
  }
  return null;
}

/**
 * 合成进度文案（VS Code 本地秒答那类请求的分步提示）。
 * 为什么是函数而不是顶层 const：`tr` 读的是当前语言，而语言要到 `activate()` 的
 * `applyLocale()` 才设置——顶层 const 在 require 时就把文案算死成中文了
 * （守卫 `findEagerLocaleEval` 专抓这种）。数组很小，每次调用重建开销可忽略。
 * @returns {Record<string, string[]>}
 */
function syntheticProgressTexts() {
  return {
    'edit code': [
      tr('正在读取文件…', 'Reading files…'),
      tr('正在分析代码结构…', 'Analyzing the code structure…'),
      tr('正在生成修改方案…', 'Drafting the change plan…'),
      tr('正在编辑文件…', 'Editing files…'),
      tr('正在校验修改…', 'Validating the changes…'),
      tr('正在应用更改…', 'Applying the changes…'),
      tr('正在检查语法…', 'Checking syntax…'),
      tr('正在运行测试…', 'Running tests…'),
      tr('正在复查结果…', 'Reviewing the results…'),
      tr('即将完成…', 'Almost done…')
    ],
    'generate code': [
      tr('正在理解需求…', 'Understanding the requirements…'),
      tr('正在设计结构…', 'Designing the structure…'),
      tr('正在生成代码…', 'Generating code…'),
      tr('正在组织模块…', 'Organizing modules…'),
      tr('正在补充细节…', 'Filling in details…'),
      tr('正在检查语法…', 'Checking syntax…'),
      tr('正在优化逻辑…', 'Optimizing the logic…'),
      tr('正在生成测试…', 'Writing tests…'),
      tr('正在复查结果…', 'Reviewing the results…'),
      tr('即将完成…', 'Almost done…')
    ]
  };
}

/**
 * 回放/等待 DSH 会话当前轮的回答到本次 provider 调用（去重场景专用）：
 * 同一提问被 VS Code 重复投递时，不新建会话、不重复提交 prompt，只把已有/正在产出的回答
 * 再流式给本调用，保证「裸提问」与「带上下文」两次调用都能拿到答案。
 */
/**
 * 从一条 DSH 会话事件里取出「要回写给 Copilot 的助手正文」。
 *
 * 两代协议：
 *  - DSH 0.2.x（当前）：`assistant/message`——每个 step 一条助手消息，正文在
 *    `data.message.content` 的 `text` 块里（`reasoning` / `tool-call` 块不外发）；
 *  - DSH 0.1.x（旧）：`assistant/chunk` 的 `text-delta` 增量，历史里则只有整块
 *    `block-end`（此时用整块文本，见 alreadyEmitted 语义）。
 *
 * 注意：0.2.x 起 DSH **不再发 `assistant/chunk`**，只认旧事件会让 Copilot 侧
 * 「任务已提交、却收不到任何回答」——这是 v0.8.48 之前版本的线上问题根因。
 * @param {any} event
 * @param {boolean} alreadyEmitted 本轮是否已经回写过正文（决定整块 block-end 是否要发）
 * @returns {{kind: 'message'|'delta', text: string} | null}
 */
function dshEventText(event, alreadyEmitted) {
  const e = event || {};
  const data = e.data || {};
  if (e.type === 'assistant/message') {
    const content = data.message && data.message.content;
    if (!Array.isArray(content)) return null;
    let text = '';
    for (const c of content) {
      if (c && c.type === 'text' && typeof c.text === 'string') text += c.text;
    }
    return text ? { kind: 'message', text } : null;
  }
  if (e.type === 'assistant/chunk' && data.chunk) {
    const c = data.chunk;
    if (c.type === 'block-end' && c.block && typeof c.block.text === 'string' && c.block.text.length > 0) {
      // 增量已经流过就不再重发整块（旧协议的历史回放里只有整块）。
      return alreadyEmitted ? null : { kind: 'message', text: c.block.text };
    }
    if (c.type === 'text-delta' && typeof c.text === 'string' && c.text.length > 0) {
      return { kind: 'delta', text: c.text };
    }
  }
  return null;
}

/**
 * 消费一批 DSH 会话事件：把助手正文回写给 Copilot，推进游标并报告轮是否结束。
 * 抽成纯函数（只依赖 progress.report）便于单测；实时轮询与历史回放共用同一套语义。
 * @param {any[]} events
 * @param {{lastSeq?: number, started?: boolean, emitted?: boolean}} state
 * @param {{report: (part: any) => void}} progress
 * @returns {{lastSeq: number, started: boolean, emitted: boolean, ended: boolean, endReason: any}}
 */
function applyDshEvents(events, state, progress) {
  const st = {
    lastSeq: (state && state.lastSeq) || 0,
    started: !!(state && state.started),
    emitted: !!(state && state.emitted),
    ended: false,
    endReason: undefined
  };
  for (const item of events || []) {
    const e = item && item.event ? item.event : item;
    if (!e || typeof e.seq !== 'number' || e.seq <= st.lastSeq) continue;
    st.lastSeq = e.seq;
    if (e.type === 'turn/start') {
      st.started = true; // 防御：错过 turn/start 也照常流式
      continue;
    }
    if (e.type === 'turn/end') {
      st.started = true; // 防御：即使错过 turn/start 也正常结束
      st.ended = true;
      st.endReason = e.data && e.data.reason;
      continue;
    }
    const piece = dshEventText(e, st.emitted);
    if (piece === null) continue;
    let text = piece.text;
    if (piece.kind === 'message') {
      // 整段消息去外层空白：DSH 多步回答/收尾换行不要以空行或尾随空白进入 Copilot 回答。
      text = text.trim();
      if (!text) continue;
    }
    st.started = true;
    // 同一个轮里多条助手消息之间补空行，避免正文粘连。
    const sep = piece.kind === 'message' && st.emitted ? '\n\n' : '';
    progress.report(makeTextPart(sep + text));
    st.emitted = true;
  }
  return st;
}

async function replayDshAnswer(base, sid, timeoutMs, progress, token) {
  const deadline = Date.now() + timeoutMs;
  let lastSeq = 0;
  let started = false;
  let emitted = false;
  try {
    const pre = await fetchSessionHistory(base, sid);
    const events = (pre && Array.isArray(pre.events)) ? pre.events : [];
    for (const item of events) {
      const e = item && item.event ? item.event : item;
      if (e && typeof e.seq === 'number' && e.type === 'turn/start') lastSeq = e.seq > 0 ? e.seq - 1 : 0;
    }
  } catch (_) { /* 拿不到起点就从 0 开始 */ }
  while (Date.now() < deadline) {
    if (token.isCancellationRequested) return;
    let hist;
    try {
      hist = await fetchSessionHistory(base, sid);
    } catch (_) { return; }
    const events = (hist && Array.isArray(hist.events)) ? hist.events : [];
    const res = applyDshEvents(events, { lastSeq, started, emitted }, progress);
    lastSeq = res.lastSeq;
    started = res.started;
    emitted = res.emitted;
    if (res.ended) {
      const reason = res.endReason;
      if (reason && reason.kind !== 'completed') {
        const errDesc = reason.error ? (reason.error.code + ': ' + reason.error.message) : reason.kind;
        progress.report(makeTextPart(tr('\n\n> ⚠️ DSH 任务未正常完成（{err}）。可到 DSH 面板查看。', '\n\n> ⚠️ The DSH task did not finish normally ({err}). Open the DSH panel for details.', { err: errDesc })));
      } else if (!res.emitted) {
        // 静默空回答是上一版最坑的故障形态（事件通道变了却看不出原因），这里明确提示。
        progress.report(makeTextPart(tr('> ⚠️ DSH 本轮没有产生可回写的正文（可能只执行了工具调用）。可到 DSH 面板查看完整执行过程。', '> ⚠️ DSH produced no writable text this round (it may have run tool calls only). Open the DSH panel for the full run.')));
      }
      return;
    }
    await sleep(1000);
  }
}

/**
 * dsh 语言模型提供方的请求处理。
 * @param {any[]} messages
 * @param {any} progress Progress<LanguageModelResponsePart>
 * @param {any} token CancellationToken
 * @returns {Promise<void>}
 */
async function handleDshModelRequest(model, messages, options, progress, token) {
  const base = await apiBase();
  // 解析模型选择：dsh-deepseek-* 固定映射 DeepSeek 官方模型；dsh 条目跟随 VS Code 配置
  const fixed = resolveDshModelSelection((model && model.id) || 'dsh');
  const provider = fixed ? fixed.provider : cfg().get('dshPanel.chatProvider', '');
  const chatModel = fixed ? fixed.model : cfg().get('dshPanel.chatModel', '');
  // 推理档位：VS Code 界面选择（options.modelConfiguration.reasoningEffort）优先，
  // 其次 dshPanel.dshReasoningEffort 配置兜底，最后跟随 DSH 默认。
  // 映射：none/off → off；low/high/max 直通（DSH 实测支持值）；其余忽略。
  const DSH_EFFORTS = ['off', 'low', 'high', 'max'];
  const EFFORT_MAP = { none: 'off', off: 'off', low: 'low', high: 'high', max: 'max' };
  const uiEffort = String((options && (options.modelConfiguration || {}).reasoningEffort) || (options && (options.configuration || {}).reasoningEffort) || '');
  let effort = uiEffort || String(cfg().get('dshPanel.dshReasoningEffort', '') || '');
  if (EFFORT_MAP[effort]) effort = EFFORT_MAP[effort];
  if (effort && !DSH_EFFORTS.includes(effort)) effort = ''; // 无效档位 → 跟随 DSH 默认
  const selectionKey = provider && chatModel ? (provider + '/' + chatModel + (effort ? '/' + effort : '')) : '';
  // 当前轮图片：DSH 模型支持视觉输入（图片会作为 DSH prompt 的 image part 转发）。
  // 纯图片提问没有可见文本，用占位文本保持会话映射和去重语义。
  const currentImages = collectCurrentLmImages(messages);
  const currentPrompt = lastLmUserText(messages) || (currentImages.length ? '[图片]' : '');
  // 提前并行定位当前聊天 sessionId（聊天文件名）：落盘有几秒竞态，
  // 提前开始轮询可把等待藏在 DSH 就绪检查之后，不拖慢首答。
  const sessionIdPromise = currentPrompt ? locateModelChatSessionId(currentPrompt, messages) : Promise.resolve(null);
  try {
    // 合成请求（VS Code UI 辅助）：本地秒答，不转发 DSH、不建 DSH 会话
    const synthetic = detectSyntheticRequest(messages);
    if (synthetic) {
      if (synthetic.kind === 'progress') {
        const texts = syntheticProgressTexts()[synthetic.scenario]
          || Array.from({ length: Math.min(synthetic.count, 10) },
            (_, i) => tr('正在处理（{i}/{n}）…', 'Processing ({i}/{n})…',
              { i: i + 1, n: Math.min(synthetic.count, 10) }));
        progress.report(makeTextPart(JSON.stringify(texts.slice(0, Math.min(synthetic.count, 10)))));
      } else if (synthetic.kind === 'title') {
        const title = (synthetic.titleSeed || tr('DeepSeek Harness 对话', 'DeepSeek Harness chat')).slice(0, 40);
        progress.report(makeTextPart(title));
      } else {
        progress.report(makeTextPart('[]'));
      }
      return;
    }
    const installed = await ensureDshInstalled();
    if (!installed) {
      progress.report(makeTextPart(tr('❌ 未检测到 DeepSeek Harness (dsh)。请安装 npm install -g @deepseek-ai/dsh，或打开 DSH 面板触发自动安装。', '❌ DeepSeek Harness (dsh) was not detected. Run npm install -g @deepseek-ai/dsh, or open the DSH panel to trigger the automatic install.')));
      return;
    }
    const running = await ensureRunningOnce();
    if (!running) {
      progress.report(makeTextPart(tr('❌ 无法连接 DSH 服务（{url}）。请打开 DSH 面板确认其已启动。', '❌ Cannot reach the DSH service ({url}). Open the DSH panel to confirm it is running.', { url: getUrl() })));
      return;
    }
    // 映射漂移自检（每次扩展会话一次，DSH 已确认可达）：模型改名后不再静默回落。
    checkDshModelDrift().catch(() => {});

    const fullConvText = serializeLmMessages(messages);
    const fullTaskText = buildDshTaskText(messages, {
      markForeignAssistant: cfg().get('dshPanel.markForeignAssistant', true)
    });

    // 调试捕获：把 VS Code 交给模型的消息结构原样落盘（排查序列化问题用）
    if (cfg().get('dshPanel.debugModelMessages', false)) {
      try {
        const debugDir = path.join(getWorkspaceDir(), '.dsh-debug');
        fs.mkdirSync(debugDir, { recursive: true });
        const dump = {
          ts: Date.now(),
          model: {
            id: model && model.id,
            vendor: model && model.vendor,
            family: model && model.family,
            version: model && model.version,
            name: model && model.name,
            modelKeys: model ? Object.keys(model) : []
          },
          options: {
            allKeys: options ? Object.keys(options) : [],
            shallow: (() => {
              const o = {};
              if (!options) return o;
              for (const k of Object.keys(options)) {
                try {
                  const v = options[k];
                  if (v === null || v === undefined) { o[k] = String(v); continue; }
                  if (typeof v === 'object') {
                    if (Array.isArray(v)) { o[k] = 'array[' + v.length + ']'; continue; }
                    o[k] = { keys: Object.keys(v), json: JSON.stringify(v).slice(0, 600) };
                  } else {
                    o[k] = String(v).slice(0, 300);
                  }
                } catch (e) { o[k] = '<unserializable>'; }
              }
              return o;
            })()
          },
          messages: (messages || []).map((m) => ({
            role: m.role,
            name: m.name,
            parts: Array.isArray(m.content)
              ? m.content.map((p) => {
                  if (p == null) return null;
                  const o = (typeof p === 'object' && p !== null) ? p : null;
                  return {
                    ctor: (o && o.constructor && o.constructor.name) || typeof p,
                    keys: o ? Object.keys(o) : [],
                    value: o && typeof o.value === 'string' ? o.value : undefined,
                    content: o && typeof o.content === 'string' ? o.content : undefined,
                    text: o && typeof o.text === 'string' ? o.text : undefined
                  };
                })
              : (typeof m.content === 'string' ? m.content : null)
          })),
          convText: fullConvText
        };
        fs.writeFileSync(path.join(debugDir, 'lm-messages-' + Date.now() + '.json'), JSON.stringify(dump, null, 2), 'utf8');
      } catch (e) {
        console.warn(tr('[DeepSeek Harness] 写模型消息调试文件失败：', '[DeepSeek Harness] Failed to write the model message debug file: '), e && e.message);
      }
    }

    // 聊天身份 → DSH 会话映射：直接以 Copilot 聊天文件名（sessionId）为键——
    // 每个聊天唯一且稳定，一聊天对应一个 DSH 会话；仅当请求迟迟未落盘（极罕见）
    // 才退到首问哈希兜底（仅供同题二次投递去重，转录校验防撞）。
    const workspacePath = getWorkspaceDir();
    const map = Object.assign({}, gContext.globalState.get(DSH_MODEL_MAP_KEY) || {});
    const diskId = await sessionIdPromise;
    const chatKey = diskId
      ? ('m-' + String(diskId))
      : ('m-' + crypto.createHash('sha1').update(firstLmQuestionText(messages) || currentPrompt || 'first').digest('hex').slice(0, 16));
    const FRESH_MS = 15 * 60 * 1000;
    const entryFresh = (e, ms) => e && typeof e.lastUsedAt === 'number' && (Date.now() - e.lastUsedAt) < (ms || FRESH_MS);
    let entry = map[chatKey];
    // 直接命中校验（防串线）：同一聊天的转录里必然还留着「上次已发提问」；
    // 找不到说明键撞车（别的聊天/旧聊天）→ 视作无条目（宁可新建，不可串线）。
    // 首轮（无上一个提问）无法用转录校验，只能靠「同题 + 60 秒内活跃」判定是否为
    // 同一提问的二次投递（VS Code 裸提问/带上下文两次调用相隔仅数秒）；
    // 超过 60 秒视为别的聊天撞题 → 新建会话。
    if (entry && entry.dshSessionId && entry.workspacePath === workspacePath) {
      const prevPrompt = prevLmUserText(messages);
      const isSameChat = prevPrompt
        ? findLmUserIndex(messages, entry.lastUserText) >= 0
        : (entry.lastUserText === currentPrompt && entryFresh(entry, 60 * 1000));
      if (!isSameChat) entry = null;
    }
    // 兜底找回：极少数「请求迟迟未落盘 → 上一轮走了哈希键、本轮才拿到 sessionId 键」的情况，
    // 在映射表里找回属于同一聊天的条目（sessionId 直接映射下的安全网）。
    if (!entry || !entry.dshSessionId || entry.workspacePath !== workspacePath) {
      const prevPrompt = prevLmUserText(messages);
      if (prevPrompt) {
        // 非首轮转录找回：在所有同工作区、15 分钟内活跃的条目里，找「记录的上个提问仍出现在
        // 当前转录中」的候选，优先选出现位置最靠后的（最接近当前提问 → 最可能是同一条对话）。
        // 注意不能锚定 prevPrompt：切到其它模型后，紧邻的上一个提问是别的模型答的，
        // 而条目记录的是最后一次 DSH 提问，两者未必相同（第二次切回时的断链根因）。
        let best = null;
        let bestIdx = -1;
        for (const k of Object.keys(map)) {
          const e = map[k];
          if (!e || !e.dshSessionId || e.workspacePath !== workspacePath || !entryFresh(e)) continue;
          const idx = findLmUserIndex(messages, e.lastUserText);
          if (idx >= 0 && idx > bestIdx) { best = e; bestIdx = idx; }
        }
        if (best) {
          entry = best;
          map[chatKey] = best; // 登记到当前键下，后续保持一致
        }
      } else {
        // 首轮：只允许 60 秒内的同题合并（VS Code 裸提问/带上下文两次调用相隔数秒）
        for (const k of Object.keys(map)) {
          const e = map[k];
          if (e && e.dshSessionId && e.workspacePath === workspacePath
            && e.lastUserText === currentPrompt && entryFresh(e, 60 * 1000)) {
            entry = e;
            map[chatKey] = e;
            break;
          }
        }
      }
    }
    // 当前提问（最后一条用户消息）的附件签名：引用变化说明带来了新文件，
    // 不属于「同一提问的重复投递」，必须放行发送（否则新拖的文件永远发不出去）。
    // 只取最后一条用户消息——裸提问/带上下文两次投递的 history 序列化可能不同，
    // 全对话拼接会误伤去重（此前 v0.8.30 的教训）。
    let currentAttachSig = currentImages.length ? ('|images:' + lmImagesSignature(currentImages)) : '';
    for (let i = (messages || []).length - 1; i >= 0; i--) {
      const mm = messages[i];
      const r2 = mm && mm.role;
      if (r2 !== 1 && r2 !== 'user' && r2 !== 'User') continue;
      const s = lmMessageText(mm);
      if (s) {
        const ai = s.indexOf('【文件引用】');
        if (ai >= 0) currentAttachSig = s.slice(ai);
        break;
      }
    }
    // 去重：VS Code 会把同一次提问投递两次（「裸提问」+「instructions+<prompt>提问」），
    // 归一化后 currentPrompt 相同且附件签名一致；此时若该会话已有进行中/已完成的同题
    // 轮（20 秒内），直接回放答案，避免 DSH 出现两个会话或同题重复提交。
    if (entry && entry.dshSessionId && entry.workspacePath === workspacePath
      && entry.lastUserText === currentPrompt
      && (entry.lastAttachSig || '') === currentAttachSig
      && (entry.pending || entry.completed)
      && entryFresh(entry, 20 * 1000)) {
      progress.report(makeTextPart(DSH_ANSWER_MARKER));
      await replayDshAnswer(base, entry.dshSessionId, Number(cfg().get('dshPanel.chatTimeoutMs', 900000)) || 900000, progress, token);
      return;
    }
    let sid = null;
    let taskText = fullTaskText;
    let isNewSession = false;
    if (entry && entry.dshSessionId && entry.workspacePath === workspacePath) {
      sid = entry.dshSessionId;
      // 增量（方案A）：定位最后一条「DSH 已知」消息的边界，只发其后的内容——
      // DSH 自己答过的轮次由 DSH 会话回放、不回传（省 token）；
      // 切走期间其他模型的问答（外来段）+ 当前提问是 DSH 唯一缺失的信息，补发并打产地标签。
      const boundary = findDshKnownBoundary(messages, entry.lastUserText);
      if (boundary >= 0) {
        const delta = buildDshTaskText((messages || []).slice(boundary + 1), { markForeignAssistant: cfg().get('dshPanel.markForeignAssistant', true) });
        if (delta.trim()) taskText = delta;
      } else {
        // 兜底：找不到产地标记（历史被编辑等）→ 退化为「上次已发提问之后」的增量
        const idx = findLmUserIndex(messages, entry.lastUserText);
        if (idx >= 0) {
          const delta = buildDshTaskText((messages || []).slice(idx + 1), { markForeignAssistant: cfg().get('dshPanel.markForeignAssistant', true) });
          if (delta.trim()) taskText = delta;
        }
      }
      // 模型/档位切换：与上次选择不一致时重新 selectModel（同一聊天保持同一 DSH 会话）
      if (selectionKey && entry.selection !== selectionKey) {
        try {
          await selectModelForSession(base, sid, provider, chatModel, effort);
          entry.selection = selectionKey;
        } catch (e) {
          // 会话已不存在时让后面的 session.prompt 走统一恢复流程，不在这里提前失败。
          if (!isMissingDshSessionError(e)) throw e;
        }
      }
      // 找不到上次提问（消息被编辑等）则用全量（重复但正确）
    } else {
      const createPayload = { cwd: workspacePath };
      const preset = cfg().get('dshPanel.chatAgentPreset', '');
      if (preset) createPayload.agentPreset = preset;
      const created = await dshRpc(base, 'session.create', createPayload, 20000);
      sid = created.sessionId;
      isNewSession = true;
      entry = { dshSessionId: sid, workspacePath, lastUserText: '', selection: '', pending: false, completed: false, lastUsedAt: Date.now() };
      map[chatKey] = entry;
      if (selectionKey) {
        await selectModelForSession(base, sid, provider, chatModel, effort);
        entry.selection = selectionKey;
      }
    }
    entry.lastUserText = currentPrompt;
    entry.lastAttachSig = currentAttachSig;
    entry.pending = true;
    entry.completed = false;
    entry.lastUsedAt = Date.now();
    await gContext.globalState.update(DSH_MODEL_MAP_KEY, map);
    if (!taskText.trim()) taskText = currentPrompt || '[图片]';
    // 先取事件游标（必须在提交任务之前，避免把 turn/start 一并吃掉导致流式判定失效）
    const timeoutMs = Number(cfg().get('dshPanel.chatTimeoutMs', 900000)) || 900000;
    const deadline = Date.now() + timeoutMs;
    let lastSeq = 0;
    let started = false;
    let emitted = false;
    try {
      const pre = await fetchSessionHistory(base, sid);
      const preEvents = (pre && Array.isArray(pre.events)) ? pre.events : [];
      for (const item of preEvents) {
        const e = item && item.event ? item.event : item;
        if (e && typeof e.seq === 'number' && e.seq > lastSeq) lastSeq = e.seq;
      }
    } catch (_) { /* 读不到游标从 0 开始 */ }

    let promptContent = buildLmPromptContent(taskText, currentImages);
    const submitPrompt = async (content) => {
      await dshRpc(base, 'session.prompt', {
        requestId: 'vscode-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex'),
        sessionId: sid,
        mode: 'queue',
        content
      }, 30000);
    };
    try {
      try {
        await submitPrompt(promptContent);
      } catch (imageErr) {
        if (currentImages.length > 0 && isDshImageRejectedError(imageErr)) {
          console.warn(tr('[DeepSeek Harness] DSH 拒绝图片输入，回退为纯文本发送：', '[DeepSeek Harness] DSH rejected image input; falling back to plain text: '), imageErr && imageErr.message);
          progress.report(makeTextPart(tr('⚠️ 当前 DSH 未能接收图片输入，已按纯文本发送。\n\n', '⚠️ The current DSH could not accept image input; it was sent as plain text.\n\n')));
          promptContent = buildLmPromptContent(tr('{task}\n\n[图片未能转发：{reason}]', '{task}\n\n[image failed to forward: {reason}]', {
            task: taskText,
            reason: imageErr && imageErr.message ? imageErr.message : tr('不支持的图片', 'unsupported image')
          }), []);
          await submitPrompt(promptContent);
        } else {
          throw imageErr;
        }
      }
    } catch (promptErr) {
      if (isMissingDshSessionError(promptErr) && !isNewSession) {
        console.warn(tr('[DeepSeek Harness] DSH 会话已不可用，自动新建并回放上下文：', '[DeepSeek Harness] DSH session unavailable; creating a new session and replaying context: '), promptErr && promptErr.message);
        const createPayload = { cwd: workspacePath };
        const preset = cfg().get('dshPanel.chatAgentPreset', '');
        if (preset) createPayload.agentPreset = preset;
        const created = await dshRpc(base, 'session.create', createPayload, 20000);
        const newSid = created && created.sessionId;
        if (!newSid) throw promptErr;
        sid = newSid;
        isNewSession = true;
        lastSeq = 0;
        started = false;
        emitted = false;
        entry.dshSessionId = newSid;
        entry.selection = '';
        entry.lastUserText = currentPrompt;
        entry.lastAttachSig = currentAttachSig;
        entry.pending = true;
        entry.completed = false;
        entry.lastUsedAt = Date.now();
        if (selectionKey) {
          try {
            await selectModelForSession(base, newSid, provider, chatModel, effort);
            entry.selection = selectionKey;
          } catch (_) { /* 模型选择失败不阻断会话恢复，按 DSH 默认模型运行 */ }
        }
        try { await gContext.globalState.update(DSH_MODEL_MAP_KEY, map); } catch (_) {}
        taskText = fullTaskText || taskText;
        promptContent = buildLmPromptContent(taskText, currentImages);
        await submitPrompt(promptContent);
        progress.report(makeTextPart(tr('⚠️ 原 DSH 会话已不可用，已自动创建新会话并回放本次上下文。\n\n', '⚠️ The original DSH session was unavailable; a new session was created and this context replayed.\n\n')));
      } else {
        throw promptErr;
      }
    }
    // 不再把「⏳ 已提交给 DeepSeek Harness…」写进用户回答；用不可见标记保留产地识别。
    progress.report(makeTextPart(DSH_ANSWER_MARKER));
    console.log(tr('[DeepSeek Harness] dsh 模型请求已提交，session=', '[DeepSeek Harness] dsh model request submitted, session=') + sid);

    while (Date.now() < deadline) {
      if (token.isCancellationRequested) {
        entry.pending = false;
        try { await gContext.globalState.update(DSH_MODEL_MAP_KEY, map); } catch (_) {}
        progress.report(makeTextPart(tr('\n\n> ⏹ 已停止等待。任务仍在 DSH 中运行，可到 DSH 面板查看。', '\n\n> ⏹ Stopped waiting. The task is still running in DSH; open the DSH panel for details.')));
        return;
      }
      let hist;
      try {
        hist = await fetchSessionHistory(base, sid);
      } catch (e) {
        entry.pending = false;
        try { await gContext.globalState.update(DSH_MODEL_MAP_KEY, map); } catch (_) {}
        progress.report(makeTextPart(tr('\n\n> ⚠️ 读取 DSH 任务状态失败：{msg}（任务可能仍在运行，可到 DSH 面板查看）', '\n\n> ⚠️ Failed to read the DSH task status: {msg} (the task may still be running; open the DSH panel for details)', { msg: e.message })));
        return;
      }
      const events = (hist && Array.isArray(hist.events)) ? hist.events : [];
      const res = applyDshEvents(events, { lastSeq, started, emitted }, progress);
      lastSeq = res.lastSeq;
      started = res.started;
      emitted = res.emitted;
      if (res.ended) {
        const reason = res.endReason;
        if (reason && reason.kind !== 'completed') {
          const errDesc = reason.error ? (reason.error.code + ': ' + reason.error.message) : reason.kind;
          progress.report(makeTextPart(tr('\n\n> ⚠️ DSH 任务未正常完成（{err}）。可到 DSH 面板查看。', '\n\n> ⚠️ The DSH task did not finish normally ({err}). Open the DSH panel for details.', { err: errDesc })));
        } else if (!res.emitted) {
          // 静默空回答是上一版最坑的故障形态（事件通道变了却看不出原因），这里明确提示。
          progress.report(makeTextPart(tr('> ⚠️ DSH 本轮没有产生可回写的正文（可能只执行了工具调用）。可到 DSH 面板查看完整执行过程。', '> ⚠️ DSH produced no writable text this round (it may have run tool calls only). Open the DSH panel for the full run.')));
        }
        console.log(tr('[DeepSeek Harness] dsh 模型请求完成', '[DeepSeek Harness] dsh model request finished'));
        entry.pending = false;
        entry.completed = true;
        try { await gContext.globalState.update(DSH_MODEL_MAP_KEY, map); } catch (_) {}
        return;
      }
      await sleep(1000);
    }
    entry.pending = false;
    try { await gContext.globalState.update(DSH_MODEL_MAP_KEY, map); } catch (_) {}
    progress.report(makeTextPart(tr('\n\n> ⏱ 超过等待上限（{min} 分钟）仍未完成。任务仍在 DSH 面板运行。', '\n\n> ⏱ Still not finished after the {min} minute wait limit. The task keeps running in the DSH panel.', { min: Math.round(timeoutMs / 60000) })));
  } catch (e) {
    progress.report(makeTextPart(tr('❌ DSH 模型执行出错：{msg}', '❌ DSH model run failed: {msg}', { msg: e && e.message ? e.message : String(e) })));
  }
}

/**
 * 解析 DSH 模型条目 → DeepSeek 官方固定选择；'dsh' 条目返回 null（跟随 VS Code 配置）。
 *
 * 与 DeepSeek 现役模型对齐（2026-09-10 API 变更，模型选择器里只保留现役条目）：
 *  - `deepseek-flash` = DeepSeek-V4.1-Flash（原生多模态），取代旧的 `deepseek-v4-flash`；
 *  - 旧名 `deepseek-v4-flash` / `deepseek-v4-flash-vision-exp` 官方仅保留兼容路由
 *    （请求由 V4.1-Flash 承接、按 Flash 计价），DSH 侧**不存在**这两个模型 id，
 *    对应条目已从选择器移除；这里仍解析这些历史 id，兼容老聊天/配置里留存的条目；
 *  - `deepseek-v4-pro` = DeepSeek-V4-Pro-0813，继续提供。
 * 映射值必须是 DSH `llm-deepseek` 配置里实际登记的模型 id——DSH 的
 * `session.selectModel` 会用 `llm.listModels` 校验，选不中的模型会报
 * `session/model-unavailable` 并回落到 DSH 默认模型（见 {@link checkDshModelDrift}）。
 * @param {string} modelId
 * @returns {{provider: string, model: string} | null}
 */
function resolveDshModelSelection(modelId) {
  if (modelId === 'dsh-deepseek-v4-pro') return { provider: 'deepseek-official', model: 'deepseek-v4-pro' };
  if (modelId === 'dsh-deepseek-flash') return { provider: 'deepseek-official', model: 'deepseek-flash' };
  // 历史条目 id（0.8.47 及更早的版本用过）：老会话/设置里可能还留着，继续指向同一模型。
  if (modelId === 'dsh-deepseek-v4-flash') return { provider: 'deepseek-official', model: 'deepseek-flash' };
  if (modelId === 'dsh-deepseek-v4-flash-vision-exp') return { provider: 'deepseek-official', model: 'deepseek-flash' };
  return null;
}

/**
 * 纯函数：把「条目 → DSH 模型」的映射与 DSH 模型目录的 groups
 * 比对，返回未在册的映射。抽出来便于单测（不依赖真实 DSH）。
 * @param {Array<{id: string, models: Array<{id: string}>}>} groups
 * @param {Array<{id: string}>} defs
 * @returns {Array<{entryId: string, provider: string, model: string}>}
 */
function findMissingDshModels(groups, defs) {
  const list = Array.isArray(groups) ? groups : [];
  const missing = [];
  for (const def of defs) {
    const sel = resolveDshModelSelection(def.id);
    if (sel === null) continue; // 'dsh' 条目跟随 DSH 设置，不固定模型
    const group = list.find((g) => g && g.id === sel.provider);
    const hit = group && Array.isArray(group.models) && group.models.some((m) => m && m.id === sel.model);
    if (!hit) missing.push({ entryId: def.id, provider: sel.provider, model: sel.model });
  }
  return missing;
}

/** 新版 DSH 由 models 提供目录；只在找不到新路由时回退，不掩盖认证/服务错误。 */
async function fetchDshModelCatalog(base) {
  const payload = { args: {} };
  let catalog;
  try {
    catalog = await dshRpc(base, 'models/catalog', payload, 15000);
  } catch (error) {
    if (!error?.routeMissing) throw error;
    catalog = await dshRpc(base, 'session/modelCatalog', payload, 15000);
  }
  if (!Array.isArray(catalog?.groups) || catalog.groups.some((group) => (
    !group || typeof group.id !== 'string' || !Array.isArray(group.models) ||
    group.models.some((model) => !model || typeof model.id !== 'string')
  ))) {
    throw new Error(tr('DSH 模型目录格式无效', 'Invalid DSH model catalog format'));
  }
  return catalog;
}

/**
 * 校验「VS Code 条目 → DSH 模型 id」的映射在 DSH 里真实存在（每次扩展会话最多一次）。
 *
 * 为什么需要：DSH 的 `session.selectModel` 校验失败时扩展会**静默**回落 DSH 默认模型，
 * 用户只在选择器里看到选项、却不知道实际跑的是别的模型（模型改名后就是这样翻车的）。
 * 这里在 DSH 可达时读一次模型目录（DSH Web 模型选择器的同一数据源），
 * 发现失配就明确告警，避免再次静默。
 * @returns {Promise<void>}
 */
async function checkDshModelDrift() {
  if (dshModelDriftChecked) return;
  try {
    if (!(await checkUrl(getUrl()))) return; // DSH 没在跑：本次不置位，下次提问再查
    const base = await apiBase();
    const catalog = await fetchDshModelCatalog(base);
    dshModelDriftChecked = true; // 拿到确定结论后才置位
    const groups = (catalog && catalog.groups) || [];
    const missing = findMissingDshModels(groups, buildDshModelDefs());
    if (missing.length === 0) return;
    const registered = groups
      .filter((g) => g && g.id === 'deepseek-official')
      .flatMap((g) => (g.models || []).map((m) => m.id));
    const text = tr('DSH 模型条目与 DSH 在册模型不一致：{list}。DSH 当前在册：{registered}。选中这些条目会静默回落 DSH 默认模型，请升级扩展或在 dshPanel.chatModel 里手动指定。',
      'DSH model entries do not match the models registered in DSH: {list}. Currently registered in DSH: {registered}. Selecting these entries silently falls back to the DSH default model; update the extension or set dshPanel.chatModel manually.',
      {
        list: missing.map((m) => m.entryId + ' → ' + m.provider + '/' + m.model).join(tr('；', '; ')),
        registered: registered.length ? registered.join(', ') : tr('（未配置 deepseek-official）', '(deepseek-official not configured)')
      });
    console.warn('[DeepSeek Harness] ' + text);
    vscode.window.showWarningMessage(text);
  } catch (e) {
    // 更老的 dsh 没有模型目录、或认证不可用：不打断对话（映射仍按现有约定工作）。
    dshModelDriftChecked = true;
  }
}

/**
 * 为 DSH 会话选择模型（含可选推理档位）；失败静默回退 DSH 默认。
 * @param {string} base
 * @param {string} sid
 * @param {string} provider
 * @param {string} chatModel
 * @param {string} effort
 * @returns {Promise<boolean>}
 */
async function selectModelForSession(base, sid, provider, chatModel, effort) {
  const payload = { sessionId: sid, provider, model: chatModel };
  if (effort) payload.reasoningEffort = effort;
  try {
    await dshRpc(base, 'session.selectModel', payload, 20000);
    return true;
  } catch (_) {
    return false; // 选择失败则用 DSH 默认模型/档位
  }
}

/**
 * VS Code 模型选择器里的 DSH 条目定义——只列 DeepSeek **现役**模型（退役模型不再出现，
 * 否则用户会选到一个 DSH 根本不认的条目并被静默回落）。
 *
 * 成本口径：DeepSeek 官网 Models & Pricing（2026-09 调价后的**峰值价**，每 1M tokens；
 * 非高峰时段为半价）。字段名对齐 vizards 的 toModelCostInfo。
 *
 * 为什么是函数而不是顶层 const（spec 023）：`detail` 是给用户看的说明，得按当前语言取，
 * 而顶层 const 在 require 时就求值、那时 `applyLocale()` 还没跑（守卫 `findEagerLocaleEval`
 * 专抓这种）。条目只有 3 条，每次调用重建开销可忽略；调用点在 activate 之后。
 * @returns {{id:string, name:string, detail:string, cost:Record<string,string>}[]}
 */
function buildDshModelDefs() {
  return [
    { id: 'dsh', name: 'DSH (DeepSeek Harness)',
      detail: tr('默认：跟随 DSH 设置模型 · 档位可配',
        'Default: follows the DSH settings model; effort level configurable'),
      imageInput: true,
      cost: { inputCost: '$0.3', outputCost: '$1.2', cacheCost: '$0.006' } },
    { id: 'dsh-deepseek-flash', name: 'DeepSeek-V4.1-Flash (DSH)',
      detail: tr('DSH 模型 id：deepseek-flash · 原生多模态（桥接转发当前轮图片）· 档位 off/low/high/max',
        'DSH model id: deepseek-flash; natively multimodal (the bridge forwards the current images); effort off/low/high/max'),
      imageInput: true,
      cost: { inputCost: '$0.3', outputCost: '$1.2', cacheCost: '$0.006' } },
    { id: 'dsh-deepseek-v4-pro', name: 'DeepSeek-V4-Pro (DSH)',
      detail: tr('DSH 模型 id：deepseek-v4-pro（V4-Pro-0813）· 档位 off/low/high/max',
        'DSH model id: deepseek-v4-pro (V4-Pro-0813); effort off/low/high/max'),
      imageInput: false,
      cost: { inputCost: '$1.32', outputCost: '$3.96', cacheCost: '$0.044' } }
  ];
}

/**
 * 注册 dsh 语言模型提供方（VS Code 1.94+，vscode.lm）。
 * @param {import('vscode').ExtensionContext} context
 */
function registerDshModelProvider(context) {
  if (!vscode.lm || typeof vscode.lm.registerLanguageModelChatProvider !== 'function') {
    console.warn(tr('[DeepSeek Harness] vscode.lm 不可用，跳过 dsh 语言模型提供方注册', '[DeepSeek Harness] vscode.lm is unavailable, skipping dsh language model provider registration'));
    return;
  }
  if (!cfg().get('dshPanel.enableDshModel', true)) return;
  try {
    // 关键（借鉴 vizards.deepseek-v4-for-copilot）：提供 onDidChangeLanguageModelChatInformation
    // 事件，并在注册后触发一次——VS Code 会缓存模型信息，若不触发变更事件，
    // 缓存里可能是不含 configurationSchema 的旧数据，导致「推理档位」UI 不渲染。
    const dshModelEmitter = new vscode.EventEmitter();
    // 与 vizards.deepseek-v4-for-copilot 对齐：VS Code 核心依据 provider 返回的
    // languageModelChatInformation 顶级字段渲染「推理档位」配置 pill。成本用合法货币串
    // （避免 '—' 这类非法值），reasoningEffort 属性带 group:'navigation'。
    const dshModelDefs = buildDshModelDefs();
    const dshReasoningEffortSchema = {
      type: 'string',
      title: tr('推理档位', 'Reasoning effort'),
      default: 'high',
      enum: ['none', 'low', 'high', 'max'],
      enumItemLabels: [tr('关闭（off）', 'Off'), tr('低', 'Low'), tr('高', 'High'), tr('最高', 'Max')],
      enumDescriptions: [
        tr('关闭推理（对应 DSH 档位 off）', 'Turn off reasoning (maps to the DSH effort off)'),
        tr('低档推理', 'Low reasoning effort'),
        tr('高档推理（DSH 默认档位）', 'High reasoning effort (the DSH default)'),
        tr('最高档推理', 'Max reasoning effort')
      ],
      group: 'navigation'
    };
    const provider = {
      onDidChangeLanguageModelChatInformation: dshModelEmitter.event,
      provideLanguageModelChatInformation(_options, _token) {
        const info = dshModelDefs.map((m) => ({
          id: m.id,
          name: m.name,
          family: 'dsh',
          version: '0.8.9',
          detail: m.detail,
          tooltip: tr('DeepSeek Harness：在工作区解析任务、执行工具后解答；模型与推理档位可配置',
            'DeepSeek Harness: resolves tasks and answers in the workspace after running tools; the model and reasoning effort are configurable'),
          // 上下文/输出上限对齐 DSH 侧实际模型配置（llm-deepseek：contextWindow 1000000、
          // maxTokens 393216）——VS Code 据此决定塞给 DSH 的历史长度，写小了会静默截断。
          maxInputTokens: 1000000,
          maxOutputTokens: 393216,
          // 门控字段（对齐 vizards：isBYOK/isUserSelectable 让模型可被选、可配置）
          isBYOK: true,
          isUserSelectable: true,
          // toolCalling 声明为 true：Agent 模式的模型选择器只列出支持工具的模型。
          // DSH 用自己的工具执行，VS Code 传入的工具（options.tools）一律忽略、不返回工具调用，无冲突。
          // 当前轮图片会作为 image part 转发给 DSH；每个模型按自己的输入模态声明。
          // 若某个旧版 DSH 不接受图片，请求会自动回退为纯文本并在回答中说明，不阻断对话。
          capabilities: { toolCalling: true, imageInput: m.imageInput !== false },
          // 成本信息（对齐 vizards toModelCostInfo 字段，用合法货币串以免核心解析异常）
          priceCategory: 'low',
          ...m.cost,
          // 模型配置 schema：让 VS Code 在模型选择器里显示「推理档位」下拉，
          // 用户选中值经 options.modelConfiguration.reasoningEffort 传回 provider。
          configurationSchema: { properties: { reasoningEffort: dshReasoningEffortSchema } }
        }));
        // 落盘实际返回的 provider info，便于确认 configurationSchema 是否传给 VS Code。
        try {
          const dbgDir = path.join(os.homedir(), '.dsh-debug');
          fs.mkdirSync(dbgDir, { recursive: true });
          fs.writeFileSync(path.join(dbgDir, 'provider-info.json'), JSON.stringify({ ts: Date.now(), models: info }, null, 2), 'utf8');
        } catch (_) { /* 忽略 */ }
        return info;
      },
      provideLanguageModelChatResponse(model, messages, options, progress, token) {
        return handleDshModelRequest(model, messages, options, progress, token);
      },
      provideTokenCount(_model, text, _token) {
        const s = typeof text === 'string' ? text : (text && text.value ? text.value : '');
        return Promise.resolve(Math.max(1, Math.ceil(String(s).length / 3)));
      }
    };
    context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider('dsh', provider));
    // ① 激活 Copilot Chat（若已安装），确保模型信息的实时监听器存在；
    // ② 多次触发变更事件 + 主动 selectChatModels 强制重查，覆盖核心/聊天扩展的模型缓存。
    try {
      const copilotChat = vscode.extensions.getExtension('github.copilot-chat');
      if (copilotChat) {
        copilotChat.activate().then(() => {
          setTimeout(() => { try { dshModelEmitter.fire(); } catch (_) { /* 已释放则忽略 */ } }, 50);
        }).catch(() => { /* 无监听器则忽略 */ });
      }
    } catch (_) { /* 未安装或无监听器则忽略 */ }
    [300, 1200, 3000, 6000].forEach((ms) => {
      setTimeout(() => { try { dshModelEmitter.fire(); } catch (_) { /* 已释放则忽略 */ } }, ms);
    });
    setTimeout(() => { try { vscode.lm.selectChatModels({ vendor: 'dsh' }).catch(() => {}); } catch (_) { /* 忽略 */ } }, 700);
    context.subscriptions.push(dshModelEmitter);
    dshModelProviderRegistered = true;
    console.log(tr('[DeepSeek Harness] dsh 语言模型提供方已注册（模型选择器可见），已触发模型信息刷新', '[DeepSeek Harness] dsh language model provider registered (visible in the model picker) and the model information refresh was triggered'));
  } catch (e) {
    console.error(tr('[DeepSeek Harness] 注册 dsh 语言模型提供方失败：', '[DeepSeek Harness] Failed to register the dsh language model provider: '), e);
  }
}

/**
 * 诊断：列出 VS Code 语言模型注册表里的模型及其 metadata（含 configurationSchema 是否存在），
 * 与 vizards（vendor=deepseek）对比，用于定位「推理档位」UI 不渲染的原因。
 */
async function diagnoseModels() {
  // 固定输出到用户主目录（不依赖当前工作区，保证一定可找到）
  const debugDir = path.join(os.homedir(), '.dsh-debug');
  try {
    fs.mkdirSync(debugDir, { recursive: true });
    const all = await vscode.lm.selectChatModels();
    const vendors = {};
    for (const m of all || []) {
      const obj = m;
      const vendor = String(obj.vendor || '?');
      vendors[vendor] = vendors[vendor] || [];
      const meta = obj.metadata !== undefined ? obj.metadata : null;
      vendors[vendor].push({
        id: obj.id,
        name: obj.name,
        family: obj.family,
        version: obj.version,
        maxInputTokens: obj.maxInputTokens,
        maxOutputTokens: obj.maxOutputTokens,
        priceCategory: obj.priceCategory,
        category: obj.category,
        inputCost: obj.inputCost,
        outputCost: obj.outputCost,
        cacheCost: obj.cacheCost,
        capabilities: obj.capabilities,
        isUserSelectable: obj.isUserSelectable,
        isBYOK: obj.isBYOK,
        hasConfigSchema: !!(meta && meta.configurationSchema),
        metaKeys: meta ? Object.keys(meta) : [],
        metaPreview: meta ? JSON.stringify(meta).slice(0, 500) : null,
        objKeys: Object.keys(obj)
      });
    }
    const file = path.join(debugDir, 'models-diagnose.json');
    fs.writeFileSync(file, JSON.stringify({ ts: Date.now(), vendors }, null, 2), 'utf8');
    vscode.window.showInformationMessage(tr('模型注册表诊断已写入：', 'Model registry diagnostics written to: ') + file);
  } catch (e) {
    vscode.window.showErrorMessage(tr('诊断失败：', 'Diagnosis failed: ') + (e && e.message ? e.message : String(e)));
  }
}

/**
 * 「DSH 状态」诊断命令：报告模型提供方注册情况、DSH 连通性与当前模型配置。
 */
async function showChatStatus() {
  const reachable = await checkUrl(getUrl());
  const provider = cfg().get('dshPanel.chatProvider', '');
  const model = cfg().get('dshPanel.chatModel', '');
  const effort = cfg().get('dshPanel.dshReasoningEffort', '');
  const lines = [
    tr('DeepSeek Harness DSH 状态', 'DeepSeek Harness DSH status'),
    tr('DSH 服务可达: ', 'DSH service reachable: ') + (reachable ? tr('是 (', 'yes (') + getUrl() + ')' : tr('否', 'no')),
    tr('Web 认证: ', 'Web auth: ') + (await authStatusText()),
    tr('dsh 语言模型提供方: ', 'dsh language model provider: ') + (dshModelProviderRegistered ? tr('已注册（模型选择器可见）', 'registered (visible in the model picker)') : tr('未注册', 'not registered')),
    tr('模型配置: provider=', 'Model config: provider=') + (provider || tr('(跟随 DSH 默认)', '(follows the DSH default)')) + ' / model=' + (model || tr('(跟随 DSH 默认)', '(follows the DSH default)')),
    tr('推理档位: ', 'Reasoning effort: ') + (effort || tr('(跟随 DSH 默认)', '(follows the DSH default)')),
    tr('已映射聊天数: ', 'Mapped chats: ') + Object.keys(gContext.globalState.get(DSH_MODEL_MAP_KEY) || {}).length
  ];
  vscode.window.showInformationMessage(lines.join('\n'), { modal: false });
}

/**
 * 生成认证状态的诊断文本（「DSH 状态」命令用）。
 * @returns {Promise<string>}
 */
async function authStatusText() {
  const proxy = await ensureAuthProxy();
  if (!proxy) {
    return tr('未启用受管认证代理（目标非回环地址，或远程场景已在设置中关闭），面板走直连',
      'Managed auth proxy is not enabled (the target is not a loopback address, or remote mode is turned off in settings), so the panel connects directly');
  }
  const s = proxy.status();
  const mode = s.remoteMode ? tr('远程模式', 'remote mode') : tr('本地模式', 'local mode');
  if (proxy.hasCookieForBase()) {
    return tr('已认证（{mode}受管代理 {proxy}）', 'authenticated ({mode} via managed proxy {proxy})', { mode, proxy: s.proxy });
  }
  if (!s.tokenKnown) {
    return tr('未认证（尚未捕获 dsh 启动令牌；若 dsh 正在运行且返回 401，请重启 dsh web 由扩展接管）',
      'Not authenticated (the dsh startup token has not been captured yet; if dsh is running and returns 401, restart dsh web so the extension can take over)');
  }
  return tr('令牌已捕获，Cookie 换发中/失败（{mode}受管代理 {proxy}）',
    'Token captured; cookie refresh in progress or failed ({mode} via managed proxy {proxy})', { mode, proxy: s.proxy });
}

/**
 * 应用界面显示语言（spec 023）：`dshPanel.locale`（zh|en 覆盖）> `vscode.env.language`
 * （zh* → 中文，其它 → 英文）> 未知（测试桩没有 env.language）→ 中文。
 * 防御式读取：个别测试桩连 `vscode.env` 都没有。
 */
/**
 * 「清单语言」与「运行时语言」是否被拧开、值得提示一次（spec 023 补充）。
 *
 * 命令菜单 / 命令面板标题 / 设置页说明来自**扩展清单**，由 VS Code 在加载时按**显示语言**
 * 从 `package.nls*.json` 解析——没有「按扩展设置在运行时换语言」的口子；
 * `dshPanel.locale` 只决定**运行时提示**（通知/状态栏/面板 HTML）。
 * 两者不一致时用户会看到中英混排，误以为是 bug，所以提示一次并给出切换显示语言的指引。
 *
 * @param {string} displayLanguage `vscode.env.language`
 * @param {string} setting `dshPanel.locale`（auto / zh / en / 非法值）
 * @returns {boolean} 需要提示
 */
function localeSplitWorthNotifying(displayLanguage, setting) {
  // auto 下运行时与清单同源（都跟显示语言），拧不开
  if (setting !== 'zh' && setting !== 'en') return false;
  const displayIsZh = typeof displayLanguage === 'string' && displayLanguage.toLowerCase().indexOf('zh') === 0;
  // 清单只发了中/英两份：zh-* 命中中文，其它显示语言一律回落英文（package.nls.json）
  return (displayIsZh ? 'zh' : 'en') !== setting;
}

/** 清单语言 ≠ 运行时语言的提示只发一次（每个扩展会话）。 */
let localeSplitNotified = false;

function applyLocale() {
  let setting = 'auto';
  try {
    const cfg = vscode.workspace.getConfiguration('dshPanel');
    if (cfg && typeof cfg.get === 'function') setting = cfg.get('locale', 'auto');
  } catch (e) { /* 配置不可用：按 auto 处理 */ }
  const lang = vscode.env && typeof vscode.env.language === 'string' ? vscode.env.language : undefined;
  setLocale(resolveLocale(lang, setting));
  if (!localeSplitNotified && localeSplitWorthNotifying(lang, setting)) {
    localeSplitNotified = true;
    if (vscode.window && typeof vscode.window.showInformationMessage === 'function') {
      vscode.window.showInformationMessage(tr(
        '命令菜单与设置说明跟随 VS Code 显示语言（当前 {display}），与 dshPanel.locale={locale} 指定的界面提示语言不同，会中英混排；要用「Configure Display Language」把显示语言切过去统一，或把 dshPanel.locale 改回 auto。',
        'Command menus and settings descriptions follow the VS Code display language ({display}), which differs from the interface language set by dshPanel.locale={locale}, so the two will be mixed. Run Configure Display Language to unify them, or set dshPanel.locale back to auto.',
        { display: typeof lang === 'string' && lang !== '' ? lang : 'unknown', locale: setting }
      ));
    }
  }
}

function activate(context) {
  gContext = context;
  applyLocale();
  registerDshModelProvider(context);

  // 「聚焦 DSH 输入框」的默认键位开关：只影响 when 上下文（键位是否生效），不影响命令本身。
  syncFocusInputContext();
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration(FOCUS_INPUT_KEY)) syncFocusInputContext();
    if (e.affectsConfiguration(DEBUG_LOG_KEY)) onDebugLogSettingChanged();
    // 语言热切换（spec 023 AC-7）：改完下一条提示即按新语言。
    if (e.affectsConfiguration(LOCALE_KEY)) applyLocale();
  }));
  debugLog('activate', 'version=' + ((context && context.extension && context.extension.packageJSON
    && context.extension.packageJSON.version) || '?') + ' log=' + debugLogPath());
  debugLog('env', sidebarDiagEnvLine());

  const provider = {
    resolveWebviewView(view) {
      activeView = view;
      view.title = 'DeepSeek Harness';

      view.webview.options = {
        enableScripts: true
      };

      render(view);

      // DSH 页面（iframe）内的外链/登录链接由 dsh-vscode-open-external 插件通过
      // postMessage 逐级转发到这里，按 dshPanel.externalLinkAction 打开。
      view.webview.onDidReceiveMessage((m) => handleWebviewMessage(m, view.webview));

      const cfgSub = vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(FORWARD_MAP_KEY) || e.affectsConfiguration(FORWARD_KEYS_KEY) || e.affectsConfiguration(FOCUS_RELEASE_KEY)) {
          // 快捷键转发：只推消息换表，不重载 iframe（DSH 对话与输入不丢）。
          pushForwardKeysConfig();
          if (e.affectsConfiguration(FORWARD_KEYS_KEY) && shouldForwardVSCodeKeys()) {
            // 从关闭重新打开时补装插件（装上仍需重启 dsh web 才会加载）。
            ensureDshPlugins().catch(() => {});
          }
        } else if (e.affectsConfiguration(SIDEBAR_POLICY_KEY)) {
          // 侧栏策略单独处理：只推消息重算，不重载 iframe。
          applySidebarPolicyChange();
        } else if (e.affectsConfiguration(EXTERNAL_LINK_ACTION_KEY)) {
          // 外链点击开关：只推消息并重发 ack，不重载 iframe（对话与输入不丢）。
          pushExternalLinksConfig();
        } else if (e.affectsConfiguration('dshPanel')) {
          render(view);
        } else if (e.affectsConfiguration('editor.fontSize')) {
          // 仅字号变化时不重载 iframe（避免打断当前对话），只推送新的缩放值。
          view.webview.postMessage({ type: 'dsh-font-scale', scale: getFontScale() });
        }
      });

      view.onDidDispose(() => {
        cfgSub.dispose();
        if (activeView === view) {
          activeView = null;
        }
      });
    }
  };

  const viewSub = vscode.window.registerWebviewViewProvider(VIEW_ID, provider, {
    webviewOptions: { retainContextWhenHidden: true }
  });

  // 编辑器标签页模式：在编辑器区域以标签页打开 DSH（页面宽度最大化、可右键 Pin 住）。
  // 复用侧边栏的渲染与消息逻辑，单例：已打开则聚焦，未打开则新建。
  const openInTabCmd = vscode.commands.registerCommand('dshPanel.openInTab', async () => {
    if (activeTab) {
      activeTab.reveal();
      return;
    }
    // 在当前活跃编辑器所在的列打开（不另开一栏）；无活跃编辑器时用第一列。
    const column = (vscode.window.activeTextEditor && vscode.window.activeTextEditor.viewColumn) || vscode.ViewColumn.One;
    const panel = vscode.window.createWebviewPanel(
      'dsh.tab',
      'DeepSeek Harness',
      column,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    activeTab = panel;
    // 标签页接管 DSH：侧边栏若已打开则改为占位，避免双 webview 同时加载 DSH 互斥。
    if (activeView) {
      activeView.description = tr('在标签页中打开', 'Opened in a tab');
      activeView.webview.html = buildSuspendedHtml();
    }
    let disposed = false;
    const reloadTab = async () => {
      if (disposed) return;
      panel.webview.html = buildLoadingHtml();
      try {
        const r = await preparePanelHtml(true);
        if (disposed) return;
        panel.webview.html = r.ok ? r.html : buildErrorHtml(r.reason);
      } catch (e) {
        if (disposed) return;
        console.error(tr('[DeepSeek Harness] 标签页渲染失败：', '[DeepSeek Harness] Tab render failed: '), e);
        panel.webview.html = buildErrorHtml(tr('标签页渲染失败：', 'Tab render failed: ') + (e && e.message ? e.message : String(e)));
      }
    };
    tabReloadFn = reloadTab;

    const cfgSub = vscode.workspace.onDidChangeConfiguration((e) => {
      if (disposed) return;
      if (e.affectsConfiguration(FORWARD_MAP_KEY) || e.affectsConfiguration(FORWARD_KEYS_KEY) || e.affectsConfiguration(FOCUS_RELEASE_KEY)) {
        // 快捷键转发：只推消息换表，不重载 iframe（DSH 对话与输入不丢）。
        pushForwardKeysConfig();
        if (e.affectsConfiguration(FORWARD_KEYS_KEY) && shouldForwardVSCodeKeys()) {
          ensureDshPlugins().catch(() => {});
        }
      } else if (e.affectsConfiguration(SIDEBAR_POLICY_KEY)) {
        applySidebarPolicyChange();
      } else if (e.affectsConfiguration(EXTERNAL_LINK_ACTION_KEY)) {
        // 外链点击开关：只推消息并重发 ack，不重载 iframe（对话与输入不丢）。
        pushExternalLinksConfig();
      } else if (e.affectsConfiguration('dshPanel')) {
        reloadTab();
      } else if (e.affectsConfiguration('editor.fontSize')) {
        // 仅字号变化时不重载 iframe（避免打断当前对话），只推送新的缩放值。
        panel.webview.postMessage({ type: 'dsh-font-scale', scale: getFontScale() });
      }
    });

    panel.onDidDispose(() => {
      disposed = true;
      cfgSub.dispose();
      if (activeTab === panel) activeTab = null;
      if (tabReloadFn === reloadTab) tabReloadFn = null;
      // 标签页关闭后，恢复侧边栏（若侧边栏仍存在）。
      if (activeView) {
        render(activeView);
      }
    });
    panel.webview.onDidReceiveMessage((m) => handleWebviewMessage(m, panel.webview));

    await reloadTab();
  });

  const refreshCmd = vscode.commands.registerCommand('dshPanel.refresh', () => {
    if (activeView) {
      // 始终重载面板页面：render 会重建 iframe 重新加载 DSH Web GUI；
      // 服务在线时 ensureRunningOnce 仅复用不重启，不影响 dsh web 进程与运行中的任务。
      render(activeView);
    } else {
      vscode.window.showInformationMessage(tr('DeepSeek Harness 面板尚未打开，请先点击侧边栏图标。', 'The DeepSeek Harness panel is not open yet. Click the sidebar icon first.'));
    }
  });

  const openBrowserCmd = vscode.commands.registerCommand('dshPanel.openInBrowser', async () => {
    vscode.env.openExternal(vscode.Uri.parse(await resolveBrowserUrl()));
  });

  // 复制 DSH 链接（spec 024）：标题栏图标（view/title，紧跟「在浏览器中打开」）与
  // 命令面板共用 copyDshLinkCmd；不依赖面板是否打开（地址解析全在宿主侧）。
  const copyLinkCmd = vscode.commands.registerCommand('dshPanel.copyLink', () => copyDshLinkCmd());

  const restartCmd = vscode.commands.registerCommand('dshPanel.restart', async () => {
    if (!activeView) {
      vscode.window.showInformationMessage(tr('DeepSeek Harness 面板尚未打开，请先点击侧边栏图标。', 'The DeepSeek Harness panel is not open yet. Click the sidebar icon first.'));
      return;
    }
    const view = activeView;

    // dsh 正在运行、且不是本窗口启动时，重启会中断其他窗口的任务，先征得确认。
    // dsh 未运行、或本就是本窗口启动时，无需确认直接重启/启动。
    const running = await checkUrl(getUrl());
    if (running && !managedChild) {
      const RESTART = tr('重启', 'Restart');
      const choice = await vscode.window.showWarningMessage(
        tr('当前 dsh web 不是由本窗口启动的，重启会中断所有正在使用它的窗口及其任务。确定要重启吗？',
          'The current dsh web was not started by this window; restarting will interrupt every window and task using it. Restart now?'),
        { modal: true },
        RESTART
      );
      if (choice !== RESTART) {
        return;
      }
    }

    view.description = tr('正在重启', 'Restarting');
    view.webview.html = buildLoadingHtml();

    const installed = await ensureDshInstalled();
    if (activeView !== view) return;
    if (!installed) {
      view.description = tr('未安装 dsh', 'dsh not installed');
      view.webview.html = buildErrorHtml(tr('未检测到 DeepSeek Harness (dsh)，无法重启。请先安装后重试。',
        'DeepSeek Harness (dsh) was not detected, so it cannot be restarted. Install it first, then try again.'));
      return;
    }

    const ok = await restartDsh();
    if (activeView !== view) return;
    if (ok) {
      registerWorkspace().catch(() => {});
      const target = await resolvePanelTarget(false);
      if (activeView !== view) return;
      if (target.unauthorized) {
        maybeGuideAuth(false);
        view.description = tr('等待认证', 'Waiting for authentication');
        view.webview.html = buildErrorHtml(tr('dsh web 需要浏览器认证，且当前实例无法静默认证。请查看通知提示完成接管或粘贴认证链接。',
          'dsh web requires browser authentication and the current instance cannot authenticate silently. Check the notification to complete the takeover, or paste the authentication link.'));
        return;
      }
      if (target.forwardFailed) {
        view.description = tr('无法加载', 'Cannot load');
        view.webview.html = buildErrorHtml(target.reason);
        return;
      }
      view.description = dshConnectionHint(getUrl());
      try {
        view.webview.html = buildIframeHtml(target.displayUrl, getFontScale(), fileLinkAction(), sidebarUiState(), workspacePinPath());
      } catch (e) {
        view.description = tr('无法加载', 'Cannot load');
        view.webview.html = buildErrorHtml(e.message);
      }
    } else {
      view.description = tr('重启失败', 'Restart failed');
      view.webview.html = buildErrorHtml(tr('重启 dsh web 后仍无法连接，请确认端口未被占用或 dsh 可正常启动。',
        'Still cannot connect after restarting dsh web. Make sure the port is not in use and that dsh can start normally.'));
    }
  });

  // VS Code 切换工作区（文件夹）时，把新工作区也注册进 DSH 列表。
  const wsSub = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    registerWorkspace().catch(() => {});
  });

  // 发送选中内容到 DSH 对话框
  const sendSelectionCmd = vscode.commands.registerCommand('dsh.sendSelection', async () => {
    const editor = vscode.window.activeTextEditor;
    // 发送目标：优先编辑器标签页，其次侧边栏面板。
    const target = activeTab || activeView;
    if (!editor || !target) {
      vscode.window.showWarningMessage(tr('请先打开 DeepSeek Harness 面板或标签页并选中代码',
        'Open the DeepSeek Harness panel or tab first and select some code'));
      return;
    }
    const selection = editor.selection;
    if (selection.isEmpty) {
      vscode.window.showWarningMessage(tr('请先选中代码片段', 'Select a code snippet first'));
      return;
    }
    const document = editor.document;
    const selectedText = document.getText(selection);
    const filePath = document.uri.fsPath;
    const startLine = selection.start.line + 1;
    const endLine = selection.end.line + 1;
    
    const ok = await target.webview.postMessage({
      type: 'insert-selection',
      filePath: filePath,
      startLine: startLine,
      endLine: endLine,
      content: selectedText,
      language: document.languageId
    });

    if (ok) {
      vscode.window.showInformationMessage(tr('已发送选中内容到 DSH，等待面板转发…',
        'Selection sent to DSH; waiting for the panel to forward it...'));
    } else {
      vscode.window.showErrorMessage(tr('发送失败：DSH 面板 webview 未就绪，请先打开面板并等待加载完成',
        'Send failed: the DSH panel webview is not ready. Open the panel and wait for it to finish loading.'));
    }
  });

  const diagnoseModelsCmd = vscode.commands.registerCommand('dshPanel.diagnoseModels', () => {
    diagnoseModels().catch((e) => vscode.window.showErrorMessage(tr('诊断失败：', 'Diagnosis failed: ') + (e && e.message ? e.message : String(e))));
  });

  const chatStatusCmd = vscode.commands.registerCommand('dshPanel.chatStatus', () => {
    showChatStatus().catch((e) => vscode.window.showErrorMessage(tr('检查 DSH 状态失败：', 'Failed to check DSH status: ') + (e && e.message ? e.message : String(e))));
  });

  // 查看/编辑面板内转发的 VS Code 快捷键（spec 008）：四分组清单 + 添加 / 禁用 / 导出。
  const keyStatusCmd = vscode.commands.registerCommand('dshPanel.keyStatus', () => {
    showKeyStatus().catch((e) => vscode.window.showErrorMessage(tr('查看快捷键转发失败：', 'Failed to view keybinding forwarding: ') + (e && e.message ? e.message : String(e))));
  });

  // 从编辑器一键跳回 DSH 输入框（008 的反向环路；F6 出去后用它回来）。
  const focusInputCmd = vscode.commands.registerCommand('dshPanel.focusInput', () => {
    focusDshInput().catch((e) => vscode.window.showErrorMessage(tr('聚焦 DSH 输入框失败：', 'Failed to focus the DSH input box: ') + (e && e.message ? e.message : String(e))));
  });

  // 切换 DSH 侧栏显示：与面板顶部按钮等价，供命令面板 / 快捷键使用。
  const toggleDshSidebarCmd = vscode.commands.registerCommand('dshPanel.toggleDshSidebar', () => {
    const target = activeTab || activeView;
    if (!target) {
      vscode.window.showInformationMessage(tr('DeepSeek Harness 面板尚未打开，请先点击侧边栏图标。', 'The DeepSeek Harness panel is not open yet. Click the sidebar icon first.'));
      return;
    }
    try {
      target.webview.postMessage({ type: 'dsh-sidebar-toggle' });
    } catch { /* 面板已销毁：忽略 */ }
  });

  const resetChatCmd = vscode.commands.registerCommand('dshPanel.resetChatMapping', async () => {
    if (gContext) {
      await gContext.globalState.update(DSH_MODEL_MAP_KEY, {});
    }
    vscode.window.showInformationMessage(tr('已重置 DSH 会话映射：下次提问将创建新的 DSH 会话。',
      'DSH session mapping reset: the next prompt will create a new DSH session.'));
  });

  // 导出侧栏抖动诊断（spec 016）：页面 + 中继两侧时间线写输出面板「DeepSeek Harness」。
  const diagnoseSidebarCmdReg = vscode.commands.registerCommand('dshPanel.diagnoseSidebar', () => {
    diagnoseSidebarCmd();
  });
  // 打开调试日志文件（spec 018）：未开启/未生成时给开启指引，不静默。
  const openDebugLogCmd = vscode.commands.registerCommand('dshPanel.openDebugLog', () => openDebugLog());

  context.subscriptions.push(viewSub, openInTabCmd, refreshCmd, openBrowserCmd, copyLinkCmd, restartCmd, wsSub, sendSelectionCmd, chatStatusCmd, diagnoseModelsCmd, resetChatCmd, toggleDshSidebarCmd, diagnoseSidebarCmdReg, openDebugLogCmd);
}

function deactivate() {
  // 扩展停用时，按配置决定是否结束由本扩展启动的 dsh 进程。
  const killOnDispose = cfg().get('dshPanel.killOnDispose', true);
  if (killOnDispose && managedChild) {
    killTree(managedChild);
    managedChild = null;
  }
  // 关闭受管认证代理（令牌已缓存进 globalState，下次启动可无感复用）。
  if (authProxy) {
    const p = authProxy;
    authProxy = null;
    p.close().catch(() => {});
  }
}

module.exports = { activate, deactivate };

// 仅供测试钩子使用（打包体积无影响；运行时行为不变）。
module.exports.__internals = {
  createAuthProxy,
  ensureAuthProxy,
  learnDshToken,
  extractTokenParam,
  apiBase,
  normAuthority,
  startDshAndWaitReady,
  clipboardPluginFiles,
  clipboardPluginVersion,
  ensureClipboardPlugin,
  CLIPBOARD_PLUGIN_NAME,
  CLIPBOARD_MAX_TEXT,
  shouldForwardVSCodeKeys,
  shouldInstallKeysPlugin,
  ensureKeysPlugin,
  focusInputEnabled,
  syncFocusInputContext,
  focusDshInput,
  openDshPanel,
  resolveContainerCommands,
  lastOpenedWith,
  requestInputFocus,
  FOCUS_INPUT_KEY,
  FOCUS_INPUT_CONTEXT,
  FOCUS_INPUT_TIMEOUT_MS,
  forwardKeysState,
  buildForwardTable,
  parseForwardKeybindings,
  parseCombo,
  normalizeCombo,
  comboToGesture,
  gestureSignature,
  signatureToCombo,
  sanitizeGesture,
  forwardGestureToCommand,
  normalizeKeysStatus,
  pushForwardKeysConfig,
  showKeyStatus,
  DEFAULT_FORWARD_KEYS,
  KEYS_PLUGIN_NAME,
  KEYS_PLUGIN_SOURCE,
  FORWARD_KEYS_KEY,
  FORWARD_MAP_KEY,
  FOCUS_RELEASE_KEY,
  FORWARD_MAX_ENTRIES,
  fileLinkPluginFiles,
  fileLinkPluginVersion,
  ensureFileLinkPlugin,
  FILE_LINK_PLUGIN_NAME,
  fileLinkAction,
  isDiffMode,
  hasNulByte,
  sanitizeChangeCoord,
  normalizeChangeCandidates,
  buildDiffTitle,
  parseTurnChangeResponse,
  materializeSnapshotSides,
  resolveTurnChangeBody,
  change404Reason,
  storeDiffDoc,
  diffDocCount,
  setDiffDeps,
  openDiffFor,
  openOutOfWorkspaceDiff,
  openOutOfWorkspaceFallback,
  allowOutOfWorkspaceAccess,
  notifyOutOfWorkspaceLink,
  isRetryableChangeReason,
  absoluteFromCwd,
  candidateLinkUris,
  stripLinkLineSuffix,
  sanitizeLinkLine,
  LINK_LINE_MAX,
  readGitHeadBaseline,
  fetchTurnChange,
  httpGetJson,
  DIFF_SCHEME,
  DIFF_DOC_MAX_ENTRIES,
  DIFF_TIMEOUT_MS,
  MAX_DIFF_SIDE_BYTES,
  TURN_CHANGE_TIMEOUT_MS,
  CHANGES_PLUGIN_NAME,
  FILE_LINK_ACTIONS,
  ensureLayoutPlugin,
  LAYOUT_PLUGIN_NAME,
  ensureWorkspacePlugin,
  WORKSPACE_PLUGIN_NAME,
  WORKSPACE_PLUGIN_SOURCE,
  WORKSPACE_PIN_KEY,
  WORKSPACE_PIN_TIMEOUT_MS,
  workspacePinEnabled,
  workspacePinPath,
  isValidWorkspacePinPath,
  ensureChangesPlugin,
  shouldInstallChangesPlugin,
  sidebarPolicy,
  sidebarUiState,
  applyLocale,
  localeSplitWorthNotifying,
  LOCALE_KEY,
  workspacePinResultText,
  workspacePinReasonText,
  shouldInstallLayoutPlugin,
  shouldInstallClipboardPlugin,
  openExternalPluginFiles,
  openExternalPluginVersion,
  ensureOpenExternalPlugin,
  OPEN_EXTERNAL_PLUGIN_NAME,
  OPEN_EXTERNAL_PLUGIN_SOURCE,
  EXTERNAL_LINK_ACTION_KEY,
  EXTERNAL_LINK_ACTIONS,
  MAX_EXTERNAL_LINK_LENGTH,
  externalLinkAction,
  parseHttpUrl,
  routeOpenLink,
  openInSystemBrowser,
  openInVSCodeBrowser,
  buildIframeHtml,
  handleWebviewMessage,
  copyDshLinkToClipboard,
  copyDshLinkCmd,
  setCopyDeps,
  normalizeSidebarDiag,
  normalizeDiagEntries,
  diagnoseSidebarCmd,
  writeSidebarDiagMissing,
  debugLog,
  debugLogPath,
  debugLogDirFrom,
  debugLogPathFor,
  debugLogFileName,
  migrateLegacyDebugLog,
  debugLogEnabled,
  resetDebugLogState,
  onDebugLogSettingChanged,
  openDebugLog,
  resolveWorkspaceTarget,
  normalizeLinkPath,
  isInsideFolder,
  jsonForScript,
  buildDshModelDefs,
  fetchDshModelCatalog,
  resolveDshModelSelection,
  findMissingDshModels,
  checkDshModelDrift,
  registerDshModelProvider,
  dshRpc,
  fetchSessionHistory,
  fetchSessionHistoryWith,
  sessionCursorFromError,
  noteHistoryPath,
  httpPostJson,
  dshEventText,
  applyDshEvents,
  replayDshAnswer,
  dshAnswerMarker,
  findDshAnswerMarker,
  lmImagesFromMessage,
  collectCurrentLmImages,
  lmImagesSignature,
  buildLmPromptContent,
  isMissingDshSessionError,
  isDshImageRejectedError,
  buildDshTaskText,
  lmMessageText,
  isDshProducedAnswer,
  DSH_ANSWER_MARKER,
  sanitizeCommand,
  getHost,
  getPort,
  getDshCommand,
  shellCommandText,
  parseRegInstallLocations,
  parseRegKeyPaths,
  parseRegSubkeyDirs,
  expandRegEnv,
  windowsDirname,
  pickDesktopCli,
  probeDesktopDshCli,
  findDesktopDshCli,
  resolveDshInvocation,
  runCommandOk,
  runCommandOutput,
  isLocalLoopbackTarget,
  needsPortForwarding,
  toClientUrl,
  authProxyWanted,
  resolvePanelTarget,
  resolveBrowserUrl,
  probeDirectIndexStatus,
  getUrl
};