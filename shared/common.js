/* ==========================================================================
   中学校技術科 学習ポータル＆シミュレーター群 共通スクリプト
   - OS設定（prefers-color-scheme）連動 ＋ 手動ライト／ダーク切替
   - localStorage（tech-portal-theme-mode）でポータル・全アプリ間を自動連動
   - 共通ヘルプモーダルの開閉制御（クリック / 背景タップ / Escapeキー）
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
     DOM構築後のイベントバインド
     ------------------------------------------------------------------------ */
  function bindCommonUI() {
    updateThemeToggleButtons();

    document.querySelectorAll('[data-theme-toggle]').forEach((btn) => {
      if (btn.dataset.commonBound === '1') return;
      btn.dataset.commonBound = '1';
      btn.addEventListener('click', cycleThemeMode);
    });

    document.querySelectorAll('[data-open-help]').forEach((btn) => {
      if (btn.dataset.commonBound === '1') return;
      btn.dataset.commonBound = '1';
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
  };
})();
