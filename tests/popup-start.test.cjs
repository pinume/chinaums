const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function check(mode, tabUrl = "https://service.chinaums.com/uisportal/index_r") {
  const elements = new Map();
  const urls = [];
  const element = (selector) => {
    if (!elements.has(selector)) elements.set(selector, {
      disabled: true, hidden: true, listeners: {},
      addEventListener(event, fn) { this.listeners[event] = fn; }
    });
    return elements.get(selector);
  };
  let resolveFetch, rejectFetch;
  const fetching = new Promise((resolve, reject) => { resolveFetch = resolve; rejectFetch = reject; });
  const tab = { id: 7, url: tabUrl };
  const context = vm.createContext({
    URL, Date,
    window: { close() {} },
    document: { querySelector: element },
    fetch: async (url, options) => {
      assert.equal(url, "https://service.chinaums.com/uisportal/merInfoUser/relMerList");
      assert.equal(options.credentials, "include");
      return fetching;
    },
    chrome: {
      tabs: {
        query: async () => [tab],
        create: async (args) => urls.push(new URL(args.url))
      },
      runtime: { getURL: (path) => "chrome-extension://test/" + path }
    }
  });
  for (const name of ["site-config.js", "popup.js"]) {
    vm.runInContext(fs.readFileSync(`${__dirname}/../${name}`, "utf8"), context);
  }
  await tick();
  // Buttons enable immediately from tab URL without waiting for relMerList fetch.
  assert.equal(element("#start-export-test-button").disabled, false, mode);
  assert.equal(element("#start-trade-export-button").disabled, false, mode);
  assert.equal(element("#login-status").textContent, "检测中…");

  if (mode === "error") rejectFetch(new Error("network failed"));
  else if (mode === "logged_out") resolveFetch({ ok: true, status: 200, redirected: true, json: async () => ({}) });
  else if (mode === "expired") resolveFetch({ ok: true, status: 200, redirected: false, json: async () => ({ respCode: "999999" }) });
  else resolveFetch({
    ok: true, status: 200, redirected: false,
    json: async () => ({
      respCode: "000000",
      page: [{ mchntNo: "89813015722APT1", mchntName: "测试商户有限公司", useState: "1" }]
    })
  });
  await tick();
  await tick();

  assert.equal(element("#start-export-test-button").disabled, false, mode);
  assert.equal(element("#start-trade-export-button").disabled, false, mode);
  if (mode === "logged_in") {
    assert.equal(element("#login-status").textContent, "✓ 已登录");
    assert.equal(element("#merchant-name").textContent, "测试商户有限公司");
  } else if (mode === "logged_out" || mode === "expired") {
    assert.equal(element("#login-status").textContent, "未登录");
    assert.equal(element("#merchant-name").textContent, "—");
  } else {
    assert.equal(element("#login-status").textContent, "无法确定");
  }

  await element("#start-export-test-button").listeners.click();
  await element("#start-trade-export-button").listeners.click();
  assert.equal(urls[0].searchParams.get("reportType"), "account-detail");
  assert.equal(urls[1].searchParams.get("reportType"), "trade-audit");
  assert.equal(urls[1].searchParams.get("tabId"), "7");

  tab.url = "https://service.chinaums.com/uisportal/login";
  await element("#start-export-test-button").listeners.click();
  tab.url = "https://example.com/";
  await element("#start-export-test-button").listeners.click();
  assert.equal(urls.length, 2, "login and non-portal tabs must not start exports");
}

(async () => {
  for (const mode of ["logged_in", "logged_out", "expired", "error"]) await check(mode);
  await check("logged_in", "https://service.chinaums.com/uisportalfront/#/auditOfTrade2026");
  console.log("PASS: popup enables exports immediately on portal and frontend tabs, reads relMerList directly without DOM scan, and blocks login/other sites");
})().catch((error) => { console.error(error); process.exitCode = 1; });
