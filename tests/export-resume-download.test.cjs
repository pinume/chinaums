const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const flush = async () => {
  for (let index = 0; index < 15; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

async function runScenario(mode) {
  const merchantNo = "89813015722APT1";
  const elements = new Map();
  const element = (selector) => {
    if (!elements.has(selector)) elements.set(selector, {
      listeners: {}, attributes: {}, hidden: true, disabled: true,
      addEventListener(name, callback) { this.listeners[name] = callback; },
      setAttribute(name, value) { this.attributes[name] = value; },
      append() {}, scrollIntoView() {}
    });
    return elements.get(selector);
  };
  let latest;
  let monthlyCalls = 0;
  let downloadCalls = 0;
  const downloadedMonths = [];
  const context = vm.createContext({
    URL, URLSearchParams, Date, Intl, location: { search: "?tabId=1&reportType=account-detail" },
    window: { setTimeout, clearTimeout },
    document: { querySelector: element, createElement: element }
  });
  vm.runInContext(fs.readFileSync(`${__dirname}/../site-config.js`, "utf8"), context);
  context.CHINAUMS_MONTHLY_RUNNER = {
    run: async (args) => {
      monthlyCalls += 1;
      const ranges = [
        { key: "2026-01", start: "2026-01-01", end: "2026-01-31" },
        { key: "2026-02", start: "2026-02-01", end: "2026-02-28" }
      ];
      await args.onRangesChanged(ranges);
      await args.onMerchantVerified(merchantNo);
      await args.transition({
        month: "2026-01", status: "SUBMITTED", submittedAt: "2026-12-11T01:00:00.000Z",
        remoteTaskId: "a".repeat(32), remoteFileName: `${merchantNo}_MX_20261211090001.xlsx`
      });
      if (mode === "partial-submit") {
        await args.transition({ month: "2026-02", status: "FAILED", reason: "模拟二月查询失败" });
        throw new Error("2026-02 查询失败：模拟二月查询失败");
      }
      await args.transition({
        month: "2026-02", status: "SUBMITTED", submittedAt: "2026-12-11T01:00:02.000Z",
        remoteTaskId: "b".repeat(32), remoteFileName: `${merchantNo}_MX_20261211090002.xlsx`
      });
    }
  };
  context.CHINAUMS_DOWNLOAD_RUNNER = {
    run: async (args) => {
      downloadCalls += 1;
      if (mode === "download-fail-then-resume" && downloadCalls === 1) {
        await args.transition({
          status: "DOWNLOAD_COMPLETED", month: "2026-01",
          fileName: args.submittedMonths[0].remoteFileName, downloadId: 1
        });
        throw new Error("模拟第二份下载中断");
      }
      for (const month of args.submittedMonths) {
        if (month.downloadedFileName) continue;
        downloadedMonths.push(month.month);
        await args.transition({
          status: "DOWNLOAD_COMPLETED", month: month.month,
          fileName: month.remoteFileName, downloadId: downloadedMonths.length + 10
        });
      }
    }
  };
  const tab = { id: 1, url: "https://service.chinaums.com/uisportal/accountCheckDetailQry/toDetail" };
  context.chrome = {
    tabs: { get: async () => tab, getCurrent: async () => ({ id: 2 }), remove: async () => {} },
    runtime: { getURL: (path) => `chrome-extension://test/${path}` },
    storage: { local: { get: async () => ({}), set: async (value) => { if (value.activeExportRun) latest = value.activeExportRun; } } }
  };
  vm.runInContext(fs.readFileSync(`${__dirname}/../browser-runner.js`, "utf8"), context);
  vm.runInContext(fs.readFileSync(`${__dirname}/../export-runner.js`, "utf8"), context);
  await flush();

  const btn = elements.get("#export-download-submitted");
  assert.equal(latest.status, "BLOCKED");
  assert.equal(btn.hidden, false, `${mode}: resume download button should be visible`);
  assert.equal(btn.disabled, false, `${mode}: resume download button should be enabled`);

  await btn.listeners.click();
  await flush();

  assert.equal(monthlyCalls, 1, "resuming submitted downloads must never resubmit");
  assert.equal(btn.hidden, true, "resume download button hides once all submitted files are downloaded");
  if (mode === "partial-submit") {
    assert.deepEqual(downloadedMonths, ["2026-01"]);
    assert.equal(latest.status, "BLOCKED", "partial run stays BLOCKED so unsubmitted months remain visible");
    assert.match(latest.stage, /已提交文件下载完成/);
  } else {
    assert.deepEqual(downloadedMonths, ["2026-02"], "already downloaded months must not download again");
    assert.equal(latest.status, "COMPLETED", "all-submitted run finishes as COMPLETED after resume download");
  }
}

(async () => {
  await runScenario("partial-submit");
  await runScenario("download-fail-then-resume");
  console.log("PASS: export console resumes downloading submitted files without resubmission");
})().catch((error) => { console.error(error); process.exitCode = 1; });
