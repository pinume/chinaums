const SITE_CONFIG = globalThis.CHINAUMS_SITE_CONFIG;
const RUN_KEY = "activeExportRun";
const ACTIVE_STATUSES = SITE_CONFIG?.activeStatuses || [
  "GATING", "RUNNING", "WAITING_FOR_SLOT", "WAITING_GENERATION",
  "PAUSED", "ALL_MONTHS_SUBMITTED", "DOWNLOADING"
];
const params = new URLSearchParams(location.search);
const tabId = Number(params.get("tabId"));
const reportType = params.get("reportType") || "account-detail";
const elements = {
  target: document.querySelector("#export-target"),
  status: document.querySelector("#export-status"),
  stage: document.querySelector("#export-stage"),
  month: document.querySelector("#export-month"),
  monthLabel: document.querySelector("#export-month-label"),
  progress: document.querySelector("#export-progress"),
  downloadProgress: document.querySelector("#export-download-progress"),
  gate: document.querySelector("#export-gate"),
  pause: document.querySelector("#export-pause"),
  resume: document.querySelector("#export-resume"),
  stop: document.querySelector("#export-stop"),
  close: document.querySelector("#export-close"),
  downloadSubmitted: document.querySelector("#export-download-submitted"),
  copyLog: document.querySelector("#export-copy-log"),
  result: document.querySelector("#export-result"),
  resultTitle: document.querySelector("#export-result-title"),
  resultMessage: document.querySelector("#export-result-message"),
  log: document.querySelector("#export-log"),
  progressBar: document.querySelector("#export-progress-bar"),
  downloadProgressBar: document.querySelector("#export-download-progress-bar"),
  monthsTitle: document.querySelector("#export-months-title"),
  monthsSummary: document.querySelector("#export-months-summary"),
  monthsGrid: document.querySelector("#export-months-grid")
};

let state = null;
let paused = false;
let stopRequested = false;
let downloadingSubmitted = false;
let lastResultStatus = null;
let pausedAt = null;
let pausedDuration = 0;
let lastWaitingKey = null;
let lastWaitingLogTime = 0;
// Flow waits exclude pauses; adapter requests and server retention keep real deadlines.
const activeNow = () => (pausedAt ?? Date.now()) - pausedDuration;
const finishPause = () => {
  if (pausedAt !== null) pausedDuration += Date.now() - pausedAt;
  pausedAt = null;
};

const statusLabels = {
  GATING: "检查门户页面", RUNNING: "运行中", PAUSED: "已暂停",
  WAITING_FOR_SLOT: "等待申请额度", WAITING_GENERATION: "等待文件生成",
  ALL_MONTHS_SUBMITTED: "所有月份申请完成", DOWNLOADING: "下载中",
  DOWNLOAD_REQUESTS_SENT: "所有文件下载完成", COMPLETED: "已完成",
  BLOCKED: "导出失败，流程已停止", STOPPED: "用户停止"
};

const statusTones = {
  COMPLETED: "status-badge-success",
  DOWNLOAD_REQUESTS_SENT: "status-badge-success",
  PAUSED: "status-badge-warning",
  WAITING_FOR_SLOT: "status-badge-warning",
  WAITING_GENERATION: "status-badge-warning",
  BLOCKED: "status-badge-danger",
  STOPPED: "status-badge-neutral"
};

const stageLabels = {
  GATING: "检查门户页面",
  RUNNING: "运行中",
  QUERYING: "正在查询数据并核对商户",
  QUERY_READY: "查询完成，准备申请导出",
  SUBMITTING: "正在向服务器提交导出申请",
  SUBMITTED: "申请已接受，核对暂存任务",
  WAITING_FOR_SLOT: "服务器限流，等待申请额度",
  NO_DATA: "当期无数据，已跳过",
  UNKNOWN: "提交结果待对账",
  FAILED: "查询或申请失败",
  ALL_MONTHS_SUBMITTED: "申请已全部提交，准备等待生成",
  WAITING_GENERATION: "等待服务器生成文件",
  DOWNLOAD_REQUESTED: "已发起下载，等待 Chrome 确认完成",
  DOWNLOAD_COMPLETED: "文件下载完成，继续处理剩余文件",
  DOWNLOAD_REQUESTS_SENT: "本轮所有文件已确认下载完成"
};

const renderResult = (status, error = "", submitted = 0, downloaded = 0) => {
  const terminal = ["COMPLETED", "BLOCKED", "STOPPED"].includes(status);
  elements.result.hidden = !terminal;
  if (!terminal) {
    document.title = "报表导出 | 银联商务助手";
    lastResultStatus = null;
    return;
  }
  const success = status === "COMPLETED";
  const stopped = status === "STOPPED";
  const title = success ? (submitted ? "✓ 导出完成" : "✓ 流程完成，本轮无数据")
    : stopped ? "■ 已停止" : "✕ 导出失败，流程已停止";
  elements.result.className = `export-result export-result-${success ? "success" : stopped ? "stopped" : "failure"}`;
  elements.result.setAttribute("role", status === "BLOCKED" ? "alert" : "status");
  elements.resultTitle.textContent = title;
  elements.resultMessage.textContent = success
    ? (submitted ? `Chrome 已确认 ${downloaded} / ${submitted} 个文件下载完成。请在 Chrome 下载记录中查看文件。`
      : "本轮查询均无数据，没有提交导出申请，也没有需要下载的文件。")
    : `${error}\n已确认下载完成 ${downloaded} / ${submitted} 个已提交文件。服务器已接受的任务仍会保留，请核对暂存列表和 Chrome 下载记录。`;
  document.title = `${title} | 银联商务助手`;
  if (lastResultStatus !== status) elements.result.scrollIntoView({ block: "start" });
  lastResultStatus = status;
};

const sleep = (milliseconds) => new Promise((resolve) => window.setTimeout(resolve, milliseconds));
const normalize = (value) => String(value ?? "").replace(/[\s\u200B-\u200D\uFEFF]/g, "").toUpperCase();

const collectSubmittedMonths = (requireBound = false) => (state?.monthOrder || [])
  .filter((key) => {
    const item = state.months?.[key];
    return item?.status === "SUBMITTED" && (!requireBound || (item.remoteTaskId && item.remoteFileName));
  })
  .map((key) => ({
    month: key,
    remoteFileName: state.months[key].remoteFileName || null,
    remoteTaskId: state.months[key].remoteTaskId || null,
    submittedAt: state.months[key].submittedAt || state.months[key].attemptedAt,
    downloadedFileName: state.months[key].downloadStatus === "COMPLETED"
      ? state.months[key].downloadedFileName : null
  }));

const hasPendingSubmittedDownloads = () => Boolean(
  state && !downloadingSubmitted && ["BLOCKED", "STOPPED"].includes(state.status) &&
  collectSubmittedMonths(true).some((month) => !month.downloadedFileName)
);

const updateButtons = () => {
  const activeStatuses = ["GATING", "RUNNING", "WAITING_GENERATION", "WAITING_FOR_SLOT", "ALL_MONTHS_SUBMITTED", "DOWNLOADING"];
  elements.pause.disabled = !state || !activeStatuses.includes(state.status) || paused;
  elements.resume.disabled = !paused || stopRequested;
  elements.stop.disabled = !state || ["COMPLETED", "BLOCKED", "STOPPED"].includes(state.status) || stopRequested;
  elements.close.disabled = !state || !["COMPLETED", "BLOCKED", "STOPPED"].includes(state.status);
  if (elements.downloadSubmitted) {
    const canDownload = hasPendingSubmittedDownloads();
    elements.downloadSubmitted.hidden = !canDownload;
    elements.downloadSubmitted.disabled = !canDownload;
  }
};

const appendLog = (message) => {
  if (state?.logs.at(-1) === message) return;
  const nearBottom = !elements.log ||
    typeof elements.log.scrollHeight !== "number" ||
    typeof elements.log.clientHeight !== "number" ||
    (elements.log.scrollHeight - (elements.log.scrollTop || 0) - elements.log.clientHeight) <= 24;
  const item = document.createElement("li");
  item.textContent = `${new Intl.DateTimeFormat("zh-CN", { timeStyle: "medium" }).format(new Date())}　${message}`;
  elements.log.append(item);
  while (elements.log?.children?.length > 200) {
    elements.log.firstElementChild?.remove?.();
  }
  if (elements.log && nearBottom) {
    elements.log.scrollTop = elements.log.scrollHeight;
  }
  if (state) {
    state.logs.push(message);
    state.logs = state.logs.slice(-200);
  }
};

const saveState = async () => {
  if (!state) return;
  state.updatedAt = new Date().toISOString();
  await chrome.storage.local.set({ [RUN_KEY]: state });
};

const renderState = () => {
  if (!state) return;
  const isSingleRange = state.monthOrder?.length === 1 && !/^\d{4}-\d{1,2}$/.test(state.monthOrder[0] || "");
  const isTerminal = ["COMPLETED", "BLOCKED", "STOPPED"].includes(state.status);
  elements.status.textContent = statusLabels[state.status] || "运行中";
  elements.status.className = statusTones[state.status]
    ? `status-badge-lg ${statusTones[state.status]}`
    : "status-badge-lg";
  elements.stage.textContent = stageLabels[state.stage] || state.stage || "—";
  elements.month.textContent = state.currentMonth || "—";
  if (elements.monthLabel) elements.monthLabel.textContent = isSingleRange ? "当前范围" : "当前月";
  if (elements.monthsTitle) elements.monthsTitle.textContent = isSingleRange ? "导出范围明细" : "月份进度明细";
  const completed = Object.values(state.months || {}).filter((item) => ["SUBMITTED", "NO_DATA"].includes(item.status)).length;
  elements.progress.textContent = `${completed} / ${state.monthOrder.length}`;
  const submitted = Object.values(state.months || {}).filter((item) => item.status === "SUBMITTED").length;
  const downloadRequested = Object.values(state.months || {}).filter((item) => item.downloadStatus === "COMPLETED").length;
  if (state.status === "COMPLETED" && submitted === 0) {
    elements.downloadProgress.textContent = "本轮无数据，无需下载";
  } else if (["COMPLETED", "WAITING_GENERATION", "DOWNLOADING", "DOWNLOAD_REQUESTS_SENT"].includes(state.status)) {
    elements.downloadProgress.textContent = state.status === "WAITING_GENERATION"
      ? `${downloadRequested} / ${submitted} 个文件已完成下载，等待剩余文件生成`
      : `${downloadRequested} / ${submitted} 个文件已完成下载`;
  } else if (submitted && ["BLOCKED", "STOPPED"].includes(state.status)) {
    elements.downloadProgress.textContent = `${downloadRequested} / ${submitted} 个文件已确认下载完成，流程已停止`;
  } else {
    elements.downloadProgress.textContent = isSingleRange ? "申请完成后自动开始" : "所有月份申请完成后自动开始";
  }
  elements.gate.textContent = state.businessGate?.allowed ? (reportType === "trade-audit" ? "✓ 本轮任务匹配" : "✓ 查询结果匹配") : "待查询后核对";
  elements.gate.className = state.businessGate?.allowed ? "gate-badge status-positive" : "gate-badge";
  updateButtons();
  renderResult(state.status, state.error, submitted, downloadRequested);

  if (elements.progressBar?.style) {
    const progressPercent = state.monthOrder?.length ? Math.round((completed / state.monthOrder.length) * 100) : 0;
    elements.progressBar.style.width = `${progressPercent}%`;
  }
  if (elements.downloadProgressBar?.style) {
    const downloadPercent = submitted ? Math.round((downloadRequested / submitted) * 100) : 0;
    elements.downloadProgressBar.style.width = `${downloadPercent}%`;
  }


  if (elements.monthsGrid && state.monthOrder) {
    if (elements.monthsSummary) {
      elements.monthsSummary.textContent = `${completed} / ${state.monthOrder.length} ${isSingleRange ? "项已处理" : "月已处理"}`;
    }
    const badgeMap = {
      PENDING: { label: "待处理", cls: "badge-pending" },
      QUERYING: { label: "查询中…", cls: "badge-active" },
      QUERY_READY: { label: "查询就绪", cls: "badge-active" },
      SUBMITTING: { label: "申请中…", cls: "badge-active" },
      WAITING_FOR_SLOT: { label: "排队等待", cls: "badge-warning" },
      SUBMITTED: { label: "已提交", cls: "badge-info" },
      NO_DATA: { label: "无数据", cls: "badge-neutral" },
      UNKNOWN: { label: "待对账", cls: "badge-warning" },
      FAILED: { label: "失败", cls: "badge-danger" }
    };
    const cards = [];
    for (const monthKey of state.monthOrder) {
      const mData = state.months?.[monthKey] || {};
      const card = document.createElement("div");
      const isCurrent = !isTerminal && state.status !== "WAITING_GENERATION" && state.currentMonth === monthKey;
      const isDownloaded = mData.downloadStatus === "COMPLETED";
      const isDownloading = mData.downloadStatus === "REQUESTED";
      let badge = badgeMap[mData.status] || { label: mData.status || "待处理", cls: "badge-pending" };
      if (isDownloaded) {
        badge = { label: "已下载 ✓", cls: "badge-success" };
      } else if (isDownloading) {
        badge = { label: "下载中…", cls: "badge-active" };
      } else if (state.status === "WAITING_GENERATION" && mData.status === "SUBMITTED") {
        badge = { label: "等待生成", cls: "badge-warning" };
      }
      if (state.status === "PAUSED" && badge.cls === "badge-active") {
        badge = { label: "已暂停", cls: "badge-warning" };
      }
      const monthLabel = /^\d{4}-\d{1,2}$/.test(monthKey)
        ? `${monthKey.slice(5)}月`
        : monthKey.replace(/^\d{4}-?/, "");
      card.className = `month-card ${isCurrent ? "month-card-active" : ""} ${isDownloaded ? "month-card-done" : ""} ${mData.status === "NO_DATA" ? "month-card-empty" : ""}`;
      const countText = typeof mData.count === "number"
        ? (mData.count === 0 ? "0笔" : `${mData.count}笔`)
        : "";
      card.innerHTML = `
        <div class="month-card-left">
          <strong class="month-name">${monthLabel}</strong>
          ${countText ? `<span class="month-count">${countText}</span>` : ""}
        </div>
        <span class="month-badge ${badge.cls}">${badge.label}</span>
      `;
      card.title = `${monthKey}${countText ? ` (${countText})` : ""}${mData.remoteFileName || mData.remoteTaskId ? `：${mData.remoteFileName || mData.remoteTaskId}` : ""}`;
      cards.push(card);
    }
    if (typeof elements.monthsGrid.replaceChildren === "function") {
      elements.monthsGrid.replaceChildren(...cards);
    } else if ("innerHTML" in elements.monthsGrid) {
      elements.monthsGrid.innerHTML = "";
      cards.forEach((c) => elements.monthsGrid.append(c));
    }
  }
};

const transition = async (event) => {
  if (!state) return;
  const { month, status } = event;
  if (month) state.currentMonth = month;
  state.stage = status || "RUNNING";
  if (["WAITING_FOR_SLOT", "WAITING_GENERATION", "ALL_MONTHS_SUBMITTED", "DOWNLOAD_REQUESTS_SENT"].includes(status)) {
    state.status = status;
  } else if (["QUERYING", "QUERY_READY", "SUBMITTING", "SUBMITTED", "NO_DATA", "UNKNOWN", "FAILED", "DOWNLOAD_REQUESTED", "DOWNLOAD_COMPLETED"].includes(status)) {
    state.status = ["DOWNLOAD_REQUESTED", "DOWNLOAD_COMPLETED"].includes(status) ? "DOWNLOADING" : "RUNNING";
  } else {
    state.status = status || state.status || "RUNNING";
  }
  if (month && ["DOWNLOAD_REQUESTED", "DOWNLOAD_COMPLETED"].includes(status)) {
    state.months[month] = { ...(state.months[month] || {}), downloadStatus: status === "DOWNLOAD_COMPLETED" ? "COMPLETED" : "REQUESTED",
      downloadedFileName: event.fileName, downloadId: event.downloadId ?? null,
      downloadedAt: status === "DOWNLOAD_COMPLETED" ? new Date().toISOString() : null };
  } else if (month && state.months[month]) {
    state.months[month] = { ...state.months[month], ...event };
  }
  const messages = {
    QUERYING: `${month}：正在查询数据并核对商户。`,
    QUERY_READY: typeof event.count === "number"
      ? `${month}：查询完成，共 ${event.count} 笔交易，商户核对通过。`
      : `${month}：已完成查询与商户核对。`,
    SUBMITTING: `${month}：查询完成，正在申请 XLSX。`,
    WAITING_FOR_SLOT: event.pending === undefined
      ? `${month}：服务器限流（第 ${event.attempt} 次），最多等待 ${Math.ceil(event.retryInMs / 1000)} 秒；通过暂存接口检查本轮任务进度后重试。`
      : `${month}：等待申请名额，暂存接口显示本轮 ${event.pending} 个文件处理中、${event.generated} 个已生成。`,
    NO_DATA: `${month}：明确返回无数据，跳过空文件。`,
    SUBMITTED: `${month}：申请已被服务器接受。`,
    WAITING_GENERATION: event.listStatus === "api"
      ? `暂存接口已匹配本轮 ${event.found ?? 0} / ${event.expected ?? 0} 个任务，${event.ready ?? 0} 个已确认生成成功。`
      : `暂存接口暂未确认本轮文件状态（${event.listStatus || "unknown"}）；稍后通过接口重新读取。`,
    DOWNLOAD_REQUESTED: `${month || "本轮任务"}：已校验任务并通过 Chrome 请求下载。`,
    DOWNLOAD_COMPLETED: `${month || "本轮任务"}：Chrome 已确认文件下载完成，立即继续下载已生成文件。`,
    DOWNLOAD_REQUESTS_SENT: "本轮所有文件均已由 Chrome 确认下载完成。"
  };
  let shouldLog = Boolean(messages[status]);
  if (status === "WAITING_GENERATION") {
    const readyKey = `${event.found ?? 0}-${event.ready ?? 0}-${event.expected ?? 0}-${event.listStatus || ""}`;
    const now = Date.now();
    if (lastWaitingKey !== readyKey || (now - lastWaitingLogTime) >= 60000) {
      lastWaitingKey = readyKey;
      lastWaitingLogTime = now;
      shouldLog = true;
    } else {
      shouldLog = false;
    }
  }
  if (shouldLog && messages[status]) appendLog(messages[status]);
  if (status === "WAITING_GENERATION") {
    const seconds = Math.floor((event.waitedMs || 0) / 1000);
    state.stage = event.listStatus === "api"
      ? `等待服务器生成：已等待 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒，剩余 ${event.remaining ?? event.expected ?? 0} 个任务未下载；约每 3–10 秒查询一次接口，可暂停或停止。`
      : `等待服务器生成：已等待 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒，剩余 ${event.remaining ?? event.expected ?? 0} 个文件未下载；约每 3–10 秒检查一次，可暂停或停止。`;
  }
  renderState();
  await saveState();
};

const checkpoint = async () => {
  if (stopRequested) throw new Error("STOPPED_BY_USER");
  if (paused) {
    state.status = "PAUSED";
    state.stage = "已暂停";
    renderState();
    await saveState();
  }
  while (paused && !stopRequested) await sleep(250);
  if (stopRequested) throw new Error("STOPPED_BY_USER");
  if (state.status === "PAUSED") {
    state.status = "RUNNING";
    state.stage = "恢复运行";
    renderState();
    await saveState();
  }
};

// 登录状态由接口响应判定；这里只确认接口能在门户页面的同源环境中运行。
const verifyPortalTab = async () => {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab?.url) throw new Error("当前银联商务标签页不可用。");
  let url;
  try { url = new URL(tab.url); } catch { throw new Error("当前标签页地址无法识别。"); }
  const path = url.pathname;
  const isLoginPath = path === SITE_CONFIG.portalRoot || path === `${SITE_CONFIG.portalRoot}/` || /login|signin|auth/i.test(path);
  const isAllowedPath = path.startsWith(`${SITE_CONFIG.portalRoot}/`) ||
    path === SITE_CONFIG.frontendRoot || path.startsWith(`${SITE_CONFIG.frontendRoot}/`);
  if (url.origin !== `https://${SITE_CONFIG.host}` || isLoginPath || !isAllowedPath) {
    throw new Error("请在已登录的银联商务门户标签页启动导出。");
  }
  return {
    allowed: false,
    merchantNo: null,
    source: "awaiting-query-result"
  };
};

const invoke = globalThis.CHINAUMS_BROWSER_RUNNER.create({
  chrome: globalThis.chrome, host: SITE_CONFIG.host, tabId, checkpoint, sleep, now: activeNow
});

const recordMerchant = async (gate, merchantNo, source) => {
  const changed = state.merchantNo !== merchantNo;
  Object.assign(gate, { allowed: true, merchantNo, source });
  state.merchantNo = merchantNo;
  state.businessGate = { allowed: true, merchantNo, source };
  elements.target.textContent = state.monthOrder.length === 1
    ? `当前商户号：${merchantNo}　导出范围：${state.monthOrder[0]}`
    : `当前商户号：${merchantNo}　导出月份：${state.monthOrder[0]} 至 ${state.monthOrder.at(-1)}`;
  if (changed) appendLog(`已从${source === "download-task" ? "本轮暂存任务" : "查询结果"}识别当前商户号：${merchantNo}。`);
  renderState();
  await saveState();
};

const runDownloadPhase = async (gate, submittedMonths) => {
  if (!submittedMonths.length) return;
  if (!gate.allowed && reportType !== "trade-audit") throw new Error("尚无查询结果确认当前商户号，不能进入下载阶段。");
  const merchantNo = normalize(state.merchantNo || gate.merchantNo);
  if (reportType !== "trade-audit" && (!merchantNo || merchantNo !== normalize(gate.merchantNo))) {
    throw new Error("下载前商户号复核未通过，不能打开或下载暂存文件。");
  }
  await globalThis.CHINAUMS_DOWNLOAD_RUNNER.run({
    invoke: (operation, args) => invoke(reportType, operation, args),
    reportType,
    merchantNo,
    onMerchantIdentified: (identified) => recordMerchant(gate, identified, "download-task"),
    startedAt: state.startedAt,
    submittedMonths,
    gate,
    checkpoint,
    now: activeNow,
    sleep,
    transition
  });
};

const run = async () => {
  if (!["account-detail", "trade-audit"].includes(reportType) || !Number.isInteger(tabId) || tabId <= 0 || !SITE_CONFIG) throw new Error("导出参数无效。");
  const isTradeAudit = reportType === "trade-audit";
  const stored = await chrome.storage.local.get(RUN_KEY);
  const prior = stored[RUN_KEY];
  const priorIsActive = prior && ACTIVE_STATUSES.includes(prior.status);
  const currentRunnerTab = await chrome.tabs.getCurrent().catch(() => null);
  const priorRunnerTab = Number.isInteger(prior?.runnerTabId)
    ? await chrome.tabs.get(prior.runnerTabId).catch(() => null)
    : null;
  const priorRunnerIsLive = Boolean(
    priorIsActive && priorRunnerTab?.url?.split("?")[0] === chrome.runtime.getURL("export.html") &&
    priorRunnerTab.id !== currentRunnerTab?.id
  );
  if (priorRunnerIsLive) {
    await chrome.tabs.remove(priorRunnerTab.id);
  }
  const now = new Date().toISOString();
  state = {
    schemaVersion: 1,
    runId: `${reportType}-ytd-${now.replace(/[:.]/g, "-")}`,
    tabId,
    runnerTabId: currentRunnerTab?.id ?? null,
    merchantNo: null,
    reportType,
    startedAt: now,
    stage: "检查门户页面",
    status: "GATING",
    businessGate: { allowed: false, merchantNo: null },
    monthOrder: [],
    months: {},
    logs: []
  };
  elements.target.textContent = "当前商户：查询后识别";
  elements.close.disabled = true;
  await saveState();

  appendLog("正在确认门户标签页，登录状态以接口返回为准；沿用当前登录商户。");
  const gate = await verifyPortalTab();
  state.businessGate = { allowed: false, merchantNo: null, source: "awaiting-query-result" };
  elements.gate.textContent = "待查询后核对";
  elements.gate.className = "gate-badge";
  appendLog(`本轮报表：${reportType === "trade-audit" ? "已上传明细" : "交易明细"}。`);
  if (isTradeAudit) {
    appendLog("优先尝试全年导出；若服务端限制跨度则自动切换按月导出兜底。");
  } else {
    appendLog("将沿用当前商户，从今年 1 月开始逐月查询；首个有数据的月份会识别商户号。");
  }
  await saveState();

  await globalThis.CHINAUMS_MONTHLY_RUNNER.run({
    reportType,
    invoke: (operation, args) => invoke(reportType, operation, args),
    gate,
    checkpoint,
    now: activeNow,
    sleep,
    transition,
    onMerchantVerified: (merchantNo, source = "query-result") => recordMerchant(gate, merchantNo, source),
    onRangesChanged: async (ranges, reason) => {
      if (reason) appendLog(`全年导出未成功（${reason}），触发兜底，切换为按月导出。`);
      state.monthOrder = ranges.map((month) => month.key);
      state.months = Object.fromEntries(ranges.map((month) => [month.key, { status: "PENDING", start: month.start, end: month.end }]));
      elements.target.textContent = state.monthOrder.length === 1
        ? `当前商户：${state.merchantNo || "查询后识别"}　导出范围：${state.monthOrder[0]}`
        : `当前商户：${state.merchantNo || "查询后识别"}　导出月份：${state.monthOrder[0]} 至 ${state.monthOrder.at(-1)}`;
      renderState();
      await saveState();
    }
  });

  const submittedMonths = collectSubmittedMonths(false);
  state.status = "ALL_MONTHS_SUBMITTED";
  state.stage = "本轮申请完成，准备等待文件生成并下载";
  await saveState();

  await runDownloadPhase(gate, submittedMonths);
  state.status = "COMPLETED";
  state.stage = submittedMonths.length ? "本轮文件已完成下载" : "本轮没有需要下载的文件";
  appendLog(submittedMonths.length
    ? `导出流程结束。Chrome 已确认本轮所有文件下载完成；${reportType === "trade-audit" ? "已上传明细" : "交易明细"}最终下载未打开下载暂存列表。`
    : "导出流程结束。本轮月份均无数据，没有提交导出申请。");
  renderState();
  await saveState();
};

elements.pause.addEventListener("click", () => {
  if (!paused) pausedAt = Date.now();
  paused = true;
  elements.pause.disabled = true;
  elements.resume.disabled = false;
  if (state) {
    state.status = "PAUSED";
    state.stage = "暂停中";
    renderState();
    saveState();
  }
});

elements.resume.addEventListener("click", () => {
  finishPause();
  paused = false;
  elements.resume.disabled = true;
  renderState();
});

elements.stop.addEventListener("click", () => {
  stopRequested = true;
  finishPause();
  paused = false;
  elements.stop.disabled = true;
  elements.resume.disabled = true;
  appendLog("已请求停止。若服务器已接受的申请仍会留在远端暂存列表中。");
});

elements.close.addEventListener("click", () => window.close());
if (elements.downloadSubmitted) {
  elements.downloadSubmitted.addEventListener("click", async () => {
    if (!hasPendingSubmittedDownloads()) return;
    const submittedMonths = collectSubmittedMonths(true);
    const priorError = state.error || "";
    downloadingSubmitted = true;
    stopRequested = false;
    paused = false;
    finishPause();
    state.status = "DOWNLOADING";
    state.stage = "准备下载本轮已提交文件";
    appendLog(`继续下载本轮已提交的 ${submittedMonths.filter((m) => !m.downloadedFileName).length} 个未完成文件，不会重新申请导出。`);
    renderState();
    await saveState();
    try {
      await verifyPortalTab();
      const gate = {
        allowed: Boolean(state.businessGate?.allowed || state.merchantNo),
        merchantNo: state.merchantNo || state.businessGate?.merchantNo || null,
        source: state.businessGate?.source || "resumed-download"
      };
      await runDownloadPhase(gate, submittedMonths);
      const allMonthsDone = state.monthOrder.every((key) => ["SUBMITTED", "NO_DATA"].includes(state.months[key]?.status));
      if (allMonthsDone) {
        state.status = "COMPLETED";
        state.stage = "本轮文件已完成下载";
        state.error = "";
        appendLog("本轮已提交文件已全部下载完成，导出流程结束。");
      } else {
        state.status = "BLOCKED";
        state.stage = "已提交文件下载完成（部分月份未提交）";
        state.error = priorError || "部分月份未提交导出，已提交文件均已下载完成。";
        appendLog("本轮已提交文件均已完成下载；未提交月份仍需核对。");
      }
    } catch (error) {
      const stopped = error?.message === "STOPPED_BY_USER";
      state.status = stopped ? "STOPPED" : "BLOCKED";
      state.stage = stopped ? "用户停止" : "安全停止";
      state.error = stopped ? "用户停止了续下流程。已提交给服务器的任务不会撤销。" : error?.message || "续下失败。";
      appendLog(stopped ? "续下流程已停止；服务器已接受的申请保留在远端。" : `续下安全停止：${state.error}`);
    } finally {
      downloadingSubmitted = false;
      renderState();
      await saveState();
    }
  });
}
if (elements.copyLog) {
  let copyResetTimer = null;
  elements.copyLog.addEventListener("click", async () => {
    try {
      const items = Array.from(elements.log?.querySelectorAll("li") || []);
      const text = items.length
        ? items.map((li) => li.textContent.trim()).filter(Boolean).join("\n")
        : (state?.logs || []).join("\n");
      if (!text) return;
      await navigator.clipboard.writeText(text);
      elements.copyLog.textContent = "已复制 ✓";
      clearTimeout(copyResetTimer);
      copyResetTimer = setTimeout(() => {
        if (elements.copyLog) elements.copyLog.textContent = "复制日志";
      }, 2000);
    } catch (err) {
      console.error("复制日志失败", err);
    }
  });
}

run().catch(async (error) => {
  const stopped = error?.message === "STOPPED_BY_USER";
  if (state) {
    state.status = stopped ? "STOPPED" : "BLOCKED";
    state.stage = stopped ? "用户停止" : "安全停止";
    state.error = stopped ? "用户停止了当前自动流程。已提交给服务器的任务不会撤销。" : error?.message || "运行失败。";
    appendLog(stopped ? "流程已停止；服务器已接受的申请保留在远端。" : `流程安全停止：${state.error}`);
    renderState();
    await saveState();
  } else {
    elements.status.textContent = "无法启动";
    elements.stage.textContent = "参数/登录检查";
    renderResult("BLOCKED", error?.message || "导出启动失败。");
    elements.close.disabled = false;
  }
});
