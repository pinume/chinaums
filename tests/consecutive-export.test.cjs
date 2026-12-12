const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
let now = new Date(2026, 8, 30, 12).getTime();
class Clock extends Date {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return now; }
}
const context = vm.createContext({Date: Clock});
vm.runInContext(fs.readFileSync(`${__dirname}/../monthly-runner.js`, 'utf8'), context);
const merchant = 'MERCHANT1';
const months = [1, 2].map(n => ({key: `2026-0${n}`, start: `2026-0${n}-01`, end: `2026-0${n}-28`}));
async function check(mode, trade = false) {
  const tasks = [{id: 'old', fileName: 'old.xlsx'}];
  let submits = 0, accepted = 0, queries = 0, current, delayed = false;
  const submitTimes = [];
  const throttles = new Map();
  const events = [];
  const result = context.CHINAUMS_MONTHLY_RUNNER.run({months, reportType: trade ? 'trade-audit' : 'account-detail', gate: {},
    checkpoint: async () => {}, sleep: async ms => {now += ms;}, now: () => now,
    transition: async e => {events.push({...e}); if(e.month) current = e.month;},
    invoke: async (operation, args) => {
      if(operation === 'query') {
        const month = months[queries++];
        assert.equal(args.start, month.start);
        assert.equal(args.end, month.end);
        assert.equal(args.targetMerchantNo, accepted ? merchant : null);
        assert.equal(args.targetMerchantId, trade && accepted ? 'internal-id' : null);
        return {status:'ready',count:1,
          ...(trade ? {merchantId: mode === 'switch-id' && accepted ? 'changed-id' : 'internal-id'} : {merchantNo:merchant})};
      }
      if(operation === 'snapshotExportTasks') {
        if(mode === 'baseline-error' && !submits) throw new Error('baseline unavailable');
        if(delayed) { delayed = false; return {status:'found',rows:tasks.slice(0,-1)}; }
        return {status:'found',rows:[...tasks]};
      }
      if(operation === 'submitExport') {
        submits++;
        submitTimes.push(now);
        if(trade) assert.equal(args.targetMerchantId,'internal-id');
        if(mode === 'throttle') {
          const attempts = throttles.get(current) || 0;
          if(attempts < (current === months[0].key ? 4 : 1)) {
            throttles.set(current,attempts+1);
            return {status:'throttled'};
          }
        }
        accepted++;
        const stamp = mode === 'same-second' ? '20260930120001' : ('2026093012000' + accepted);
        tasks.push({id:current,fileName:trade ? `MER_${merchant}_${stamp}_yjhx.xlsx` : `${merchant}_MX_${stamp}.xlsx`});
        if(mode === 'ambiguous') tasks.push({id:'concurrent',fileName:`${merchant}_MX_20260930120009.xlsx`});
        delayed = mode === 'delayed';
        return {status:'accepted'};
      }
      if(operation === 'closeSubmitDialog') return {status:'closed'};
      throw new Error(operation);
    }
  });
  if(['ambiguous','baseline-error','switch-id','same-second'].includes(mode)) {
    await assert.rejects(result, mode === 'same-second' ? /同名覆盖/ : undefined);
    assert.equal(submits, mode === 'baseline-error' ? 0 : mode === 'same-second' ? 2 : 1, 'uncertain accepted tasks must never be resubmitted');
    if(mode === 'ambiguous' || mode === 'same-second') assert(events.some(e=>e.status==='SUBMITTED'));
  } else {
    const rows = await result;
    assert.equal(queries, months.length, 'each month queries exactly once, including when submissions are throttled');
    assert.equal(rows.length,2);
    assert.equal(new Set(rows.map(r=>r.remoteFileName)).size,2);
    assert.deepEqual(Array.from(rows,r=>r.remoteTaskId),months.map(m=>m.key));
    if(mode === 'normal') {
      assert(submitTimes[1] - submitTimes[0] >= 3000, 'consecutive submissions must space out to avoid same-second filename overwrite');
    }
    if(mode==='throttle') {
      const waits=events.filter(e=>e.status==='WAITING_FOR_SLOT');
      assert.equal(submits,7);
      assert.deepEqual(waits.map(e=>e.retryInMs),[30000,60000,120000,120000,30000]);
      assert.deepEqual(waits.map(e=>e.month),['2026-01','2026-01','2026-01','2026-01','2026-02']);
      assert.equal(events.filter(e=>e.status==='QUERYING').length,2);
    }
  }
}
(async()=>{
  for(const trade of [false,true]) for(const mode of ['normal','same-second','delayed','throttle','ambiguous','baseline-error']) await check(mode,trade);
  await check('switch-id',true);
  console.log('PASS: direct submit preserves consecutive task IDs, delayed task binding, throttling, merchant ID changes');
})().catch(e=>{console.error(e);process.exitCode=1;});
