const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const flush = async () => {for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve));};
const runnerUrl = 'chrome-extension://test/export.html?tabId=7&reportType=account-detail';
async function click({runnerTabId, liveTabs = {}, status = 'RUNNING'}) {
  const elements = new Map(), created = [], activated = [];
  let closed = 0;
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, {disabled: true, listeners: {}, addEventListener(event, fn) {this.listeners[event] = fn;}});
    return elements.get(selector);
  };
  const context = vm.createContext({URL, Date, window:{close(){closed += 1;}}, document:{querySelector:element},
    chrome:{
      tabs:{query:async()=>[],create:async args=>created.push(args.url),
        get:async id=>{if (!liveTabs[id]) throw new Error('No tab'); return {id, url: liveTabs[id]};},
        update:async(id, props)=>{if (!liveTabs[id]) throw new Error('No tab'); activated.push([id, props.active]);}},
      runtime:{getURL:path=>'chrome-extension://test/'+path},
      storage:{local:{get:async()=>({activeExportRun:{status,tabId:7,runnerTabId,reportType:'account-detail'}})}}}
  });
  for (const name of ['site-config.js', 'popup.js']) {
    vm.runInContext(fs.readFileSync(`${__dirname}/../${name}`, 'utf8'), context);
  }
  await flush();
  assert.equal(element('#active-run-banner').hidden, false);
  await element('#view-active-run-button').listeners.click();
  await flush();
  return {created, activated, closed, banner: element('#active-run-banner'), error: element('#error-message').textContent};
}
(async()=>{
  const live = await click({runnerTabId: 9, liveTabs: {9: runnerUrl}, status: 'ALL_MONTHS_SUBMITTED'});
  assert.deepEqual(live.activated, [[9, true]]);
  assert.equal(live.closed, 1);
  assert.equal(live.created.length, 0);

  for (const scenario of [
    {runnerTabId: 9},
    {runnerTabId: null},
    {runnerTabId: 9, liveTabs: {9: 'https://example.com/reused-tab-id'}}
  ]) {
    const gone = await click(scenario);
    assert.equal(gone.created.length, 0, 'viewing progress must never open a runner that starts a new export');
    assert.equal(gone.activated.length, 0);
    assert.equal(gone.closed, 0);
    assert.equal(gone.banner.hidden, true);
    assert.match(gone.error, /导出页已关闭/);
  }
  console.log('PASS: view progress focuses the live runner and never starts a new export');
})().catch(error=>{console.error(error);process.exitCode=1;});
