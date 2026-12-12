(() => {
  const run = async ({
    invoke,
    reportType,
    merchantNo,
    onMerchantIdentified,
    startedAt,
    submittedMonths,
    gate,
    checkpoint,
    sleep,
    transition,
    now = () => Date.now()
  }) => {
    const expectedCount = submittedMonths.length;
    if (!expectedCount) return [];
    if (submittedMonths.some((month) => !month.remoteFileName)) {
      throw new Error("缺少本月已确认的远端文件名，不能按提交时间猜测暂存任务。");
    }
    const startedAtMs = reportType === "trade-audit"
      ? Math.floor(new Date(startedAt).getTime() / 1000) * 1000
      : new Date(startedAt).getTime();
    if (Number.isNaN(startedAtMs)) throw new Error("本轮开始时间无效，不能筛选暂存任务。");
    const generationDeadline = startedAtMs + 6 * 24 * 60 * 60 * 1000;
    const expectedTasks = new Map(submittedMonths.map((month) => [String(month.remoteTaskId || ""), month]));
    if (expectedTasks.has("")) {
      throw new Error("缺少本轮已确认的暂存任务 ID，不能安全等待生成。");
    }
    if (expectedTasks.size !== expectedCount) {
      throw new Error("多个提交月份对应同一暂存任务 ID，不能安全等待生成。");
    }
    const expectedFileNames = new Set(submittedMonths.map((month) => String(month.remoteFileName || "")));
    if (expectedFileNames.size !== expectedCount) {
      throw new Error("多个提交月份对应同一远端文件名，服务端可能已发生同名覆盖；停止下载，请手动核对。");
    }

    const reportLabel = reportType === "trade-audit" ? "以旧换新" : "对账明细";
    if (reportType === "trade-audit" && !merchantNo) {
      const merchants = [...new Set(submittedMonths
        .map((month) => String(month.remoteFileName || "").match(/^MER_([A-Z0-9]+)_/i)?.[1]?.toUpperCase())
        .filter(Boolean))];
      if (merchants.length !== 1) {
        throw new Error("本轮暂存任务包含多个商户或商户号无法确认，停止下载。");
      }
      merchantNo = merchants[0];
      gate.allowed = true;
      gate.merchantNo = merchantNo;
      if (onMerchantIdentified) await onMerchantIdentified(merchantNo);
    }

    const orderedMonths = [...submittedMonths].sort((left, right) => left.submittedAt.localeCompare(right.submittedAt));
    const downloaded = new Set(submittedMonths
      .filter((month) => Boolean(month.downloadedFileName))
      .map((month) => String(month.remoteTaskId || "")));
    const readyById = new Map();
    const generationWaitStartedAt = now();
    let consecutiveApiErrors = 0;

    while (true) {
      await checkpoint();
      if (Date.now() >= generationDeadline) {
        throw new Error("本轮任务未能在暂存文件保留期限前全部生成；自动流程停止，请手动核对。");
      }
      let snapshot;
      try {
        snapshot = await invoke("snapshotExportTasks", { taskIds: [...expectedTasks.keys()] });
      } catch (error) {
        if (error?.message === "STOPPED_BY_USER") throw error;
        snapshot = { status: "error", reason: error?.message || "接口读取失败" };
      }
      if (snapshot?.status !== "found" || !Array.isArray(snapshot.rows)) {
        consecutiveApiErrors += 1;
        if (consecutiveApiErrors >= 3) {
          throw new Error(`${reportLabel}暂存接口连续 3 次读取失败（${snapshot?.reason || snapshot?.status || "unknown"}）；已提交任务保留，禁止重提。`);
        }
        await transition({
          status: "WAITING_GENERATION",
          found: 0,
          ready: readyById.size,
          expected: expectedCount,
          waitedMs: now() - generationWaitStartedAt,
          remaining: expectedCount - downloaded.size,
          listStatus: snapshot?.status || "api_error",
          parsedRows: 0
        });
      } else {
        consecutiveApiErrors = 0;
        const byId = new Map(snapshot.rows.map((row) => [String(row.id || ""), row]));
        const matched = [];
        for (const [taskId, month] of expectedTasks) {
          const row = byId.get(taskId);
          if (!row) continue;
          if (row.fileName !== month.remoteFileName) {
            throw new Error(`暂存任务 ${taskId} 的文件名与本轮记录不一致；停止下载。`);
          }
          matched.push(row);
        }
        const failedTask = matched.find((row) => row.statusCode === "failed");
        if (failedTask) {
          throw new Error(`文件 ${failedTask.fileName} 生成失败（${failedTask.errorMsg || failedTask.exportStatusDesc || failedTask.exportStatus || "服务器返回失败状态"}）；停止等待，请核对服务器暂存任务。`);
        }
        for (const row of matched) {
          if (row.statusCode === "ready") readyById.set(String(row.id || ""), row);
        }
        for (let index = 0; index < orderedMonths.length; index += 1) {
          const month = orderedMonths[index];
          const taskId = String(month.remoteTaskId || "");
          if (downloaded.has(taskId)) continue;
          const task = readyById.get(taskId);
          if (!task) continue;
          await checkpoint();
          const requested = await invoke("downloadTaskDirect", {
            taskId: task.id,
            fileName: task.fileName,
            gate,
            targetMerchantNo: merchantNo
          });
          if (requested?.status !== "download_requested") {
            throw new Error(`任务 ${task.fileName} 未通过直接下载门禁（${requested?.reason || requested?.status || "unknown"}）；停止后续下载。`);
          }
          await transition({
            status: "DOWNLOAD_REQUESTED",
            fileName: task.fileName,
            month: month.month || null,
            submitOrder: index + 1,
            downloadId: requested.downloadId
          });
          const completed = await invoke("confirmDownload", { fileName: task.fileName, downloadId: requested.downloadId });
          if (completed?.status !== "download_completed") {
            throw new Error(`文件 ${task.fileName} 的下载完成状态无法确认；停止后续下载。`);
          }
          downloaded.add(taskId);
          await transition({
            status: "DOWNLOAD_COMPLETED",
            fileName: task.fileName,
            month: month.month || null,
            downloadId: completed.downloadId
          });
        }
        if (downloaded.size === expectedCount) {
          break;
        }
        await transition({
          status: "WAITING_GENERATION",
          found: matched.length,
          ready: readyById.size,
          expected: expectedCount,
          waitedMs: now() - generationWaitStartedAt,
          remaining: expectedCount - downloaded.size,
          listStatus: "api",
          parsedRows: snapshot.rows.length
        });
      }
      const waitSeconds = (now() - generationWaitStartedAt) < 60000 ? 3 : 10;
      for (let second = 0; second < waitSeconds; second += 1) {
        await checkpoint();
        await sleep(1000);
      }
    }

    const associatedTasks = orderedMonths.map((month, index) => ({
      id: String(month.remoteTaskId || ""),
      fileName: month.remoteFileName,
      ...(readyById.get(String(month.remoteTaskId || "")) || {}),
      month: month.month || null,
      submitOrder: index + 1
    }));

    if ([...expectedTasks.keys()].some((taskId) => !downloaded.has(taskId))) {
      throw new Error(`${reportLabel}直接下载未覆盖全部本轮任务；已停止后续操作。`);
    }
    await transition({ status: "DOWNLOAD_REQUESTS_SENT", count: associatedTasks.length });
    return associatedTasks;
  };

  globalThis.CHINAUMS_DOWNLOAD_RUNNER = Object.freeze({ run });
})();
