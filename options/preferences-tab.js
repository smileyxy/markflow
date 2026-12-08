/**
 * 通用偏好设置、全量配置迁移与赞赏页模块
 */

(function (global) {
  "use strict";

  const ctx = global.MarkFlowOptions;
  const { appState, t, showToast, showConfirmModal } = ctx;

  function populatePreferencesControls() {
    const pref = appState.preferences || MarkFlowEngine.DEFAULT_PREFERENCES;
    document.getElementById("selTitleStyle").value = pref.titleStyle || "scannable";
    document.getElementById("selAiLanguage").value = pref.aiLanguage || "ui";
    document.getElementById("selSubfolderPolicy").value = pref.subfolderPolicy || "balanced";
    document.getElementById("chkRuleMatchUseAiTitle").checked = Boolean(pref.ruleMatchUseAiTitle);
    document.getElementById("chkExtractPageContext").checked = pref.extractPageContext !== false;
    document.getElementById("selCountdown").value = String(pref.autoSaveCountdown ?? 0);
    document.getElementById("chkStripSuffixes").checked = pref.stripSuffixes !== false;
    document.getElementById("chkPanguSpacing").checked = pref.panguSpacing !== false;
    document.getElementById("txtCustomInstruction").value = pref.customInstruction || "";
    refreshMemoryCountLabel();
    if (ctx.syncCustomSelects) ctx.syncCustomSelects();
  }

  function initPreferencesTab() {
    populatePreferencesControls();

    const persistPreferences = async toastMsg => {
      appState.preferences.titleStyle = document.getElementById("selTitleStyle").value;
      appState.preferences.aiLanguage = document.getElementById("selAiLanguage").value;
      appState.preferences.subfolderPolicy = document.getElementById("selSubfolderPolicy").value;
      appState.preferences.ruleMatchUseAiTitle =
        document.getElementById("chkRuleMatchUseAiTitle").checked;
      appState.preferences.extractPageContext =
        document.getElementById("chkExtractPageContext").checked;
      appState.preferences.autoSaveCountdown = parseInt(
        document.getElementById("selCountdown").value,
        10
      );
      appState.preferences.stripSuffixes = document.getElementById("chkStripSuffixes").checked;
      appState.preferences.panguSpacing = document.getElementById("chkPanguSpacing").checked;
      appState.preferences.customInstruction = document
        .getElementById("txtCustomInstruction")
        .value.trim()
        .slice(0, 300);

      await chrome.storage.local.set({ preferences: appState.preferences });
      if (toastMsg) showToast(toastMsg);
    };

    [
      "selTitleStyle",
      "selAiLanguage",
      "selSubfolderPolicy",
      "chkRuleMatchUseAiTitle",
      "chkExtractPageContext",
      "selCountdown",
      "chkStripSuffixes",
      "chkPanguSpacing"
    ].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.addEventListener("change", () => persistPreferences(t("pref_toast_autosaved")));
    });

    const txtCustom = document.getElementById("txtCustomInstruction");
    txtCustom.addEventListener("blur", () => {
      const nextVal = txtCustom.value.trim().slice(0, 300);
      if (nextVal !== (appState.preferences.customInstruction || "")) {
        persistPreferences(t("pref_toast_note_saved"));
      }
    });

    document
      .getElementById("btnSavePreferences")
      .addEventListener("click", () => persistPreferences(t("pref_toast_all_saved")));

    document.getElementById("btnOpenShortcuts").addEventListener("click", () => {
      chrome.tabs.create({ url: MarkFlowEngine.platform.getShortcutsPageUrl() });
    });

    document.getElementById("btnClearDomainMemory").addEventListener("click", async () => {
      const ok = await showConfirmModal(t("pref_memory_title"), t("pref_clear_memory_confirm"));
      if (!ok) return;
      appState.domainMemory = {};
      await chrome.storage.local.set({ domainMemory: {} });
      refreshMemoryCountLabel();
      showToast(t("pref_toast_memory_cleared"));
    });

    document.getElementById("btnExportAllSettings").addEventListener("click", exportAllSettingsJSON);
    const allSettingsInput = document.getElementById("fileInputAllSettings");
    document
      .getElementById("btnImportAllSettings")
      .addEventListener("click", () => allSettingsInput.click());
    allSettingsInput.addEventListener("change", importAllSettingsJSON);
  }

  function exportAllSettingsJSON() {
    const appVersion =
      typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getManifest
        ? chrome.runtime.getManifest().version
        : "1.0.0";
    const payload = {
      schema: "markflow-settings-bundle",
      version: appVersion,
      exportedAt: new Date().toISOString(),
      note: "API keys are intentionally excluded for security.",
      preferences: appState.preferences,
      rules: appState.rules,
      domainMemory: appState.domainMemory
    };

    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `markflow-settings-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(t("pref_toast_exported"));
  }

  function importAllSettingsJSON(e) {
    const file = e.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async ev => {
      try {
        const parsed = JSON.parse(ev.target.result);
        if (!parsed || typeof parsed !== "object") {
          throw new Error("Invalid JSON file");
        }

        const toSave = {};
        if (parsed.preferences && typeof parsed.preferences === "object") {
          appState.preferences = Object.assign(
            {},
            MarkFlowEngine.DEFAULT_PREFERENCES,
            parsed.preferences
          );
          toSave.preferences = appState.preferences;
        }
        if (Array.isArray(parsed.rules)) {
          appState.rules = parsed.rules;
          toSave.rules = appState.rules;
        }
        if (parsed.domainMemory && typeof parsed.domainMemory === "object") {
          appState.domainMemory = parsed.domainMemory;
          toSave.domainMemory = appState.domainMemory;
        }

        if (Object.keys(toSave).length === 0) {
          throw new Error("No valid MarkFlow settings found");
        }

        await chrome.storage.local.set(toSave);

        populatePreferencesControls();
        if (ctx.renderRulesTable) ctx.renderRulesTable();
        if (appState.preferences.language) {
          const resolved = resolveDisplayLanguage(appState.preferences.language);
          document.getElementById("selLanguage").value = resolved;
          applyI18nToDocument(resolved);
          if (ctx.updateProviderUiMeta) ctx.updateProviderUiMeta(appState.aiConfig.provider);
          if (ctx.syncReorgStartButtonLabel) ctx.syncReorgStartButtonLabel();
          if (ctx.refreshSponsorDynamicI18n) ctx.refreshSponsorDynamicI18n();
          if (ctx.syncCustomSelects) ctx.syncCustomSelects();
        }
        showToast(t("pref_toast_imported"));
      } catch (err) {
        showToast(t("pref_toast_import_err", { msg: err.message }), true);
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  }

  function refreshMemoryCountLabel() {
    const el = document.getElementById("memoryCountLabel");
    if (!el) return;
    const count = Object.keys(appState.domainMemory || {}).length;
    el.textContent = t("pref_memory_count", { count });
  }

  function openQrInLightbox(imgSrc, titleKey) {
    const modal = document.getElementById("guideLightboxModal");
    const imgEl = document.getElementById("guideLightboxImg");
    const titleEl = document.getElementById("guideLightboxTitle");
    if (!modal || !imgEl || !titleEl || !imgSrc) return;
    imgEl.src = imgSrc;
    titleEl.textContent = titleKey ? t(titleKey) : "";
    modal.classList.remove("hidden");
  }

  let customCleanChips = null;

  function getSliderSortedFlag(pct, idx, count) {
    const threshold = (idx + 1) * (85 / Math.max(1, count));
    return pct >= threshold;
  }

  function snapshotCurrentCleanSet(pct, count) {
    const snap = new Set();
    for (let i = 0; i < count; i++) {
      if (getSliderSortedFlag(pct, i, count)) snap.add(i);
    }
    return snap;
  }

  function getChaosLists() {
    const messyList = t("sponsor_chaos_messy")
      .split("|")
      .map(s => s.trim())
      .filter(Boolean);
    const cleanList = t("sponsor_chaos_clean")
      .split("|")
      .map(s => s.trim())
      .filter(Boolean);
    return { messyList, cleanList, count: Math.max(messyList.length, cleanList.length) };
  }

  function refreshSponsorChaosToy() {
    const slider = document.getElementById("sponsorTidySlider");
    const stage = document.getElementById("sponsorChaosStage");
    const status = document.getElementById("sponsorTidyStatus");
    if (!slider || !stage || !status) return;

    const { messyList, cleanList, count } = getChaosLists();
    const isCustomMode = customCleanChips !== null;

    let cleanCount = 0;
    let effectivePct = 0;
    let tiltRatio = 0;

    if (isCustomMode) {
      for (const idx of Array.from(customCleanChips)) {
        if (!Number.isInteger(idx) || idx < 0 || idx >= count) {
          customCleanChips.delete(idx);
        }
      }
      cleanCount = customCleanChips.size;
      effectivePct = count > 0 ? Math.round((cleanCount / count) * 100) : 0;
      // 手动单点模式下限制倾角衰减，确保未整理卡片始终保持明显歪斜视觉
      tiltRatio = Math.min(effectivePct / 100, 0.45);
    } else {
      effectivePct = Math.max(0, Math.min(100, Number(slider.value || 0)));
      tiltRatio = effectivePct / 100;
    }

    const existingChips = stage.querySelectorAll(".sponsor-chaos-chip");
    const canReuse = existingChips.length === count;
    const frag = canReuse ? null : document.createDocumentFragment();
    for (let i = 0; i < count; i++) {
      const chip = canReuse ? existingChips[i] : document.createElement("button");
      if (!canReuse) {
        chip.type = "button";
        chip.dataset.chipIndex = String(i);
      }
      const sorted = isCustomMode
        ? customCleanChips.has(i)
        : getSliderSortedFlag(effectivePct, i, count);
      if (!isCustomMode && sorted) cleanCount++;
      const angle = sorted ? 0 : Math.round((i % 2 === 0 ? -1 : 1) * (7 - tiltRatio * 6));
      const shiftY = sorted ? 0 : Math.round(((i % 3) - 1) * (3 - tiltRatio * 3));
      chip.className = "sponsor-chaos-chip" + (sorted ? " is-clean" : "");
      chip.setAttribute("aria-pressed", sorted ? "true" : "false");
      chip.style.transform = `rotate(${angle}deg) translateY(${shiftY}px)`;
      chip.textContent = sorted
        ? cleanList[i] || messyList[i] || ""
        : messyList[i] || cleanList[i] || "";
      if (frag) frag.appendChild(chip);
    }
    if (frag) stage.replaceChildren(frag);

    const isDone = count > 0 && cleanCount >= count;
    status.textContent = isDone ? t("sponsor_tidy_done") : t("sponsor_tidy_pct", { pct: effectivePct });
    status.classList.toggle("is-done", isDone);
  }

  function wireQrCardImage(imgEl, placeholderEl, titleKey, eagerLoad) {
    if (!imgEl || !placeholderEl) return;

    const showImg = () => {
      imgEl.classList.remove("hidden");
      placeholderEl.classList.add("hidden");
    };
    const showPlaceholder = () => {
      imgEl.classList.add("hidden");
      placeholderEl.classList.remove("hidden");
    };

    imgEl.addEventListener("load", showImg);
    imgEl.addEventListener("error", showPlaceholder);
    imgEl.addEventListener("click", () => {
      if (!imgEl.classList.contains("hidden") && imgEl.src) {
        openQrInLightbox(imgEl.src, titleKey);
      }
    });

    if (eagerLoad && imgEl.dataset && imgEl.dataset.qrSrc && !imgEl.getAttribute("src")) {
      imgEl.src = imgEl.dataset.qrSrc;
    }

    if (imgEl.getAttribute("src") && imgEl.complete) {
      if (imgEl.naturalWidth > 0) showImg();
      else showPlaceholder();
    }
  }

  /** 初始化趣味书签治愈滑块与双通道赞赏明信片 */
  function initSponsorTab() {
    wireQrCardImage(
      document.getElementById("afdianQrImg"),
      document.getElementById("afdianQrPlaceholder"),
      "sponsor_afdian_title",
      true
    );
    wireQrCardImage(
      document.getElementById("itchQrImg"),
      document.getElementById("itchQrPlaceholder"),
      "sponsor_itch_title",
      true
    );

    const links = MarkFlowEngine.SPONSOR_LINKS || {};
    const afdianBtn = document.getElementById("linkSponsorAfdian");
    if (afdianBtn && links.afdianUrl) afdianBtn.href = links.afdianUrl;
    const itchBtn = document.getElementById("linkSponsorItch");
    if (itchBtn && links.itchUrl) itchBtn.href = links.itchUrl;
    const ghBtn = document.getElementById("linkSponsorGithubStar");
    if (ghBtn && links.githubUrl) ghBtn.href = links.githubUrl;

    const slider = document.getElementById("sponsorTidySlider");
    const stage = document.getElementById("sponsorChaosStage");
    const poleMessy = document.getElementById("sponsorPoleMessy");
    const poleClean = document.getElementById("sponsorPoleClean");

    if (slider) {
      slider.addEventListener("input", () => {
        customCleanChips = null;
        refreshSponsorChaosToy();
      });
    }
    if (poleMessy) {
      poleMessy.addEventListener("click", () => {
        customCleanChips = null;
        if (slider) slider.value = "0";
        refreshSponsorChaosToy();
      });
    }
    if (poleClean) {
      poleClean.addEventListener("click", () => {
        customCleanChips = null;
        if (slider) slider.value = "100";
        refreshSponsorChaosToy();
      });
    }
    if (stage) {
      stage.addEventListener("click", e => {
        const chipBtn = e.target.closest(".sponsor-chaos-chip");
        if (!chipBtn) return;
        const idx = Number(chipBtn.dataset.chipIndex);
        const { count } = getChaosLists();
        if (!Number.isInteger(idx) || idx < 0 || idx >= count) return;

        if (customCleanChips === null) {
          const curPct = slider ? Math.max(0, Math.min(100, Number(slider.value || 0))) : 0;
          customCleanChips = snapshotCurrentCleanSet(curPct, count);
        }
        if (customCleanChips.has(idx)) {
          customCleanChips.delete(idx);
        } else {
          customCleanChips.add(idx);
        }
        if (slider && count > 0) {
          slider.value = String(Math.round((customCleanChips.size / count) * 100));
        }
        refreshSponsorChaosToy();
      });
    }
    refreshSponsorChaosToy();
  }

  ctx.initPreferencesTab = initPreferencesTab;
  ctx.refreshMemoryCountLabel = refreshMemoryCountLabel;
  ctx.initSponsorTab = initSponsorTab;
  ctx.refreshSponsorDynamicI18n = refreshSponsorChaosToy;
})(window);
