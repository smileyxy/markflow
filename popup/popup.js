/**
 * 弹窗主控制器
 *
 * 协调智能收藏与极速书签检索双视图：
 * 1. 按需采集当前页 DOM 语义摘要（受隐私开关与 550ms 超时保护）
 * 2. 依次执行精确查重、本地规则匹配、垂直站点历史归属与 AI 语义归类
 * 3. 支持单点 AI 标题润色、可搜索目录树筛选、同站邻近插入及操作撤销
 */

let currentTab = null;
let currentMode = "save"; // "save" | "search"
let treeAnalysis = null;
let preferences = {};
let aiConfig = { enabled: false };
let domainMemory = {};
let activeRules = [];

let selectedFolderId = "";
let aiRecommendedFolderId = "";
let userEditedTitle = false;
let userChangedFolder = false;
let pendingNewSubfolder = null;

let existingBookmark = null;
let undoState = null;
let countdownTimer = null;
let cachedPageContext = undefined;
let aiRequestInFlight = false;
let lastAiRetryContext = null; // { mode: "classify" | "title" }
let lastSaveBadgeState = { type: "idle", text: "", fromCache: false };

// 目录筛选下拉状态
let comboOpen = false;
let filteredComboFolders = [];
let comboHighlightIdx = 0;

// 极速检索列表状态
let searchMatches = [];
let searchActiveIdx = 0;
let confirmingDeleteId = null;
let confirmDeleteTimer = null;

const POPUP_CACHE_KEY = "popupAiClassifyCache";
const POPUP_CACHE_MAX = 25;

function getSessionStorage() {
  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.session) {
    return chrome.storage.session;
  }
  return null;
}

function buildPopupClassifyCacheKey(url, activeCfg, domainAffinity) {
  const normUrl = MarkFlowEngine.normalizeBookmarkUrl
    ? MarkFlowEngine.normalizeBookmarkUrl(url)
    : String(url || "").trim();
  const folderSig =
    treeAnalysis && Array.isArray(treeAnalysis.folders)
      ? treeAnalysis.folders.map(f => `${f.id}:${f.parentId}:${f.title}`).join("|")
      : "";
  return [
    normUrl,
    activeCfg.provider || "",
    activeCfg.baseUrl || "",
    activeCfg.model || "",
    preferences.titleStyle || "scannable",
    preferences.aiLanguage || "ui",
    preferences.subfolderPolicy || "balanced",
    preferences.language || "",
    String(preferences.customInstruction || "").trim(),
    preferences.extractPageContext !== false ? "1" : "0",
    cachedPageContext ? "1" : "0",
    domainAffinity ? String(domainAffinity.folderId || "") : "",
    folderSig
  ].join("::");
}

async function readPopupClassifyCache(cacheKey) {
  const store = getSessionStorage();
  if (!store || !cacheKey) return null;
  try {
    const res = await store.get([POPUP_CACHE_KEY]);
    const cache = res && res[POPUP_CACHE_KEY];
    if (!cache || typeof cache !== "object") return null;
    const hit = cache[cacheKey];
    return hit && typeof hit === "object" ? hit : null;
  } catch (e) {
    return null;
  }
}

async function writePopupClassifyCache(cacheKey, entry) {
  const store = getSessionStorage();
  if (!store || !cacheKey || !entry) return;
  try {
    const res = await store.get([POPUP_CACHE_KEY]);
    const cache = Object.assign({}, (res && res[POPUP_CACHE_KEY]) || {});
    delete cache[cacheKey];
    cache[cacheKey] = Object.assign({}, entry, { cachedAt: Date.now() });
    const keys = Object.keys(cache);
    while (keys.length > POPUP_CACHE_MAX) {
      delete cache[keys.shift()];
    }
    await store.set({ [POPUP_CACHE_KEY]: cache });
  } catch (e) {}
}

function t(key, varsOrFallback) {
  return getLocaleString(preferences.language, key, varsOrFallback);
}

function isAiConfigured() {
  const activeCfg = MarkFlowEngine.resolveActiveProviderConfig(aiConfig);
  return Boolean(
    activeCfg.enabled && activeCfg.baseUrl && (activeCfg.apiKey || activeCfg.provider === "ollama")
  );
}

function showPopupError(message) {
  const strip = document.getElementById("popupErrorStrip");
  if (!strip) return;
  strip.textContent = message;
  strip.classList.remove("hidden");
  clearTimeout(showPopupError._timer);
  showPopupError._timer = setTimeout(() => {
    strip.classList.add("hidden");
  }, 4500);
}

function buildLocalCleanTitle(rawTitle) {
  let clean = rawTitle || "";
  if (preferences.stripSuffixes) {
    clean = MarkFlowEngine.cleanTitleLocally(clean);
  }
  if (preferences.panguSpacing !== false) {
    clean = MarkFlowEngine.addPanguSpacing(clean);
  }
  return clean;
}

function getOfficialReleasesUrl() {
  return (
    (MarkFlowEngine.SPONSOR_LINKS && MarkFlowEngine.SPONSOR_LINKS.releasesUrl) ||
    "https://markflow.smileyxy.dpdns.org/#releases"
  );
}

function syncUpdateNoticeStrip(notice) {
  const strip = document.getElementById("updateNoticeStrip");
  const textEl = document.getElementById("updateNoticeText");
  const dismissBtn = document.getElementById("btnDismissUpdateNotice");
  if (!strip || !textEl) return;

  const manifestVer =
    chrome.runtime && typeof chrome.runtime.getManifest === "function"
      ? String((chrome.runtime.getManifest() && chrome.runtime.getManifest().version) || "")
      : "";
  const targetVer = notice && notice.version ? String(notice.version) : "";
  if (!targetVer || (manifestVer && targetVer !== manifestVer)) {
    strip.classList.add("hidden");
    return;
  }

  textEl.textContent = t("pop_update_ready", { version: targetVer });
  if (dismissBtn) {
    const tip = t("pop_update_dismiss_tip");
    dismissBtn.title = tip;
    dismissBtn.setAttribute("aria-label", tip);
  }
  strip.classList.remove("hidden");
}

async function dismissUpdateNotice() {
  const strip = document.getElementById("updateNoticeStrip");
  if (strip) strip.classList.add("hidden");
  try {
    if (chrome.storage && chrome.storage.local) {
      if (typeof chrome.storage.local.remove === "function") {
        await chrome.storage.local.remove(["pendingUpdateNotice"]);
      } else {
        await chrome.storage.local.set({ pendingUpdateNotice: null });
      }
    }
  } catch (e) {}
}

async function openUpdateReleaseNotes() {
  stopCountdown();
  await dismissUpdateNotice();
  chrome.tabs.create({ url: getOfficialReleasesUrl(), active: true });
  window.close();
}

function openAiSettingsTab() {
  chrome.tabs.create({ url: chrome.runtime.getURL("options/options.html#tab-ai") });
  window.close();
}

function classifyPopupAiError(err) {
  return MarkFlowEngine.classifyAiError(err);
}

function showAiFailureStrip(err, retryContext) {
  const strip = document.getElementById("aiErrorStrip");
  if (!strip) return;

  lastAiRetryContext = retryContext || { mode: "classify" };
  const info = classifyPopupAiError(err);

  const summaryEl = document.getElementById("aiErrorSummaryText");
  const detailEl = document.getElementById("aiErrorDetailBox");
  const toggleBtn = document.getElementById("btnAiErrorToggle");

  if (summaryEl) summaryEl.textContent = t(info.summaryKey);
  if (detailEl) {
    const cleanDetail = MarkFlowEngine.sanitizeErrorExcerpt(info.raw, 240);
    detailEl.textContent = cleanDetail || t(info.summaryKey);
    detailEl.classList.add("hidden");
  }
  if (toggleBtn) toggleBtn.setAttribute("aria-expanded", "false");

  strip.classList.toggle("is-config-primary", Boolean(info.preferConfig));
  strip.classList.remove("hidden");
}

function hideAiFailureStrip() {
  const strip = document.getElementById("aiErrorStrip");
  const detailEl = document.getElementById("aiErrorDetailBox");
  const toggleBtn = document.getElementById("btnAiErrorToggle");
  if (strip) {
    strip.classList.add("hidden");
    strip.classList.remove("is-config-primary");
  }
  if (detailEl) detailEl.classList.add("hidden");
  if (toggleBtn) toggleBtn.setAttribute("aria-expanded", "false");
  lastAiRetryContext = null;
}

function getActiveProviderLabel() {
  const activeCfg = MarkFlowEngine.resolveActiveProviderConfig(aiConfig);
  const providerNames = {
    deepseek: "DeepSeek",
    siliconflow: "SiliconFlow",
    openrouter: "OpenRouter",
    gemini: "Gemini",
    claude: "Claude",
    openai: "OpenAI",
    grok: "Grok",
    ollama: "Ollama"
  };
  if (providerNames[activeCfg.provider]) return providerNames[activeCfg.provider];
  if (activeCfg.baseUrl && MarkFlowEngine.parseUrlInfo) {
    const info = MarkFlowEngine.parseUrlInfo(activeCfg.baseUrl);
    if (info && info.hostname) return info.hostname;
  }
  return "AI";
}

function syncEngineBadgeRefreshUi() {
  const badgeEl = document.getElementById("engineBadge");
  const iconEl = document.getElementById("engineBadgeRefreshIcon");
  if (!badgeEl || !iconEl) return;

  const isSaveContext = Boolean(
    currentMode === "save" &&
      currentTab &&
      !isBlankOrUtilityTab(currentTab.url) &&
      isAiConfigured()
  );
  const isBusy = Boolean(isSaveContext && aiRequestInFlight);
  const showRefreshIcon = Boolean(isSaveContext && !isBusy);

  iconEl.classList.toggle("hidden", !showRefreshIcon);
  badgeEl.classList.toggle("is-refreshable", showRefreshIcon);
  badgeEl.classList.toggle("is-loading", isBusy);
  badgeEl.disabled = !showRefreshIcon;

  if (!isSaveContext) {
    badgeEl.removeAttribute("title");
  } else {
    const baseTip = lastSaveBadgeState.fromCache
      ? t("pop_badge_reanalyze_cached_tip")
      : t("pop_badge_reanalyze_tip");
    const providerLabel = getActiveProviderLabel();
    badgeEl.title = providerLabel ? `${providerLabel} · ${baseTip}` : baseTip;
  }
}

function setAiControlsBusy(isBusy) {
  aiRequestInFlight = Boolean(isBusy);
  ["btnAiTitlePolish", "btnReanalyzeAI", "btnAiRetry"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.disabled = aiRequestInFlight;
  });
  syncEngineBadgeRefreshUi();
}

function pauseAutoSaveOnAiFailure() {
  stopCountdown();
  if (!existingBookmark && preferences.autoSaveCountdown > 0) {
    const label = document.getElementById("countdownLabel");
    if (label) label.textContent = t("pop_hint_autosave_paused");
  }
}

function isBlankOrUtilityTab(url) {
  return MarkFlowEngine.platform.isUtilityTabUrl(url);
}

document.addEventListener("DOMContentLoaded", async () => {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tabs || tabs.length === 0) return;
  currentTab = tabs[0];

  // 填充站点图标与身份预览信息
  const faviconEl = document.getElementById("siteFavicon");
  if (currentTab.favIconUrl && !MarkFlowEngine.platform.isInternalFaviconUrl(currentTab.favIconUrl)) {
    faviconEl.src = currentTab.favIconUrl;
    faviconEl.onerror = () => {
      faviconEl.src = "../icons/icon16.png";
    };
  }
  const urlInfo = MarkFlowEngine.parseUrlInfo(currentTab.url || "");
  document.getElementById("siteDomainPreview").textContent =
    urlInfo.valid ? urlInfo.hostKey || urlInfo.hostname : currentTab.url || "";
  document.getElementById("urlPreview").textContent = currentTab.url || "";

  // 并行加载本地配置与完整书签树
  const isBlankTab = isBlankOrUtilityTab(currentTab.url);
  const [stored, tree] = await Promise.all([
    chrome.storage.local.get(["aiConfig", "rules", "preferences", "domainMemory", "pendingUpdateNotice"]),
    chrome.bookmarks.getTree()
  ]);

  preferences = Object.assign({}, MarkFlowEngine.DEFAULT_PREFERENCES, stored.preferences || {});
  aiConfig = stored.aiConfig || { enabled: false };
  domainMemory = stored.domainMemory || {};

  applyI18nToDocument(preferences.language);
  syncUpdateNoticeStrip(stored.pendingUpdateNotice);

  // 显示当前生效的标题命名风格标记
  const titleOriginBadge = document.getElementById("titleOriginBadge");
  if (titleOriginBadge) {
    const styleKeyMap = {
      scannable: "pop_style_scannable",
      concise: "pop_style_concise",
      faithful: "pop_style_faithful"
    };
    titleOriginBadge.textContent = t(styleKeyMap[preferences.titleStyle] || "pop_style_scannable");
  }

  // 已配置 AI 时在标题栏展示单点润色按钮
  const aiTitleBtn = document.getElementById("btnAiTitlePolish");
  if (aiTitleBtn && isAiConfigured() && !isBlankTab) {
    aiTitleBtn.classList.remove("hidden");
  }

  // 根据隐私开关按需读取页面语义摘要
  const shouldExtractDom = !isBlankTab && preferences.extractPageContext !== false;
  cachedPageContext = shouldExtractDom
    ? await extractPageSemanticContext(currentTab.id, currentTab.url)
    : null;
  if (cachedPageContext) {
    document.getElementById("deepContextBadge").classList.remove("hidden");
  }

  let rules = stored.rules;
  if (!rules || !Array.isArray(rules)) {
    rules = MarkFlowEngine.DEFAULT_UNIVERSAL_RULES;
    chrome.storage.local.set({ rules });
  }
  activeRules = rules;

  // 构建书签树目录画像与索引
  treeAnalysis = MarkFlowEngine.analyzeBookmarkTree(tree);
  document.getElementById("bookmarkCountBadge").textContent = String(treeAnalysis.bookmarks.length);

  // 初始化默认选中目录（优先首个一级分类或书签栏）
  const defaultFolder =
    treeAnalysis.folders.find(f => f.depth === 2) ||
    treeAnalysis.folders.find(f => f.id === "1") ||
    treeAnalysis.folders[0];
  if (defaultFolder) {
    setSelectedFolder(defaultFolder.id, false);
  }

  bindEvents();
  renderSearchLauncher("");

  // 空白页或新标签页直接进入极速书签检索视图
  if (isBlankTab) {
    setBadge("idle", String(treeAnalysis.bookmarks.length));
    switchMode("search");
    return;
  }

  // 本地预处理网页标题
  const localCleanTitle = buildLocalCleanTitle(currentTab.title || "");
  document.getElementById("inputTitle").value = localCleanTitle;

  // 精确去重检查：若当前网址已存在，则进入就地编辑模式
  const existingList = MarkFlowEngine.findExistingBookmarks(currentTab.url, treeAnalysis.bookmarks);
  if (existingList.length > 0) {
    existingBookmark = existingList[0];
    enterDuplicateEditMode(existingBookmark, activeRules);
    return;
  }

  await runClassificationPipeline(localCleanTitle, activeRules);
});

// ---------------- 当前页语义摘要提取 ---------------- //

async function extractPageSemanticContext(tabId, url) {
  if (!tabId || !url || !/^https?:\/\//i.test(url)) return null;
  if (MarkFlowEngine.platform.isRestrictedStoreUrl(url)) return null;

  const timeoutPromise = new Promise(resolve => setTimeout(() => resolve(null), 550));

  const scriptPromise = chrome.scripting
    .executeScript({
      target: { tabId },
      func: () => {
        try {
          const getMeta = selectors => {
            for (const sel of selectors) {
              const el = document.querySelector(sel);
              const val = el && (el.getAttribute("content") || el.textContent);
              if (val && val.trim()) return val.trim().replace(/\s+/g, " ").slice(0, 220);
            }
            return "";
          };

          const siteName = getMeta(['meta[property="og:site_name"]', 'meta[name="application-name"]']);
          const description = getMeta([
            'meta[name="description"]',
            'meta[property="og:description"]',
            'meta[name="twitter:description"]'
          ]);
          const keywords = getMeta(['meta[name="keywords"]']).slice(0, 140);

          let schemaType = "";
          const ldScripts = document.querySelectorAll('script[type="application/ld+json"]');
          for (let i = 0; i < Math.min(ldScripts.length, 3); i++) {
            try {
              const parsed = JSON.parse(ldScripts[i].textContent || "{}");
              const items = Array.isArray(parsed) ? parsed : parsed["@graph"] || [parsed];
              const types = items.map(it => it && it["@type"]).flat().filter(v => typeof v === "string");
              if (types.length) {
                schemaType = types.slice(0, 3).join(", ");
                break;
              }
            } catch (e) {}
          }

          const h1El = document.querySelector("h1");
          const h1 = h1El ? h1El.textContent.trim().replace(/\s+/g, " ").slice(0, 120) : "";

          const h2s = Array.from(document.querySelectorAll("h2"))
            .map(el => el.textContent.trim().replace(/\s+/g, " "))
            .filter(txt => txt.length >= 2 && txt.length <= 60)
            .slice(0, 3)
            .join(" / ");

          const bcEl = document.querySelector('[aria-label*="breadcrumb" i], nav.breadcrumb, .breadcrumbs');
          const breadcrumbs = bcEl ? bcEl.textContent.trim().replace(/\s+/g, " ").slice(0, 120) : "";

          // 针对常见高信息密度平台提取正文特征
          const host = location.hostname.toLowerCase();
          let platformHint = "";
          if (host.includes("github.com")) {
            const aboutEl = document.querySelector(".BorderGrid-cell p.f4, [itemprop='about']");
            const topics = Array.from(document.querySelectorAll("a.topic-tag"))
              .map(a => a.textContent.trim())
              .filter(Boolean)
              .slice(0, 6)
              .join(", ");
            const langEl = document.querySelector("[itemprop='programmingLanguage']");
            const parts = [];
            if (aboutEl && aboutEl.textContent.trim()) parts.push(`About: ${aboutEl.textContent.trim()}`);
            if (topics) parts.push(`Topics: ${topics}`);
            if (langEl && langEl.textContent.trim()) parts.push(`Lang: ${langEl.textContent.trim()}`);
            platformHint = parts.join(" | ").slice(0, 240);
          } else if (host === "x.com" || host.includes("twitter.com")) {
            const tweetEl = document.querySelector('[data-testid="tweetText"]');
            const bioEl = document.querySelector('[data-testid="UserDescription"]');
            if (tweetEl && tweetEl.textContent.trim()) {
              platformHint = `Post: ${tweetEl.textContent.trim().replace(/\s+/g, " ").slice(0, 200)}`;
            } else if (bioEl && bioEl.textContent.trim()) {
              platformHint = `Bio: ${bioEl.textContent.trim().replace(/\s+/g, " ").slice(0, 180)}`;
            }
          } else if (host.includes("youtube.com")) {
            const chEl = document.querySelector("#channel-name a, ytd-channel-name a");
            if (chEl && chEl.textContent.trim()) {
              platformHint = `Channel: ${chEl.textContent.trim()}`;
            }
          }

          let excerpt = "";
          const container = document.querySelector("article, main, [role='main']") || document.body;
          if (container) {
            const paragraphs = container.querySelectorAll("p");
            for (let i = 0; i < Math.min(paragraphs.length, 8); i++) {
              const p = paragraphs[i];
              if (p.closest("nav, header, footer, aside")) continue;
              const txt = p.textContent.trim().replace(/\s+/g, " ");
              if (txt.length >= 25) {
                excerpt = txt.slice(0, 220);
                break;
              }
            }
          }

          if (!siteName && !description && !h1 && !platformHint && !excerpt && !keywords) {
            return null;
          }
          return { siteName, description, keywords, schemaType, h1, h2s, breadcrumbs, platformHint, excerpt };
        } catch (err) {
          return null;
        }
      }
    })
    .then(results => (results && results[0] && results[0].result ? results[0].result : null))
    .catch(() => null);

  return Promise.race([scriptPromise, timeoutPromise]);
}

// ---------------- 分类管线与重复编辑模式 ---------------- //

function enterDuplicateEditMode(bm, rules = []) {
  document.getElementById("saveTabLabel").textContent = t("pop_tab_saved");
  document.getElementById("btnSave").textContent = t("pop_btn_update");
  document.getElementById("countdownLabel").textContent = t("pop_hint_edit_mode");
  setBadge("saved", t("pop_badge_saved"));

  document.getElementById("inputTitle").value = bm.title;
  setSelectedFolder(bm.parentId, false);

  // 重复状态下若同样命中本地规则，一并提示规则归属信息
  const matchedRule = MarkFlowEngine.matchRuleEngine(currentTab.url, rules);
  const reasonEl = document.getElementById("folderMatchedReason");
  reasonEl.textContent = matchedRule
    ? t("pop_reason_rule_hit", { name: matchedRule.name })
    : t("pop_reason_current");

  const banner = document.getElementById("duplicateBanner");
  document.getElementById("dupFolderLabel").textContent = bm.folderBreadcrumb;
  banner.classList.remove("hidden");
}

async function runSingleAiTitlePolish() {
  if (!isAiConfigured() || !currentTab || aiRequestInFlight) return;
  const titleInput = document.getElementById("inputTitle");
  stopCountdown();
  hideAiFailureStrip();
  setAiControlsBusy(true);

  titleInput.classList.add("is-shimmering");
  setBadge("ai", t("pop_badge_ai_naming"));

  try {
    const folder = treeAnalysis && treeAnalysis.folderMap.get(String(selectedFolderId));
    const localClean = buildLocalCleanTitle(currentTab.title || titleInput.value);

    const polished = await MarkFlowEngine.generateCleanTitleOnly({
      url: currentTab.url,
      rawTitle: currentTab.title,
      localCleanTitle: localClean,
      pageContext: cachedPageContext,
      targetFolderName: folder ? folder.breadcrumb : "",
      aiConfig,
      preferences,
      usePangu: preferences.panguSpacing !== false
    });

    if (polished) {
      titleInput.value = polished;
      userEditedTitle = false;
    }
    setBadge("ai", t("pop_badge_ai_named"));
  } catch (err) {
    console.warn("AI title polish failed:", err);
    showAiFailureStrip(err, { mode: "title" });
    setBadge("error", t("pop_badge_ai_failed"));
    pauseAutoSaveOnAiFailure();
  } finally {
    setAiControlsBusy(false);
    titleInput.classList.remove("is-shimmering");
  }
}

async function runClassificationPipeline(localCleanTitle, rules = [], forceAI = false) {
  if (aiRequestInFlight) return;
  const reasonEl = document.getElementById("folderMatchedReason");
  const onboardingEl = document.getElementById("aiOnboardingStrip");
  const titleInput = document.getElementById("inputTitle");
  const folderTrigger = document.getElementById("folderComboTrigger");
  if (onboardingEl) onboardingEl.classList.add("hidden");
  hideAiFailureStrip();
  reasonEl.classList.remove("is-muted");

  const aiReady = isAiConfigured();

  // 第一阶段：本地规则匹配（用户点击“AI 重整”时跳过）
  if (!forceAI) {
    const matchedRule = MarkFlowEngine.matchRuleEngine(currentTab.url, rules);
    if (matchedRule) {
      const targetFolder = MarkFlowEngine.findFolderByRule(matchedRule, treeAnalysis.folders);
      if (targetFolder) {
        setSelectedFolder(targetFolder.id, false);
      }
      reasonEl.textContent = t("pop_reason_rule_hit", { name: matchedRule.name });

      if (preferences.ruleMatchUseAiTitle && aiReady) {
        setAiControlsBusy(true);
        setBadge("ai", t("pop_badge_ai_naming"));
        titleInput.classList.add("is-shimmering");
        let titleFailed = false;
        try {
          const polished = await MarkFlowEngine.generateCleanTitleOnly({
            url: currentTab.url,
            rawTitle: currentTab.title,
            localCleanTitle,
            pageContext: cachedPageContext,
            targetFolderName: targetFolder ? targetFolder.breadcrumb : "",
            aiConfig,
            preferences,
            usePangu: preferences.panguSpacing !== false
          });
          if (polished && !userEditedTitle) {
            titleInput.value = polished;
          }
          setBadge("ai", t("pop_badge_rule_ai"));
        } catch (err) {
          titleFailed = true;
          console.warn("Rule-match AI title naming fallback:", err);
          setBadge("error", t("pop_badge_ai_failed"));
          showAiFailureStrip(err, { mode: "title" });
          pauseAutoSaveOnAiFailure();
        } finally {
          setAiControlsBusy(false);
          titleInput.classList.remove("is-shimmering");
        }
        if (titleFailed) return;
      } else {
        setBadge("rule", t("pop_badge_rule"));
      }

      if (!existingBookmark && currentMode === "save" && !comboOpen) {
        startCountdown(preferences.autoSaveCountdown);
      }
      return;
    }
  }

  // 第二阶段：同站历史归属预锚定
  const domainAffinity = MarkFlowEngine.computeDomainAffinity(
    currentTab.url,
    treeAnalysis,
    domainMemory
  );
  if (domainAffinity && !userChangedFolder && !existingBookmark && !forceAI) {
    setSelectedFolder(domainAffinity.folderId, false);
    reasonEl.textContent = `${t("pop_badge_domain")}: ${domainAffinity.reason}`;
  }

  // 第三阶段：AI 语义分类
  const activeCfg = MarkFlowEngine.resolveActiveProviderConfig(aiConfig);

  if (aiReady) {
    const cacheKey = buildPopupClassifyCacheKey(currentTab.url, activeCfg, domainAffinity);
    if (!forceAI) {
      const cached = await readPopupClassifyCache(cacheKey);
      if (
        cached &&
        cached.folderId &&
        treeAnalysis &&
        treeAnalysis.folderMap.has(String(cached.folderId))
      ) {
        if (cached.title && !userEditedTitle) {
          titleInput.value = cached.title;
        }
        if (!userChangedFolder) {
          aiRecommendedFolderId = cached.folderId;
          setSelectedFolder(cached.folderId, false);
          reasonEl.classList.remove("is-muted");
          reasonEl.textContent = cached.reason || t("pop_reason_ai_matched");
        }
        setBadge("ai", t("pop_badge_ai_done"), { fromCache: true });
        const cachedAltFolders = (
          Array.isArray(cached.alternativeFolderIds) ? cached.alternativeFolderIds : []
        )
          .map(fid => treeAnalysis.folderMap.get(String(fid)))
          .filter(Boolean);
        renderCandidatePills(cachedAltFolders);
        if (cached.suggestedSubfolder) {
          showSubfolderSuggestion(cached.suggestedSubfolder, selectedFolderId);
        } else {
          hideSubfolderSuggestion();
        }
        if (!existingBookmark && currentMode === "save" && !comboOpen) {
          startCountdown(preferences.autoSaveCountdown);
        }
        return;
      }
    }

    stopCountdown();
    setAiControlsBusy(true);
    setBadge("ai", t("pop_badge_ai_loading"));
    reasonEl.textContent = cachedPageContext ? t("pop_reason_ai_deep") : t("pop_reason_ai_calling");
    titleInput.classList.add("is-shimmering");
    if (folderTrigger) folderTrigger.classList.add("is-shimmering");

    try {
      const result = await MarkFlowEngine.classifySinglePage({
        url: currentTab.url,
        rawTitle: currentTab.title,
        localCleanTitle,
        pageContext: cachedPageContext,
        treeAnalysis,
        domainAffinity,
        aiConfig,
        preferences,
        usePangu: preferences.panguSpacing !== false
      });

      if (result.title && (!userEditedTitle || forceAI)) {
        titleInput.value = result.title;
        if (forceAI) userEditedTitle = false;
      }

      if (result.folderId && (!userChangedFolder || forceAI)) {
        aiRecommendedFolderId = result.folderId;
        setSelectedFolder(result.folderId, false);
        if (forceAI) userChangedFolder = false;
        reasonEl.classList.remove("is-muted");
        reasonEl.textContent = result.reason || t("pop_reason_ai_matched");
      }

      setBadge("ai", t("pop_badge_ai_done"));

      renderCandidatePills(result.alternativeFolders || []);

      if (result.suggestedSubfolder) {
        showSubfolderSuggestion(result.suggestedSubfolder, selectedFolderId);
      } else {
        hideSubfolderSuggestion();
      }

      await writePopupClassifyCache(cacheKey, {
        title: result.title || "",
        folderId: result.folderId || "",
        alternativeFolderIds: (result.alternativeFolders || []).map(f => String(f.id)),
        suggestedSubfolder: result.suggestedSubfolder || null,
        reason: result.reason || ""
      });

      if (!existingBookmark && currentMode === "save" && !comboOpen) {
        startCountdown(preferences.autoSaveCountdown);
      }
    } catch (err) {
      console.warn("AI classification fallback:", err);
      setBadge("error", t("pop_badge_ai_failed"));
      showAiFailureStrip(err, { mode: "classify" });
      reasonEl.classList.add("is-muted");
      if (domainAffinity) {
        if (!userChangedFolder && !existingBookmark) {
          setSelectedFolder(domainAffinity.folderId, false);
        }
        reasonEl.textContent = t("pop_reason_domain_fallback", { reason: domainAffinity.reason });
      } else {
        reasonEl.textContent = t("pop_reason_default_fallback");
      }
      pauseAutoSaveOnAiFailure();
    } finally {
      setAiControlsBusy(false);
      titleInput.classList.remove("is-shimmering");
      if (folderTrigger) folderTrigger.classList.remove("is-shimmering");
    }
  } else {
    if (onboardingEl && !existingBookmark) {
      onboardingEl.classList.remove("hidden");
    }
    if (domainAffinity) {
      setBadge("rule", t("pop_badge_domain"));
      reasonEl.textContent = domainAffinity.reason;
    } else {
      setBadge("idle", t("pop_badge_default"));
      reasonEl.textContent = forceAI ? t("pop_reason_ai_need_setup") : t("pop_reason_ai_unconfigured");
    }
    if (!existingBookmark) startCountdown(preferences.autoSaveCountdown);
  }
}

async function triggerFullAiReanalyze() {
  if (
    aiRequestInFlight ||
    !currentTab ||
    isBlankOrUtilityTab(currentTab.url) ||
    !isAiConfigured()
  ) {
    return;
  }
  stopCountdown();
  hideAiFailureStrip();

  if (chrome.tabs && chrome.tabs.get && currentTab.id) {
    const freshTab = await chrome.tabs.get(currentTab.id).catch(() => null);
    if (freshTab) currentTab = freshTab;
  }

  if (preferences.extractPageContext !== false) {
    cachedPageContext = await extractPageSemanticContext(currentTab.id, currentTab.url);
    const deepBadge = document.getElementById("deepContextBadge");
    if (deepBadge) deepBadge.classList.toggle("hidden", !cachedPageContext);
  }

  userEditedTitle = false;
  userChangedFolder = false;
  const rawClean = buildLocalCleanTitle(currentTab.title || "");
  await runClassificationPipeline(rawClean, activeRules, true);
}

function setBadge(type, text, options = {}) {
  const badgeEl = document.getElementById("engineBadge");
  const badgeText = document.getElementById("engineBadgeText");
  badgeEl.className = `badge badge-${type}`;
  badgeText.textContent = text;
  if (currentMode === "save" && !options.skipSaveSnapshot) {
    lastSaveBadgeState = {
      type,
      text,
      fromCache: Boolean(options.fromCache)
    };
  }
  syncEngineBadgeRefreshUi();
}

// ---------------- 可搜索目录选择器与备选胶囊 ---------------- //

function setSelectedFolder(folderId, isManualUserAction = false) {
  const folder = treeAnalysis && treeAnalysis.folderMap.get(String(folderId));
  if (!folder) return;

  selectedFolderId = folder.id;
  document.getElementById("selectedFolderText").textContent = folder.breadcrumb;
  const dotEl = document.getElementById("selectedFolderDot");
  if (dotEl) {
    dotEl.style.background = MarkFlowEngine.getFolderAccentColor(folder.topL1Id || folder.id);
  }

  if (isManualUserAction) {
    userChangedFolder = true;
    stopCountdown();
    hideSubfolderSuggestion();
    const reasonEl = document.getElementById("folderMatchedReason");
    reasonEl.classList.remove("is-muted");
    reasonEl.textContent = t("pop_reason_manual");
    document.querySelectorAll(".alt-pill").forEach(btn => {
      btn.classList.toggle("active", btn.getAttribute("data-fid") === folder.id);
    });
  }
}

function toggleCombobox(forceState) {
  const dropdown = document.getElementById("folderComboDropdown");
  const trigger = document.getElementById("folderComboTrigger");
  const searchInput = document.getElementById("folderSearchInput");

  comboOpen = typeof forceState === "boolean" ? forceState : !comboOpen;
  trigger.setAttribute("aria-expanded", comboOpen ? "true" : "false");

  if (comboOpen) {
    stopCountdown();
    dropdown.classList.remove("hidden");
    searchInput.value = "";
    renderComboOptions("");
    setTimeout(() => searchInput.focus(), 10);
  } else {
    dropdown.classList.add("hidden");
  }
}

function renderComboOptions(filterQuery) {
  const listEl = document.getElementById("folderOptionsList");
  listEl.innerHTML = "";

  const q = (filterQuery || "").trim().toLowerCase();
  const tokens = q ? q.split(/\s+/).filter(Boolean) : [];

  filteredComboFolders = treeAnalysis.folders.filter(f => {
    if (f.id === "2" && f.directBookmarkCount === 0 && !q) return false;
    if (!tokens.length) return true;
    return tokens.every(tk => f.searchKey.includes(tk));
  });

  if (filteredComboFolders.length === 0) {
    listEl.innerHTML = `<div class="launcher-empty" style="padding:14px;">${MarkFlowEngine.escapeHtml(
      t("pop_folder_no_match")
    )}</div>`;
    comboHighlightIdx = -1;
    return;
  }

  const currentIdx = filteredComboFolders.findIndex(f => f.id === selectedFolderId);
  comboHighlightIdx = currentIdx >= 0 ? currentIdx : 0;

  filteredComboFolders.forEach((f, idx) => {
    const row = document.createElement("div");
    row.className =
      "combo-option" +
      (f.id === selectedFolderId ? " is-selected" : "") +
      (idx === comboHighlightIdx ? " is-highlighted" : "");
    row.setAttribute("role", "option");

    const mainWrap = document.createElement("div");
    mainWrap.className = "combo-opt-main";

    const dot = document.createElement("span");
    dot.className = "cat-dot";
    dot.style.background = MarkFlowEngine.getFolderAccentColor(f.topL1Id || f.id);

    const labelSpan = document.createElement("span");
    labelSpan.className = "combo-opt-label";
    labelSpan.textContent = q ? f.breadcrumb : f.displayText;

    mainWrap.appendChild(dot);
    mainWrap.appendChild(labelSpan);
    row.appendChild(mainWrap);

    if (f.directBookmarkCount > 0) {
      const countSpan = document.createElement("span");
      countSpan.className = "combo-opt-count";
      countSpan.textContent = String(f.directBookmarkCount);
      row.appendChild(countSpan);
    }

    row.addEventListener("click", () => {
      setSelectedFolder(f.id, true);
      toggleCombobox(false);
    });

    listEl.appendChild(row);
  });

  scrollComboHighlightedIntoView();
}

function updateComboHighlight(delta) {
  if (!filteredComboFolders.length) return;
  comboHighlightIdx =
    (comboHighlightIdx + delta + filteredComboFolders.length) % filteredComboFolders.length;
  const rows = document.querySelectorAll("#folderOptionsList .combo-option");
  rows.forEach((r, i) => r.classList.toggle("is-highlighted", i === comboHighlightIdx));
  scrollComboHighlightedIntoView();
}

function scrollComboHighlightedIntoView() {
  const active = document.querySelector("#folderOptionsList .combo-option.is-highlighted");
  if (active) active.scrollIntoView({ block: "nearest" });
}

function renderCandidatePills(altFolders) {
  const row = document.getElementById("candidatePillsRow");
  const list = document.getElementById("candidatePillsList");
  list.innerHTML = "";

  if (!altFolders || altFolders.length === 0) {
    row.classList.add("hidden");
    return;
  }

  const primaryFolder = treeAnalysis.folderMap.get(String(aiRecommendedFolderId));
  const pillsData = primaryFolder ? [primaryFolder, ...altFolders] : altFolders;

  pillsData.slice(0, 3).forEach(folder => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "alt-pill" + (folder.id === selectedFolderId ? " active" : "");
    btn.setAttribute("data-fid", folder.id);
    btn.title = folder.breadcrumb;
    btn.textContent = folder.title;
    btn.addEventListener("click", () => {
      setSelectedFolder(folder.id, folder.id !== aiRecommendedFolderId);
      document.querySelectorAll(".alt-pill").forEach(b => {
        b.classList.toggle("active", b.getAttribute("data-fid") === folder.id);
      });
    });
    list.appendChild(btn);
  });

  row.classList.remove("hidden");
}

// ---------------- 子目录新建建议 ---------------- //

function showSubfolderSuggestion(subfolderName, parentFolderId) {
  if (!subfolderName) return;
  const box = document.getElementById("subfolderSuggestionBox");
  const nameEl = document.getElementById("suggestedSubfolderName");
  const btnAccept = document.getElementById("btnAcceptSubfolder");

  pendingNewSubfolder = null;
  nameEl.textContent = subfolderName;
  btnAccept.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg><span>${MarkFlowEngine.escapeHtml(
    t("pop_btn_accept_sub")
  )}</span>`;
  btnAccept.style.background = "var(--accent-primary)";
  box.classList.remove("hidden");

  btnAccept.onclick = () => {
    pendingNewSubfolder = { parentId: String(parentFolderId), name: subfolderName };
    btnAccept.innerHTML = `<span>✓ ${MarkFlowEngine.escapeHtml(t("pop_btn_accepted_sub"))}</span>`;
    btnAccept.style.background = "var(--success-color)";
    document.getElementById("folderMatchedReason").textContent = t("pop_reason_will_create_sub", {
      name: subfolderName
    });
    stopCountdown();
  };
}

function hideSubfolderSuggestion() {
  pendingNewSubfolder = null;
  document.getElementById("subfolderSuggestionBox").classList.add("hidden");
}

// ---------------- 保存、更新、删除与邻近插入 ---------------- //

async function saveBookmark() {
  stopCountdown();
  if (!currentTab || isBlankOrUtilityTab(currentTab.url)) return;

  const title =
    document.getElementById("inputTitle").value.trim() || currentTab.title || currentTab.url;
  let parentId = selectedFolderId || "1";
  const url = currentTab.url;

  try {
    let savedFolderName = t("pop_default_bar_name");
    let createdFolderId = null;

    if (pendingNewSubfolder && String(pendingNewSubfolder.parentId) === String(parentId)) {
      const createdFolder = await chrome.bookmarks.create({
        parentId: String(parentId),
        title: pendingNewSubfolder.name
      });
      parentId = createdFolder.id;
      createdFolderId = createdFolder.id;
      savedFolderName = pendingNewSubfolder.name;
    } else {
      const f = treeAnalysis.folderMap.get(String(parentId));
      if (f) savedFolderName = f.breadcrumb;
    }

    await persistDomainFeedbackIfApplicable(url, parentId);

    if (existingBookmark) {
      undoState = {
        type: "update",
        bookmarkId: existingBookmark.id,
        prevTitle: existingBookmark.title,
        prevParentId: existingBookmark.parentId,
        createdFolderId
      };
      if (title !== existingBookmark.title) {
        await chrome.bookmarks.update(existingBookmark.id, { title });
      }
      if (String(parentId) !== String(existingBookmark.parentId)) {
        const siblings = await chrome.bookmarks.getChildren(String(parentId));
        const insertIndex = MarkFlowEngine.computeSmartInsertionIndex(url, title, siblings);
        const movePayload = { parentId: String(parentId) };
        if (typeof insertIndex === "number" && insertIndex >= 0 && insertIndex <= siblings.length) {
          movePayload.index = insertIndex;
        }
        await chrome.bookmarks.move(existingBookmark.id, movePayload);
      }
      showSuccessOverlay(
        t("pop_success_updated"),
        t("pop_success_updated_desc", { folder: savedFolderName })
      );
    } else {
      // 新增书签时优先插入至同站点或同功能书签紧邻位置
      const siblings = await chrome.bookmarks.getChildren(String(parentId));
      const insertIndex = MarkFlowEngine.computeSmartInsertionIndex(url, title, siblings);
      const createPayload = { parentId: String(parentId), title, url };
      if (typeof insertIndex === "number" && insertIndex >= 0 && insertIndex <= siblings.length) {
        createPayload.index = insertIndex;
      }
      const created = await chrome.bookmarks.create(createPayload);
      undoState = {
        type: "create",
        bookmarkId: created.id,
        createdFolderId
      };
      showSuccessOverlay(
        t("pop_success_saved"),
        t("pop_success_saved_desc", { folder: savedFolderName })
      );
    }
  } catch (err) {
    console.error("Failed to save bookmark:", err);
    showPopupError(t("pop_err_save", { msg: err.message }));
  }
}

async function deleteExistingBookmark() {
  if (!existingBookmark) return;
  stopCountdown();
  try {
    undoState = {
      type: "delete",
      prevTitle: existingBookmark.title,
      prevUrl: existingBookmark.url,
      prevParentId: existingBookmark.parentId
    };
    await chrome.bookmarks.remove(existingBookmark.id);
    showSuccessOverlay(
      t("pop_success_removed"),
      t("pop_success_removed_desc", { folder: existingBookmark.folderBreadcrumb })
    );
  } catch (err) {
    showPopupError(t("pop_err_remove", { msg: err.message }));
  }
}

async function persistDomainFeedbackIfApplicable(url, chosenFolderId) {
  const uInfo = MarkFlowEngine.parseUrlInfo(url);
  if (!uInfo.valid || uInfo.isMultiTopic || chosenFolderId === "1" || chosenFolderId === "2") {
    return;
  }
  if (userChangedFolder || String(chosenFolderId) !== String(aiRecommendedFolderId)) {
    const key = uInfo.isIpOrLocal ? uInfo.hostKey : uInfo.hostname;
    domainMemory[key] = String(chosenFolderId);

    const keys = Object.keys(domainMemory);
    if (keys.length > 300) {
      delete domainMemory[keys[0]];
    }
    await chrome.storage.local.set({ domainMemory });
  }
}

function showSuccessOverlay(titleText, descText) {
  document.getElementById("successTitle").textContent = titleText;
  document.getElementById("successDesc").textContent = descText;
  document.getElementById("successOverlay").classList.remove("hidden");
  setTimeout(() => window.close(), 1050);
}

// ---------------- 极速书签检索启动器 ---------------- //

function clearLauncherDeleteConfirm(rerender = false) {
  if (confirmDeleteTimer) {
    clearTimeout(confirmDeleteTimer);
    confirmDeleteTimer = null;
  }
  if (!confirmingDeleteId) return;
  confirmingDeleteId = null;
  if (rerender && currentMode === "search") {
    const inp = document.getElementById("bookmarkSearchInput");
    renderSearchLauncher(inp ? inp.value : "", searchActiveIdx, true);
  }
}

function triggerLauncherDelete(bm, idx) {
  if (!bm) return;
  const bmId = String(bm.id);
  if (confirmingDeleteId === bmId) {
    deleteLauncherBookmark(bm, idx);
    return;
  }
  clearLauncherDeleteConfirm(false);
  confirmingDeleteId = bmId;
  const inp = document.getElementById("bookmarkSearchInput");
  renderSearchLauncher(inp ? inp.value : "", idx, true);
  confirmDeleteTimer = setTimeout(() => {
    clearLauncherDeleteConfirm(true);
  }, 3000);
}

async function deleteLauncherBookmark(bm, idx) {
  clearLauncherDeleteConfirm(false);
  try {
    await chrome.bookmarks.remove(String(bm.id));
    const freshTree = await chrome.bookmarks.getTree();
    treeAnalysis = MarkFlowEngine.analyzeBookmarkTree(freshTree);
    document.getElementById("bookmarkCountBadge").textContent = String(treeAnalysis.bookmarks.length);

    if (existingBookmark && String(existingBookmark.id) === String(bm.id)) {
      existingBookmark = null;
      document.getElementById("duplicateBanner").classList.add("hidden");
      document.getElementById("saveTabLabel").textContent = t("pop_tab_save");
      document.getElementById("btnSave").textContent = t("pop_btn_save");
    }

    setBadge("saved", t("pop_badge_removed_inline"));
    const searchInput = document.getElementById("bookmarkSearchInput");
    renderSearchLauncher(searchInput ? searchInput.value : "", idx, true);
    if (searchInput) searchInput.focus();
  } catch (err) {
    showPopupError(t("pop_err_remove", { msg: err.message }));
  }
}

function switchMode(targetMode) {
  clearLauncherDeleteConfirm(false);
  currentMode = targetMode;
  const isSave = targetMode === "save";

  document.getElementById("tabBtnSave").classList.toggle("active", isSave);
  document.getElementById("tabBtnSave").setAttribute("aria-selected", String(isSave));
  document.getElementById("tabBtnSearch").classList.toggle("active", !isSave);
  document.getElementById("tabBtnSearch").setAttribute("aria-selected", String(!isSave));

  document.getElementById("viewSave").classList.toggle("hidden", !isSave);
  document.getElementById("viewSearch").classList.toggle("hidden", isSave);

  if (!isSave) {
    stopCountdown();
    toggleCombobox(false);
    setBadge("idle", String(treeAnalysis ? treeAnalysis.bookmarks.length : 0), {
      skipSaveSnapshot: true
    });
    const searchInput = document.getElementById("bookmarkSearchInput");
    setTimeout(() => {
      searchInput.focus();
      searchInput.select();
    }, 15);
  } else {
    if (lastSaveBadgeState.text) {
      setBadge(lastSaveBadgeState.type, lastSaveBadgeState.text, {
        fromCache: lastSaveBadgeState.fromCache
      });
    } else {
      syncEngineBadgeRefreshUi();
    }
    setTimeout(() => document.getElementById("inputTitle").focus(), 15);
  }
}

function renderSearchLauncher(rawQuery, preferredActiveIdx = 0, preserveScroll = false) {
  const listEl = document.getElementById("searchResultsList");
  const sectionLabel = document.getElementById("searchSectionLabel");
  const prevScroll = preserveScroll ? listEl.scrollTop : 0;
  listEl.innerHTML = "";

  if (!treeAnalysis) return;
  const q = (rawQuery || "").trim().toLowerCase();
  const tokens = q ? q.split(/\s+/).filter(Boolean) : [];

  if (!tokens.length) {
    sectionLabel.textContent = t("pop_search_recent");
    searchMatches = [...treeAnalysis.bookmarks]
      .sort((a, b) => b.dateAdded - a.dateAdded)
      .slice(0, 20);
  } else {
    const scored = [];
    for (const bm of treeAnalysis.bookmarks) {
      const titleLower = bm.title.toLowerCase();
      const folderLower = bm.folderBreadcrumb.toLowerCase();
      const hostLower = (bm.hostKey || bm.hostname || bm.url).toLowerCase();
      const haystack = `${titleLower} ${folderLower} ${hostLower}`;

      if (!tokens.every(tk => haystack.includes(tk))) continue;

      let score = 0;
      for (const tk of tokens) {
        if (titleLower.startsWith(tk)) score += 35;
        else if (titleLower.includes(tk)) score += 20;
        if (hostLower.includes(tk)) score += 14;
        if (folderLower.includes(tk)) score += 10;
      }
      scored.push({ bm, score });
    }
    scored.sort((a, b) => b.score - a.score || b.bm.dateAdded - a.bm.dateAdded);
    searchMatches = scored.slice(0, 35).map(s => s.bm);
    sectionLabel.textContent = t("pop_search_matches", { count: scored.length });
  }

  if (searchMatches.length === 0) {
    searchActiveIdx = -1;
    listEl.innerHTML = `<div class="launcher-empty">${MarkFlowEngine.escapeHtml(
      t("pop_search_empty")
    )}</div>`;
    return;
  }

  searchActiveIdx = Math.min(Math.max(Number(preferredActiveIdx) || 0, 0), searchMatches.length - 1);

  searchMatches.forEach((bm, idx) => {
    const isConfirming = confirmingDeleteId === String(bm.id);
    const item = document.createElement("div");
    item.className =
      "search-item" +
      (idx === searchActiveIdx ? " is-active" : "") +
      (isConfirming ? " is-confirming" : "");
    item.setAttribute("role", "option");

    const mono = document.createElement("div");
    mono.className = "item-monogram";
    mono.textContent = getMonogramChar(bm.hostname || bm.title);

    const main = document.createElement("div");
    main.className = "item-main";

    const titleEl = document.createElement("div");
    titleEl.className = "item-title";
    titleEl.innerHTML = highlightTokens(bm.title, tokens);

    const subEl = document.createElement("div");
    subEl.className = "item-sub";
    subEl.innerHTML = `<span class="item-folder-badge">${highlightTokens(
      bm.folderBreadcrumb,
      tokens
    )}</span><span class="item-domain">${MarkFlowEngine.escapeHtml(bm.hostKey || bm.hostname)}</span>`;

    main.appendChild(titleEl);
    main.appendChild(subEl);

    const actions = document.createElement("div");
    actions.className = "item-actions";

    if (isConfirming) {
      const confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = "confirm-delete-pill";
      confirmBtn.textContent = t("pop_search_del_confirm");
      confirmBtn.addEventListener("click", e => {
        e.stopPropagation();
        deleteLauncherBookmark(bm, idx);
      });
      actions.appendChild(confirmBtn);
    } else {
      const hint = document.createElement("span");
      hint.className = "item-enter-hint";
      hint.textContent = "↵";

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "item-delete-btn";
      delBtn.title = t("pop_search_del_tip");
      delBtn.setAttribute("aria-label", t("pop_search_del_tip"));
      delBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>`;
      delBtn.addEventListener("click", e => {
        e.stopPropagation();
        triggerLauncherDelete(bm, idx);
      });

      actions.appendChild(hint);
      actions.appendChild(delBtn);
    }

    item.appendChild(mono);
    item.appendChild(main);
    item.appendChild(actions);

    item.addEventListener("mouseenter", () => setSearchActiveIndex(idx, false));
    item.addEventListener("click", e => {
      if (e.target && e.target.closest && e.target.closest(".item-actions")) return;
      openLauncherBookmark(bm, e.ctrlKey || e.metaKey || e.button === 1);
    });

    listEl.appendChild(item);
  });

  if (preserveScroll) {
    listEl.scrollTop = prevScroll;
  }
}

function setSearchActiveIndex(nextIdx, scroll = true) {
  if (!searchMatches.length) return;
  searchActiveIdx = (nextIdx + searchMatches.length) % searchMatches.length;
  const rows = document.querySelectorAll("#searchResultsList .search-item");
  rows.forEach((r, i) => r.classList.toggle("is-active", i === searchActiveIdx));
  if (scroll && rows[searchActiveIdx]) {
    rows[searchActiveIdx].scrollIntoView({ block: "nearest" });
  }
}

function openLauncherBookmark(bm, inBackground = false) {
  if (!bm || !bm.url) return;
  if (inBackground) {
    chrome.tabs.create({ url: bm.url, active: false });
    setBadge("saved", t("pop_badge_bg_opened"));
    return;
  }
  if (currentTab && isBlankOrUtilityTab(currentTab.url)) {
    chrome.tabs.update(currentTab.id, { url: bm.url });
  } else {
    chrome.tabs.create({ url: bm.url, active: true });
  }
  window.close();
}

function getMonogramChar(str) {
  if (!str) return "M";
  const cleaned = str.replace(/^(https?:\/\/)?(www\.)?/i, "").trim();
  return cleaned.charAt(0) || "B";
}

function highlightTokens(text, tokens) {
  const safe = MarkFlowEngine.escapeHtml(text || "");
  if (!tokens || !tokens.length) return safe;
  const escapedTokens = tokens
    .map(tk => tk.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .filter(Boolean);
  if (!escapedTokens.length) return safe;
  const regex = new RegExp(`(${escapedTokens.join("|")})`, "gi");
  return safe.replace(regex, "<mark>$1</mark>");
}

// ---------------- 自动保存倒计时 ---------------- //

function startCountdown(seconds) {
  stopCountdown();
  if (!seconds || seconds <= 0 || currentMode !== "save") {
    document.getElementById("countdownContainer").style.display = "none";
    if (!existingBookmark) {
      document.getElementById("countdownLabel").textContent = t("pop_hint_enter_save");
    }
    return;
  }

  const container = document.getElementById("countdownContainer");
  const bar = document.getElementById("countdownBar");
  const label = document.getElementById("countdownLabel");

  container.style.display = "block";
  bar.style.transition = "none";
  bar.style.transform = "scaleX(1)";
  requestAnimationFrame(() => {
    bar.style.transition = `transform ${seconds}s linear`;
    bar.style.transform = "scaleX(0)";
  });

  let remaining = seconds;
  label.textContent = t("pop_hint_countdown", { sec: remaining });

  countdownTimer = setInterval(() => {
    remaining--;
    if (remaining > 0) {
      label.textContent = t("pop_hint_countdown", { sec: remaining });
    } else {
      clearInterval(countdownTimer);
      countdownTimer = null;
      saveBookmark();
    }
  }, 1000);
}

function stopCountdown() {
  if (countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
  const bar = document.getElementById("countdownBar");
  if (bar) bar.style.transition = "none";
  document.getElementById("countdownContainer").style.display = "none";
  if (!existingBookmark) {
    document.getElementById("countdownLabel").textContent = t("pop_hint_enter_save");
  }
}

// ---------------- 交互事件与全局快捷键 ---------------- //

function bindEvents() {
  document.getElementById("tabBtnSave").addEventListener("click", () => {
    if (!isBlankOrUtilityTab(currentTab && currentTab.url)) {
      switchMode("save");
    }
  });
  document.getElementById("tabBtnSearch").addEventListener("click", () => switchMode("search"));

  document.getElementById("btnSave").addEventListener("click", saveBookmark);
  document.getElementById("btnCancel").addEventListener("click", () => {
    stopCountdown();
    window.close();
  });
  document.getElementById("btnOptions").addEventListener("click", () => {
    if (chrome.runtime.openOptionsPage) {
      chrome.runtime.openOptionsPage();
    } else {
      window.open(chrome.runtime.getURL("options/options.html"));
    }
  });

  const btnGoSetupAI = document.getElementById("btnGoSetupAI");
  if (btnGoSetupAI) {
    btnGoSetupAI.addEventListener("click", openAiSettingsTab);
  }

  const btnAiConfig = document.getElementById("btnAiConfig");
  if (btnAiConfig) {
    btnAiConfig.addEventListener("click", openAiSettingsTab);
  }

  const btnAiErrorToggle = document.getElementById("btnAiErrorToggle");
  if (btnAiErrorToggle) {
    btnAiErrorToggle.addEventListener("click", () => {
      const detailBox = document.getElementById("aiErrorDetailBox");
      if (!detailBox) return;
      const expanded = detailBox.classList.toggle("hidden") === false;
      btnAiErrorToggle.setAttribute("aria-expanded", expanded ? "true" : "false");
    });
  }

  const btnAiRetry = document.getElementById("btnAiRetry");
  if (btnAiRetry) {
    btnAiRetry.addEventListener("click", () => {
      if (aiRequestInFlight || !currentTab) return;
      const ctx = lastAiRetryContext || { mode: "classify" };
      if (ctx.mode === "title") {
        runSingleAiTitlePolish();
      } else {
        const rawClean = buildLocalCleanTitle(currentTab.title || "");
        runClassificationPipeline(rawClean, activeRules, true);
      }
    });
  }

  const btnAiTitlePolish = document.getElementById("btnAiTitlePolish");
  if (btnAiTitlePolish) {
    btnAiTitlePolish.addEventListener("click", runSingleAiTitlePolish);
  }

  const engineBadgeBtn = document.getElementById("engineBadge");
  if (engineBadgeBtn) {
    engineBadgeBtn.addEventListener("click", triggerFullAiReanalyze);
  }

  const btnViewUpdateNotes = document.getElementById("btnViewUpdateNotes");
  if (btnViewUpdateNotes) {
    btnViewUpdateNotes.addEventListener("click", openUpdateReleaseNotes);
  }

  const btnDismissUpdateNotice = document.getElementById("btnDismissUpdateNotice");
  if (btnDismissUpdateNotice) {
    btnDismissUpdateNotice.addEventListener("click", () => {
      dismissUpdateNotice();
    });
  }

  document.getElementById("btnDeleteExisting").addEventListener("click", deleteExistingBookmark);
  document.getElementById("btnReanalyzeAI").addEventListener("click", triggerFullAiReanalyze);

  document.getElementById("btnUndo").addEventListener("click", async () => {
    if (!undoState) return;
    try {
      if (undoState.type === "create") {
        await chrome.bookmarks.remove(undoState.bookmarkId);
        if (undoState.createdFolderId) {
          await chrome.bookmarks.remove(undoState.createdFolderId).catch(() => {});
        }
      } else if (undoState.type === "update") {
        await chrome.bookmarks.update(undoState.bookmarkId, { title: undoState.prevTitle });
        await chrome.bookmarks.move(undoState.bookmarkId, { parentId: undoState.prevParentId });
        if (undoState.createdFolderId) {
          await chrome.bookmarks.remove(undoState.createdFolderId).catch(() => {});
        }
      } else if (undoState.type === "delete") {
        await chrome.bookmarks.create({
          parentId: undoState.prevParentId,
          title: undoState.prevTitle,
          url: undoState.prevUrl
        });
      }
      document.getElementById("successDesc").textContent = t("pop_success_undone");
      setTimeout(() => window.close(), 450);
    } catch (e) {
      window.close();
    }
  });

  document.getElementById("inputTitle").addEventListener("input", () => {
    userEditedTitle = true;
    stopCountdown();
  });

  document.getElementById("folderComboTrigger").addEventListener("click", () => toggleCombobox());
  document.getElementById("folderSearchInput").addEventListener("input", e => {
    renderComboOptions(e.target.value);
  });

  document.getElementById("bookmarkSearchInput").addEventListener("input", e => {
    clearLauncherDeleteConfirm(false);
    renderSearchLauncher(e.target.value, 0, false);
  });

  document.addEventListener("click", e => {
    if (comboOpen && !document.getElementById("folderCombobox").contains(e.target)) {
      toggleCombobox(false);
    }
    if (
      currentMode === "search" &&
      confirmingDeleteId &&
      !(e.target && e.target.closest && e.target.closest(".search-item.is-confirming"))
    ) {
      clearLauncherDeleteConfirm(true);
    }
  });

  window.addEventListener("keydown", e => {
    if (e.isComposing) return;

    if (e.key === "Tab" && !e.altKey && !e.ctrlKey && !e.metaKey) {
      if (comboOpen) {
        e.preventDefault();
        toggleCombobox(false);
        return;
      }
      if (!isBlankOrUtilityTab(currentTab && currentTab.url)) {
        e.preventDefault();
        switchMode(currentMode === "save" ? "search" : "save");
      }
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      switchMode("search");
      return;
    }

    if (currentMode === "save") {
      if (comboOpen) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          updateComboHighlight(1);
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          updateComboHighlight(-1);
        } else if (e.key === "Enter") {
          e.preventDefault();
          if (comboHighlightIdx >= 0 && filteredComboFolders[comboHighlightIdx]) {
            setSelectedFolder(filteredComboFolders[comboHighlightIdx].id, true);
            toggleCombobox(false);
          }
        } else if (e.key === "Escape") {
          e.preventDefault();
          toggleCombobox(false);
        }
        return;
      }

      if (e.key === "Enter") {
        if (document.activeElement && document.activeElement.tagName === "BUTTON") {
          return;
        }
        e.preventDefault();
        saveBookmark();
      } else if (e.key === "Escape") {
        window.close();
      }
      return;
    }

    if (currentMode === "search") {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        clearLauncherDeleteConfirm(true);
        setSearchActiveIndex(searchActiveIdx + 1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        clearLauncherDeleteConfirm(true);
        setSearchActiveIndex(searchActiveIdx - 1);
      } else if (e.key === "Delete" && e.shiftKey) {
        e.preventDefault();
        if (searchActiveIdx >= 0 && searchMatches[searchActiveIdx]) {
          triggerLauncherDelete(searchMatches[searchActiveIdx], searchActiveIdx);
        }
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (searchActiveIdx >= 0 && searchMatches[searchActiveIdx]) {
          openLauncherBookmark(searchMatches[searchActiveIdx], e.ctrlKey || e.metaKey);
        }
      } else if (e.key === "Escape") {
        if (confirmingDeleteId) {
          e.preventDefault();
          clearLauncherDeleteConfirm(true);
          return;
        }
        const inp = document.getElementById("bookmarkSearchInput");
        if (inp.value) {
          e.preventDefault();
          inp.value = "";
          renderSearchLauncher("");
        } else {
          window.close();
        }
      }
    }
  });
}
