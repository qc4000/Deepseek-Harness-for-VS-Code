'use strict';
/**
 * dsh-vscode-file-links 客户端半边的行为仿真测试（无浏览器依赖）。
 * 运行：node test/file-link-client-sim.test.js
 *
 * 用最小 DOM/事件/定时器仿真把 client.js 真正跑起来，验证最容易出错的交互语义：
 *  - 未握手（ack）前完全不介入；
 *  - 握手后：命中文件链接按钮 → 阻断 DSH 自身打开 + 向父级发 reveal；
 *  - 宿主回执 ok=true → 不回放；ok=false → 回放原始点击（DSH 侧边栏照旧打开）；
 *  - 宿主超时无回执 → 回放；修饰键点击 → 不接管；非文件链接按钮 → 不接管；
 *  - 独立浏览器（无父级）→ 不打招呼、不介入。
 */
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const vm = require('vm');

let passed = 0;
function ok(cond, name) {
  if (!cond) { console.error('  ✗ ' + name); throw new Error('断言失败: ' + name); }
  passed += 1;
  console.log('  ✓ ' + name);
}

const clientSource = fs.readFileSync(
  path.join(__dirname, '..', 'dsh-plugins', 'dsh-vscode-file-links', 'lib', 'client.js'),
  'utf8'
);
const clientPkg = JSON.parse(fs.readFileSync(
  path.join(__dirname, '..', 'dsh-plugins', 'dsh-vscode-file-links', 'package.json'),
  'utf8'
));

/** 造一个仿真环境：document/window/定时器/事件派发（含「React 委托 handler」模型）。 */
function makeEnv(options = {}) {
  const docCapture = [];
  const winListeners = [];
  const posted = [];      // 插件 → 父级（webview）
  const timers = [];
  const reactCalls = [];  // DSH 自身行为（侧边栏打开）被调用的次数
  let timerSeq = 1;

  const win = {
    name: options.name === undefined ? '' : options.name,
    addEventListener: (type, fn) => winListeners.push({ type, fn }),
    removeEventListener: (type, fn) => {
      const i = winListeners.findIndex((l) => l.type === type && l.fn === fn);
      if (i >= 0) winListeners.splice(i, 1);
    },
    postMessage: (payload) => posted.push(payload),
    setTimeout: (fn, ms) => { const id = timerSeq++; timers.push({ id, fn, ms, interval: null }); return id; },
    setInterval: (fn, ms) => { const id = timerSeq++; timers.push({ id, fn, ms, interval: ms }); return id; },
    clearTimeout: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    clearInterval: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); }
  };
  win.parent = options.standalone
    ? win
    // 父级（VS Code 面板 webview）：插件只往这里 postMessage
    : { isParent: true, postMessage: (payload) => posted.push(payload) };

  // aria-describedby 指向的隐藏 span（spec 026：卡片文件行的绝对路径藏在这里）。
  const spans = {};
  const document = {
    addEventListener: (type, fn, capture) => docCapture.push({ type, fn, capture }),
    removeEventListener: (type, fn) => {
      const i = docCapture.findIndex((l) => l.type === type && l.fn === fn);
      if (i >= 0) docCapture.splice(i, 1);
    },
    // 轮标记行（DSH 消息节点外层带 data-chat-turn）；无 rows 时返回空表。
    querySelectorAll: (sel) => (String(sel).indexOf('data-chat-turn') >= 0 ? (options.rows || []).slice() : []),
    // aria-describedby 指向的隐藏 span（spec 026：卡片文件行的绝对路径藏在这里）。
    getElementById: (id) => (Object.prototype.hasOwnProperty.call(spans, id) ? spans[id] : null)
  };

  /** 派发一次点击：document 捕获阶段 → （未被 stopPropagation 时）DSH 的委托 handler。 */
  function dispatchClick(target, modifiers = {}) {
    const event = {
      type: 'click',
      target,
      button: modifiers.button === undefined ? 0 : modifiers.button,
      metaKey: !!modifiers.metaKey,
      ctrlKey: !!modifiers.ctrlKey,
      shiftKey: !!modifiers.shiftKey,
      altKey: !!modifiers.altKey,
      defaultPrevented: false,
      stopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; }
    };
    for (const l of docCapture.slice()) l.fn(event);
    // React 18 把 onClick 委托挂在根容器（document 之下）：被 stopPropagation 挡住。
    if (!event.stopped) reactCalls.push(target);
    return event;
  }

  /** 模拟元素：button 或 button 内部的子节点（图标/文字 span）。 */
  function makeButton(opts = {}) {
    const attrs = {};
    if (opts.cls !== null) attrs.class = opts.cls === undefined ? '_fileMention_abc _fileLink_def' : opts.cls;
    if (opts.title !== undefined) attrs.title = opts.title;
    const btn = {
      nodeType: 1,
      tagName: 'BUTTON',
      textContent: opts.text === undefined ? '' : opts.text,
      getAttribute: (n) => (Object.prototype.hasOwnProperty.call(attrs, n) ? attrs[n] : null),
      closest: (sel) => (sel === 'button' ? btn : null),
      click: () => dispatchClick(btn)
    };
    return btn;
  }
  function makeChild(button) {
    return {
      nodeType: 1,
      tagName: 'SPAN',
      closest: (sel) => (sel === 'button' ? button : null)
    };
  }

  /** 模拟普通 <a href> 链接（v0.2.0 起：某些渲染分支用 anchor 表示文件链接）。 */
  function makeAnchor(opts = {}) {
    const attrs = {};
    if (opts.href !== undefined) attrs.href = opts.href;
    const a = {
      nodeType: 1,
      tagName: 'A',
      textContent: opts.text === undefined ? '' : opts.text,
      getAttribute: (n) => (Object.prototype.hasOwnProperty.call(attrs, n) ? attrs[n] : null),
      closest: (sel) => {
        if (sel === 'a[href]') return a;
        if (sel === 'button') return null;
        return null;
      },
      click: () => dispatchClick(a)
    };
    return a;
  }
  function makeAnchorChild(anchor) {
    return {
      nodeType: 1,
      tagName: 'SPAN',
      closest: (sel) => (sel === 'a[href]' ? anchor : null)
    };
  }

  /**
   * 仿 DSH「已编辑 N 个文件」变更卡片（spec 026，对齐 ChangedFiles.tsx 的 DOM 约定）：
   * - 卡片根带 data-changed-files；CSS 类名是 hash（不仿真，插件不得依赖）；
   * - 每个文件行是 button，aria-describedby 指向隐藏 span（绝对路径）；
   * - 多文件 header 无 aria-describedby（取路径时兜底第一个文件行）；单文件 header 有；
   * - 折叠按钮是卡片内唯一带 aria-expanded 的 button。
   * @param {{files: string[], single?: boolean}} opts files = 各文件的绝对路径
   * @returns {{card: any, header: any, rows: any[], toggle: any, spanOf: (i: number) => any}}
   */
  function makeChangedCard(opts = {}) {
    const files = opts.files || [];
    const single = opts.single === true;
    const card = {
      nodeType: 1,
      tagName: 'DIV',
      getAttribute: (n) => (n === 'data-changed-files' ? 'true' : null),
      closest: (sel) => (sel === '[data-changed-files]' ? card : null)
    };
    const mkButton = (attrs, describedByIndex) => {
      const btn = {
        nodeType: 1,
        tagName: 'BUTTON',
        attrs,
        getAttribute: (n) => (Object.prototype.hasOwnProperty.call(attrs, n) ? attrs[n] : null),
        hasAttribute: (n) => Object.prototype.hasOwnProperty.call(attrs, n),
        closest: (sel) => {
          if (sel === 'button') return btn;
          if (sel === '[data-changed-files]') return card;
          return null; // 'a[href]' 等一律不命中
        },
        click: () => dispatchClick(btn)
      };
      if (describedByIndex !== undefined && describedByIndex !== null) {
        const spanId = ':r1c:-' + describedByIndex;
        spans[spanId] = { textContent: files[describedByIndex] };
        btn.attrs['aria-describedby'] = spanId;
      }
      return btn;
    };
    // header：单文件卡片自带 describedby（源码 line 52/75）；多文件没有。
    const header = mkButton({ 'aria-label': single ? '查看 x 的改动' : '在侧边栏查看本轮改动' }, single ? 0 : null);
    // 文件行：每个都有 describedby → 隐藏 span 存绝对路径。
    const rows = single ? [] : files.map((_, i) => mkButton({ 'aria-label': '查看 f 的改动' }, i));
    // 折叠按钮：卡片内唯一带 aria-expanded 的。
    const toggle = mkButton({ 'aria-expanded': 'false', 'aria-label': '展开其余 N 个会话' });
    // 卡片内查找：querySelector('[aria-describedby]') → 第一个文件行（header 兜底用）。
    card.querySelector = (sel) => {
      if (sel === '[aria-describedby]') {
        const all = [header, ...rows];
        return all.find((b) => b.hasAttribute('aria-describedby')) || null;
      }
      return null;
    };
    // 让行按钮的 closest('button') 之后还能向上走到卡片（turnOf 走 parentElement）。
    for (const r of rows) r.parentElement = card;
    header.parentElement = card;
    toggle.parentElement = card;
    return { card, header, rows, toggle };
  }

  /** 把某来源的消息交给插件（默认来自父级 webview）。 */
  function hostMessageFrom(source, data) {
    const event = { source, data };
    for (const l of winListeners.slice()) {
      if (l.type === 'message') l.fn(event);
    }
  }
  function hostMessage(data) {
    hostMessageFrom(win.parent, data);
  }

  function runTimers(which) {
    for (const t of timers.slice()) {
      if (which && t.ms !== which) continue;
      if (t.interval === null) {
        const i = timers.findIndex((x) => x.id === t.id);
        if (i >= 0) timers.splice(i, 1);
      }
      t.fn();
    }
  }

  const sandbox = { window: win, document, console };
  vm.createContext(sandbox);
  let pluginExports = null;
  sandbox.window.__ModuleLoader__ = { load: ({ id, factory }) => { pluginExports = factory(() => {}); } };
  vm.runInContext(clientSource, sandbox, { filename: 'dsh-vscode-file-links/client.js' });
  let disposed = null;
  pluginExports.apply(Object.assign({ effect: (fn) => { disposed = fn(); } }, options.ctx || {}));

  /** 给按钮挂上「轮标记」祖先（DSH 的消息节点外层带 data-chat-turn）。 */
  function withTurn(button, turn) {
    button.parentElement = {
      nodeType: 1,
      getAttribute: (n) => (n === 'data-chat-turn' ? String(turn) : null),
      parentElement: null
    };
    return button;
  }

  return { win, posted, dispatchClick, makeButton, makeChild, withTurn, makeAnchor, makeAnchorChild, makeChangedCard, hostMessage, hostMessageFrom, runTimers, reactCalls, timers, dispose: () => disposed && disposed() };
}

console.log('[1] 未握手（宿主未 ack）：完全不介入');
{
  const env = makeEnv({ name: 'dsh-vscode-host' });
  const btn = env.makeButton({ title: 'src/a.ts' });
  const event = env.dispatchClick(btn);
  ok(env.reactCalls.length === 1 && event.defaultPrevented === false, '未握手时点击照旧走 DSH 自身行为（不吞点击）');
  ok(env.posted.some((m) => m.type === 'hello'), '插件主动打招呼（hello，带自身 source 标记）');
  ok(env.posted.filter((m) => m.type === 'reveal').length === 0, '未握手时不发 reveal');
}

console.log('[2] 握手后：接管并转发，DSH 自身行为被阻断');
{
  const env = makeEnv({ name: 'dsh-vscode-host' });
  env.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });
  const btn = env.makeButton({ title: 'src/deep/nested/a.ts' });
  const event = env.dispatchClick(env.makeChild(btn));
  const reveal = env.posted.filter((m) => m.type === 'reveal');
  ok(event.defaultPrevented === true && event.stopped === true, '接管时 preventDefault + stopPropagation');
  ok(env.reactCalls.length === 0, 'DSH 自身打开被阻断（不会既开侧边栏又跳 VS Code）');
  ok(reveal.length === 1 && reveal[0].path === 'src/deep/nested/a.ts', '路径取 title 并转发（点击落在内部子节点也命中）');
  ok(reveal[0].source === 'dsh-vscode-file-links' && typeof reveal[0].token === 'string' && reveal[0].token.length > 0, '转发消息带插件标识与 token');
  ok(env.win.name === 'dsh-vscode-host', '（仿真前提）iframe name 标记存在');

  // 宿主回执 ok=true：不回放
  env.hostMessage({ source: 'dsh-vscode-host', type: 'reveal-result', token: reveal[0].token, ok: true });
  ok(env.reactCalls.length === 0, '回执 ok=true：不回放，DSH 侧边栏保持关闭');
}

console.log('[3] 宿主无法处理：回放原始点击（不会点了没反应）');
{
  const env = makeEnv({ name: 'dsh-vscode-host' });
  env.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });
  const btn = env.makeButton({ title: 'outside/x.txt' });
  env.dispatchClick(btn);
  const reveal = env.posted.filter((m) => m.type === 'reveal');
  ok(env.reactCalls.length === 0, '先阻断');
  env.hostMessage({ source: 'dsh-vscode-host', type: 'reveal-result', token: reveal[0].token, ok: false });
  ok(env.reactCalls.length === 1 && env.reactCalls[0] === btn, '回执 ok=false：回放一次原始点击（DSH 侧边栏打开）');
  ok(env.posted.filter((m) => m.type === 'reveal').length === 1, '回放不会再触发一次 reveal（无环）');
}

console.log('[4] 宿主超时（面板关闭 / 扩展未升级）：超时回放');
{
  const env = makeEnv({ name: 'dsh-vscode-host' });
  env.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });
  const btn = env.makeButton({ title: 'src/b.ts' });
  env.dispatchClick(btn);
  ok(env.reactCalls.length === 0, '阻断等待回执');
  env.runTimers(2500); // REVEAL_TIMEOUT_MS
  ok(env.reactCalls.length === 1, '超时后回放（绝不出现点了没反应）');
}

console.log('[5] 不接管的场景');
{
  const env = makeEnv({ name: 'dsh-vscode-host' });
  env.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });

  const plain = env.makeButton({ cls: 'some-other-button', title: 'src/a.ts' });
  env.dispatchClick(plain);
  ok(env.reactCalls.length === 1 && env.posted.filter((m) => m.type === 'reveal').length === 0, '非文件链接按钮不接管');

  const modBtn = env.makeButton({ title: 'src/a.ts' });
  env.reactCalls.length = 0;
  env.dispatchClick(modBtn, { ctrlKey: true });
  ok(env.reactCalls.length === 1 && env.posted.filter((m) => m.type === 'reveal').length === 0, 'Ctrl+点击不接管（强制走 DSH 行为）');
  env.reactCalls.length = 0;
  env.dispatchClick(modBtn, { metaKey: true });
  env.dispatchClick(modBtn, { shiftKey: true });
  env.dispatchClick(modBtn, { altKey: true });
  env.dispatchClick(modBtn, { button: 1 });
  ok(env.reactCalls.length === 4 && env.posted.filter((m) => m.type === 'reveal').length === 0, 'Cmd/Shift/Alt/中键点击一律不接管');

  const noPath = env.makeButton({ title: '' });
  env.reactCalls.length = 0;
  env.dispatchClick(noPath);
  ok(env.reactCalls.length === 1, '没有可用路径时不接管（退回 DSH 行为）');
}

console.log('[6] 图片链接（无 title）退回链接文字；伪造来源的 ack 被忽略');
{
  const env = makeEnv({ name: 'dsh-vscode-host' });
  env.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });
  const imgBtn = env.makeButton({ title: undefined, text: 'assets/plot.png' });
  env.dispatchClick(imgBtn);
  const reveal = env.posted.filter((m) => m.type === 'reveal');
  ok(reveal.length === 1 && reveal[0].path === 'assets/plot.png', '无 title 时退回链接文字（图片预览链接）');
}
{
  const env = makeEnv({ name: 'dsh-vscode-host' });
  env.hostMessageFrom({ evil: true }, { source: 'dsh-vscode-host', type: 'ack', fileLinks: true });
  const event = env.dispatchClick(env.makeButton({ title: 'src/a.ts' }));
  ok(env.reactCalls.length === 1 && event.defaultPrevented === false, '非父级来源的 ack 不生效（不会被第三方页面接管）');
  ok(env.posted.filter((m) => m.type === 'reveal').length === 0, '未被授权时不发 reveal');
  env.hostMessageFrom(env.win.parent, { source: 'dsh-vscode-host', type: 'ack', fileLinks: false });
  const event2 = env.dispatchClick(env.makeButton({ title: 'src/a.ts' }));
  ok(event2.defaultPrevented === false && env.reactCalls.length === 2, '宿主持有 fileLinks:false（配置为 off）时不接管');
}

console.log('[7] 独立浏览器（无父级宿主）：完全惰性');
{
  const env = makeEnv({ standalone: true });
  ok(env.posted.length === 0, '不打招呼（postMessage 一次都没有）');
  const btn = env.makeButton({ title: 'src/a.ts' });
  const event = env.dispatchClick(btn);
  ok(env.reactCalls.length === 1 && event.defaultPrevented === false, '照旧走 DSH 自身行为');
  ok(env.win.__dshVscodeFileLinks.version === clientPkg.version && env.win.__dshVscodeFileLinks.acked() === false, '暴露排障对象（version/acked）');
}

console.log('[9] v0.2.9：普通 <a href> 形式的工作区文件链接（Issue #32）');
{
  const env = makeEnv({ name: 'dsh-vscode-host' });
  env.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });

  // 分隔符相对路径 anchor：接管并转发
  const nested = env.makeAnchor({ href: '_tools/webread.ps1' });
  const ev1 = env.dispatchClick(nested);
  const reveal = env.posted.filter((m) => m.type === 'reveal');
  ok(ev1.defaultPrevented === true && ev1.stopped === true, 'anchor（含分隔符路径）被接管：preventDefault + stopPropagation');
  ok(reveal.length === 1 && reveal[0].path === '_tools/webread.ps1', 'anchor href 的路径被转发给宿主');
  ok(env.reactCalls.length === 0, 'anchor 接管后阻断浏览器默认跳转/DSH 行为');
  // 点击落在 anchor 内部子节点也命中
  const ev1b = env.dispatchClick(env.makeAnchorChild(nested));
  ok(ev1b.defaultPrevented === true, '点击落在 anchor 内部子节点也命中');

  // 宿主回执 ok=false → 回放一次 anchor 点击（恢复默认行为）
  env.hostMessage({ source: 'dsh-vscode-host', type: 'reveal-result', token: reveal[reveal.length - 1].token, ok: false });
  ok(env.reactCalls.length >= 1, 'anchor 回执 ok=false 时回放原始点击');

  // 不接管：外部链接 / 锚点 / 其它 scheme / 修饰键
  env.reactCalls.length = 0;
  const before = env.posted.filter((m) => m.type === 'reveal').length;
  env.dispatchClick(env.makeAnchor({ href: 'https://example.com/x' }));
  env.dispatchClick(env.makeAnchor({ href: 'http://example.com/y' }));
  env.dispatchClick(env.makeAnchor({ href: '#section-2' }));
  env.dispatchClick(env.makeAnchor({ href: 'mailto:a@b.com' }));
  env.dispatchClick(env.makeAnchor({ href: 'file:///C:/x.txt' }));
  env.dispatchClick(env.makeAnchor({ href: 'javascript:alert(1)' }));
  ok(env.posted.filter((m) => m.type === 'reveal').length === before, '外部链接 / 锚点 / 非本地 scheme 一律不接管');
  ok(env.reactCalls.length === 6, '以上点击均保持原有默认行为');

  env.reactCalls.length = 0;
  env.dispatchClick(env.makeAnchor({ href: '_tools/webread.ps1' }), { ctrlKey: true });
  ok(env.reactCalls.length === 1 && env.posted.filter((m) => m.type === 'reveal').length === before, '修饰键点击 anchor 不接管');

  // Windows 绝对路径（盘符）仍按本地路径接管
  const abs = env.makeAnchor({ href: 'D:/AIworkspace/_tools/webread.ps1' });
  env.dispatchClick(abs);
  const absReveal = env.posted.filter((m) => m.type === 'reveal').slice(-1)[0];
  ok(absReveal && absReveal.path === 'D:/AIworkspace/_tools/webread.ps1', '盘符绝对路径 anchor 也接管并转发');
}

console.log('[8] 插件卸载：监听器与定时器清理');
{
  const env = makeEnv({ name: 'dsh-vscode-host' });
  env.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });
  const btn = env.makeButton({ title: 'src/a.ts' });
  env.dispatchClick(btn);
  env.dispose();
  const before = env.reactCalls.length;
  env.dispatchClick(env.makeButton({ title: 'src/a.ts' }));
  ok(env.reactCalls.length === before + 1, '卸载后不再拦截');
  ok(env.timers.length === 0, '卸载后清掉待定定时器（不留悬挂回放）');
}

console.log('[9] diff 模式：带轮坐标 + reveal-ack 放宽等待');
{
  const ctx = {
    get: (name) => (name === 'sessions'
      ? { list: { getSnapshot: () => ({ byId: { 'session-ab12': { retainedBy: { mainView: 1 } } } }) } }
      : undefined)
  };
  const env = makeEnv({ name: 'dsh-vscode-host', ctx });
  env.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'diffAndOpen', diff: true });
  ok(env.win.__dshVscodeFileLinks.diffMode() === true, 'ack.diff=true 后进入 diff 模式');

  const btn = env.withTurn(env.makeButton({ title: 'src/a.ts' }), 7);
  env.dispatchClick(btn);
  let reveal = env.posted.filter((m) => m.type === 'reveal');
  ok(reveal.length === 1 && reveal[0].change && reveal[0].change.turn === 7, '带轮次（取自 data-chat-turn）');
  ok(reveal[0].change.sessionId === 'session-ab12', '带当前主视图会话 id');

  // reveal-ack 后：2.5 s 不回放，6 s 才回放
  env.hostMessage({ source: 'dsh-vscode-host', type: 'reveal-ack', token: reveal[0].token });
  env.runTimers(2500);
  ok(env.reactCalls.length === 0, '接单后 2.5 s 不回放（避免与 diff 双开）');
  env.runTimers(6000);
  ok(env.reactCalls.length === 1, '6 s 仍无结果才回放（绝不点了没反应）');

  // 没有轮标记（历史消息常见）：按规格 005 AC-7 / 013 只发 {path}，不带任何轮坐标——
  // 绝不拿「最新一轮」的变更冒充点击所属轮（真机：点先前轮次却看到最新轮内容）。
  const plain = env.makeButton({ title: 'src/b.ts' });
  env.dispatchClick(plain);
  reveal = env.posted.filter((m) => m.type === 'reveal');
  ok(reveal.length === 2 && reveal[1].change === undefined, '无轮标记时不带轮坐标（013：不跨轮展示）');
  ok(reveal[1].path === 'src/b.ts', '仍上报链接路径（宿主按 005 走 P0/L0）');
  env.hostMessage({ source: 'dsh-vscode-host', type: 'reveal-result', token: reveal[1].token, ok: true });

  // 拿不到会话 id：同样不带坐标（不能猜错会话）
  const env2 = makeEnv({ name: 'dsh-vscode-host' });
  env2.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'diffAndOpen', diff: true });
  const btn2 = env2.withTurn(env2.makeButton({ title: 'src/c.ts' }), 3);
  env2.dispatchClick(btn2);
  ok(env2.posted.filter((m) => m.type === 'reveal')[0].change === undefined, '读不到会话 id 时不带坐标');

  // 老宿主（ack 无 diff 字段）：即使有轮标记也不带坐标
  const env3 = makeEnv({ name: 'dsh-vscode-host', ctx });
  env3.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });
  const btn3 = env3.withTurn(env3.makeButton({ title: 'src/d.ts' }), 5);
  env3.dispatchClick(btn3);
  ok(env3.posted.filter((m) => m.type === 'reveal')[0].change === undefined, '未声明 diff 的宿主不带坐标（老宿主兼容）');

  // 真机退化①：客户端上下文只有属性访问（dsh 自家插件取服务一律用属性，不走 ctx.get）
  const propCtx = { sessions: { list: { getSnapshot: () => ({ byId: { 'session-pp': { retainedBy: { mainView: 1 } } } }) } } };
  const envP = makeEnv({ name: 'dsh-vscode-host', ctx: propCtx });
  envP.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'diffAndOpen', diff: true });
  const btnP = envP.withTurn(envP.makeButton({ title: 'src/p.ts' }), 2);
  envP.dispatchClick(btnP);
  const revP = envP.posted.filter((m) => m.type === 'reveal')[0];
  ok(revP && revP.change && revP.change.sessionId === 'session-pp' && revP.change.turn === 2, '无 ctx.get、只有属性访问时仍能带坐标');

  const uiCtx = { uiSession: { current: { getSnapshot: () => ({ key: 'session-ui' }) } } };
  const envU = makeEnv({ name: 'dsh-vscode-host', ctx: uiCtx });
  envU.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'diffAndOpen', diff: true });
  const btnU = envU.withTurn(envU.makeButton({ title: 'src/u.ts' }), 4);
  envU.dispatchClick(btnU);
  const revU = envU.posted.filter((m) => m.type === 'reveal')[0];
  ok(revU && revU.change && revU.change.sessionId === 'session-ui' && revU.change.turn === 4, 'uiSession 属性形状同样取到会话 id');

  // 真机退化②：链接落在没有轮标记的包装层里 → 取文档中「前一个」标记行的轮
  const rowBefore = { nodeType: 1, getAttribute: (n) => (n === 'data-chat-turn' ? '9' : null), __preceding: true };
  const rowAfter = { nodeType: 1, getAttribute: (n) => (n === 'data-chat-turn' ? '11' : null), __preceding: false };
  const envF = makeEnv({ name: 'dsh-vscode-host', ctx, rows: [rowBefore, rowAfter] });
  envF.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'diffAndOpen', diff: true });
  const btnF = envF.makeButton({ title: 'src/f.ts' });
  // 按钮位于两行之间：前一个标记行 precedes(2)，后一个 follows(4)。
  btnF.compareDocumentPosition = (row) => (row && row.__preceding ? 2 : 4);
  envF.dispatchClick(btnF);
  const revF = envF.posted.filter((m) => m.type === 'reveal')[0];
  ok(revF && revF.change && revF.change.turn === 9, '祖先无标记时取「前一个」标记行的轮');
  ok(revF.change.turn !== 11, '后面的标记行不算（不误取下一轮）');

  // 全文档没有任何标记：同样不带坐标（013 移除 latest 兜底，回到 005 AC-7）
  const envN = makeEnv({ name: 'dsh-vscode-host', ctx });
  envN.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'diffAndOpen', diff: true });
  const btnN = envN.makeButton({ title: 'src/n.ts' });
  btnN.compareDocumentPosition = () => 2;
  envN.dispatchClick(btnN);
  const revN = envN.posted.filter((m) => m.type === 'reveal')[0];
  ok(revN && revN.change === undefined, '全无轮标记时不带坐标（013 移除 latest，不展示别的轮）');
}

console.log('[10] 布局 ack 不得覆盖文件链接模式（真机回归）');
{
  const ctx = { sessions: { list: { getSnapshot: () => ({ byId: { 'session-lay': { retainedBy: { mainView: 1 } } } }) } } };
  // 宿主在 iframe 加载时先发文件链接 ack，紧接着发侧栏布局 ack（{layout:true}）。
  const env = makeEnv({ name: 'dsh-vscode-host', ctx });
  env.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'diffAndOpen', diff: true });
  env.hostMessage({ source: 'dsh-vscode-host', type: 'ack', layout: true });
  ok(env.win.__dshVscodeFileLinks.diffMode() === true, '布局 ack 之后仍保持 diff 模式');
  const btn = env.withTurn(env.makeButton({ title: 'src/lay.ts' }), 6);
  env.dispatchClick(btn);
  const reveal = env.posted.filter((m) => m.type === 'reveal')[0];
  ok(reveal && reveal.change && reveal.change.turn === 6, '布局 ack 之后点击仍带轮坐标');
  ok(reveal.change.sessionId === 'session-lay', '布局 ack 之后坐标里的会话 id 未串');

  // 反向顺序：布局 ack 先到、文件链接 ack 后到。
  const env2 = makeEnv({ name: 'dsh-vscode-host', ctx });
  env2.hostMessage({ source: 'dsh-vscode-host', type: 'ack', layout: true });
  env2.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'diffAndOpen', diff: true });
  ok(env2.win.__dshVscodeFileLinks.diffMode() === true, '布局 ack 先到时也能进入 diff 模式');

  // 只有布局 ack（文件链接未启用）：不能把页面标记成已接管。
  const env3 = makeEnv({ name: 'dsh-vscode-host' });
  env3.hostMessage({ source: 'dsh-vscode-host', type: 'ack', layout: true });
  ok(env3.win.__dshVscodeFileLinks.acked() === false, '仅布局 ack 不算文件链接接管');
  const btn3 = env3.withTurn(env3.makeButton({ title: 'src/only-layout.ts' }), 2);
  env3.dispatchClick(btn3);
  ok(env3.posted.filter((m) => m.type === 'reveal').length === 0, '仅布局 ack 时不接管点击（保持 DSH 自身行为）');
}

console.log('[11] 会话 cwd 上报与诊断日志（规格 011）');
{
  const ctx = {
    get: (name) => (name === 'sessions'
      ? { list: { getSnapshot: () => ({ byId: { 'session-cw': { retainedBy: { mainView: 1 }, cwd: '/w/other' } } }) } }
      : undefined)
  };
  const env = makeEnv({ name: 'dsh-vscode-host', ctx });
  env.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'diffAndOpen', diff: true });
  const btn = env.withTurn(env.makeButton({ title: 'src/a.ts' }), 7);
  env.dispatchClick(btn);
  const reveal = env.posted.filter((m) => m.type === 'reveal')[0];
  ok(reveal.cwd === '/w/other', '上报 DSH 会话 cwd（相对链接的基准）');
  ok(env.win.__dshVscodeFileLinks.cwd() === '/w/other', '排障对象能读到 cwd');
  const log = env.win.__dshVscodeFileLinks.log();
  ok(log.length === 1 && log[0].path === 'src/a.ts' && log[0].cwd === '/w/other' && log[0].result === 'pending', '环形日志记下点击（path/cwd/result）');
  ok(log[0].change && log[0].change.turn === 7, '日志里带坐标（不猜轮次）');
  env.hostMessage({ source: 'dsh-vscode-host', type: 'reveal-result', token: reveal.token, ok: true });
  ok(env.win.__dshVscodeFileLinks.log()[0].result === 'ok', '日志记录结果（ok）');
  env.win.__dshVscodeFileLinks.clear();
  ok(env.win.__dshVscodeFileLinks.log().length === 0, '日志可清空');

  // 会话取不到 cwd（老版 dsh）：不带 cwd 字段，宿主退回旧解析
  const noCwdCtx = { sessions: { list: { getSnapshot: () => ({ byId: { 'session-nc': { retainedBy: { mainView: 1 } } } }) } } };
  const env2 = makeEnv({ name: 'dsh-vscode-host', ctx: noCwdCtx });
  env2.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'diffAndOpen', diff: true });
  env2.dispatchClick(env2.withTurn(env2.makeButton({ title: 'src/b.ts' }), 2));
  const rev2 = env2.posted.filter((m) => m.type === 'reveal')[0];
  ok(rev2.cwd === undefined, '取不到 cwd 时不带该字段（不传空串）');

  // 失败结果也进日志（用户报「只开侧栏」时能看到宿主回了 failed + 原因码）
  env2.hostMessage({ source: 'dsh-vscode-host', type: 'reveal-result', token: rev2.token, ok: false, reason: 'no-text' });
  ok(env2.win.__dshVscodeFileLinks.log()[0].result === 'failed', '宿主回失败时日志记 failed');
  ok(env2.win.__dshVscodeFileLinks.log()[0].reason === 'no-text', '日志记下失败原因码（断点可定位）');
}

console.log('[12] 行号链接（spec 025）：形态 A/B 解析、带 line 不取 change、外部形状不接管');
{
  // AC-1 形态 A：title 纯路径、文字带行号（DSH oK 组件的真实形状）
  const env = makeEnv({ name: 'dsh-vscode-host' });
  env.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });
  env.dispatchClick(env.makeButton({ title: 'test/a.js', text: 'test/a.js:273' }));
  const rev = env.posted.filter((m) => m.type === 'reveal')[0];
  ok(rev.path === 'test/a.js' && rev.line === 273, 'AC-1 形态 A：path 剥行号 + line=273');
  ok(rev.change === undefined, 'AC-1 带行号不带轮坐标 change（不开 diff 的前提）');
  env.hostMessage({ source: 'dsh-vscode-host', type: 'reveal-result', token: rev.token, ok: true });

  // AC-4 行号形状（对齐 DSH Fp() 与宿主 stripLinkLineSuffix）：只取起始行
  const cases = [
    { text: 'a.ts:12', line: 12 },
    { text: 'a.ts:12:34', line: 12 },
    { text: 'a.ts:12-20', line: 12 },
    { text: 'a.ts#L12', line: 12 },
    { text: 'a.ts#L12-L20', line: 12 }
  ];
  for (const c of cases) {
    const e2 = makeEnv({ name: 'dsh-vscode-host' });
    e2.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });
    e2.dispatchClick(e2.makeButton({ title: 'a.ts', text: c.text }));
    const r = e2.posted.filter((m) => m.type === 'reveal')[0];
    ok(r && r.path === 'a.ts' && r.line === c.line, 'AC-4 形状 ' + c.text + ' → path=a.ts, line=' + c.line);
  }

  // AC-3 diff 模式：带行号仍不取轮坐标（宿主据此跳过 diff）
  const ctx = {
    get: (n) => (n === 'sessions'
      ? { list: { getSnapshot: () => ({ byId: { 'session-l2': { retainedBy: { mainView: 1 } } } }) } }
      : undefined)
  };
  const envD = makeEnv({ name: 'dsh-vscode-host', ctx });
  envD.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'diffAndOpen', diff: true });
  envD.dispatchClick(envD.withTurn(envD.makeButton({ title: 'test/a.js', text: 'test/a.js:9' }), 7));
  const revD = envD.posted.filter((m) => m.type === 'reveal')[0];
  ok(revD.line === 9 && revD.change === undefined, 'AC-3 diff 模式带行号：有 line、无 change（不开 diff）');
  // 反向：同模式不带行号仍取坐标（005 不倒退）
  envD.dispatchClick(envD.withTurn(envD.makeButton({ title: 'test/b.js' }), 8));
  const revD2 = envD.posted.filter((m) => m.type === 'reveal')[1];
  ok(revD2.line === undefined && revD2.change && revD2.change.turn === 8, 'AC-3 反向：无行号链接仍带轮坐标（005 行为不变）');

  // AC-2 形态 B：<a href="裸文件名:行号">（白屏元凶：DSH 不挂 onClick、旧插件 scheme 检查拒掉）
  const envA = makeEnv({ name: 'dsh-vscode-host' });
  envA.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });
  const evA = envA.dispatchClick(envA.makeAnchor({ href: 'package.json:348', text: 'package.json:348' }));
  const revA = envA.posted.filter((m) => m.type === 'reveal')[0];
  ok(evA.defaultPrevented === true && evA.stopped === true, 'AC-2 形态 B 被接管（阻止浏览器默认导航 → 面板不再白屏）');
  ok(revA && revA.path === 'package.json' && revA.line === 348, 'AC-2 形态 B：path + line=348');
  ok(envA.reactCalls.length === 0, 'AC-2 接管后不触发 DSH 自身行为');
  // anchor 的 #L 形状
  envA.dispatchClick(envA.makeAnchor({ href: 'docs/x/spec.md#L12' }));
  const revF = envA.posted.filter((m) => m.type === 'reveal').slice(-1)[0];
  ok(revF.path === 'docs/x/spec.md' && revF.line === 12, 'AC-4 anchor #L12 剥后缀取起始行');

  // AC-4 负面：带 :数字 的外部 scheme / 锚点仍不接管
  const beforeNeg = envA.posted.filter((m) => m.type === 'reveal').length;
  envA.reactCalls.length = 0;
  envA.dispatchClick(envA.makeAnchor({ href: 'https://example.com/a:12' }));
  envA.dispatchClick(envA.makeAnchor({ href: 'tel:123' }));
  envA.dispatchClick(envA.makeAnchor({ href: 'data:123' }));
  envA.dispatchClick(envA.makeAnchor({ href: '#sec' }));
  ok(envA.posted.filter((m) => m.type === 'reveal').length === beforeNeg,
    'AC-4 外部/scheme/锚点形状（即使以 :数字 结尾）一律不接管');
  ok(envA.reactCalls.length === 4, 'AC-4 以上点击保持默认行为');

  // AC-6 回归：不带行号的按钮不产生 line 字段（025 前行为逐字节一致）
  const envN = makeEnv({ name: 'dsh-vscode-host' });
  envN.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });
  envN.dispatchClick(envN.makeButton({ title: 'src/a.ts' }));
  const revN = envN.posted.filter((m) => m.type === 'reveal')[0];
  ok(revN.path === 'src/a.ts' && revN.line === undefined, 'AC-6 无行号按钮不带 line 字段');
}

console.log('[13] 变更卡片点击（spec 026）：文件行/header → 本轮 diff、折叠与修饰键不接管');
{
  const ctx = { uiSession: { current: { getSnapshot: () => ({ key: 'session-card' }) } } };
  const files = ['/w/repo/docs/TESTING.md', '/w/repo/test/a.test.js'];

  // AC-1 文件行：接管 + 绝对路径 + 轮坐标 + card:true，回执 ok 不回放
  const env = makeEnv({ name: 'dsh-vscode-host', ctx });
  env.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });
  const c1 = env.makeChangedCard({ files });
  env.withTurn(c1.rows[0], 4);
  const ev1 = env.dispatchClick(c1.rows[0]);
  const rev1 = env.posted.filter((m) => m.type === 'reveal');
  ok(ev1.defaultPrevented === true && ev1.stopped === true, 'AC-1 文件行被接管（preventDefault + stopPropagation）');
  ok(rev1.length === 1 && rev1[0].path === '/w/repo/docs/TESTING.md', 'AC-1 隐藏 span 的绝对路径被转发');
  ok(rev1[0].card === true, 'AC-1 reveal 带 card:true');
  ok(rev1[0].change && rev1[0].change.turn === 4 && rev1[0].change.sessionId === 'session-card',
    'AC-1 带轮坐标 {sessionId, turn}（data-chat-turn 祖先 + uiSession）');
  ok(env.reactCalls.length === 0, 'AC-1 DSH 原行为被阻断');
  env.hostMessage({ source: 'dsh-vscode-host', type: 'reveal-result', token: rev1[0].token, ok: true });
  ok(env.reactCalls.length === 0, 'AC-1 回执 ok=true 不回放');

  // AC-2 多文件 header（自身无 aria-describedby）→ 取第一个文件行的路径
  const env2 = makeEnv({ name: 'dsh-vscode-host', ctx });
  env2.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });
  const c2 = env2.makeChangedCard({ files });
  env2.withTurn(c2.header, 4);
  env2.dispatchClick(c2.header);
  const rev2 = env2.posted.filter((m) => m.type === 'reveal')[0];
  ok(rev2 && rev2.path === files[0] && rev2.card === true,
    'AC-2 多文件 header 取第一个文件的路径（对齐 DSH openReview(0)）');

  // AC-2 单文件卡片：header 自带 aria-describedby → 同一取路径逻辑
  const env3 = makeEnv({ name: 'dsh-vscode-host', ctx });
  env3.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });
  const c3 = env3.makeChangedCard({ files: ['/w/repo/only.ts'], single: true });
  env3.withTurn(c3.header, 2);
  env3.dispatchClick(c3.header);
  const rev3 = env3.posted.filter((m) => m.type === 'reveal')[0];
  ok(rev3 && rev3.path === '/w/repo/only.ts' && rev3.card === true, 'AC-2 单文件 header 自带 describedby 取自身路径');

  // AC-3 折叠按钮（卡片内唯一带 aria-expanded 的）不接管
  const env4 = makeEnv({ name: 'dsh-vscode-host', ctx });
  env4.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });
  const c4 = env4.makeChangedCard({ files });
  const ev4 = env4.dispatchClick(c4.toggle);
  ok(env4.posted.filter((m) => m.type === 'reveal').length === 0, 'AC-3 折叠按钮不发 reveal');
  ok(ev4.defaultPrevented === false && env4.reactCalls.length === 1, 'AC-3 折叠按钮保持 DSH 原行为（展开/收起照常）');

  // AC-4 修饰键逃生口：Ctrl 点击文件行 → 不接管（DSH 右侧栏 review 照常）
  const env5 = makeEnv({ name: 'dsh-vscode-host', ctx });
  env5.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });
  const c5 = env5.makeChangedCard({ files });
  env5.dispatchClick(c5.rows[0], { ctrlKey: true });
  ok(env5.posted.filter((m) => m.type === 'reveal').length === 0 && env5.reactCalls.length === 1,
    'AC-4 Ctrl+点击不接管（DSH review 照常打开）');

  // AC-8 拿不到 sessionId/turn → 不带 change 但仍带 card:true（宿主按 P0 git 降级）
  const env6 = makeEnv({ name: 'dsh-vscode-host' });
  env6.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });
  const c6 = env6.makeChangedCard({ files });
  env6.dispatchClick(c6.rows[0]);
  const rev6 = env6.posted.filter((m) => m.type === 'reveal')[0];
  ok(rev6 && rev6.card === true && rev6.change === undefined, 'AC-8 无坐标 → 无 change 但仍带 card:true（不猜轮次）');

  // AC-5 反向：普通文件链接不带 card 字段（025 行为逐字节不变）
  const env7 = makeEnv({ name: 'dsh-vscode-host', ctx });
  env7.hostMessage({ source: 'dsh-vscode-host', type: 'ack', fileLinks: true, mode: 'revealAndOpen' });
  env7.dispatchClick(env7.makeButton({ title: 'src/plain.ts' }));
  const rev7 = env7.posted.filter((m) => m.type === 'reveal')[0];
  ok(rev7 && rev7.card === undefined && rev7.path === 'src/plain.ts', '普通文件链接不带 card 字段（025 行为不变）');
}

console.log('\n全部通过：' + passed + ' 项断言 ✓');
process.exit(0);
