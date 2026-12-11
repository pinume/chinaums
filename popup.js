const SITE_CONFIG = globalThis.CHINAUMS_SITE_CONFIG;
if (!SITE_CONFIG) throw new Error("银联商务站点配置未加载。");
const TARGET_HOST = SITE_CONFIG.host;
const PORTAL_ROOT = SITE_CONFIG.portalRoot;
const FRONTEND_ROOT = SITE_CONFIG.frontendRoot;
const ACTIVE_STATUSES = SITE_CONFIG.activeStatuses || [];

const elements = {
  site: document.querySelector("#site-status"),
  login: document.querySelector("#login-status"),
  merchant: document.querySelector("#merchant-name"),
  startExportTestButton: document.querySelector("#start-export-test-button"),
  startTradeExportButton: document.querySelector("#start-trade-export-button"),
  openPortalButton: document.querySelector("#open-portal-button"),
  error: document.querySelector("#error-message")
};

const routeForUrl = (rawUrl) => {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" || url.hostname !== TARGET_HOST) {
      return { kind: "other_site", recognized: false, ready: false, url };
    }
    const path = url.pathname;
    if (path === PORTAL_ROOT || path === `${PORTAL_ROOT}/` || /login|signin|auth/i.test(path)) {
      return { kind: "login_page", recognized: true, ready: false, url };
    }
    if (path.startsWith(`${PORTAL_ROOT}/`) || path === FRONTEND_ROOT || path.startsWith(`${FRONTEND_ROOT}/`)) {
      return { kind: "portal_page", recognized: true, ready: true, url };
    }
    return { kind: "other_page", recognized: true, ready: false, url };
  } catch {
    return { kind: "other_site", recognized: false, ready: false, url: null };
  }
};

const findTargetTab = async () => {
  if (!chrome?.tabs?.query) return { tab: null, isCrossTab: false };
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (activeTab?.id && activeTab.url && routeForUrl(activeTab.url).ready) {
      return { tab: activeTab, isCrossTab: false };
    }
  } catch {}
  try {
    const portalTabs = await chrome.tabs.query({ url: `https://${TARGET_HOST}/*` });
    const match = portalTabs.find((t) => t?.id && t.url && routeForUrl(t.url).ready);
    if (match) return { tab: match, isCrossTab: true };
    const anyChinaums = portalTabs.find((t) => t?.id && t.url && routeForUrl(t.url).recognized);
    if (anyChinaums) return { tab: anyChinaums, isCrossTab: true };
  } catch {}
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (activeTab?.id && activeTab.url && routeForUrl(activeTab.url).recognized) {
      return { tab: activeTab, isCrossTab: false };
    }
  } catch {}
  return { tab: null, isCrossTab: false };
};

const setSiteDisplay = (tab, isCrossTab) => {
  if (!elements.site) return;
  if (!tab?.url) {
    elements.site.textContent = "未检测到银联商务";
    elements.site.className = "status-negative";
    return;
  }
  const route = routeForUrl(tab.url);
  if (isCrossTab && route.recognized) {
    elements.site.textContent = "✓ 已关联后台门户";
    elements.site.className = "status-positive";
    return;
  }
  elements.site.textContent = route.recognized ? "✓ 银联商务" : "当前不是目标网站";
  elements.site.className = route.recognized ? "status-positive" : "status-negative";
};

const setLoginDisplay = (status) => {
  if (!elements.login) return;
  const labels = { checking: "检测中…", logged_in: "✓ 已登录", logged_out: "未登录", unknown: "无法确定" };
  elements.login.textContent = labels[status] || "尚未检测";
  elements.login.className = status === "logged_in"
    ? "status-positive"
    : status === "logged_out" ? "status-negative" : "";
};

const refreshTargetAndButtons = async () => {
  const buttons = [elements.startExportTestButton, elements.startTradeExportButton];
  buttons.forEach((button) => { button.disabled = true; });
  try {
    const { tab, isCrossTab } = await findTargetTab();
    const ready = Boolean(tab?.id && tab.url && routeForUrl(tab.url).ready);
    buttons.forEach((button) => { button.disabled = !ready; });
    if (elements.openPortalButton) elements.openPortalButton.hidden = ready;
    setSiteDisplay(tab, isCrossTab);
    return { tab, ready };
  } catch {
    buttons.forEach((button) => { button.disabled = true; });
    return { tab: null, ready: false };
  }
};

const loadSessionStatus = async () => {
  setLoginDisplay("checking");
  if (elements.merchant) elements.merchant.textContent = "检测中…";
  if (typeof fetch !== "function") {
    setLoginDisplay("unknown");
    if (elements.merchant) elements.merchant.textContent = "未识别（沿用当前商户）";
    return;
  }
  try {
    const response = await fetch(`https://${TARGET_HOST}${PORTAL_ROOT}/merInfoUser/relMerList`, {
      method: "GET",
      credentials: "include",
      headers: { "X-Requested-With": "XMLHttpRequest" }
    });
    if (!response?.ok || response.redirected) {
      setLoginDisplay("logged_out");
      if (elements.merchant) elements.merchant.textContent = "—";
      return;
    }
    const data = await response.json();
    if (String(data?.respCode ?? "") !== "000000" || !Array.isArray(data?.page)) {
      setLoginDisplay("logged_out");
      if (elements.merchant) elements.merchant.textContent = "—";
      return;
    }
    const online = data.page.filter((item) => String(item?.useState ?? "") === "1");
    setLoginDisplay("logged_in");
    if (elements.merchant) {
      const name = String(online[0]?.mchntName || online[0]?.mchntNo || "").trim();
      elements.merchant.textContent = online.length === 1 && name ? name : "未识别（沿用当前商户）";
    }
  } catch {
    setLoginDisplay("unknown");
    if (elements.merchant) elements.merchant.textContent = "未识别（沿用当前商户）";
  }
};

const startExport = async (reportType) => {
  elements.error.textContent = "";
  elements.startExportTestButton.disabled = true;
  elements.startTradeExportButton.disabled = true;
  try {
    const { tab } = await findTargetTab();
    if (!tab?.id || !tab.url || !routeForUrl(tab.url).ready) {
      throw new Error("请先打开银联商务门户。");
    }
    const runnerUrl = new URL(chrome.runtime.getURL("export.html"));
    runnerUrl.searchParams.set("tabId", String(tab.id));
    runnerUrl.searchParams.set("reportType", reportType);
    await chrome.tabs.create({ url: runnerUrl.href });
    window.close();
  } catch (error) {
    elements.error.textContent = error?.message || "无法启动报表导出。";
    await refreshTargetAndButtons();
  }
};

elements.startExportTestButton.addEventListener("click", () => startExport("account-detail"));
elements.startTradeExportButton.addEventListener("click", () => startExport("trade-audit"));

if (elements.openPortalButton) {
  elements.openPortalButton.addEventListener("click", async () => {
    await chrome.tabs.create({ url: `https://${TARGET_HOST}${PORTAL_ROOT}/index` });
    window.close();
  });
}

const checkActiveRun = async () => {
  if (!chrome?.storage?.local?.get) return;
  try {
    const stored = await chrome.storage.local.get("activeExportRun");
    const activeExportRun = stored?.activeExportRun;
    const banner = document.querySelector("#active-run-banner");
    const bannerText = document.querySelector("#active-run-text");
    const viewButton = document.querySelector("#view-active-run-button");
    const active = activeExportRun && ACTIVE_STATUSES.includes(activeExportRun.status);
    if (banner && active) {
      banner.hidden = false;
      if (bannerText) {
        bannerText.textContent = `任务运行中：${activeExportRun.currentMonth || activeExportRun.stage || "导出中"}`;
      }
      if (viewButton) {
        viewButton.addEventListener("click", async () => {
          const runnerTab = Number.isInteger(activeExportRun.runnerTabId)
            ? await chrome.tabs.get(activeExportRun.runnerTabId).catch(() => null)
            : null;
          if (runnerTab?.url?.split("?")[0] === chrome.runtime.getURL("export.html")) {
            await chrome.tabs.update(runnerTab.id, { active: true });
            window.close();
            return;
          }
          banner.hidden = true;
          elements.error.textContent = "导出页已关闭，本轮流程已中断。已提交任务保留在网站“下载暂存列表”，可手动下载；重新导出将从 1 月重新申请。";
        });
      }
    } else if (banner) {
      banner.hidden = true;
    }
  } catch {}
};

refreshTargetAndButtons();
loadSessionStatus();
checkActiveRun();
