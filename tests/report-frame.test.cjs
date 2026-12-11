const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const source = fs.readFileSync(`${__dirname}/../browser-runner.js`, "utf8");
let response = {status:"ready"}, downloads = 0, downloadResult = 73, scriptCalls = 0, fileInjections = 0;
const fileName = "MERCHANT1_MX_20261005120000.xlsx";
const taskId = "a".repeat(32);
const context = vm.createContext({
  Date, URL, window: { setTimeout, clearTimeout },
  chrome:{
    scripting:{executeScript:async({target,world,files,args})=>{
      scriptCalls++;
      assert.equal(target.tabId,7);
      assert.deepEqual(Array.from(target.frameIds),[0]);
      assert.equal(world,"ISOLATED");
      if(files){ fileInjections++; return []; }
      const out = response;
      if (out?.status === "adapter_missing") response = {status:"ready"};
      return [{result:out}];
    }},
    downloads:{download:async options=>{
      downloads++;
      assert.equal(options.conflictAction,"uniquify");
      assert.equal(options.url,`https://service.chinaums.com/uisportal/commonController/exportDeailBill?exportId=${taskId}`);
      return downloadResult;
    }}
  }
});
vm.runInContext(source, context);
const invokeApi = context.CHINAUMS_BROWSER_RUNNER.create({
  chrome: context.chrome, host: "service.chinaums.com", tabId: 7,
  checkpoint: async () => {}, sleep: async () => {}, now: Date.now
});
(async()=>{
  for(const report of ["account-detail","trade-audit"]) assert.equal((await invokeApi(report,"query")).status,"ready");
  assert.equal(fileInjections, 2, "each adapter should inject once on first use");
  const beforeSecond = scriptCalls;
  assert.equal((await invokeApi("account-detail","query")).status,"ready");
  assert.equal(scriptCalls - beforeSecond, 1, "steady-state invoke should execute in a single executeScript call");
  response = {status:"adapter_missing"};
  assert.equal((await invokeApi("account-detail","query")).status,"ready");
  assert.equal(fileInjections, 3, "adapter_missing should re-inject once and retry");
  const args={fileName,taskId};
  response={status:"download_requested",url:`https://service.chinaums.com/uisportal/commonController/exportDeailBill?exportId=${taskId}`};
  const result=await invokeApi("account-detail","downloadTaskDirect",args);
  assert.equal(result.downloadId,73);
  assert.equal(result.url,undefined,"credential URL must not reach persisted state");
  for(const url of ["https://other.example/file",`https://service.chinaums.com/uisportal/commonController/exportDeailBill?exportId=wrong`]){
    response={status:"download_requested",url};
    await assert.rejects(invokeApi("account-detail","downloadTaskDirect",args),/下载地址/);
  }
  assert.equal(downloads,1);
  response={status:"download_requested",url:`https://service.chinaums.com/uisportal/commonController/exportDeailBill?exportId=${taskId}`};
  downloadResult=undefined;
  await assert.rejects(invokeApi("account-detail","downloadTaskDirect",args),/有效下载 ID/);
  assert.equal(downloads,2,"Chrome ID failure must not cause another download request");
  console.log("PASS: both reports use isolated top frame and download transport returns exact Chrome ID without navigation or iframe detection");
})().catch(error=>{console.error(error);process.exitCode=1;});
