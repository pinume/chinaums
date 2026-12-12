const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const trade = process.argv.includes("trade-audit");
const unknownSubmit = process.argv.includes("UNKNOWN");
const stopAtSubmit = process.argv.includes("STOPPED");
const elements = new Map();
const element = (selector) => {
  if (!elements.has(selector)) elements.set(selector, {
    listeners: {}, attributes: {}, addEventListener(name, callback) { this.listeners[name] = callback; },
    setAttribute(name, value) { this.attributes[name] = value; }, append() {}, scrollIntoView() {}
  });
  return elements.get(selector);
};
let now = Date.now();
class Clock extends Date {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return now; }
}
let complete;
const completed = new Promise((resolve) => { complete = resolve; });
const context = vm.createContext({
  URL, URLSearchParams, Date: Clock, Intl, location: { search: trade ? "?tabId=1&reportType=trade-audit" : "?tabId=1" },
  window: {
    setTimeout: (fn, ms = 0) => {
      if (ms <= 1000) {
        now += ms;
        return setImmediate(fn);
      }
      return setTimeout(fn, ms);
    },
    clearTimeout: (id) => { clearImmediate(id); clearTimeout(id); }
  },
  document: { querySelector: element, createElement: element }
});
vm.runInContext(fs.readFileSync(`${__dirname}/../site-config.js`, "utf8"), context);
vm.runInContext(fs.readFileSync(`${__dirname}/../monthly-runner.js`, "utf8"), context);
const months = context.CHINAUMS_MONTHLY_RUNNER.yearToDateMonths();
const merchantNo = "89813014812B1L3";
const prior = {
  runId: "existing-run", status: process.argv[2] || "BLOCKED", reportType: "account-detail", tabId: process.argv[2] ? 99 : 1,
  runnerTabId: 8, merchantNo, businessGate: { allowed: true, merchantNo }, startedAt: "2026-01-01T00:00:00.000Z",
  error: "暂存列表关闭结果无法确认；已停止自动下载。", logs: [],
  monthOrder: months.map((month) => month.key),
  months: Object.fromEntries(months.map((month) => [month.key, { status: "SUBMITTED", submittedAt: new Date().toISOString() }]))
};
prior.months[months[0].key].downloadStatus = "REQUESTED";
prior.months[months[0].key].downloadedFileName = "already-clicked.xlsx";
if (!stopAtSubmit && !unknownSubmit) context.CHINAUMS_MONTHLY_RUNNER = {
  yearToDateMonths: context.CHINAUMS_MONTHLY_RUNNER.yearToDateMonths,
  fullYearRange: context.CHINAUMS_MONTHLY_RUNNER.fullYearRange,
  run: async (args) => {
    const expectedCount = trade ? 1 : months.length;
    const ranges = trade ? context.CHINAUMS_MONTHLY_RUNNER.fullYearRange() : months;
    assert.equal(ranges.length, expectedCount);
    await args.onRangesChanged(ranges);
    assert.equal(args.targetMerchantNo, undefined);
    assert(Object.values(latest.months).every((month) => month.status === "PENDING"));
    await args.onMerchantVerified(merchantNo);
    await args.transition({ month: ranges[0].key, status: "WAITING_FOR_SLOT", retryInMs: 60000, attempt: 2 });
    assert(latest.logs.some(log => log.includes("第 2 次") && log.includes("60 秒")));
    for (const month of ranges) await args.transition({ month: month.key, status: "SUBMITTED", submittedAt: new Date().toISOString() });
  }
};
const remoteTasks = [];
let submits = 0;
let downloadRuns = 0;
let adapterInjections = 0;
let latest;
const closedTabs = [];
context.CHINAUMS_DOWNLOAD_RUNNER = { run: async (args) => {
  downloadRuns += 1;
  if (trade) await args.onMerchantIdentified(merchantNo);

  const expectedCount = trade ? 1 : months.length;
  if (unknownSubmit) {
    assert.equal(submits, expectedCount, "UNKNOWN reconciliation must not repeat submissions");
    assert(args.submittedMonths.every(month => remoteTasks.some(task => task.id === month.remoteTaskId && task.fileName === month.remoteFileName)));
    assert(Object.values(latest.months).every(month => month.reconciled === true));
  }
  assert.notEqual(args.startedAt, prior.startedAt);
  assert.equal(args.submittedMonths.length, expectedCount);
  assert.equal(args.submittedMonths[0].downloadedFileName, null, "legacy click records must not count as completed");
  await args.transition({ status: "WAITING_GENERATION", found: 0, expected: expectedCount, ready: 0 });
  await args.transition({ status: "WAITING_GENERATION", found: 0, expected: expectedCount, ready: 0, waitedMs: 125000, remaining: 3 });
  assert.match(latest.stage, /已等待 2 分 5 秒/);
  assert.match(elements.get("#export-stage").textContent, /可暂停或停止/);
  await args.transition({ status: "WAITING_GENERATION", found: 0, expected: expectedCount, ready: 0 });
  for (const month of args.submittedMonths) await args.transition({status: "DOWNLOAD_COMPLETED", month: month.month, fileName: `${month.month}.xlsx`, downloadId: 7});
} };
const tab = { id: 1, url: trade ? "https://service.chinaums.com/uisportalfront/#/auditOfTrade2026" : "https://service.chinaums.com/uisportal/accountCheckDetailQry/toDetail", status: "complete" };
context.chrome = {
  tabs: { update: async (id, props) => { assert.equal(id, 1); assert.equal(props.active, true); }, get: async (id) => id === 8 ? { id: 8, url: "chrome-extension://test/export.html" } : tab,
    getCurrent: async () => ({ id: 2 }), remove: async (id) => { closedTabs.push(id); } },
  runtime: { getURL: (path) => `chrome-extension://test/${path}` },
  storage: { local: {
    get: async () => ({ activeExportRun: prior }),
    set: async (value) => {
      if (value.activeExportRun) latest = value.activeExportRun;
      if (stopAtSubmit && latest?.stage === "SUBMITTING") elements.get("#export-stop").listeners.click();
      if (["COMPLETED", "BLOCKED", "STOPPED"].includes(value.activeExportRun?.status)) complete(value.activeExportRun);
    }
  } },
  scripting: { executeScript: async ({ args, files, world, target }) => {
    if (target.frameIds) assert.deepEqual(Array.from(target.frameIds), [0]);
    if (args?.length > 1) assert(!["inspect", "openDownloadList", "closeDownloadList", "closeSubmitDialog", "classifySubmit", "submitDialogState"].includes(args[1]));
    if (files) {
      if (files.includes(trade ? "trade-audit.js" : "account-detail.js")) { assert.equal(world, "ISOLATED"); adapterInjections += 1; }
      return [];
    }
    if (args[0] === (trade ? "__chinaumsTradeAuditAdapter" : "__chinaumsAccountDetailAdapter")) assert.equal(world, "ISOLATED");
    if (unknownSubmit) {
      if (args[1] === "query") return [{result: {status: "ready", count: 1,
        merchantNo, ...(trade ? {merchantId: "internal-id"} : {})}}];
      if (args[1] === "snapshotExportTasks") return [{result: {status: "found", rows: remoteTasks.map(task => ({...task}))}}];
      if (args[1] === "submitExport") {
        submits++;
        const stamp = new Clock().toISOString().slice(0,19).replace(/\D/g, "");
        remoteTasks.push({id: String(submits).padStart(32,"0"),
          fileName: trade ? `MER_${merchantNo}_${String(Number(stamp) + submits)}_yjhx.xlsx`
            : `${merchantNo}_MX_${stamp}_${submits}.xlsx`,
          createdAt: new Clock(Clock.now() - new Clock().getTimezoneOffset() * 60000).toISOString().slice(0,19).replace("T"," ")});
        return [{result: {status: "unknown"}}];
      }
    }
    if (stopAtSubmit) {
      if (args[1] === "query") return [{result: {status: "ready", count: 1,
        ...(trade ? {merchantId: "internal-id"} : {merchantNo})}}];
      if (args[1] === "snapshotExportTasks") return [{result: {status: "found", rows: []}}];
    }
    assert(!["setDateRange", "query", "submitExport"].includes(args[1]), "stop must prevent export submission");
    return [{ result: { status: "unknown" } }];
  } }
};
vm.runInContext(fs.readFileSync(`${__dirname}/../browser-runner.js`, "utf8"), context);
vm.runInContext(fs.readFileSync(`${__dirname}/../export-runner.js`, "utf8"), context);
const timer = setTimeout(() => { console.error("FAIL: resume did not finish"); process.exitCode = 1; }, stopAtSubmit || unknownSubmit ? 5000 : 1000);
completed.then((state) => {
  assert.equal(elements.get("#export-result").hidden, false);
  assert.equal(elements.get("#export-close").disabled, false);
  assert.equal(elements.get("#export-pause").disabled, true);
  assert.equal(elements.get("#export-stop").disabled, true);
  if (stopAtSubmit) {
    assert.equal(state.status, "STOPPED", state.error);
    assert.equal(state.stage, "用户停止");
    const firstKey = trade ? (context.CHINAUMS_MONTHLY_RUNNER.fullYearRange?.[0]?.key || "2026全年") : months[0].key;
    assert.equal(state.months[firstKey].status, "SUBMITTING");
    assert.equal(downloadRuns, 0);
    assert(!state.logs.some(message => message.startsWith("流程安全停止")));
    assert.match(elements.get("#export-result-title").textContent, /已停止/);
    console.log(`PASS: ${trade ? "trade" : "account"} export entry preserves user stop before submission`);
    return;
  }
  assert.equal(state.status, "COMPLETED", state.error);
  const expectedTotal = trade ? 1 : months.length;
  assert.match(elements.get("#export-result-message").textContent, new RegExp(`${expectedTotal} / ${expectedTotal}`));
  assert.notEqual(state.runId, prior.runId);
  if (prior.status === "WAITING_GENERATION") assert.deepEqual(closedTabs, [8]);
  assert.equal(downloadRuns, 1);
  assert.equal(state.merchantNo, merchantNo);
  assert(elements.get("#export-target").textContent.includes(merchantNo), "both reports must display the identified merchant");
  assert.equal(adapterInjections, unknownSubmit ? 1 : 0, "replace a preexisting adapter once without resetting it for every operation");
  assert.equal(state.logs.filter((message) => message.startsWith("暂存接口暂未确认")).length, 1,
    "unchanged polling results must not spam the log");
  console.log(unknownSubmit ? `PASS: ${trade ? "trade" : "account"} export entry reconciles UNKNOWN tasks and persists exact identity without replay`
    : `PASS: ${prior.status} starts a fresh run`);
}).catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => clearTimeout(timer));
