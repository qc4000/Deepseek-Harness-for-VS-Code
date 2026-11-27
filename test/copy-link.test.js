'use strict';
/**
 * 复制 DSH 链接测试（spec 024，标题栏图标版）。
 * 运行：node test/copy-link.test.js
 *
 * 覆盖：
 *  1) AC-1 按钮位置：view/title 菜单里紧跟「在浏览器中打开」（navigation@5，其后无他项）；
 *  2) AC-2 命令执行 → 宿主复制 resolveBrowserUrl 同源地址 → 成功通知可见；
 *  3) AC-3 失败 → showErrorMessage 含原因与出路，reason 里 token= 脱敏；
 *  4) AC-4 地址不经过 webview（extension.js 无 dsh-copy-link 消息）；
 *  5) AC-5 copyDshLinkToClipboard 分支 + 清单与 nls 注册；
 *  6) 面板 HTML 不再含复制按钮（按钮已移出工具条）。
 */
const path = require('path');
const fs = require('fs');
const Module = require('module');

let passed = 0;
function ok(cond, name) {
  if (!cond) { console.error('  ✗ ' + name); throw new Error('断言失败: ' + name); }
  passed += 1;
  console.log('  ✓ ' + name);
}

// ── vscode 桩（宿主侧）──
const statusMessages = [];
const infoMessages = [];
const errorMessages = [];
const written = [];
const vscodeStub = {
  workspace: {
    workspaceFolders: [],
    getConfiguration: () => ({ get: (k, d) => d }),
    onDidChangeConfiguration: () => ({ dispose() {} })
  },
  env: {
    remoteName: undefined,
    clipboard: {
      writeText: async (text) => {
        if (text === 'BOOM') throw new Error('clipboard unavailable');
        written.push(text);
      }
    }
  },
  window: {
    setStatusBarMessage: (t) => { statusMessages.push(t); return { dispose() {} }; },
    showInformationMessage: (m) => { infoMessages.push(m); return { dispose() {} }; },
    showErrorMessage: (m) => { errorMessages.push(m); return { dispose() {} }; },
    showWarningMessage: () => Promise.resolve(undefined)
  },
  commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => {} },
  Uri: { parse: (u) => ({ toString: () => u }), file: (p) => ({ fsPath: p }) }
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};
const ext = require(path.join(__dirname, '..', 'extension.js'));
const I = ext.__internals;

const DSH_ORIGIN = 'http://127.0.0.1:3080';
const flush = () => new Promise((r) => setImmediate(r));

(async () => {
  console.log('[1] AC-1：view/title 菜单位置（保持原顺序，copyLink 紧跟 openInBrowser）');
  {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    const items = pkg.contributes.menus['view/title'];
    // 渲染顺序：VS Code 注册时把 navigation@N 拆成 group="navigation" + order=N，
    // compareMenuItems 按 order 升序排（同 order 才按标题 localeCompare 平局）。
    const nav = items
      .filter((m) => /^navigation@\d+$/.test(m.group))
      .map((m) => ({ cmd: m.command, n: Number(m.group.split('@')[1]) }))
      .sort((a, b) => a.n - b.n);
    const seq = nav.map((m) => m.cmd);
    // 原顺序（改 @ 序号之前）：四项裸 navigation、order 全 0 → VS Code 平局按标题
    // localeCompare（.original 英文）→ Open in Browser < Open in Tab < Refresh < Restart。
    const original = ['dshPanel.openInBrowser', 'dshPanel.openInTab', 'dshPanel.refresh', 'dshPanel.restart'];
    const expected = ['dshPanel.openInBrowser', 'dshPanel.copyLink', 'dshPanel.openInTab', 'dshPanel.refresh', 'dshPanel.restart'];
    ok(seq.join(',') === expected.join(','), '渲染顺序 = 原顺序 + copyLink 紧跟 openInBrowser（实际：' + seq.join(' → ') + '）');
    ok(seq.filter((c) => original.includes(c)).join(',') === original.join(','),
      '原四项相对顺序不变（openInBrowser → openInTab → refresh → restart）');
    ok(seq.indexOf('dshPanel.copyLink') === seq.indexOf('dshPanel.openInBrowser') + 1, 'copyLink 紧跟在 openInBrowser 之后');
    ok(nav.every((m) => m.n >= 1 && m.n <= 9), '序号全部个位数（order 数值排序，避免无序号项 order=0 插队的歧义）');
    ok(items.every((m) => m.when === 'view == dsh.webview'), 'when 限定本视图（与各项一致）');
    ok(items.length === 5, 'view/title 恰好五项（无遗漏无多余）');
  }

  console.log('[2] AC-4：地址不经过 webview（按钮/消息已移出面板）');
  {
    const src = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
    ok(!src.includes('dsh-copy-link'), 'extension.js 无 dsh-copy-link 消息（命令直连宿主剪贴板）');
    ok(!/id="dsh-copy-link"/.test(I.buildIframeHtml(DSH_ORIGIN, 1, 'revealAndOpen', { policy: 'auto', override: null })),
      '面板 HTML 不含复制按钮（按钮在标题栏）');
    ok(/id="dsh-sidebar-toggle"/.test(I.buildIframeHtml(DSH_ORIGIN, 1, 'revealAndOpen', { policy: 'auto', override: null })),
      '对照组：侧栏切换按钮仍在工具条');
  }

  console.log('[3] AC-2：命令成功 → 写剪贴板 + 可见通知');
  {
    I.setCopyDeps({
      resolveUrl: async () => 'http://127.0.0.1:3080/?token=SECRET-TOKEN',
      writeText: async (t) => { written.push(t); }
    });
    infoMessages.length = 0;
    const r = await I.copyDshLinkCmd();
    ok(r.ok === true, '返回 {ok:true}');
    ok(written[written.length - 1] === 'http://127.0.0.1:3080/?token=SECRET-TOKEN', '剪贴板收到 resolveUrl 的地址');
    ok(infoMessages.some((m) => m.includes('已复制 DSH 链接')), '成功通知可见（含「已复制」）');
    I.setCopyDeps(null);
  }

  console.log('[4] AC-3：命令失败 → 错误通知含出路 + token 脱敏');
  {
    I.setCopyDeps({
      resolveUrl: async () => { throw new Error('cannot resolve http://x/?token=ABC123SECRET'); },
      writeText: async () => {}
    });
    errorMessages.length = 0;
    const r = await I.copyDshLinkCmd();
    ok(r.ok === false && !!r.reason, '返回 {ok:false, reason}');
    ok(!r.reason.includes('ABC123SECRET'), 'reason 里 token= 已脱敏');
    const err = errorMessages.join('\n');
    ok(err.includes('复制 DSH 链接失败'), '错误通知含失败原因');
    ok(err.includes('在浏览器中打开'), '错误通知含下一步动作（出路）');
    I.setCopyDeps(null);
  }

  console.log('[5] AC-5：copyDshLinkToClipboard 分支');
  {
    const r1 = await I.copyDshLinkToClipboard({
      resolveUrl: async () => 'http://127.0.0.1:3080/',
      writeText: async (t) => { written.push(t); }
    });
    ok(r1.ok === true, '成功 → {ok:true}（无 reason）');
    ok(Object.keys(r1).join(',') === 'ok', '成功结果不带多余字段');

    const r2 = await I.copyDshLinkToClipboard({
      resolveUrl: async () => { throw new Error('boom token=ZZTOP'); },
      writeText: async () => {}
    });
    ok(r2.ok === false && !!r2.reason, '失败 → {ok:false, reason}');
    ok(!r2.reason.includes('ZZTOP'), 'reason 里的 token= 已脱敏');

    // 剪贴板 API 缺失（红线 3：不可静默）。
    const savedClipboard = vscodeStub.env.clipboard;
    vscodeStub.env.clipboard = undefined;
    const r3 = await I.copyDshLinkToClipboard({ resolveUrl: async () => 'http://127.0.0.1:3080/' });
    vscodeStub.env.clipboard = savedClipboard;
    ok(r3.ok === false && r3.reason.includes('不支持剪贴板 API'), 'clipboard API 缺失 → 可读 reason');

    // 空地址也拒绝（不写空白进剪贴板）。
    const r4 = await I.copyDshLinkToClipboard({
      resolveUrl: async () => '',
      writeText: async () => { written.push('SHOULD-NOT'); }
    });
    ok(r4.ok === false && !written.includes('SHOULD-NOT'), '空地址不写剪贴板');
  }

  console.log('[6] AC-5：命令清单与 nls 注册');
  {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    const cmd = (pkg.contributes.commands || []).find((c) => c.command === 'dshPanel.copyLink');
    ok(!!cmd, 'package.json 注册 dshPanel.copyLink');
    ok(cmd.title === '%cmd.dshPanel.copyLink.title%', '标题走 %key% 清单文案');
    ok(cmd.icon === '$(copy)', '有图标（标题栏图标按钮）');
    const nlsEn = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.nls.json'), 'utf8'));
    const nlsZh = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.nls.zh.json'), 'utf8'));
    ok(typeof nlsEn['cmd.dshPanel.copyLink.title'] === 'string' && nlsEn['cmd.dshPanel.copyLink.title'] !== '',
      '英文 nls 有该键');
    ok(typeof nlsZh['cmd.dshPanel.copyLink.title'] === 'string' && nlsZh['cmd.dshPanel.copyLink.title'].includes('复制 DSH 链接'),
      '中文 nls 有该键且为中文');
    const src = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
    ok(/registerCommand\('dshPanel\.copyLink'/.test(src), 'activate 注册该命令');
  }

  console.log('\n全部通过：' + passed + ' 项断言 ✓');
  process.exit(0);
})().catch((e) => {
  console.error(e && e.stack || e);
  process.exit(1);
});
