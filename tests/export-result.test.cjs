const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(`${__dirname}/../export-runner.js`, 'utf8');
const elements = Object.fromEntries(['result', 'resultTitle', 'resultMessage', 'status', 'stage', 'month', 'monthLabel', 'monthsTitle', 'monthsSummary', 'monthsGrid', 'progress', 'downloadProgress', 'gate'].map(name => [name, {
  attributes: {}, scrolls: 0, children: [],
  setAttribute(key, value) { this.attributes[key] = value; },
  scrollIntoView() { this.scrolls++; },
  replaceChildren(...nodes) { this.children = nodes; }
}]));
const context = vm.createContext({elements, document: { createElement: () => ({}) }, state: null, reportType: 'account-detail', updateButtons() {}});
vm.runInContext(source.slice(source.indexOf('let lastResultStatus ='), source.indexOf('const sleep =')) +
  source.slice(source.indexOf('const renderState ='), source.indexOf('const transition =')) +
  '\nglobalThis.render = renderState; globalThis.result = renderResult;', context);
const render = (status, downloads = 0, count = 2, extra = {}) => {
  context.state = {status, stage: status, currentMonth: '2026-02', error: '暂存列表关闭结果无法确认。', monthOrder: ['2026-01', '2026-02'],
    months: Object.fromEntries(['2026-01', '2026-02'].map((month, index) => [month, {status: index < count ? 'SUBMITTED' : 'NO_DATA',
      downloadStatus: index < downloads ? 'COMPLETED' : 'REQUESTED'}])),
    ...extra};
  context.render();
};
render('RUNNING', 0, 1, { stage: 'QUERYING', businessGate: { allowed: false } });
assert.equal(elements.stage.textContent, '正在查询数据并核对商户');
assert.equal(elements.gate.className, 'gate-badge');
assert.equal(elements.status.className, 'status-badge-lg');
assert.match(elements.monthsGrid.children[1].className, /month-card-active/);
render('WAITING_GENERATION', 0, 2, { businessGate: { allowed: true } });
assert.equal(elements.result.hidden, true);
assert.equal(elements.status.textContent, '等待文件生成');
assert.equal(elements.status.className, 'status-badge-lg status-badge-warning');
assert.equal(elements.gate.className, 'gate-badge status-positive');
assert(!elements.monthsGrid.children[1].className.includes('month-card-active'));
render('COMPLETED', 2);
assert.equal(elements.result.hidden, false);
assert.equal(elements.status.className, 'status-badge-lg status-badge-success');
assert(!elements.monthsGrid.children[1].className.includes('month-card-active'));
assert.match(elements.result.className, /success/);
assert.match(elements.resultTitle.textContent, /导出完成/);
assert.match(elements.resultMessage.textContent, /2 \/ 2/);
assert.equal(elements.result.attributes.role, 'status');
context.render();
assert.equal(elements.result.scrolls, 1, 'repeated renders must not steal the scroll position');
render('BLOCKED', 1);
assert.equal(elements.status.className, 'status-badge-lg status-badge-danger');
assert.match(elements.result.className, /failure/);
assert.match(elements.resultMessage.textContent, /关闭结果无法确认/);
assert.match(elements.resultMessage.textContent, /1 \/ 2/);
assert.equal(elements.result.attributes.role, 'alert');
assert.match(context.document.title, /导出失败/);
render('STOPPED', 1);
assert.equal(elements.status.className, 'status-badge-lg status-badge-neutral');
assert.match(elements.result.className, /stopped/);
assert.match(elements.resultTitle.textContent, /已停止/);
assert.equal(elements.result.attributes.role, 'status');
render('COMPLETED', 0, 0);
assert.match(elements.resultTitle.textContent, /本轮无数据/);
assert.equal(elements.downloadProgress.textContent, '本轮无数据，无需下载');
assert(!elements.resultTitle.textContent.includes('导出完成'));
render('RUNNING', 0, 1, { currentMonth: '2026全年', monthOrder: ['2026全年'], months: { '2026全年': { status: 'QUERYING' } } });
assert.equal(elements.monthLabel.textContent, '当前范围');
assert.equal(elements.monthsTitle.textContent, '导出范围明细');
assert.equal(elements.monthsSummary.textContent, '0 / 1 项已处理');
const css = fs.readFileSync(`${__dirname}/../styles.css`, 'utf8');
assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
assert.match(css, /@keyframes\s+pulse-badge\b/);
context.result('BLOCKED', '导出参数无效。');
assert.match(elements.resultMessage.textContent, /导出参数无效/);
assert.equal(elements.result.hidden, false);
assert.match(context.document.title, /导出失败/);
const startupElements = new Map();
const startup = vm.createContext({URLSearchParams, Date, Intl, location: {search: '?tabId=0'}, window: {setTimeout, clearTimeout},
  document: {querySelector(selector) {
    if (!startupElements.has(selector)) startupElements.set(selector, {addEventListener() {}, setAttribute() {}, scrollIntoView() {}});
    return startupElements.get(selector);
  }}
});
vm.runInContext(fs.readFileSync(`${__dirname}/../site-config.js`, 'utf8'), startup);
vm.runInContext(fs.readFileSync(`${__dirname}/../browser-runner.js`, 'utf8'), startup);
vm.runInContext(source, startup);
setImmediate(() => {
  assert.equal(startupElements.get('#export-result').hidden, false);
  assert.match(startupElements.get('#export-result-message').textContent, /导出参数无效/);
  assert.equal(startupElements.get('#export-close').disabled, false);
  console.log('PASS: visible success, partial failure, no data, user stop, startup failure, Chinese status and one-time scroll');
});
