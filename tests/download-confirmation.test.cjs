const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const source = fs.readFileSync(`${__dirname}/../browser-runner.js`, "utf8");
const fileName = "89813015722APT1_MX_20260930170206.xlsx";

async function check(states, expectedError) {
  let now = 0;
  let searches = 0;
  const context = vm.createContext({
    Date: { now: () => now },
    chrome: { downloads: { search: async (query) => {
      assert.equal(query.id, 7);
      const item = states[Math.min(searches++, states.length - 1)];
      return item ? [{ filename: `/Downloads/${fileName.replace(".xlsx", " (1).xlsx")}`, ...item }] : [];
    } } }
  });
  vm.runInContext(source, context);
  const invoke = context.CHINAUMS_BROWSER_RUNNER.create({
    chrome: context.chrome, host: "service.chinaums.com", tabId: 1,
    now: () => now, checkpoint: async () => {}, sleep: async ms => { now += ms; }
  });
  const result = invoke("account-detail", "confirmDownload", { fileName, downloadId: 7 });
  if (expectedError) await assert.rejects(result, expectedError);
  else {
    assert.equal((await result).downloadId, 7);
    assert.equal(searches, 3, "must wait for completion instead of treating creation as success");
  }
}

async function checkOnChangedImmediateWake() {
  let listener = null;
  let removed = false;
  let sleeps = 0;
  let completed = false;
  const context = vm.createContext({
    Date: { now: () => 0 },
    chrome: {
      downloads: {
        onChanged: {
          addListener: (fn) => { listener = fn; },
          removeListener: (fn) => { if (fn === listener) removed = true; }
        },
        search: async (query) => {
          assert.equal(query.id, 9);
          return completed
            ? [{ id: 9, filename: `/Downloads/${fileName}`, state: "complete", exists: true }]
            : [{ id: 9, filename: "", state: "in_progress" }];
        }
      }
    }
  });
  vm.runInContext(source, context);
  const invoke = context.CHINAUMS_BROWSER_RUNNER.create({
    chrome: context.chrome, host: "service.chinaums.com", tabId: 1,
    now: () => 0, checkpoint: async () => {},
    sleep: () => new Promise(() => { sleeps += 1; })
  });
  const pending = invoke("account-detail", "confirmDownload", { fileName, downloadId: 9 });
  await new Promise((resolve) => setImmediate(resolve));
  assert(listener, "must subscribe to chrome.downloads.onChanged");
  completed = true;
  listener({ id: 9, state: { current: "complete" } });
  const result = await pending;
  assert.equal(result.downloadId, 9);
  assert.equal(sleeps, 1);
  assert.equal(removed, true, "must remove onChanged listener after completion");
}

(async () => {
  await check([null, { id: 7, state: "in_progress", filename: "" }, { id: 7, state: "complete", exists: true }]);
  await check([{ id: 7, state: "interrupted", error: "NETWORK_FAILED" }], /NETWORK_FAILED/);
  await check([{ id: 7, state: "complete", exists: false }], /已被删除/);
  await check([{id:8,state:"complete",exists:true}], /身份不一致/);
  await check([{id:7,filename:"/Downloads/other.xlsx",state:"complete",exists:true}], /身份不一致/);
  await check([{id:7,state:"complete",exists:undefined}], /已被删除/);
  await check([null], /5 分钟内未确认下载完成/);
  await checkOnChangedImmediateWake();
  console.log("PASS: actual download completion, onChanged immediate wake, duplicate filenames, interruptions, missing files and timeout");
})().catch((error) => { console.error(error); process.exitCode = 1; });
