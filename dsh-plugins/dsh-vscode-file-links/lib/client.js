// dsh-vscode-file-links client bundle (ModuleLoader format)
//
// 作用：DSH 对话里「工作区文件/文件夹链接」由宿主渲染成一个 <button>
// （className 含 CSS Modules 的 fileLink——0.2.1-rc.2 实测在 dsh-client-ui-tool 的
// 工具卡片里，title 为目标路径），点击时 DSH 自身会在右侧边栏打开该文件。
// 当 DSH 页面被 Deepseek-Harness-for-VS-Code 扩展以跨源 iframe 内嵌时，
// 我们希望这次点击改为「在 VS Code 资源管理器中定位并打开」。
//
// v0.2.9 起额外处理普通 <a href> 链接（Issue #32 的建议）：某些 DSH 版本/渲染
// 分支会把本地路径渲染成 <a> 而不是 button.fileLink；对「本地路径形状」的 href
// 同样先交给宿主解析，宿主拒绝时回放原始点击，保持 DSH/浏览器默认行为。
//
// v0.3.0 起支持「文件名:行号」链接（spec 025）：button 形态的行号在按钮文字里
// （title 只放纯路径）、裸 <a href="pkg.json:348"> 形态的行号在 href 上——后者
// 会被 DSH 的 Fp() 当成「合法 scheme URL」而渲染成无 onClick 的普通锚点（旧代码
// 的 scheme 检查同样误拒 → 放任浏览器默认导航 → 面板白屏）。两条形态统一剥出
// {path, line} 后带 line 上报；带行号的链接一律不开 diff（不取轮坐标）。
//
// v0.4.0 起接管「已编辑 N 个文件」变更卡片（spec 026）：命中 data-changed-files
// 卡片内的 header/文件行按钮时，取 aria-describedby 隐藏 span 的绝对路径 +
// data-chat-turn 轮坐标，带 card:true 上报——宿主无条件开本轮 diff（P1→P0→L0）。
// 折叠按钮（aria-expanded）与修饰键点击不接管（后者在 onClickCapture 开头统一放行）。
//
// 链路：本插件捕获点击 → window.parent.postMessage → webview 中继 → 扩展宿主
//       → revealInExplorer / 打开文件（或变更 diff）→ 回执沿原路返回。
//
// diff 模式（规格 005）：宿主 ack 里带 `diff: true` 时，点击会额外带「会话 + 轮」
// 坐标（`change`），宿主据此在 VS Code 里打开该轮的并排 diff；取数超过默认超时时
// 宿主会先回 `reveal-ack`，本插件据此把等待放宽到 DIFF_WAIT_MS，避免超时回放导致
// 「diff 与 DSH 侧栏同时打开」。拿不到坐标就不带（宿主会退回 HEAD 对比）——
// 规格 013：无轮标记时**不再**改发 `{latest:true}` 跨轮坐标，绝不拿别的轮
// （往往是最新一轮）的变更冒充点击所属轮。
// 坐标提取有两条退路（2026-10-28 真机排查后加）：会话服务优先属性访问（真机客户端
// 上下文里 `ctx.get('uiSession')` 不一定解析得到）；轮次在自身祖先没有
// `data-chat-turn` 时，退而取文档中「前一个」带标记的行。
//
// 三条底线（安全 + 兼容）：
// 1. 只在宿主完成握手（ack）后接管；独立浏览器 / 其它宿主里完全不介入；
// 2. 只有宿主确认「能在当前 VS Code 工作区里打开」才吞掉这次点击；否则回放原始
//    点击，保持 DSH 自身行为（在 DSH 侧边栏打开）——绝不出现「点了没反应」；
// 3. 带修饰键（Ctrl/Cmd/Shift/Alt）的点击一律不接管，随时可强制走 DSH 行为。

window.__ModuleLoader__.load({ id: 'dsh-vscode-file-links', factory: (require) => {
  var module = { exports: {} }
  var exports = module.exports

  var PLUGIN_VERSION = '0.4.0'
  // 父级 webview（VS Code 扩展）的身份标记：iframe name 属性 + 消息 source 字段。
  var HOST_ID = 'dsh-vscode-host'
  var SELF_ID = 'dsh-vscode-file-links'
  var HELLO_INTERVAL_MS = 400
  var HELLO_MAX_TRIES = 25
  var REVEAL_TIMEOUT_MS = 2500
  // 宿主回「已接单」（reveal-ack）后的等待上限，必须与扩展的 DIFF_TIMEOUT_MS 一致。
  var DIFF_WAIT_MS = 6000
  var PATH_MAX_LENGTH = 4096
  // DSH 会话流里的轮标记（每个消息节点外面那层）：取它才能定位「点击属于哪一轮」。
  var TURN_ATTR = 'data-chat-turn'
  var MAX_TURN = 1000000
  var MAX_SESSION_ID = 128
  // 形如 `_fileLink_<hash>` 的 CSS Modules 类名：哈希后缀随版本变化，
  // 因此按 token 里的局部名匹配，不绑定完整类名。
  var FILE_LINK_CLASS = 'fileLink'

  var acked = false
  var replaying = false
  var helloTimer = null
  var helloTries = 0
  // 宿主是否要轮级变更（diffAndOpen 模式）；老宿主不带该字段时为 false。
  var diffMode = false
  // 客户端根上下文：用于读「当前会话 id」（取不到就不带坐标，不阻断点击）。
  var rootCtx = null
  var pending = {}
  // 诊断环形日志（规格 011）：最近若干次点击的【输入 + 结果】，不写磁盘、不含文件内容。
  // 用途：用户报「点了就开 DSH 侧栏」时，一行 __dshVscodeFileLinks.log() 就能看到
  // 是「没有轮标记」「cwd 缺失」还是「宿主回了失败」，不用猜。
  var trace = []
  var TRACE_MAX = 20

  /** 是否被宿主内嵌（独立浏览器里 parent === self）。 */
  function inIframe() {
    try { return window.parent !== window } catch (e) { return false }
  }

  /** 父级是否为 VS Code 扩展的 webview（iframe name 标记，仅用于判断要不要打招呼）。 */
  function hostHinted() {
    try { return window.name === HOST_ID } catch (e) { return false }
  }

  /** 向父级（webview）发消息：附带自身身份标记。 */
  function postToHost(payload) {
    payload.source = SELF_ID
    payload.version = PLUGIN_VERSION
    try {
      // 目标 origin 无法从 iframe 内可靠得知（跨源），固定用户点击产生的路径本身
      // 也不敏感；宿主侧按 event.source + event.origin 双重校验，只认自己的 iframe。
      window.parent.postMessage(payload, '*')
    } catch (e) { /* 父级不可达：静默失败，行为回落到 DSH 自身 */ }
  }

  /** 停止握手重试。 */
  function stopHello() {
    if (helloTimer !== null) {
      window.clearInterval(helloTimer)
      helloTimer = null
    }
  }

  /** 周期性向宿主打招呼，直到拿到 ack（插件可能在 webview 就绪前后任意时刻加载）。 */
  function startHello() {
    if (!inIframe() || acked || helloTimer !== null) return
    postToHost({ type: 'hello' })
    helloTries += 1
    if (helloTries >= HELLO_MAX_TRIES) return
    helloTimer = window.setInterval(function () {
      if (acked || helloTries >= HELLO_MAX_TRIES) { stopHello(); return }
      helloTries += 1
      postToHost({ type: 'hello' })
    }, HELLO_INTERVAL_MS)
  }

  /** 事件目标是否为 DSH 渲染的文件链接按钮（含点击落在内部图标/文字上的情形）。 */
  function fileLinkButtonOf(node) {
    if (!node || typeof node.closest !== 'function') return null
    var button = node.closest('button')
    if (!button) return null
    var cls = button.getAttribute('class') || ''
    var parts = cls.split(/\s+/)
    for (var i = 0; i < parts.length; i++) {
      if (parts[i].indexOf(FILE_LINK_CLASS) >= 0) return button
    }
    return null
  }

  /** 友好的本地路径形状检查：排除 URL、多行文本、超长字符串。 */
  function looksLikePath(value) {
    if (typeof value !== 'string') return false
    var v = value.trim()
    if (v.length === 0 || v.length > PATH_MAX_LENGTH) return false
    if (v.indexOf('\n') >= 0 || v.indexOf('\r') >= 0 || v.indexOf('\u0000') >= 0) return false
    // 带 scheme 的 URL（http://、data: 等）不是本地路径；Windows 盘符 `C:\` 不受影响。
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return false
    return true
  }

  /**
   * 从链接文本剥出「路径 + 行号」（spec 025 AC-4）。
   * 支持的行号形状与 DSH Fp() / 宿主 stripLinkLineSuffix 同构：
   *   `a.ts:12`、`a.ts:12:34`（行:列，取行）、`a.ts:12-20`（范围，取起始行）、
   *   `a.ts#L12`、`a.ts#L12-L20`。
   * 没有行号时原样返回（line=0）；`#非行号锚点` 不剥（保持 025 前行为）。
   * 只认「行号 ≥ 1」——`:0` 不是合法行号，整串按无行号处理。
   * @param {string} value
   * @returns {{path: string, line: number}}
   */
  function parsePathLine(value) {
    var v = typeof value === 'string' ? value : ''
    if (v === '') return { path: '', line: 0 }
    var hash = v.indexOf('#')
    if (hash >= 0) {
      // #L12 / #L12-L20 形状（不区分大小写）；其它 fragment 原样保留不剥。
      var hm = /^#L(\d+)(?:-L\d+)?$/i.exec(v.slice(hash))
      if (hm) {
        var hp = v.slice(0, hash)
        var hl = parseInt(hm[1], 10)
        if (hp !== '' && hl >= 1) return { path: hp, line: hl }
        return { path: '', line: 0 }
      }
      return { path: v, line: 0 }
    }
    // :12 / :12:34 / :12-20 —— 取第一个数字（起始行），与 DSH Fp() 的分组一致。
    var m = /:(\d+)(?::\d+|-\d+)?$/.exec(v)
    if (m) {
      var p = v.slice(0, v.length - m[0].length)
      var n = parseInt(m[1], 10)
      if (p !== '' && n >= 1) return { path: p, line: n }
      if (p === '') return { path: '', line: 0 }
    }
    return { path: v, line: 0 }
  }

  /**
   * href 的 scheme 部分（`package.json:348` → `package.json`，`https://x` → `https`）；
   * 无 scheme 返回空串。只用于非文件 scheme 黑名单判断，不做路径语义。
   * @param {string} v
   * @returns {string}
   */
  function schemeOf(v) {
    var m = /^([a-z][a-z0-9+.-]*):/i.exec(v)
    return m ? m[1].toLowerCase() : ''
  }

  // 已知「非文件」scheme 黑名单（spec 025 AC-4）：这些 scheme 即使以 `:数字` 结尾
  // （tel:123、data:123）也不接管——否则剥掉行号后会把 `tel` 误当本地路径。
  // 不在名单里的未知 scheme（如 foo:123）接管失败时由宿主回执 ok=false → 回放，
  // 与不接管的可见行为一致（只是多一次往返），不会「点了没反应」。
  var NON_FILE_SCHEMES = {
    http: 1, https: 1, ftp: 1, ftps: 1, file: 1, mailto: 1, tel: 1, sms: 1,
    data: 1, javascript: 1, vbscript: 1, blob: 1, vscode: 1, 'dsh-app': 1,
    ws: 1, wss: 1, git: 1, ssh: 1, news: 1, irc: 1, market: 1, callto: 1,
    skype: 1, zoom: 1, about: 1, chrome: 1, 'view-source': 1
  }

  /**
   * 取出链接目标「路径 + 行号」（spec 025）：DSH 把纯路径写在 title 上，而
   * `path:line` 形式的行号通常只在按钮文字里（oK 组件：title=Fp() 剥好的 path，
   * 文字=模型书写的原始 label）。title 与文字各剥一次，行号只在「文字剥出的路径
   * 与 title 对得上」时才认（防错配）；无 title 时退回文字（图片预览链接等）。
   * @param {HTMLElement} button
   * @returns {{path: string, line: number}} path 为空串表示不可用
   */
  function linkTargetOfButton(button) {
    var title = button.getAttribute('title')
    var text = button.textContent || ''
    if (typeof title === 'string' && looksLikePath(title)) {
      var t = parsePathLine(title.trim())
      if (t.line === 0 && typeof text === 'string' && text.trim() !== '') {
        var x = parsePathLine(text.trim())
        // 文字剥出的路径 = title 或 title 的短标签（spec.md ↔ docs/x/spec.md）才认行号。
        var shortLabel = t.path.slice(-(x.path.length + 1)) === '/' + x.path
        if (x.line > 0 && (x.path === t.path || shortLabel)) t.line = x.line
      }
      return t
    }
    if (looksLikePath(text)) return parsePathLine(text.trim())
    return { path: '', line: 0 }
  }

  function nextToken() {
    return 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
  }

  /** 事件目标是否为普通 <a href> 链接（Issue #32：某些渲染分支用 anchor）。 */
  function fileLinkAnchorOf(node) {
    if (!node || typeof node.closest !== 'function') return null
    return node.closest('a[href]')
  }

  /**
   * 从 anchor 的 href 里取「本地路径 + 行号」；外部链接/锚点/非本地 scheme 返回
   * 空 path（不接管，保持 DSH 与浏览器默认行为）。
   *
   * spec 025 关键顺序：**先查 scheme 黑名单，再剥行号，最后才做 scheme 形状检查**。
   * 旧代码直接对整串做 `^[a-z][a-z0-9+.-]*:` 检查，会把 `package.json:348` 这种
   * 「裸文件名:行号」误判成 scheme 拒掉 → 放任浏览器默认导航 → 面板白屏（真机
   * 2026-11-27）。剥掉行号后 `package.json` 不再含冒号，形状检查自然通过；而
   * `https://x/y:12` 剥后仍是 `https://…`，照旧被拒。
   * @param {any} anchor
   * @returns {{path: string, line: number}} path 为空串表示不接管
   */
  function anchorTargetOf(anchor) {
    var href = anchor.getAttribute('href')
    if (typeof href !== 'string') return { path: '', line: 0 }
    var v = href.trim()
    if (v === '' || v.charAt(0) === '#') return { path: '', line: 0 }
    // 真 scheme（http/tel/data…）即使以 :数字 结尾也不接管：剥行号后会只剩裸词，
    // 形状检查拦不住（tel:123 → tel），必须在剥之前按黑名单拒掉。
    if (NON_FILE_SCHEMES[schemeOf(v)]) return { path: '', line: 0 }
    var target = parsePathLine(v)
    var p = target.path
    if (p === '') return { path: '', line: 0 }
    if (!/^[a-z]:[\\/]/i.test(p) && /^[a-z][a-z0-9+.-]*:/i.test(p)) return { path: '', line: 0 }
    if (!looksLikePath(p)) return { path: '', line: 0 }
    return target
  }

  /**
   * 事件目标是否落在「已编辑 N 个文件」变更卡片内（spec 026）。
   * 只认稳定属性 `data-changed-files`（React data-attr）——CSS 类名是 hash 前缀、
   * aria-label 是本地化文案，两者跨版本都会变，一律不绑。
   * @param {Node} node
   * @returns {any} 卡片元素；不在卡片内返回 null
   */
  function changedFilesCardOf(node) {
    if (!node || typeof node.closest !== 'function') return null
    return node.closest('[data-changed-files]')
  }

  /**
   * 取卡片按钮对应的文件绝对路径（spec 026 AC-1/AC-2）。
   * 路径藏在 `aria-describedby` 指向的隐藏 span 里（React useId，id 形如 `:r1c:-0`）。
   * 多文件卡片的 header 自带没有 describedby → 兜底取**第一个文件行**的
   * （对齐 DSH openReview(0)：header 点击停在第一个文件）。
   * @param {HTMLElement} button 卡片内的 header / 文件行按钮
   * @param {any} card 卡片根元素
   * @returns {string} 绝对路径；取不到返回空串（不接管）
   */
  function cardPathOf(button, card) {
    var id = button.getAttribute('aria-describedby')
    if (!id && card && typeof card.querySelector === 'function') {
      var first = card.querySelector('[aria-describedby]')
      id = first && typeof first.getAttribute === 'function' ? first.getAttribute('aria-describedby') : ''
    }
    if (!id || typeof document.getElementById !== 'function') return ''
    var span = document.getElementById(id)
    var text = span && typeof span.textContent === 'string' ? span.textContent.trim() : ''
    return looksLikePath(text) ? text : ''
  }

  /**
   * 卡片点击的轮坐标 {sessionId, turn}（spec 026 AC-1/AC-8）。
   * 与 coordsOf 的区别：**不 gated on diffMode**——卡片在任何模式下都要轮级数据；
   * 拿不到 sessionId 或 turn 就返回 null（不猜轮次，013 语义），宿主按 P0 git 降级。
   * @param {Node} node 按钮（轮标记在 data-chat-turn 祖先上）
   * @returns {{sessionId: string, turn: number} | null}
   */
  function cardCoords(node) {
    var sessionId = currentSessionId()
    if (sessionId === '') return null
    var turn = turnOf(node)
    if (turn === 0) return null
    return { sessionId: sessionId, turn: turn }
  }

  /**
   * 祖先里没有轮标记时的退路：取文档中「位于该链接之前」的最后一个带标记的行。
   * DSH 的行按轮顺序排列，链接若落在没有标记的包装层里，它逻辑上属于最近的
   * 前一个轮；只读页面上现成的标记（spec 005 第 9 节），不改 DOM。
   * @param {Node} node
   * @returns {number} 轮次；取不到返回 0
   */
  function nearestTurnBefore(node) {
    if (!document || typeof document.querySelectorAll !== 'function') return 0
    if (!node || typeof node.compareDocumentPosition !== 'function') return 0
    var rows
    try {
      rows = document.querySelectorAll('[' + TURN_ATTR + ']')
    } catch (e) { return 0 }
    var best = 0
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i]
      if (!row || row === node) continue
      var rel = 0
      try {
        rel = node.compareDocumentPosition(row)
      } catch (e2) { return 0 }
      // 4 = DOCUMENT_POSITION_FOLLOWING：后面的行不属于本次点击，且行序单调，可提前停。
      if (rel & 4) break
      // 2 = DOCUMENT_POSITION_PRECEDING：取最后一个前序标记行。
      if (rel & 2) {
        var rowRaw = row.getAttribute ? row.getAttribute(TURN_ATTR) : null
        if (typeof rowRaw === 'string' && /^\d+$/.test(rowRaw)) {
          var rowTurn = parseInt(rowRaw, 10)
          if (rowTurn >= 1 && rowTurn <= MAX_TURN) best = rowTurn
        }
      }
    }
    return best
  }

  /**
   * 点击所属轮：向上找带轮标记的元素（DSH 每条消息外面那层有 data-chat-turn）；
   * 自身祖先没有时，退而取文档中前一个带标记的行（链接落在无标记包装层里的情形）。
   * 都找不到就不带坐标（宿主退回 HEAD 对比），不阻断点击。
   */
  function turnOf(node) {
    var el = node
    var guard = 0
    while (el && el.nodeType === 1 && guard < 64) {
      guard += 1
      var raw = el.getAttribute ? el.getAttribute(TURN_ATTR) : null
      if (typeof raw === 'string' && /^\d+$/.test(raw)) {
        var turn = parseInt(raw, 10)
        if (turn >= 1 && turn <= MAX_TURN) return turn
      }
      el = el.parentElement
    }
    return nearestTurnBefore(node)
  }

  /**
   * 取客户端上下文里的服务：优先属性访问（真机客户端上下文里 `ctx.get('uiSession')`
   * 不一定解析得到——dsh 自家客户端插件取这两个服务一律用属性），再退回 `ctx.get`。
   * @param {string} name
   * @returns {any} 取不到返回 null
   */
  function serviceOf(name) {
    if (!rootCtx) return null
    try {
      var own = rootCtx[name]
      if (own !== undefined && own !== null) return own
    } catch (e) { /* 上下文代理可能拒绝访问：走下一条退路 */ }
    try {
      if (typeof rootCtx.get === 'function') {
        var got = rootCtx.get(name)
        if (got !== undefined && got !== null) return got
      }
    } catch (e2) { /* 服务未就绪：走下一条退路 */ }
    return null
  }

  /**
   * 取某服务的列表快照（服务缺失/未就绪时返回 null）。
   * @param {string} name
   * @returns {any}
   */
  function snapshotOf(name) {
    var service = serviceOf(name)
    try {
      if (service && service.list && typeof service.list.getSnapshot === 'function') {
        return service.list.getSnapshot()
      }
    } catch (e) { /* 快照未就绪 */ }
    return null
  }

  /**
   * 当前主视图会话的 cwd：DSH 把链接渲染成「相对会话 cwd」的相对路径，宿主拿它做基准
   * （规格 011——不拿 cwd 就只能拿 VS Code 文件夹瞎猜，会定位到同名的另一个文件）。
   * 与 dsh-vscode-workspace 同源：uiSession.current 优先，再退回 retainedBy.mainView。
   * @returns {string} 取不到返回空串（宿主会退回旧的多根猜测）
   */
  function currentSessionCwd() {
    if (!rootCtx) return ''
    var snap = snapshotOf('sessions')
    var byId = snap && snap.byId
    if (!byId) return ''
    try {
      var ui = serviceOf('uiSession')
      var current = ui && ui.current && typeof ui.current.getSnapshot === 'function' ? ui.current.getSnapshot() : null
      var key = current && (current.key || current.sessionId || (current.binding && current.binding.sessionId))
      if (typeof key === 'string' && byId[key] && typeof byId[key].cwd === 'string') {
        return byId[key].cwd.slice(0, PATH_MAX_LENGTH)
      }
    } catch (e) { /* 老版本没有该服务：走保留计数 */ }
    try {
      for (var id in byId) {
        if (!Object.prototype.hasOwnProperty.call(byId, id)) continue
        var row = byId[id]
        if (row && row.retainedBy && row.retainedBy.mainView > 0 && typeof row.cwd === 'string') {
          return row.cwd.slice(0, PATH_MAX_LENGTH)
        }
      }
    } catch (e2) { /* 取不到就不带 */ }
    return ''
  }

  /**
   * 当前主视图会话 id（DSH 会话流按主视图保留计数标出当前会话）。
   * 取不到返回空串：宁可退回 HEAD 对比，也不能猜错会话。
   */
  function currentSessionId() {
    if (!rootCtx) return ''
    try {
      var ui = serviceOf('uiSession')
      if (ui && ui.current) {
        var snap = typeof ui.current.getSnapshot === 'function' ? ui.current.getSnapshot() : ui.current.value
        var key = snap && (snap.key || snap.sessionId || (snap.binding && snap.binding.sessionId))
        if (typeof key === 'string' && key !== '' && key.length <= MAX_SESSION_ID) return key
      }
    } catch (e) { /* 老版本没有该服务 */ }
    try {
      var sessions = serviceOf('sessions')
      var list = sessions && sessions.list && typeof sessions.list.getSnapshot === 'function' ? sessions.list.getSnapshot() : null
      var byId = list && list.byId
      if (byId) {
        for (var id in byId) {
          if (!Object.prototype.hasOwnProperty.call(byId, id)) continue
          var row = byId[id]
          if (row && row.retainedBy && (row.retainedBy.mainView || 0) > 0 && id.length <= MAX_SESSION_ID) return id
        }
      }
    } catch (e2) { /* 取不到就不带 */ }
    return ''
  }
  
  /**
   * diff 模式下的轮坐标：只有「点击所属轮」这一种语义——`{sessionId, turn}`。
   * 取不到轮次（历史消息没有 `data-chat-turn`，规格 013）就返回 null、只发 `{path}`，
   * 由宿主按 005 AC-7 走 P0 → L0。**绝不**再发 `{latest:true}`：那会让宿主展示
   * 「本会话最后一次改动」（往往是最新一轮）的变更，与点击所属轮对不上（真机 2026-11-02）。
   * @param {HTMLElement} button
   * @returns {{sessionId: string, turn: number} | null}
   */
  function coordsOf(button) {
    if (!diffMode) return null
    var sessionId = currentSessionId()
    if (sessionId === '') return null
    var turn = turnOf(button)
    if (turn === 0) return null
    return { sessionId: sessionId, turn: turn }
  }
  
  /**
   * 回放原始点击：宿主不能处理（不在工作区内 / 面板未接管）时，让 DSH 自己把文 件
   * 打开在 DSH 侧边栏，保持既有行为。click() 是同步派发，用 replaying 标记避免
   * 再次被本插件捕获。
   */
  function replayClick(button) {
    if (!button || typeof button.click !== 'function') return
    replaying = true
    try {
      button.click()
    } catch (e) { /* 按钮已卸载等情况：忽略 */ }
    replaying = false
  }
  
  /** 记一条诊断（定长环形，只存字段摘要，不存文件内容）。 */
  function traceAdd(record) {
    record.at = Date.now()
    trace.push(record)
    while (trace.length > TRACE_MAX) trace.shift()
    return record
  }

  function requestReveal(button, path, change, line, card) {
    var token = nextToken()
    var entry = traceAdd({
      path: path,
      cwd: currentSessionCwd(),
      change: change || null,
      line: line || 0,
      card: card === true,
      result: 'pending'
    })
    pending[token] = {
      el: button,
      trace: entry,
      // 宿主取轮级数据可能比默认超时慢：收到 reveal-ack 后才把等待放宽。
      timer: window.setTimeout(function () {
        delete pending[token]
        entry.result = 'timeout'
        // 宿主没回执（面板关闭 / 扩展未升级）：回放点击，行为退回 DSH 自身。
        replayClick(button)
      }, REVEAL_TIMEOUT_MS)
    }
    var message = { type: 'reveal', token: token, path: path }
    // DSH 会话 cwd：相对链接的基准（规格 011）。取不到就不带，宿主退回旧解析。
    if (entry.cwd !== '') message.cwd = entry.cwd
    if (change) message.change = change
    // 行号（spec 025）：只带正整数；带行号的链接不带 change（不开 diff，AC-3）。
    if (line > 0) message.line = line
    // 变更卡片（spec 026）：只带严格 true；宿主据此无条件开本轮 diff。
    if (card === true) message.card = true
    postToHost(message)
  }
  
  /** 宿主已接单（开始取数）：把这一次的等待放宽到 DIFF_WAIT_MS，避免超时双开。 */
  function extendWait(token) {
    var entry = pending[token]
    if (!entry || entry.extended) return
    entry.extended = true
    if (entry.trace) entry.trace.result = 'accepted'
    window.clearTimeout(entry.timer)
    entry.timer = window.setTimeout(function () {
      delete pending[token]
      if (entry.trace) entry.trace.result = 'timeout'
      replayClick(entry.el)
    }, DIFF_WAIT_MS)
  }
  
  function onClickCapture(event) {
    if (!acked || replaying) return
    if (event.defaultPrevented) return
    // 修饰键点击 = 用户明确要求走 DSH 自身行为（在 DSH 侧边栏打开）。
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    var button = fileLinkButtonOf(event.target)
    if (button) {
      var target = linkTargetOfButton(button)
      if (target.path === '') return
      // 先吞掉这次点击（阻止 React 的委托 handler 调用 DSH 的 openFile），
      // 再由宿主回执决定是否回放；其它 DOM 监听器不受影响。
      event.preventDefault()
      event.stopPropagation()
      // spec 025 AC-3：带行号的链接不开 diff → 不取轮坐标（change=null）。
      requestReveal(button, target.path, target.line > 0 ? null : coordsOf(button), target.line)
      return
    }
    // 变更卡片（spec 026）：「已编辑 N 个文件」的 header / 文件行 → VS Code 开本轮 diff。
    // 卡片按钮没有 fileLink class，上面的分支不会命中；DSH 原行为（右侧栏 review）由
    // 回执失败/超时回放兜底，Ctrl 等修饰键在函数开头已放行（AC-4 逃生口）。
    var card = changedFilesCardOf(event.target)
    if (card) {
      var cardBtn = typeof event.target.closest === 'function' ? event.target.closest('button') : null
      // 折叠按钮（卡片内唯一带 aria-expanded 的）与「button 不在本卡片内」不接管（AC-3）。
      if (!cardBtn || changedFilesCardOf(cardBtn) !== card
          || (typeof cardBtn.hasAttribute === 'function' && cardBtn.hasAttribute('aria-expanded'))) return
      var cardPath = cardPathOf(cardBtn, card)
      if (cardPath === '') return
      event.preventDefault()
      event.stopPropagation()
      // 卡片永远不带 line（026 无行号语义）；坐标取不到时 change=null（AC-8：宿主 P0 降级）。
      requestReveal(cardBtn, cardPath, cardCoords(cardBtn), 0, true)
      return
    }
    // Issue #32 + spec 025：普通 <a href> 形式的本地路径/行号链接（本地形状才接管）。
    var anchor = fileLinkAnchorOf(event.target)
    if (!anchor) return
    var anchorTarget = anchorTargetOf(anchor)
    if (anchorTarget.path === '') return
    event.preventDefault()
    event.stopPropagation()
    // anchor 同样走轮级坐标（diff 模式）：轮标记在消息节点祖先上，取不到就为 null，
    // 宿主按无坐标回退 HEAD 对比——与 button 分支同一套语义（规格 013）。
    requestReveal(anchor, anchorTarget.path,
      anchorTarget.line > 0 ? null : coordsOf(anchor), anchorTarget.line)
  }
  
  function onHostMessage(event) {
    if (event.source !== window.parent) return
    var data = event.data
    if (!data || typeof data !== 'object' || data.source !== HOST_ID) return
    if (data.type === 'ack') {
      // 宿主用同一个 `ack` 类型发两种回执：文件链接的（带 fileLinks/mode/diff）与
      // 侧栏布局测量的（只有 layout:true）。必须分开——布局那条没有 diff 字段，若走
      // 同一分支会把 diffMode 覆盖成 false，之后所有点击都不带轮坐标
      // （真机踩坑：这就是「点击只开原文、从不出现轮级 diff」的根因）。
      var layoutOnly = data.layout === true && data.fileLinks === undefined
        && data.mode === undefined && data.diff === undefined
      if (layoutOnly) return
      // 宿主明确声明「已启用接管」；fileLinks 缺省视为启用（老宿主不带该字段） 。
      if (data.fileLinks === false) { stopHello(); return }
      acked = true
      // 只有宿主明确声明才发轮坐标（老宿主不认识 change 字段）。
      diffMode = data.diff === true
      stopHello()
      return
    }
    if (data.type === 'reveal-ack' && typeof data.token === 'string') {
      extendWait(data.token)
      return
    }
    if (data.type === 'reveal-result' && typeof data.token === 'string') {
      var entry = pending[data.token]
      if (!entry) return
      delete pending[data.token]
      window.clearTimeout(entry.timer)
      if (entry.trace) {
        entry.trace.result = data.ok === true ? 'ok' : 'failed'
        // 宿主附带的失败原因码（no-coord / no-record / no-text / unavailable …）：
        // 报「只开侧栏」时，这一条就能区分断在客户端还是服务端（规格 011）。
        if (data.ok !== true && typeof data.reason === 'string') entry.trace.reason = data.reason.slice(0, 32)
      }
      if (data.ok !== true) replayClick(entry.el)
    }
  }
  
  function apply(ctx) {
    rootCtx = ctx || null
    function arm() {
      document.addEventListener('click', onClickCapture, true)
      window.addEventListener('message', onHostMessage, false)
      startHello()
    }
    function disarm() {
      document.removeEventListener('click', onClickCapture, true)
      window.removeEventListener('message', onHostMessage, false)
      stopHello()
      for (var token in pending) {
        if (Object.prototype.hasOwnProperty.call(pending, token)) {
          window.clearTimeout(pending[token].timer)
        }
      }
      pending = {}
    }
    if (ctx && typeof ctx.effect === 'function') ctx.effect(function () { arm(); return disarm })
    else arm()
    // 供排障使用：控制台可查 __dshVscodeFileLinks.acked() / .diffMode / .log()
    // log() 给出最近 20 次点击的 {path, cwd, change, result}——报「只开侧栏」时先看这里。
    window.__dshVscodeFileLinks = {
      version: PLUGIN_VERSION,
      hostHint: hostHinted(),
      diffMode: function () { return diffMode },
      acked: function () { return acked },
      // Issue #32 起本插件同时接管 <a href> 形式的本地路径链接（排障用标记）。
      anchors: true,
      cwd: function () { return currentSessionCwd() },
      log: function () { return trace.slice() },
      clear: function () { trace = [] }
    }
  }

  exports.apply = apply
  exports.inject = []
  return module.exports
} })
