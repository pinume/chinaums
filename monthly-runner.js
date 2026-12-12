(() => {
  const monthKey = (year, month) => `${year}-${String(month).padStart(2, "0")}`;
  const formatDate = (year, month, day) => `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const daysInMonth = (year, month) => new Date(year, month, 0).getDate();

  const makeMonthRange = (year, month, today = new Date()) => {
    const lastDay = daysInMonth(year, month);
    const isCurrentMonth = year === today.getFullYear() && month === today.getMonth() + 1;
    return {
      key: monthKey(year, month),
      start: formatDate(year, month, 1),
      end: formatDate(year, month, isCurrentMonth ? Math.min(lastDay, today.getDate()) : lastDay)
    };
  };

  const yearToDateMonths = (today = new Date()) => Array.from(
    { length: today.getMonth() + 1 },
    (_, index) => makeMonthRange(today.getFullYear(), index + 1, today)
  );

  const fullYearRange = (today = new Date()) => {
    const months = yearToDateMonths(today);
    return [{
      key: `${today.getFullYear()}全年`,
      start: months[0].start,
      end: months.at(-1).end
    }];
  };

  const SUBMIT_COOLDOWN_MS = 3000;

  const runMonths = async ({ months, reportType, invoke, gate, targetMerchantNo, checkpoint, sleep, transition, onMerchantVerified, now = () => Date.now() }) => {
    if (!Array.isArray(months) || !months.length) throw new Error("没有可执行的月份。");
    const results = [];
    let throttleAttempts = 0;
    let lastSubmittedAt = null;
    let activeMerchantId = null;
    let activeMerchantNo = String(targetMerchantNo || gate?.merchantNo || "").replace(/[\s\u200B-\u200D\uFEFF]/g, "").toUpperCase();

    const setMonthState = async (month, status, extra = {}) => {
      const result = { month: month.key, status, ...extra };
      results.push(result);
      await transition(result);
      return result;
    };

    const bindTask = async ({ baselineRows, attemptedAt, response }) => {
      const unknown = !response;
      const merchantNo = String(activeMerchantNo || "").replace(/[\s\u200B-\u200D\uFEFF]/g, "").toUpperCase();
      const attemptedAtMs = new Date(attemptedAt).getTime();
      if (unknown && (!merchantNo || !Number.isFinite(attemptedAtMs))) {
        return { status: "unknown", reason: "缺少申请时间或已确认商户号，无法安全核对。" };
      }
      const previousIds = new Set(baselineRows.map((row) => unknown ? String(row?.id || "") : row.id));
      if (unknown && (previousIds.has("") || previousIds.size !== baselineRows.length)) {
        return { status: "unknown", reason: "申请前暂存任务基线缺失或身份重复，不能安全核对。" };
      }
      const deadline = now() + 15000;
      let snapshotReason = "";
      while (now() < deadline) {
        await checkpoint();
        let snapshot;
        try {
          snapshot = await invoke("snapshotExportTasks", {
            latestOnly: true,
            operationDeadline: Date.now() + Math.max(0, deadline - now())
          });
        } catch (error) {
          if (error?.message === "STOPPED_BY_USER") throw error;
          snapshot = { status: "unknown", reason: error?.message || "暂存读取未响应" };
        }
        if (!unknown && now() >= deadline) break;
        if (snapshot?.status === "found" && Array.isArray(snapshot.rows)) {
          snapshotReason = "";
          const added = snapshot.rows.filter((row) => !previousIds.has(unknown ? String(row.id || "") : row.id));
          if (added.length > 1) {
            return { status: "unknown", reason: "出现多个新暂存任务，无法唯一确认归属；禁止重提。" };
          }
          if (added.length === 1) {
            const task = added[0];
            const trade = reportType === "trade-audit";
            const match = String(task.fileName || "").match(trade
              ? /^MER_([A-Z0-9]+)_\d{14}_yjhx\.xlsx$/i
              : /^([A-Z0-9]+)_MX_\d{14}(?:_[^.]*)?\.xlsx$/i);
            const duplicateFileName = results.some((item) => item.remoteTaskId && item.remoteFileName === task.fileName);
            if (unknown) {
              const createdAtMs = Date.parse(String(task.createdAt || "").replace(/-/g, "/"));
              const idValid = trade ? /^\d{32}$/.test(String(task.id || ""))
                : /^[0-9a-f]{32}$/i.test(String(task.id || ""));
              const alreadyBound = results.some((month) => month.remoteTaskId === task.id);
              if (!idValid || !match || match[1].toUpperCase() !== merchantNo ||
                !Number.isFinite(createdAtMs) || createdAtMs < attemptedAtMs - 2000 ||
                createdAtMs > Date.now() + 2000 || alreadyBound || duplicateFileName) {
                return { status: "unknown", reason: !alreadyBound && duplicateFileName
                  ? "唯一新增暂存任务与本轮已有任务同名，服务端可能已发生覆盖；不自动重提。"
                  : "唯一新增暂存任务的商户、时间或身份校验未通过；不自动重提。" };
              }
            } else if (duplicateFileName) {
              return { status: "unknown", reason: `新任务文件名 ${task.fileName} 与本轮已有任务重复，服务端可能已发生同名覆盖；禁止继续，请手动核对。` };
            } else if (!match || (activeMerchantNo && match[1].toUpperCase() !== activeMerchantNo) ||
              (response.fileName && response.fileName !== task.fileName)) {
              return { status: "unknown", reason: "新任务文件名或商户号无法确认；禁止重提。" };
            }
            return { status: "accepted", taskId: unknown ? String(task.id) : task.id, fileName: task.fileName,
              createdAt: task.createdAt, merchantNo: match[1].toUpperCase() };
          }
        } else {
          snapshotReason = snapshot?.reason || snapshot?.status || "暂存读取无返回结果";
          if ((!unknown || snapshot?.status) && !["unknown", "loading", "empty"].includes(snapshot?.status)) {
            return { status: "unknown", reason: snapshotReason };
          }
        }
        await sleep(Math.max(0, Math.min(500, deadline - now())));
      }
      return { status: "unknown", reason: unknown ? "15秒内未找到唯一新增暂存任务；不自动重提。"
        : `15秒内未确认新建暂存任务${snapshotReason ? `（${snapshotReason}）` : ""}；禁止重提。` };
    };

    for (const month of months) {
      await checkpoint();
      await transition({ month: month.key, status: "QUERYING" });
      let queryState;
      try {
        queryState = await invoke("query", {
          start: month.start, end: month.end,
          targetMerchantNo: activeMerchantNo || null, targetMerchantId: activeMerchantId
        });
      } catch (error) {
        if (error?.message === "STOPPED_BY_USER") throw error;
        const reason = `查询调用失败或超时：${error?.message || "页面未响应"}`;
        await setMonthState(month, "FAILED", { reason });
        throw new Error(`${month.key} 查询调用未能确认：${error?.message || "页面未响应"}`);
      }
      await checkpoint();
      if (!["ready", "no_data"].includes(queryState?.status)) {
        const reason = queryState?.reason || "查询结果状态无法确认，未申请导出。";
        await setMonthState(month, "FAILED", { reason });
        throw Object.assign(new Error(`${month.key} 查询失败：${reason}`), { fallbackAllowed: queryState?.status === "failed" });
      }
      if (queryState.status === "ready") {
        const actualMerchantNo = String(queryState.merchantNo || "").replace(/\s/g, "").toUpperCase();
        const actualMerchantId = String(queryState.merchantId || "").trim();
        if (!actualMerchantNo && !actualMerchantId) {
          await setMonthState(month, "FAILED", { reason: "查询结果中没有唯一可确认的商户号；未申请导出。" });
          throw new Error(`${month.key} 查询结果中没有唯一可确认的商户号；未申请导出。`);
        }
        if (activeMerchantNo && actualMerchantNo && actualMerchantNo !== activeMerchantNo) {
          await setMonthState(month, "FAILED", { reason: `查询结果商户号 ${actualMerchantNo} 与本轮已确认商户号 ${activeMerchantNo} 不一致；未申请导出。` });
          throw new Error(`${month.key} 查询结果商户号与本轮已确认商户号不一致；未申请导出。`);
        }
        if (activeMerchantId && actualMerchantId !== activeMerchantId) {
          await setMonthState(month, "FAILED", { reason: "查询结果的内部商户 ID 已切换；未申请导出。" });
          throw new Error(`${month.key} 商户身份已切换；未申请导出。`);
        }
        activeMerchantId = actualMerchantId || activeMerchantId;
        activeMerchantNo = actualMerchantNo || activeMerchantNo;
        try {
          if (onMerchantVerified && activeMerchantNo) await onMerchantVerified(activeMerchantNo);
        } catch (error) {
          await setMonthState(month, "FAILED", { reason: error?.message || "查询结果商户号核对未通过；未申请导出。" });
          throw error;
        }
        gate.allowed = true;
        gate.merchantNo = activeMerchantNo;
        gate.merchantId = activeMerchantId;
        gate.source = "query-result";
        await transition({ month: month.key, status: "QUERY_READY", count: queryState.count, merchantNo: activeMerchantNo });
      }
      if (queryState.status === "no_data") {
        await setMonthState(month, "NO_DATA", { count: 0 });
        throttleAttempts = 0;
        continue;
      }

      let submitted = false;
      while (!submitted) {
        await checkpoint();
        // 服务端以秒级时间戳命名暂存文件，错开连续提交以避免同名文件互相覆盖。
        const cooldownRemaining = lastSubmittedAt === null ? 0 : SUBMIT_COOLDOWN_MS - (now() - lastSubmittedAt);
        if (cooldownRemaining > 0) {
          const until = now() + cooldownRemaining;
          let slept = 0;
          while (now() < until && slept < cooldownRemaining) {
            await checkpoint();
            const step = Math.min(1000, until - now(), cooldownRemaining - slept);
            await sleep(step);
            slept += step;
          }
        }
        await checkpoint();
        const baseline = await invoke("snapshotExportTasks", { latestOnly: true });
        if (baseline?.status !== "found" || !Array.isArray(baseline.rows)) throw new Error(`${month.key} 无法读取申请前暂存任务；未申请导出。`);
        const attemptedAt = new Date().toISOString();
        await transition({ month: month.key, status: "SUBMITTING", attemptedAt });
        let submit;
        try {
          submit = await invoke("submitExport", { gate, targetMerchantNo: activeMerchantNo, targetMerchantId: activeMerchantId });
        } catch (error) {
          if (error?.message === "STOPPED_BY_USER") throw error;
          submit = { status: "unknown", reason: error?.message || "提交调用未响应" };
        }
        if (["blocked", "wrong_page"].includes(submit?.status)) {
          await setMonthState(month, "FAILED", { reason: submit?.reason || "导出请求未通过门禁检查。" });
          throw new Error(`${month.key} 导出已锁定：${submit?.reason || "请求状态未确认"}`);
        }

        const response = ["accepted", "throttled"].includes(submit?.status)
          ? submit
          : { status: "unknown", reason: submit?.reason };

        if (response?.status === "accepted") {
          const accepted = await setMonthState(month, "SUBMITTED", { submittedAt: attemptedAt, remoteFileName: response.fileName || null, count: queryState.count });
          throttleAttempts = 0;
          submitted = true;
          const binding = await bindTask({ baselineRows: baseline.rows, attemptedAt, response });
          if (binding.status !== "accepted") throw new Error(`${month.key} 已提交，但${binding.reason}`);
          activeMerchantNo = binding.merchantNo;
          gate.merchantNo = activeMerchantNo;
          Object.assign(accepted, { remoteFileName: binding.fileName, remoteTaskId: binding.taskId });
          lastSubmittedAt = now();
          await transition(accepted);
          if (onMerchantVerified) await onMerchantVerified(activeMerchantNo, "download-task");
          continue;
        }

        if (response?.status === "throttled") {
          throttleAttempts += 1;
          const waitMs = Math.min(30000 * 2 ** (throttleAttempts - 1), 120000);
          await transition({ month: month.key, status: "WAITING_FOR_SLOT", retryInMs: waitMs, attempt: throttleAttempts });
          const end = now() + waitMs;
          const submittedTasks = results.filter((item) => item.status === "SUBMITTED" &&
            item.remoteTaskId && item.remoteFileName);
          const taskIds = submittedTasks.map((item) => String(item.remoteTaskId));
          let baselinePending = null;
          let slotReleased = false;
          try {
            while (taskIds.length && now() < end) {
              await checkpoint();
              const snapshot = await invoke("snapshotExportTasks", {
                taskIds,
                operationDeadline: Date.now() + Math.min(15000, Math.max(0, end - now()))
              });
              if (snapshot?.status !== "found" || !Array.isArray(snapshot.rows)) break;
              const byId = new Map(snapshot.rows.map((row) => [String(row.id || ""), row]));
              const rows = submittedTasks.map((item) => byId.get(String(item.remoteTaskId)));
              if (rows.some((row, index) => !row ||
                row.fileName !== submittedTasks[index].remoteFileName ||
                !["pending", "ready"].includes(row.statusCode))) break;
              const pending = rows.filter((row) => row.statusCode === "pending").length;
              await transition({ month: month.key, status: "WAITING_FOR_SLOT",
                retryInMs: Math.max(0, end - now()), attempt: throttleAttempts,
                pending, generated: rows.length - pending, slotSource: "api" });
              // 若本轮首次探查时已无 pending，说明限流名额被外部任务占用；回退到退避等待而非零间隔重撞。
              if (baselinePending === null && pending === 0) break;
              if (baselinePending !== null && pending < baselinePending) {
                slotReleased = true;
                break;
              }
              baselinePending = pending;
              const pollUntil = Math.min(end, now() + 4000);
              while (now() < pollUntil) {
                await checkpoint();
                await sleep(Math.min(1000, pollUntil - now()));
              }
            }
          } catch (error) {
            if (error?.message === "STOPPED_BY_USER") throw error;
            // 接口读取失败时保留原有退避；服务器仍是下一次提交是否允许的最终判断。
          }
          if (slotReleased || now() >= end) {
            continue;
          }
          while (now() < end) {
            await checkpoint();
            await sleep(Math.min(1000, end - now()));
          }
          continue;
        }

        await transition({ month: month.key, status: "UNKNOWN", attemptedAt });
        let reconciliation = { status: "unknown" };
        try {
          reconciliation = await bindTask({ baselineRows: baseline.rows, attemptedAt });
        } catch (error) {
          if (error?.message === "STOPPED_BY_USER") throw error;
          reconciliation.reason = error?.message || "未知申请对账失败";
        }
        if (reconciliation?.status === "accepted") {
          await setMonthState(month, "SUBMITTED", {
            submittedAt: attemptedAt,
            remoteCreatedAt: reconciliation.createdAt || null,
            reconciled: true,
            remoteFileName: reconciliation.fileName || null,
            remoteTaskId: reconciliation.taskId || null,
            count: queryState.count
          });
          submitted = true;
          throttleAttempts = 0;
          lastSubmittedAt = now();
          continue;
        }
        await setMonthState(month, "UNKNOWN", { attemptedAt, reason: reconciliation?.reason || "服务端是否接受申请无法确认，禁止自动重提。" });
        throw new Error(`${month.key} 提交结果 UNKNOWN；已执行安全对账但仍无法确认，禁止自动重试。`);
      }
    }

    return results;
  };

  const run = async ({ months, onRangesChanged, ...options }) => {
    const fullYear = !months && options.reportType === "trade-audit";
    const ranges = months || (fullYear ? fullYearRange() : yearToDateMonths());
    if (!months) await onRangesChanged(ranges);
    try {
      return await runMonths({ ...options, months: ranges });
    } catch (error) {
      if (!fullYear || error?.fallbackAllowed !== true) throw error;
      const fallbackMonths = yearToDateMonths();
      await onRangesChanged(fallbackMonths, error.message);
      return await runMonths({ ...options, months: fallbackMonths });
    }
  };

  globalThis.CHINAUMS_MONTHLY_RUNNER = Object.freeze({
    makeMonthRange,
    yearToDateMonths,
    fullYearRange,
    run
  });
})();
