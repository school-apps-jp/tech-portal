/* ==========================================================================
   中学校技術科 学習ポータル＆シミュレーター群 共通スクリプト
   - OS設定（prefers-color-scheme）連動 ＋ 手動ライト／ダーク切替
   - localStorage（tech-portal-theme-mode）でポータル・全アプリ間を自動連動
   - 共通ヘルプモーダルの開閉制御（クリック / 背景タップ / Escapeキー）
   - 共通ヘッダー「学習記録」ボタン連携（TechCert.openModal() 呼び出し）
   - ポータル⇔各アプリ間のクエリパラメータ自動引き継ぎ（?formUrl=... / ?formId=...&entryCert=... 等）
   ========================================================================== */

(function () {
  'use strict';

  const THEME_STORAGE_KEY = 'tech-portal-theme-mode';
  const THEME_MODES = ['system', 'light', 'dark'];

  const THEME_META = {
    system: {
      label: '自動',
      icon: 'brightness_auto',
      ariaLabel: '表示テーマを切り替え（現在：自動・端末設定に連動）',
    },
    light: {
      label: 'ライト',
      icon: 'light_mode',
      ariaLabel: '表示テーマを切り替え（現在：ライトモード）',
    },
    dark: {
      label: 'ダーク',
      icon: 'dark_mode',
      ariaLabel: '表示テーマを切り替え（現在：ダークモード）',
    },
  };

  const darkMediaQuery =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;

  let currentThemeMode = loadSavedThemeMode();
  let lastHelpTriggerEl = null;
  const helpCloseListeners = [];

  function loadSavedThemeMode() {
    try {
      const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (THEME_MODES.includes(saved)) {
        return saved;
      }
    } catch (e) {
      // ストレージ利用不可環境では既定値を使用
    }
    return 'system';
  }

  function saveThemeMode(mode) {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, mode);
    } catch (e) {
      // ストレージ書き込み不可環境でも継続
    }
  }

  function resolveIsDark(mode) {
    if (mode === 'dark') return true;
    if (mode === 'light') return false;
    return Boolean(darkMediaQuery && darkMediaQuery.matches);
  }

  function updateThemeToggleButtons() {
    const meta = THEME_META[currentThemeMode] || THEME_META.system;
    document.querySelectorAll('[data-theme-toggle]').forEach((btn) => {
      btn.setAttribute('aria-label', meta.ariaLabel);
      btn.setAttribute('title', '表示テーマ切替（自動 / ライト / ダーク）');

      const iconEl = btn.querySelector('[data-theme-icon]');
      const labelEl = btn.querySelector('[data-theme-label]');
      if (iconEl) iconEl.textContent = meta.icon;
      if (labelEl) labelEl.textContent = meta.label;
    });
  }

  function applyTheme(mode, shouldPersist) {
    if (THEME_MODES.includes(mode)) {
      currentThemeMode = mode;
    }
    const isDark = resolveIsDark(currentThemeMode);

    document.documentElement.classList.toggle('dark', isDark);
    document.documentElement.setAttribute('data-color-mode', isDark ? 'dark' : 'light');

    if (shouldPersist) {
      saveThemeMode(currentThemeMode);
    }

    updateThemeToggleButtons();

    try {
      document.dispatchEvent(
        new CustomEvent('techportal:themechange', {
          detail: { mode: currentThemeMode, isDark },
        })
      );
    } catch (e) {
      // CustomEvent非対応時の保護
    }
  }

  function cycleThemeMode() {
    const idx = THEME_MODES.indexOf(currentThemeMode);
    const nextMode = THEME_MODES[(idx + 1) % THEME_MODES.length];
    applyTheme(nextMode, true);
  }

  /* ------------------------------------------------------------------------
     共通ヘルプモーダル制御
     ------------------------------------------------------------------------ */
  function getHelpModal(targetId) {
    return document.getElementById(targetId || 'commonHelpModal');
  }

  function openHelpModal(targetId, triggerEl) {
    const modal = getHelpModal(targetId);
    if (!modal) return;
    lastHelpTriggerEl = triggerEl || document.activeElement || null;
    modal.classList.add('is-open');
    modal.setAttribute('aria-hidden', 'false');
    document.body.classList.add('common-modal-open');

    const closeBtn = modal.querySelector('[data-close-help]');
    if (closeBtn && typeof closeBtn.focus === 'function') {
      closeBtn.focus();
    }
  }

  function closeHelpModal(targetId) {
    const modal = getHelpModal(targetId);
    if (!modal || !modal.classList.contains('is-open')) return;
    modal.classList.remove('is-open');
    modal.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('common-modal-open');

    helpCloseListeners.forEach((fn) => {
      try {
        fn(modal.id);
      } catch (e) {
        // コールバック内エラーの隔離
      }
    });

    if (lastHelpTriggerEl && typeof lastHelpTriggerEl.focus === 'function') {
      lastHelpTriggerEl.focus();
      lastHelpTriggerEl = null;
    }
  }

  function onHelpClose(fn) {
    if (typeof fn === 'function') {
      helpCloseListeners.push(fn);
    }
  }

  /* ------------------------------------------------------------------------
     初期テーマ即時適用（描画時のちらつき防止）
     ------------------------------------------------------------------------ */
  applyTheme(currentThemeMode, false);

  if (darkMediaQuery) {
    const handleMediaChange = () => {
      if (currentThemeMode === 'system') {
        applyTheme('system', false);
      }
    };
    if (typeof darkMediaQuery.addEventListener === 'function') {
      darkMediaQuery.addEventListener('change', handleMediaChange);
    } else if (typeof darkMediaQuery.addListener === 'function') {
      darkMediaQuery.addListener(handleMediaChange);
    }
  }

  // 別タブでテーマ変更された場合も即座に同期
  window.addEventListener('storage', (event) => {
    if (event.key === THEME_STORAGE_KEY && THEME_MODES.includes(event.newValue)) {
      applyTheme(event.newValue, false);
    }
  });

  /* ------------------------------------------------------------------------
     クエリパラメータ自動引き継ぎ（ポータル ⇔ 各アプリ相対リンク）
     ------------------------------------------------------------------------ */
  function isInternalPropagatableHref(href) {
    if (typeof href !== 'string') return false;
    const trimmed = href.trim();
    if (!trimmed || trimmed.startsWith('#')) return false;
    if (/^(https?:|mailto:|tel:|javascript:|data:|\/)/i.test(trimmed)) return false;
    return /^(\.\/)?apps\//i.test(trimmed) || /^\.\.\/(\.\.\/)?(index\.html)?([?#]|$)/i.test(trimmed);
  }

  function decorateRelativeLink(href, searchStr) {
    const rawSearch = typeof searchStr === 'string' ? searchStr : window.location.search || '';
    if (!rawSearch || rawSearch === '?') return href;
    if (!isInternalPropagatableHref(href)) return href;

    try {
      const currentParams = new URLSearchParams(rawSearch);
      const entries = Array.from(currentParams.entries());
      if (entries.length === 0) return href;

      const hashIdx = href.indexOf('#');
      const beforeHash = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
      const hashPart = hashIdx >= 0 ? href.slice(hashIdx) : '';

      const queryIdx = beforeHash.indexOf('?');
      const pathPart = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
      const existingQuery = queryIdx >= 0 ? beforeHash.slice(queryIdx + 1) : '';

      const merged = new URLSearchParams(existingQuery);
      entries.forEach(([key, val]) => {
        if (!merged.has(key)) {
          merged.set(key, val);
        }
      });

      const mergedStr = merged.toString();
      return mergedStr ? `${pathPart}?${mergedStr}${hashPart}` : `${pathPart}${hashPart}`;
    } catch (e) {
      return href;
    }
  }

  function syncAppLinks(root) {
    const searchStr = window.location.search || '';
    if (!searchStr || searchStr === '?') return;

    const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
    const anchors = [];

    if (scope instanceof HTMLAnchorElement) {
      anchors.push(scope);
    }
    scope.querySelectorAll('a[href]').forEach((a) => anchors.push(a));

    anchors.forEach((anchor) => {
      const rawHref = anchor.getAttribute('href');
      if (!rawHref) return;
      const shouldCarry =
        isInternalPropagatableHref(rawHref) || anchor.classList.contains('header-back-link');
      if (!shouldCarry) return;

      const nextHref = decorateRelativeLink(rawHref, searchStr);
      if (nextHref && nextHref !== rawHref) {
        anchor.setAttribute('href', nextHref);
      }
    });
  }

  let queryPropagationStarted = false;

  function startQueryParamPropagation() {
    if (queryPropagationStarted) return;
    queryPropagationStarted = true;

    const searchStr = window.location.search || '';
    if (!searchStr || searchStr === '?') return;

    syncAppLinks(document);

    // ポータルのタブ切替や検索で動的生成されるアプリカードリンクにも自動追従
    if (typeof window.MutationObserver === 'function' && document.body) {
      const observer = new MutationObserver((mutations) => {
        mutations.forEach((mutation) => {
          mutation.addedNodes.forEach((node) => {
            if (node && node.nodeType === 1) {
              syncAppLinks(node);
            }
          });
        });
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }

    // クリック直前のフォールバック保護
    const ensureOnNavigate = (event) => {
      const target = event.target && event.target.closest ? event.target.closest('a[href]') : null;
      if (!target) return;
      const rawHref = target.getAttribute('href');
      if (rawHref && (isInternalPropagatableHref(rawHref) || target.classList.contains('header-back-link'))) {
        const nextHref = decorateRelativeLink(rawHref, window.location.search || '');
        if (nextHref && nextHref !== rawHref) {
          target.setAttribute('href', nextHref);
        }
      }
    };
    document.addEventListener('click', ensureOnNavigate, true);
    document.addEventListener('auxclick', ensureOnNavigate, true);
  }

  /* ------------------------------------------------------------------------
     共通ヘッダー「学習記録」ボタン連携
     ------------------------------------------------------------------------ */
  function bindCertButtons(root) {
    const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
    scope.querySelectorAll('[data-open-cert]').forEach((btn) => {
      if (btn.dataset.commonCertBound === '1') return;
      btn.dataset.commonCertBound = '1';
      btn.addEventListener('click', () => {
        if (window.TechCert && typeof window.TechCert.openModal === 'function') {
          window.TechCert.openModal(btn);
        }
      });
    });
  }

  function ensureCertButton(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const labelText = typeof opts.label === 'string' && opts.label.trim() ? opts.label.trim() : '学習記録';
    const iconName = typeof opts.icon === 'string' && opts.icon.trim() ? opts.icon.trim() : 'assignment_turned_in';
    const needsFyUpdate = Boolean(opts.needsFyUpdate);

    const utils = document.querySelector('.header-utils');
    if (!utils) return null;

    let btn = utils.querySelector('[data-open-cert]');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'header-btn header-btn-cert';
      btn.setAttribute('data-open-cert', '');
      btn.setAttribute('aria-label', '学習記録・証明書を開く');

      const iconSpan = document.createElement('span');
      iconSpan.className = 'material-symbols-rounded ms-icon';
      iconSpan.setAttribute('aria-hidden', 'true');
      iconSpan.textContent = iconName;

      const labelSpan = document.createElement('span');
      labelSpan.textContent = labelText;

      const dotSpan = document.createElement('span');
      dotSpan.className = 'cert-header-dot';
      dotSpan.setAttribute('data-cert-fy-dot', '');
      dotSpan.setAttribute('aria-hidden', 'true');

      btn.appendChild(iconSpan);
      btn.appendChild(labelSpan);
      btn.appendChild(dotSpan);

      const helpBtn = utils.querySelector('[data-open-help]');
      if (helpBtn) {
        utils.insertBefore(btn, helpBtn);
      } else {
        utils.insertBefore(btn, utils.firstChild);
      }
    } else if (!btn.querySelector('[data-cert-fy-dot]')) {
      const dot = document.createElement('span');
      dot.className = 'cert-header-dot';
      dot.setAttribute('data-cert-fy-dot', '');
      dot.setAttribute('aria-hidden', 'true');
      btn.appendChild(dot);
    }

    btn.classList.toggle('has-fy-notice', needsFyUpdate);
    bindCertButtons(utils);
    return btn;
  }

  /* ------------------------------------------------------------------------
     DOM構築後のイベントバインド
     ------------------------------------------------------------------------ */
  function bindCommonUI() {
    updateThemeToggleButtons();
    bindCertButtons(document);
    startQueryParamPropagation();

    document.querySelectorAll('[data-theme-toggle]').forEach((btn) => {
      if (btn.dataset.commonBound === '1') return;
      btn.dataset.commonBound = '1';
      btn.addEventListener('click', cycleThemeMode);
    });

    document.querySelectorAll('[data-open-help]').forEach((btn) => {
      if (btn.dataset.commonBound === '1') return;
      btn.dataset.commonBound = '1';
      if (!btn.getAttribute('title')) {
        btn.setAttribute('title', btn.getAttribute('aria-label') || '使い方');
      }
      btn.addEventListener('click', () => {
        openHelpModal(btn.dataset.helpTarget || 'commonHelpModal', btn);
      });
    });

    document.querySelectorAll('[data-close-help]').forEach((btn) => {
      if (btn.dataset.commonBound === '1') return;
      btn.dataset.commonBound = '1';
      btn.addEventListener('click', () => {
        const backdrop = btn.closest('.common-modal-backdrop');
        closeHelpModal(backdrop ? backdrop.id : 'commonHelpModal');
      });
    });

    document.querySelectorAll('.common-modal-backdrop').forEach((backdrop) => {
      if (backdrop.dataset.commonBound === '1') return;
      backdrop.dataset.commonBound = '1';
      backdrop.addEventListener('click', (event) => {
        if (event.target === backdrop) {
          closeHelpModal(backdrop.id);
        }
      });
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        const openModal = document.querySelector('.common-modal-backdrop.is-open');
        if (openModal) {
          closeHelpModal(openModal.id);
        }
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindCommonUI);
  } else {
    bindCommonUI();
  }

  window.TechPortalCommon = {
    STORAGE_THEME_KEY: THEME_STORAGE_KEY,
    getThemeMode: () => currentThemeMode,
    setThemeMode: (mode) => applyTheme(mode, true),
    cycleThemeMode,
    isDark: () => resolveIsDark(currentThemeMode),
    openHelpModal,
    closeHelpModal,
    onHelpClose,
    bindCertButtons,
    ensureCertButton,
    decorateRelativeLink,
    syncAppLinks,
  };
})();
