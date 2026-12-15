'use strict';
/**
 * 工作区文件链接「桥」的协议集成测试（webview 中继脚本 ⇄ 扩展宿主）。
 * 运行：node test/file-link-bridge.test.js
 *
 * 用 vm 把 buildIframeHtml 生成的内联中继脚本真跑起来，验证三级链路的消息协议：
 *   DSH 页面内插件 → webview 中继 → 扩展宿主（revealInExplorer/打开）→ 回执 → 插件。
 * 覆盖：握手 ack、reveal 转发、回执回传、origin/source 校验、off 模式不转发、
 * 既有 dsh-open-link / insert-selection 中继不受影响。
 */
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const vm = require('vm');
const Module = require('module');

let passed = 0;
function ok(cond, name) {
  if (!cond) { console.error('  ✗ ' + name); throw new Error('断言失败: ' + name); }
  passed += 1;
  console.log('  ✓ ' + name);
}

// ── vscode 桩（宿主侧）──
const executed = [];
const statusMessages = [];
const vscodeStub = {
  FileType: { File: 1, Directory: 2 },
  Uri: {
    file: (p) => ({ scheme: 'file', fsPath: path.resolve(p), toString: () => 'file://' + p }),
    joinPath: (base, ...segs) => vscodeStub.Uri.file(path.resolve(base.fsPath, ...segs)),
    parse: (u) => ({ toString: () => u })
  },
  workspace: {
    workspaceFolders: [],
    getConfiguration: () => ({ get: (k, d) => d }),
    fs: {
      stat: async (uri) => {
        const st = await fs.promises.stat(uri.fsPath);
        return { type: st.isDirectory() ? vscodeStub.FileType.Directory : vscodeStub.FileType.File };
      }
    }
  },
  env: { openExternal: () => {} },
  window: {
    setStatusBarMessage: (t) => { statusMessages.push(t); return { dispose() {} }; },
    showInformationMessage: () => {}, showErrorMessage: () => {}, showWarningMessage: () => {}
  },
  commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async (...a) => { executed.push(a); } }
};
const origLoad = Module._load;
vscodeStub.workspace.workspaceFolders = [{ uri: vscodeStub.Uri.file(path.resolve(__dirname, '..')) }];
Module._load = function (request) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};
const ext = require(path.join(__dirname, '..', 'extension.js'));
const I = ext.__internals;

const DSH_ORIGIN = 'http://127.0.0.1:3080';

/** 把面板内联中继脚本装进一个 vm「webview 域」。 */
function makeWebviewRealm(mode) {
  const html = I.buildIframeHtml(DSH_ORIGIN, 1, mode);
  const script = /<script nonce="[^"]*">([\s\S]*?)<\/script>/.exec(html)[1];

  const frameMessages = [];   // webview → iframe
  const toHost = [];          // webview → 扩展宿主（acquireVsCodeApi().postMessage）
  const loadHandlers = [];
  const winListeners = [];
  const timers = [];
  let timerSeq = 1;

  const frameWindow = { postMessage: (payload, origin) => frameMessages.push({ payload, origin }) };
  const frame = {
    contentWindow: frameWindow,
    style: {},
    addEventListener: (type, fn) => { if (type === 'load') loadHandlers.push(fn); }
  };
  const win = {
    addEventListener: (type, fn) => winListeners.push({ type, fn }),
    removeEventListener: () => {},
    setTimeout: (fn, ms) => { const id = timerSeq++; timers.push({ id, fn, ms }); return id; },
    clearTimeout: () => {}
  };
  const sandbox = {
    window: win,
    document: { getElementById: (id) => (id === 'dsh-frame' ? frame : null) },
    acquireVsCodeApi: () => ({ postMessage: (m) => toHost.push(m) }),
    // 中继脚本用裸 setTimeout/clearTimeout 排 ack 重试：这里接到可控定时器队列上。
    setTimeout: win.setTimeout,
    clearTimeout: win.clearTimeout,
    console
  };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox, { filename: 'iframe-relay.js' });

  return {
    frameMessages,
    toHost,
    frameWindow,
    /** 模拟 iframe 触发 load（DSH 页面加载完成）。 */
    fireLoad: () => loadHandlers.forEach((fn) => fn()),
    runTimers: () => { for (const t of timers.splice(0)) t.fn(); },
    /** 模拟「某个窗口」向 webview 投递消息。 */
    receive: (event) => winListeners.filter((l) => l.type === 'message').forEach((l) => l.fn(event)),
    /** 模拟扩展宿主 → webview 的消息。 */
    fromHost: (data) => winListeners.filter((l) => l.type === 'message').forEach((l) => l.fn({ data, origin: 'vscode-webview://x', source: null })),
    /** 模拟 DSH 页面内插件 → webview 的消息（默认来源/来源 origin 都正确）。 */
    fromPlugin: (data, overrides = {}) => winListeners.filter((l) => l.type === 'message').forEach((l) => l.fn({
      data,
      source: overrides.source === undefined ? frameWindow : overrides.source,
      origin: overrides.origin === undefined ? DSH_ORIGIN : overrides.origin
    }))
  };
}

(async function run() {
  console.log('[1] 握手：iframe 加载 → ack 到 DSH 页面');
  {
    const wv = makeWebviewRealm('revealAndOpen');
    wv.fireLoad();
    const acks = wv.frameMessages.filter((m) => m.payload.type === 'ack');
    ok(acks.length >= 1, 'iframe load 后发出 ack');
    ok(acks[0].payload.source === 'dsh-vscode-host' && acks[0].payload.fileLinks === true && acks[0].payload.mode === 'revealAndOpen', 'ack 携带宿主标识与模式');
    ok(acks.every((m) => m.origin === DSH_ORIGIN), 'ack 使用精确 targetOrigin（非 *）');
    wv.receive({}); wv.fromHost(null); // 边界输入不抛错
    ok(true, '空消息安全忽略');
    const hello = { source: 'dsh-vscode-file-links', type: 'hello', version: '0.1.0' };
    wv.fromPlugin(hello);
    ok(wv.frameMessages.filter((m) => m.payload.type === 'ack').length >= 2, '收到 hello 也会补发 ack（插件后加载时也能连上）');
  }

  console.log('[2] reveal 全链路：插件点击 → 宿主定位/打开 → 回执回传');
  {
    const wv = makeWebviewRealm('revealAndOpen');
    wv.fromPlugin({ source: 'dsh-vscode-file-links', type: 'reveal', token: 'tok-1', path: 'package.json' });
    ok(wv.toHost.length === 1 && wv.toHost[0].type === 'dsh-reveal-path' && wv.toHost[0].path === 'package.json' && wv.toHost[0].token === 'tok-1', 'webview 把 reveal 转发给扩展宿主');
    ok(wv.frameMessages.length === 0, '此时还没有回执');

    const hostWebview = { postMessage: (m) => wv.fromHost(m) };
    executed.length = 0;
    I.handleWebviewMessage(wv.toHost[0], hostWebview);
    await new Promise((r) => setTimeout(r, 200));
    ok(executed.length === 2 && executed[0][0] === 'revealInExplorer' && executed[1][0] === 'vscode.open', '扩展宿主执行 revealInExplorer + vscode.open');
    const results = wv.frameMessages.filter((m) => m.payload.type === 'reveal-result');
    ok(results.length === 1 && results[0].payload.token === 'tok-1' && results[0].payload.ok === true, '回执经 webview 转发回 DSH 页面（ok=true）');
    ok(results[0].origin === DSH_ORIGIN, '回执同样用精确 targetOrigin');
  }

  console.log('[3] 失败回执：目标不在工作区 → ok=false（插件据此回放）');
  {
    const wv = makeWebviewRealm('revealAndOpen');
    wv.fromPlugin({ source: 'dsh-vscode-file-links', type: 'reveal', token: 'tok-2', path: '不存在的/文件.xyz' });
    const hostWebview = { postMessage: (m) => wv.fromHost(m) };
    executed.length = 0;
    I.handleWebviewMessage(wv.toHost[0], hostWebview);
    await new Promise((r) => setTimeout(r, 200));
    ok(executed.length === 0, '未命中不执行任何命令');
    const result = wv.frameMessages.filter((m) => m.payload.type === 'reveal-result')[0];
    ok(result && result.payload.ok === false, '回执 ok=false');
  }

  console.log('[4] 中继的边界校验');
  {
    const wv = makeWebviewRealm('revealAndOpen');
    const reveal = { source: 'dsh-vscode-file-links', type: 'reveal', token: 't', path: 'package.json' };
    wv.fromPlugin(reveal, { origin: 'http://evil.example.com' });
    ok(wv.toHost.length === 0, 'origin 不符的消息被丢弃');
    wv.fromPlugin(reveal, { source: { evil: true } });
    ok(wv.toHost.length === 0, 'source 不是本 iframe 的消息被丢弃');
    wv.fromPlugin({ source: 'dsh-vscode-file-links', type: 'reveal', token: 't' });
    ok(wv.toHost.length === 0, '缺 path 的 reveal 被丢弃');
    wv.fromPlugin({ source: 'dsh-vscode-file-links', type: 'reveal', path: 'a.ts' });
    ok(wv.toHost.length === 0, '缺 token 的 reveal 被丢弃');
    wv.fromPlugin({ source: 'other-plugin', type: 'reveal', token: 't', path: 'a.ts' });
    ok(wv.toHost.length === 0, '非本插件 source 的消息被丢弃');
    wv.fromPlugin({ source: 'dsh-vscode-file-links', type: 'reveal', token: 'x'.repeat(200), path: 'y'.repeat(9000) });
    ok(wv.toHost.length === 1 && wv.toHost[0].token.length <= 64 && wv.toHost[0].path.length <= 4096, '超长 token/path 被截断（不放大到宿主）');
  }

  console.log('[5] off 模式：ack 明确 fileLinks=false，不转发文件链接');
  {
    const wv = makeWebviewRealm('off');
    wv.fireLoad();
    const acks = wv.frameMessages.filter((m) => m.payload.type === 'ack');
    ok(acks.length >= 1 && acks[0].payload.fileLinks === false, 'off 模式的 ack 明确 fileLinks=false（文件链接插件保持惰性）');
    ok(acks[0].payload.openExternal === true, 'off 模式仍允许外链/登录链接（v1.1.0 起）');
    wv.fromPlugin({ source: 'dsh-vscode-file-links', type: 'reveal', token: 't', path: 'package.json' });
    ok(wv.toHost.length === 0, 'off 模式不把 reveal 转发给宿主');
  }

  console.log('[6] 既有中继未被破坏');
  {
    const wv = makeWebviewRealm('revealAndOpen');
    // 外链：DSH 页面 → webview → 宿主
    wv.receive({ data: { type: 'dsh-open-link', url: 'https://example.com/x' }, origin: DSH_ORIGIN, source: wv.frameWindow });
    ok(wv.toHost.some((m) => m.type === 'dsh-open-link' && m.url === 'https://example.com/x'), '外链点击仍转发给宿主');
    wv.receive({ data: { type: 'dsh-open-link', url: 'javascript:alert(1)' }, origin: DSH_ORIGIN, source: wv.frameWindow });
    ok(wv.toHost.filter((m) => m.type === 'dsh-open-link').length === 1, '非 http(s) 外链仍被拒绝');
    // 缩放：宿主 → webview
    const before = wv.frameMessages.length;
    wv.fromHost({ type: 'dsh-font-scale', scale: 1.2 });
    ok(wv.frameMessages.length === before, '字号消息只作用于 iframe 样式（不产生额外消息）');
    // 选中内容：宿主 → iframe
    wv.fromHost({ type: 'insert-selection', filePath: 'a.ts', content: 'x', startLine: 1, endLine: 1, language: 'ts' });
    ok(wv.frameMessages.some((m) => m.payload.type === 'insert-selection'), '发送选中内容仍然转发进 iframe');
    ok(wv.toHost.some((m) => m.type === 'insert-selection-ack' && m.status === 'forwarded'), '发送选中内容回执仍然正常');
  }

  console.log('[7] diff 模式：轮次坐标透传 + reveal-ack 回传');
  {
    const wv = makeWebviewRealm('diffAndOpen');
    wv.fireLoad();
    const acks = wv.frameMessages.filter((m) => m.payload.type === 'ack');
    ok(acks.length >= 1 && acks[0].payload.diff === true, 'diffAndOpen 的 ack 带 diff:true（插件据此才发坐标）');

    wv.fromPlugin({ source: 'dsh-vscode-file-links', type: 'reveal', token: 'tk-d1', path: 'package.json', change: { sessionId: 'session-ab12', turn: 7 } });
    ok(wv.toHost.length === 1 && wv.toHost[0].change && wv.toHost[0].change.sessionId === 'session-ab12' && wv.toHost[0].change.turn === 7, '合法轮次坐标透传给宿主');

    // 非法坐标整条丢弃（宿主退回 HEAD 对比）
    const cases = [
      { sessionId: 's', turn: 0 },
      { sessionId: 's', turn: 1.5 },
      { sessionId: 's'.repeat(129), turn: 3 },
      { sessionId: '', turn: 3 },
      { sessionId: 's', turn: 1000001 },
      { sessionId: 1, turn: 3 }
    ];
    for (const bad of cases) {
      const before = wv.toHost.length;
      wv.fromPlugin({ source: 'dsh-vscode-file-links', type: 'reveal', token: 'tk-bad', path: 'package.json', change: bad });
      ok(wv.toHost.length === before + 1 && wv.toHost[wv.toHost.length - 1].change === undefined, '非法坐标被丢弃：' + JSON.stringify(bad));
    }

    // 宿主接单 → 回 reveal-ack 给页面
    const beforeAck = wv.frameMessages.length;
    wv.fromHost({ type: 'dsh-reveal-accepted', token: 'tk-d1' });
    const ackMsgs = wv.frameMessages.slice(beforeAck).filter((m) => m.payload.type === 'reveal-ack');
    ok(ackMsgs.length === 1 && ackMsgs[0].payload.token === 'tk-d1', '宿主接单后向页面回 reveal-ack');
    ok(ackMsgs[0].origin === DSH_ORIGIN, 'reveal-ack 使用精确 targetOrigin');

    // revealAndOpen 模式不带 diff 标记（老行为不变）
    const plain = makeWebviewRealm('revealAndOpen');
    plain.fireLoad();
    const plainAcks = plain.frameMessages.filter((m) => m.payload.type === 'ack');
    ok(plainAcks.every((m) => m.payload.diff === false), 'revealAndOpen 的 ack 不带 diff');
    plain.fromPlugin({ source: 'dsh-vscode-file-links', type: 'reveal', token: 'tk-p1', path: 'package.json', change: { sessionId: 's', turn: 3 } });
    ok(plain.toHost[0].change === undefined, '非 diff 模式下即使插件带坐标也不透传');
  }

  console.log('[8] 行号字段中继（spec 025 AC-5）');
  {
    const wv = makeWebviewRealm('revealAndOpen');
    // 合法行号：原样透传
    wv.fromPlugin({ source: 'dsh-vscode-file-links', type: 'reveal', token: 'tk-l1', path: 'package.json', line: 348 });
    ok(wv.toHost.length === 1 && wv.toHost[0].line === 348, '合法 line（正整数）透传给宿主');
    ok(wv.toHost[0].path === 'package.json' && wv.toHost[0].token === 'tk-l1', 'line 之外的字段不受影响');

    // 非法行号：整字段丢弃（按无行号处理），消息本身仍转发
    const bads = [
      { v: 0, why: '0' },
      { v: -3, why: '负数' },
      { v: 1.5, why: '小数' },
      { v: NaN, why: 'NaN' },
      { v: Infinity, why: 'Infinity' },
      { v: '7', why: '字符串' },
      { v: 100000007, why: '超上限 1e8' },
      { v: null, why: 'null' }
    ];
    for (const b of bads) {
      const before = wv.toHost.length;
      wv.fromPlugin({ source: 'dsh-vscode-file-links', type: 'reveal', token: 'tk-bad', path: 'package.json', line: b.v });
      const last = wv.toHost[wv.toHost.length - 1];
      ok(wv.toHost.length === before + 1 && last.line === undefined, '非法 line 丢弃（' + b.why + '）：消息仍转发但无 line');
    }

    // 缺省 line：不产生字段（老插件兼容）
    const before2 = wv.toHost.length;
    wv.fromPlugin({ source: 'dsh-vscode-file-links', type: 'reveal', token: 'tk-none', path: 'a.ts' });
    ok(wv.toHost.length === before2 + 1 && wv.toHost[wv.toHost.length - 1].line === undefined, '不带 line 时不产生该字段（老插件语义）');

    // 上限边界：1e8 合法、1e8+1 非法
    wv.fromPlugin({ source: 'dsh-vscode-file-links', type: 'reveal', token: 'tk-max', path: 'a.ts', line: 100000000 });
    ok(wv.toHost[wv.toHost.length - 1].line === 100000000, 'line=1e8（上限）合法透传');
    wv.fromPlugin({ source: 'dsh-vscode-file-links', type: 'reveal', token: 'tk-over', path: 'a.ts', line: 100000001 });
    ok(wv.toHost[wv.toHost.length - 1].line === undefined, 'line=1e8+1 非法丢弃');
  }

  console.log('[9] 变更卡片字段中继（spec 026 AC-5）');
  {
    const wv = makeWebviewRealm('revealAndOpen');
    // card:true → 非 diff 模式也透传 change 与 card（026 为 card 放宽旧规则）
    wv.fromPlugin({ source: 'dsh-vscode-file-links', type: 'reveal', token: 'tk-c1', path: '/w/a.ts', card: true, change: { sessionId: 's1', turn: 4 } });
    ok(wv.toHost[0].card === true, 'card:true 透传给宿主');
    ok(wv.toHost[0].change && wv.toHost[0].change.sessionId === 's1' && wv.toHost[0].change.turn === 4,
      'card:true 时非 diff 模式也透传 change（026 放宽）');

    // 非 card 且非 diff 模式 → change 仍丢（005 不倒退）
    wv.fromPlugin({ source: 'dsh-vscode-file-links', type: 'reveal', token: 'tk-c2', path: '/w/b.ts', change: { sessionId: 's1', turn: 4 } });
    const plain = wv.toHost[1];
    ok(plain.change === undefined && plain.card === undefined, '非 card 且非 diff 模式：change 仍被丢弃（005 不倒退）');

    // card 非严格 true → 整字段丢弃（含其 change，防非布尔注入）
    const bads = ['true', 1, {}];
    for (const bad of bads) {
      const before = wv.toHost.length;
      wv.fromPlugin({ source: 'dsh-vscode-file-links', type: 'reveal', token: 'tk-cb', path: '/w/c.ts', card: bad, change: { sessionId: 's1', turn: 4 } });
      const last = wv.toHost[wv.toHost.length - 1];
      ok(wv.toHost.length === before + 1 && last.card === undefined && last.change === undefined,
        'card 非严格 true（' + JSON.stringify(bad) + '）→ card 与 change 均丢弃');
    }

    // diff 模式下 card 照常（两个字段都在）
    const wvD = makeWebviewRealm('diffAndOpen');
    wvD.fromPlugin({ source: 'dsh-vscode-file-links', type: 'reveal', token: 'tk-c3', path: '/w/d.ts', card: true, change: { sessionId: 's1', turn: 4 } });
    ok(wvD.toHost[0].card === true && wvD.toHost[0].change && wvD.toHost[0].change.turn === 4,
      'diff 模式下 card 与 change 照常透传');
  }

  console.log('\n全部通过：' + passed + ' 项断言 ✓');
  process.exit(0);
})().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
