/* ==========================================================================
   中学校技術科 学習ポータル＆シミュレーター群
   学習記録・提出用証明書モジュール（shared/cert-manager.js）
   - サーバーレス構成（localStorage 2層保存：共通プロフィール＋アプリ別記録）
   - 共通ヘッダー .header-utils 統合・ライト／ダークモード連動（Shadow DOM不使用）
   - 1行証明書フォーマット（v1）および 12桁位置重み付き署名（JS・Excel完全互換）
   - 記録復元（バックアップ読込）・実活動時間計測・年度更新案内・フォーム連携
   ========================================================================== */

(function () {
  'use strict';

  /* ------------------------------------------------------------------------
     1. 定数定義
     ------------------------------------------------------------------------ */
  const STORAGE_PROFILE_KEY = 'tech_cert_profile_v1';
  const STORAGE_RECORD_PREFIX = 'tech_cert_record_v1_';

  const CERT_HEADER = '[TECH-CERT] v1';
  const SECRET_SALT_1 = 4827193;
  const SECRET_SALT_2 = 6962137;

  const RANK_ORDER = ['SSS', 'SS', 'S', 'A', 'B', 'C', 'D', 'E'];
  const ID_CHARSET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

  const ACTIVE_IDLE_LIMIT_MS = 60000;
  const ACTIVE_SAVE_INTERVAL_SEC = 10;

  /* ------------------------------------------------------------------------
     2. 内部状態
     ------------------------------------------------------------------------ */
  const state = {
    initialized: false,
    config: {
      appId: '',
      appName: '',
      isPortal: false,
      taskLabels: {},
    },
    profile: null,
    record: null,
    lastActivityMs: Date.now(),
    unsavedActiveSec: 0,
    activityTimerId: null,
    activityListenersBound: false,
    modalEl: null,
    activeTab: 'record',
    lastTriggerEl: null,
    pendingUserChange: null,
    copyFeedbackToken: 0,
    statusMessage: null,
  };

  /* ------------------------------------------------------------------------
     3. 基本ユーティリティ（年度・ID生成・サニタイズ・日時整形）
     ------------------------------------------------------------------------ */
  function getCurrentFiscalYear(dateObj) {
    const d = dateObj instanceof Date ? dateObj : new Date();
    const year = d.getFullYear();
    const month = d.getMonth() + 1;
    return month >= 4 ? year : year - 1;
  }

  function generateShortId(length) {
    const len = typeof length === 'number' && length > 0 ? length : 6;
    let out = '';
    if (typeof window.crypto !== 'undefined' && typeof window.crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(len);
      window.crypto.getRandomValues(bytes);
      for (let i = 0; i < len; i++) {
        out += ID_CHARSET.charAt(bytes[i] % ID_CHARSET.length);
      }
      return out;
    }
    for (let i = 0; i < len; i++) {
      out += ID_CHARSET.charAt(Math.floor(Math.random() * ID_CHARSET.length));
    }
    return out;
  }

  /**
   * 署名計算および出力前のサニタイズ処理
   * - 区切り文字 | : , ( ) [ ] を除去
   * - 制御文字（改行・タブ等）を除去
   * - サロゲートペア（UTF-16 で2文字扱いになる絵文字・拡張漢字等）を除去
   *   → JS の charCodeAt() と Excel の UNICODE() の完全一致を保証
   */
  function sanitizeField(input) {
    if (input === null || input === undefined) return '';
    return String(input)
      .replace(/[\uD800-\uDFFF]/g, '')
      .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
      .replace(/[|:,()\[\]]/g, '')
      .trim();
  }

  function sanitizeUserPart(input) {
    const normalized = String(input === null || input === undefined ? '' : input).normalize('NFKC');
    return sanitizeField(normalized).replace(/[\s\-ー－]+/g, '');
  }

  function escapeHtml(str) {
    return String(str === null || str === undefined ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatIsoLocalDateTime(dateObj) {
    const d = dateObj instanceof Date ? dateObj : new Date();
    const pad2 = (n) => String(n).padStart(2, '0');
    return (
      d.getFullYear() +
      '-' +
      pad2(d.getMonth() + 1) +
      '-' +
      pad2(d.getDate()) +
      'T' +
      pad2(d.getHours()) +
      ':' +
      pad2(d.getMinutes()) +
      ':' +
      pad2(d.getSeconds())
    );
  }

  function formatDurationJa(totalSeconds) {
    const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const hours = Math.floor(sec / 3600);
    const mins = Math.floor((sec % 3600) / 60);
    const remSec = sec % 60;
    if (hours > 0) {
      return `${hours}時間${mins}分${remSec}秒`;
    }
    if (mins > 0) {
      return `${mins}分${remSec}秒`;
    }
    return `${remSec}秒`;
  }

  function formatNumberCompact(num) {
    const rounded = Math.round(num * 1000) / 1000;
    return String(rounded);
  }

  /* ------------------------------------------------------------------------
     4. 12桁署名アルゴリズム（JS・HTMLチェッカー・古いExcel 完全互換）
     ------------------------------------------------------------------------ */
  function computeSignature(payload) {
    const s = String(payload || '');
    const L = s.length;
    let sum1 = 0;
    let sum2 = 0;

    for (let i = 0; i < L; i++) {
      const pos = i + 1;
      const code = s.charCodeAt(i);
      sum1 += code * (pos * 37 + 13);
      sum2 += (code + pos * 11) * (((pos * pos * 17 + pos * 53 + 29) % 9973) + 1);
    }

    const h1 = (sum1 + L * 7919 + SECRET_SALT_1) % 99999989;
    const h2 = (sum2 + L * 6151 + SECRET_SALT_2) % 99999937;

    return String(h1).padStart(8, '0') + String(h2 % 10000).padStart(4, '0');
  }

  /* ------------------------------------------------------------------------
     5. ストレージ管理（localStorage 2層構造）
     ------------------------------------------------------------------------ */
  function safeStorageGet(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  function safeStorageSet(key, value) {
    try {
      window.localStorage.setItem(key, value);
      return true;
    } catch (e) {
      return false;
    }
  }

  function safeStorageRemove(key) {
    try {
      window.localStorage.removeItem(key);
      return true;
    } catch (e) {
      return false;
    }
  }

  function createDefaultProfile() {
    return {
      fy: getCurrentFiscalYear(),
      grade: '',
      cls: '',
      num: '',
      name: '',
      devId: generateShortId(6),
    };
  }

  function loadProfile() {
    const raw = safeStorageGet(STORAGE_PROFILE_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          const devId =
            typeof parsed.devId === 'string' && /^[A-Z0-9]{6}$/.test(parsed.devId)
              ? parsed.devId
              : generateShortId(6);
          const profile = {
            fy: Number.isFinite(Number(parsed.fy)) ? Number(parsed.fy) : getCurrentFiscalYear(),
            grade: sanitizeUserPart(parsed.grade || ''),
            cls: sanitizeUserPart(parsed.cls || ''),
            num: sanitizeUserPart(parsed.num || ''),
            name: sanitizeField(parsed.name || ''),
            devId,
          };
          if (devId !== parsed.devId) {
            saveProfile(profile);
          }
          return profile;
        }
      } catch (e) {
        // 破損データ時は再生成
      }
    }
    const created = createDefaultProfile();
    saveProfile(created);
    return created;
  }

  function saveProfile(profile) {
    safeStorageSet(STORAGE_PROFILE_KEY, JSON.stringify(profile));
  }

  function isProfileComplete(profile) {
    return Boolean(profile && profile.grade && profile.cls && profile.num);
  }

  function getUserKey(profile) {
    if (!isProfileComplete(profile)) return '';
    return `${profile.grade}-${profile.cls}-${profile.num}`;
  }

  function needsFiscalYearUpdate(profile) {
    if (!profile) return false;
    const currentFy = getCurrentFiscalYear();
    return isProfileComplete(profile) && Number(profile.fy) < currentFy;
  }

  function getRecordStorageKey(appId) {
    return STORAGE_RECORD_PREFIX + sanitizeField(appId);
  }

  function createDefaultRecord() {
    return {
      fy: getCurrentFiscalYear(),
      origId: generateShortId(6),
      rstCount: 0,
      activeSec: 0,
      totalTries: 0,
      tasks: {},
    };
  }

  function loadRecord(appId) {
    const currentFy = getCurrentFiscalYear();
    const key = getRecordStorageKey(appId);
    const raw = safeStorageGet(key);

    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && Number(parsed.fy) === currentFy) {
          const origId =
            typeof parsed.origId === 'string' && /^[A-Z0-9]{6}$/.test(parsed.origId)
              ? parsed.origId
              : generateShortId(6);
          const record = {
            fy: currentFy,
            origId,
            rstCount: Math.max(0, Math.floor(Number(parsed.rstCount) || 0)),
            activeSec: Math.max(0, Math.floor(Number(parsed.activeSec) || 0)),
            totalTries: Math.max(0, Math.floor(Number(parsed.totalTries) || 0)),
            tasks: parsed.tasks && typeof parsed.tasks === 'object' ? parsed.tasks : {},
          };
          return record;
        }
      } catch (e) {
        // 破損データ時は新規作成
      }
    }

    const fresh = createDefaultRecord();
    saveRecord(appId, fresh);
    return fresh;
  }

  function saveRecord(appId, record) {
    if (!appId || !record) return;
    safeStorageSet(getRecordStorageKey(appId), JSON.stringify(record));
  }

  function resetAllAppRecordsForNewUser() {
    try {
      const keysToRemove = [];
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (k && k.startsWith(STORAGE_RECORD_PREFIX)) {
          keysToRemove.push(k);
        }
      }
      keysToRemove.forEach((k) => safeStorageRemove(k));
    } catch (e) {
      // localStorage列挙不可時は現在アプリのみリセット
      if (state.config.appId) {
        safeStorageRemove(getRecordStorageKey(state.config.appId));
      }
    }

    if (!state.config.isPortal && state.config.appId) {
      state.record = createDefaultRecord();
      state.unsavedActiveSec = 0;
      saveRecord(state.config.appId, state.record);
    }
  }

  function listStoredAppRecordsSummary() {
    const currentFy = getCurrentFiscalYear();
    const list = [];
    try {
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (!k || !k.startsWith(STORAGE_RECORD_PREFIX)) continue;
        const appId = k.slice(STORAGE_RECORD_PREFIX.length);
        if (!appId || appId === 'portal') continue;
        const raw = safeStorageGet(k);
        if (!raw) continue;
        try {
          const rec = JSON.parse(raw);
          if (!rec || Number(rec.fy) !== currentFy) continue;
          const taskCount = rec.tasks && typeof rec.tasks === 'object' ? Object.keys(rec.tasks).length : 0;
          if (taskCount === 0 && (!rec.activeSec || rec.activeSec === 0) && (!rec.totalTries || rec.totalTries === 0)) {
            continue;
          }
          list.push({
            appId,
            activeSec: Math.max(0, Math.floor(Number(rec.activeSec) || 0)),
            totalTries: Math.max(0, Math.floor(Number(rec.totalTries) || 0)),
            taskCount,
            rstCount: Math.max(0, Math.floor(Number(rec.rstCount) || 0)),
          });
        } catch (e) {
          // 無効データは無視
        }
      }
    } catch (e) {
      return [];
    }
    list.sort((a, b) => a.appId.localeCompare(b.appId));
    return list;
  }

  /* ------------------------------------------------------------------------
     6. 実活動時間（activeSec）計測
     ------------------------------------------------------------------------ */
  function markUserActivity() {
    state.lastActivityMs = Date.now();
  }

  function flushActiveTime() {
    if (!state.initialized || state.config.isPortal || !state.record) return;
    if (state.unsavedActiveSec > 0) {
      state.unsavedActiveSec = 0;
      saveRecord(state.config.appId, state.record);
    }
  }

  function startActivityTracking() {
    if (state.config.isPortal) return;

    if (!state.activityListenersBound) {
      state.activityListenersBound = true;
      const activityEvents = ['click', 'pointerdown', 'pointermove', 'touchstart', 'keydown', 'wheel', 'input'];
      activityEvents.forEach((evtName) => {
        window.addEventListener(evtName, markUserActivity, { passive: true });
      });

      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          markUserActivity();
        } else {
          flushActiveTime();
        }
      });

      window.addEventListener('pagehide', flushActiveTime);
      window.addEventListener('beforeunload', flushActiveTime);
    }

    if (state.activityTimerId === null) {
      state.activityTimerId = window.setInterval(() => {
        if (!state.initialized || state.config.isPortal || !state.record) return;
        const isVisible = document.visibilityState === 'visible';
        const isRecentlyActive = Date.now() - state.lastActivityMs <= ACTIVE_IDLE_LIMIT_MS;

        if (isVisible && isRecentlyActive) {
          state.record.activeSec += 1;
          state.unsavedActiveSec += 1;

          if (state.unsavedActiveSec >= ACTIVE_SAVE_INTERVAL_SEC) {
            state.unsavedActiveSec = 0;
            saveRecord(state.config.appId, state.record);
          }

          updateLiveTimeInModal();
        }
      }, 1000);
    }
  }

  function updateLiveTimeInModal() {
    if (!state.modalEl || !state.modalEl.classList.contains('is-open')) return;
    const timeEl = state.modalEl.querySelector('[data-cert-live-time]');
    if (timeEl && state.record) {
      timeEl.textContent = formatDurationJa(state.record.activeSec);
    }
  }

  /* ------------------------------------------------------------------------
     7. 課題記録ロジック（ランク制・数値制・タイム/誤差制・完了フラグ制）
     ------------------------------------------------------------------------ */
  function detectTaskEntry(value, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const lowerIsBetter = Boolean(opts.lowerIsBetter);
    const unit = typeof opts.unit === 'string' ? sanitizeField(opts.unit) : '';

    if (value === true || value === 'DONE' || opts.type === 'done') {
      return { type: 'done', best: 'DONE', lowerIsBetter: false, unit: '' };
    }

    if (typeof value === 'string') {
      const upper = sanitizeField(value).toUpperCase();
      if (RANK_ORDER.includes(upper) || opts.type === 'rank') {
        return { type: 'rank', best: upper, lowerIsBetter: false, unit: '' };
      }
      const asNum = Number(value);
      if (value.trim() !== '' && Number.isFinite(asNum)) {
        return { type: 'number', best: asNum, lowerIsBetter, unit };
      }
      return { type: 'done', best: 'DONE', lowerIsBetter: false, unit: '' };
    }

    if (typeof value === 'number' && Number.isFinite(value)) {
      return { type: 'number', best: value, lowerIsBetter, unit };
    }

    return { type: 'done', best: 'DONE', lowerIsBetter: false, unit: '' };
  }

  function shouldUpdateBest(existingTask, incomingEntry) {
    if (!existingTask || existingTask.best === undefined || existingTask.best === null || existingTask.best === '') {
      return true;
    }

    if (incomingEntry.type === 'done') {
      return existingTask.best !== 'DONE';
    }

    if (incomingEntry.type === 'rank') {
      const prevIdx = RANK_ORDER.indexOf(String(existingTask.best).toUpperCase());
      const nextIdx = RANK_ORDER.indexOf(String(incomingEntry.best).toUpperCase());
      if (nextIdx === -1) return false;
      if (prevIdx === -1) return true;
      return nextIdx < prevIdx;
    }

    if (incomingEntry.type === 'number') {
      const prevNum = Number(existingTask.best);
      const nextNum = Number(incomingEntry.best);
      if (!Number.isFinite(nextNum)) return false;
      if (!Number.isFinite(prevNum)) return true;
      // 復元後の再挑戦時も必ず今回の options.lowerIsBetter を基準に比較する
      return incomingEntry.lowerIsBetter ? nextNum < prevNum : nextNum > prevNum;
    }

    return false;
  }

  function recordTask(taskId, value, options) {
    if (!state.initialized) {
      console.warn('TechCert.init() が呼び出される前に TechCert.record() が実行されました。');
      return;
    }
    if (state.config.isPortal || !state.record) return;

    const safeTaskId = sanitizeField(taskId);
    if (!safeTaskId) return;

    markUserActivity();

    const incoming = detectTaskEntry(value, options);
    const existing = state.record.tasks[safeTaskId];

    if (!existing) {
      state.record.tasks[safeTaskId] = {
        best: incoming.best,
        tries: 1,
        type: incoming.type,
        lowerIsBetter: incoming.lowerIsBetter,
        unit: incoming.unit,
      };
    } else {
      existing.tries = Math.max(0, Math.floor(Number(existing.tries) || 0)) + 1;
      existing.type = incoming.type;
      existing.lowerIsBetter = incoming.lowerIsBetter;
      if (incoming.unit) {
        existing.unit = incoming.unit;
      }
      if (shouldUpdateBest(existing, incoming)) {
        existing.best = incoming.best;
      }
    }

    state.record.totalTries = Math.max(0, Math.floor(Number(state.record.totalTries) || 0)) + 1;
    state.unsavedActiveSec = 0;
    saveRecord(state.config.appId, state.record);

    if (state.modalEl && state.modalEl.classList.contains('is-open')) {
      renderModalContent();
    }
  }

  /* ------------------------------------------------------------------------
     8. 証明書テキスト生成・検証・復元ロジック
     ------------------------------------------------------------------------ */
  function getOrderedTaskIds(tasksObj) {
    const labelKeys = Object.keys(state.config.taskLabels || {});
    const recordKeys = Object.keys(tasksObj || {});
    const ordered = [];

    labelKeys.forEach((k) => {
      if (Object.prototype.hasOwnProperty.call(tasksObj, k)) {
        ordered.push(k);
      }
    });

    const extras = recordKeys
      .filter((k) => !ordered.includes(k))
      .sort((a, b) => a.localeCompare(b, 'ja', { numeric: true }));

    return ordered.concat(extras);
  }

  function formatTaskValueForCert(task) {
    if (!task) return '';
    if (task.type === 'done' || task.best === 'DONE') {
      return 'DONE';
    }
    if (task.type === 'rank') {
      return sanitizeField(String(task.best).toUpperCase());
    }
    if (task.type === 'number' && Number.isFinite(Number(task.best))) {
      const numStr = formatNumberCompact(Number(task.best));
      const unitStr = sanitizeField(task.unit || '');
      return numStr + unitStr;
    }
    return sanitizeField(String(task.best));
  }

  function formatTaskValueForView(task) {
    if (!task) return '未実施';
    if (task.type === 'done' || task.best === 'DONE') {
      return '完了';
    }
    if (task.type === 'rank') {
      return `ランク ${sanitizeField(String(task.best).toUpperCase())}`;
    }
    if (task.type === 'number' && Number.isFinite(Number(task.best))) {
      const numStr = formatNumberCompact(Number(task.best));
      const unitStr = sanitizeField(task.unit || '');
      return `${numStr}${unitStr}`;
    }
    return sanitizeField(String(task.best));
  }

  function buildResField(tasksObj) {
    const ids = getOrderedTaskIds(tasksObj);
    if (ids.length === 0) return 'NONE';

    const parts = [];
    ids.forEach((id) => {
      const safeId = sanitizeField(id);
      const task = tasksObj[id];
      if (!safeId || !task) return;
      const valStr = formatTaskValueForCert(task);
      const tries = Math.max(0, Math.floor(Number(task.tries) || 0));
      if (valStr) {
        parts.push(`${safeId}:${valStr}(${tries})`);
      }
    });

    return parts.length > 0 ? parts.join(',') : 'NONE';
  }

  function buildCertificate(dateOverride) {
    if (!state.initialized || state.config.isPortal || !state.record || !state.profile) {
      return '';
    }
    if (!isProfileComplete(state.profile)) {
      return '';
    }

    flushActiveTime();

    const appId = sanitizeField(state.config.appId);
    const fy = getCurrentFiscalYear();
    const user = `${sanitizeUserPart(state.profile.grade)}-${sanitizeUserPart(state.profile.cls)}-${sanitizeUserPart(state.profile.num)}`;
    const safeName = sanitizeField(state.profile.name);
    const nameOut = safeName ? safeName : '-';
    const devId = sanitizeField(state.profile.devId);
    const origId = sanitizeField(state.record.origId);
    const rstCount = Math.max(0, Math.floor(Number(state.record.rstCount) || 0));
    const dateStr = formatIsoLocalDateTime(dateOverride instanceof Date ? dateOverride : new Date());
    const activeSec = Math.max(0, Math.floor(Number(state.record.activeSec) || 0));
    const totalTries = Math.max(0, Math.floor(Number(state.record.totalTries) || 0));
    const resStr = buildResField(state.record.tasks);

    const payload =
      `${CERT_HEADER} | APP:${appId} | FY:${fy} | USER:${user} | NAME:${nameOut}` +
      ` | DEV:${devId} | ORIG:${origId} | RST:${rstCount} | DATE:${dateStr}` +
      ` | TIME:${activeSec} | TRY:${totalTries} | RES:${resStr}`;

    const sig = computeSignature(payload);
    return `${payload} | SIG:${sig}`;
  }

  function parseResField(resText) {
    if (!resText || resText === 'NONE') {
      return { ok: true, tasks: {} };
    }

    const tasks = {};
    const items = resText.split(',');
    for (let i = 0; i < items.length; i++) {
      const item = items[i].trim();
      if (!item) continue;
      const match = item.match(/^([^:]+):(.+)\((\d+)\)$/);
      if (!match) {
        return { ok: false, error: '課題記録（RES）の形式が正しくありません。' };
      }

      const taskId = sanitizeField(match[1]);
      const rawVal = match[2];
      const tries = parseInt(match[3], 10);
      if (!taskId || !Number.isFinite(tries) || tries < 0) {
        return { ok: false, error: '課題記録（RES）の項目値が不正です。' };
      }

      if (rawVal === 'DONE') {
        tasks[taskId] = {
          best: 'DONE',
          tries,
          type: 'done',
          lowerIsBetter: false,
          unit: '',
        };
      } else if (RANK_ORDER.includes(rawVal)) {
        tasks[taskId] = {
          best: rawVal,
          tries,
          type: 'rank',
          lowerIsBetter: false,
          unit: '',
        };
      } else {
        const numMatch = rawVal.match(/^(-?\d+(?:\.\d+)?)(.*)$/);
        if (numMatch) {
          tasks[taskId] = {
            best: Number(numMatch[1]),
            tries,
            type: 'number',
            lowerIsBetter: false,
            unit: sanitizeField(numMatch[2] || ''),
          };
        } else {
          tasks[taskId] = {
            best: sanitizeField(rawVal),
            tries,
            type: 'done',
            lowerIsBetter: false,
            unit: '',
          };
        }
      }
    }

    return { ok: true, tasks };
  }

  function verifyCertificate(certText, expectedAppId, expectedFy) {
    const trimmed = String(certText || '').trim();
    if (!trimmed) {
      return { ok: false, error: '証明書テキストを入力してください。' };
    }

    if (!trimmed.startsWith(`${CERT_HEADER} | `)) {
      return { ok: false, error: '学習証明書の形式ではありません（先頭が [TECH-CERT] v1 で始まっていません）。' };
    }

    const sigMarker = ' | SIG:';
    const sigPos = trimmed.lastIndexOf(sigMarker);
    if (sigPos === -1) {
      return { ok: false, error: '署名情報（SIG）が見つかりません。全文をコピーできているか確認してください。' };
    }

    const payload = trimmed.slice(0, sigPos);
    const providedSig = trimmed.slice(sigPos + sigMarker.length);
    if (!/^\d{12}$/.test(providedSig)) {
      return { ok: false, error: '署名（SIG）の形式が正しくありません。末尾まで欠けずに貼り付けてください。' };
    }

    const expectedSig = computeSignature(payload);
    if (providedSig !== expectedSig) {
      return {
        ok: false,
        error: '署名が一致しません。証明書の一部が欠けているか、内容が変更されている可能性があります。',
      };
    }

    const segments = payload.split(' | ');
    if (segments[0] !== CERT_HEADER) {
      return { ok: false, error: '証明書のバージョン情報が不正です。' };
    }

    const fields = {};
    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i];
      const colonIdx = seg.indexOf(':');
      if (colonIdx <= 0) {
        return { ok: false, error: '証明書の項目区切りが破損しています。' };
      }
      const key = seg.slice(0, colonIdx);
      const val = seg.slice(colonIdx + 1);
      fields[key] = val;
    }

    const requiredKeys = ['APP', 'FY', 'USER', 'NAME', 'DEV', 'ORIG', 'RST', 'DATE', 'TIME', 'TRY', 'RES'];
    for (let i = 0; i < requiredKeys.length; i++) {
      if (typeof fields[requiredKeys[i]] !== 'string' || fields[requiredKeys[i]] === '') {
        return { ok: false, error: `必須項目（${requiredKeys[i]}）が不足しています。` };
      }
    }

    if (expectedAppId && fields.APP !== expectedAppId) {
      return {
        ok: false,
        error: `この証明書は別のアプリ（${fields.APP}）の記録です。該当するアプリ画面から復元してください。`,
      };
    }

    const certFy = Number(fields.FY);
    if (!Number.isInteger(certFy) || certFy < 2000 || certFy > 2999) {
      return { ok: false, error: '年度（FY）の値が不正です。' };
    }

    if (typeof expectedFy === 'number' && certFy !== expectedFy) {
      return {
        ok: false,
        error: `この証明書は ${certFy}年度の記録のため、現在年度（${expectedFy}年度）へは復元できません。`,
      };
    }

    const userParts = fields.USER.split('-');
    if (userParts.length !== 3 || !userParts[0] || !userParts[1] || !userParts[2]) {
      return { ok: false, error: '年・組・番号（USER）の形式が不正です。' };
    }

    const rstCount = Number(fields.RST);
    const activeSec = Number(fields.TIME);
    const totalTries = Number(fields.TRY);
    if (
      !Number.isInteger(rstCount) ||
      rstCount < 0 ||
      !Number.isInteger(activeSec) ||
      activeSec < 0 ||
      !Number.isInteger(totalTries) ||
      totalTries < 0
    ) {
      return { ok: false, error: '記録数値（RST / TIME / TRY）が不正です。' };
    }

    const parsedRes = parseResField(fields.RES);
    if (!parsedRes.ok) {
      return { ok: false, error: parsedRes.error };
    }

    return {
      ok: true,
      data: {
        appId: fields.APP,
        fy: certFy,
        grade: sanitizeUserPart(userParts[0]),
        cls: sanitizeUserPart(userParts[1]),
        num: sanitizeUserPart(userParts[2]),
        name: fields.NAME === '-' ? '' : sanitizeField(fields.NAME),
        devId: sanitizeField(fields.DEV),
        origId: sanitizeField(fields.ORIG),
        rstCount,
        date: fields.DATE,
        activeSec,
        totalTries,
        tasks: parsedRes.tasks,
        sig: providedSig,
      },
    };
  }

  function restoreFromCertificate(certText) {
    if (!state.initialized || state.config.isPortal) {
      return { ok: false, error: '各学習アプリの画面から記録を復元してください。' };
    }

    const currentFy = getCurrentFiscalYear();
    const result = verifyCertificate(certText, state.config.appId, currentFy);
    if (!result.ok) {
      return result;
    }

    const d = result.data;

    // 端末ID（devId）は現在の端末のものを維持し、プロフィールを復元
    state.profile = {
      fy: currentFy,
      grade: d.grade,
      cls: d.cls,
      num: d.num,
      name: d.name,
      devId: state.profile && state.profile.devId ? state.profile.devId : generateShortId(6),
    };
    saveProfile(state.profile);

    // 記録を復元し、ORIG を引き継ぎ、RST を +1 する
    state.record = {
      fy: currentFy,
      origId: d.origId,
      rstCount: d.rstCount + 1,
      activeSec: d.activeSec,
      totalTries: d.totalTries,
      tasks: d.tasks,
    };
    state.unsavedActiveSec = 0;
    saveRecord(state.config.appId, state.record);

    updateHeaderCertButtons();
    return { ok: true, data: d };
  }

  /* ------------------------------------------------------------------------
     9. 提出用フォーム（Googleフォーム等）オプション連携
     ------------------------------------------------------------------------ */
  function getFormQueryConfig() {
    try {
      const params = new URLSearchParams(window.location.search || '');
      const formUrl = (params.get('formUrl') || '').trim();
      const formId = (params.get('formId') || '').trim();
      const entryCert = (params.get('entryCert') || '').trim();
      const entryApp = (params.get('entryApp') || '').trim();
      const entryUser = (params.get('entryUser') || '').trim();
      const entryName = (params.get('entryName') || '').trim();

      if (!formUrl && !formId) {
        return null;
      }

      if (formUrl && !/^https?:\/\//i.test(formUrl)) {
        return null;
      }

      return { formUrl, formId, entryCert, entryApp, entryUser, entryName };
    } catch (e) {
      return null;
    }
  }

  function normalizeFormEntryKey(rawKey) {
    const trimmed = String(rawKey || '').trim();
    if (!trimmed) return '';
    if (/^\d+$/.test(trimmed)) {
      return `entry.${trimmed}`;
    }
    return trimmed;
  }

  function buildSubmissionFormUrl(certString) {
    const cfg = getFormQueryConfig();
    if (!cfg) return '';

    let baseUrl = '';
    if (cfg.formUrl) {
      baseUrl = cfg.formUrl;
      if (baseUrl.includes('{CERT}')) {
        baseUrl = baseUrl.replace(/\{CERT\}/g, encodeURIComponent(certString || ''));
      }
    } else if (cfg.formId) {
      if (/^https?:\/\//i.test(cfg.formId)) {
        baseUrl = cfg.formId;
      } else {
        baseUrl = `https://docs.google.com/forms/d/e/${encodeURIComponent(cfg.formId)}/viewform?usp=pp_url`;
      }
    }

    if (!/^https?:\/\//i.test(baseUrl)) return '';

    try {
      const urlObj = new URL(baseUrl);
      if (cfg.entryCert && certString) {
        urlObj.searchParams.set(normalizeFormEntryKey(cfg.entryCert), certString);
      }
      if (cfg.entryApp && state.config.appId) {
        urlObj.searchParams.set(normalizeFormEntryKey(cfg.entryApp), state.config.appId);
      }
      if (cfg.entryUser && isProfileComplete(state.profile)) {
        urlObj.searchParams.set(normalizeFormEntryKey(cfg.entryUser), getUserKey(state.profile));
      }
      if (cfg.entryName && state.profile && state.profile.name) {
        urlObj.searchParams.set(normalizeFormEntryKey(cfg.entryName), state.profile.name);
      }
      return urlObj.toString();
    } catch (e) {
      return baseUrl;
    }
  }

  /* ------------------------------------------------------------------------
     10. クリップボードコピー
     ------------------------------------------------------------------------ */
  function copyTextToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text).catch(() => fallbackCopyText(text));
    }
    return Promise.resolve(fallbackCopyText(text));
  }

  function fallbackCopyText(text) {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (e) {
      ok = false;
    }
    document.body.removeChild(textarea);
    if (!ok) {
      throw new Error('コピーに失敗しました');
    }
  }

  /* ------------------------------------------------------------------------
     11. 共通ヘッダー（.header-utils）連動
     ------------------------------------------------------------------------ */
  function ensureHeaderCertButton() {
    if (window.TechPortalCommon && typeof window.TechPortalCommon.ensureCertButton === 'function') {
      window.TechPortalCommon.ensureCertButton({
        label: state.config.isPortal ? '学習記録' : '学習記録',
        needsFyUpdate: needsFiscalYearUpdate(state.profile),
      });
      return;
    }

    const utils = document.querySelector('.header-utils');
    if (!utils) return;
    let btn = utils.querySelector('[data-open-cert]');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'header-btn header-btn-cert';
      btn.setAttribute('data-open-cert', '');
      btn.setAttribute('aria-label', '学習記録・証明書を開く');
      btn.innerHTML =
        '<span class="material-symbols-rounded ms-icon" aria-hidden="true">assignment_turned_in</span>' +
        '<span>学習記録</span>' +
        '<span class="cert-header-dot" data-cert-fy-dot aria-hidden="true"></span>';
      utils.insertBefore(btn, utils.firstChild);
      btn.addEventListener('click', () => openModal(btn));
    }
  }

  function updateHeaderCertButtons() {
    const hasNotice = needsFiscalYearUpdate(state.profile);
    document.querySelectorAll('[data-open-cert]').forEach((btn) => {
      btn.classList.toggle('has-fy-notice', hasNotice);
      btn.setAttribute(
        'aria-label',
        hasNotice ? '学習記録・証明書を開く（年度更新のご案内あり）' : '学習記録・証明書を開く'
      );
      btn.setAttribute(
        'title',
        hasNotice ? '学習記録・証明書（新年度の年・組・番号へ更新してください）' : '学習記録・証明書'
      );
    });
  }

  /* ------------------------------------------------------------------------
     12. モーダルUI（Shadow DOM不使用・shared/common.css 連動）
     ------------------------------------------------------------------------ */
  function ensureModalElement() {
    if (state.modalEl && document.body.contains(state.modalEl)) {
      return state.modalEl;
    }

    const backdrop = document.createElement('div');
    backdrop.id = 'techCertModal';
    backdrop.className = 'cert-modal-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-labelledby', 'techCertModalTitle');
    backdrop.setAttribute('aria-hidden', 'true');

    backdrop.innerHTML = `
      <div class="cert-modal">
        <div class="cert-modal-header">
          <h2 class="cert-modal-title" id="techCertModalTitle">
            <span class="material-symbols-rounded ms-icon" aria-hidden="true">assignment_turned_in</span>
            <span data-cert-modal-heading>学習記録・証明書</span>
          </h2>
          <button type="button" class="common-modal-close" data-cert-close aria-label="閉じる">
            <span class="material-symbols-rounded" aria-hidden="true">close</span>
          </button>
        </div>
        <div class="cert-tabs" role="tablist" aria-label="学習記録メニュー" data-cert-tabs></div>
        <div class="cert-modal-body" data-cert-body></div>
        <div class="cert-modal-footer">
          <div class="cert-footer-meta" data-cert-footer-meta></div>
          <button type="button" class="cert-btn cert-btn-secondary" data-cert-close>閉じる</button>
        </div>
      </div>
    `;

    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop) {
        closeModal();
      }
    });

    backdrop.querySelectorAll('[data-cert-close]').forEach((btn) => {
      btn.addEventListener('click', closeModal);
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && state.modalEl && state.modalEl.classList.contains('is-open')) {
        closeModal();
      }
    });

    document.body.appendChild(backdrop);
    state.modalEl = backdrop;
    return backdrop;
  }

  function openModal(triggerEl) {
    if (!state.initialized) {
      console.warn('TechCert.init() が完了していないためモーダルを開けません。');
      return;
    }

    flushActiveTime();
    state.profile = loadProfile();
    if (!state.config.isPortal && state.config.appId) {
      state.record = loadRecord(state.config.appId);
    }

    const modal = ensureModalElement();
    state.lastTriggerEl = triggerEl || document.activeElement || null;
    state.pendingUserChange = null;
    state.statusMessage = null;

    // 初期表示タブの決定
    if (state.config.isPortal) {
      state.activeTab = 'profile';
    } else if (!isProfileComplete(state.profile) || needsFiscalYearUpdate(state.profile)) {
      state.activeTab = 'profile';
    } else {
      state.activeTab = 'record';
    }

    renderModalContent();

    modal.classList.add('is-open');
    modal.setAttribute('aria-hidden', 'false');
    document.body.classList.add('cert-modal-open');

    const closeBtn = modal.querySelector('[data-cert-close]');
    if (closeBtn && typeof closeBtn.focus === 'function') {
      closeBtn.focus();
    }
  }

  function closeModal() {
    if (!state.modalEl || !state.modalEl.classList.contains('is-open')) return;
    state.modalEl.classList.remove('is-open');
    state.modalEl.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('cert-modal-open');
    state.pendingUserChange = null;

    if (state.lastTriggerEl && typeof state.lastTriggerEl.focus === 'function') {
      state.lastTriggerEl.focus();
      state.lastTriggerEl = null;
    }
  }

  function setStatusMessage(type, text) {
    state.statusMessage = { type, text };
  }

  function renderTabsHtml() {
    const tabs = state.config.isPortal
      ? [
          { id: 'profile', label: 'プロフィール設定', icon: 'person' },
          { id: 'summary', label: '保存済みの記録', icon: 'fact_check' },
        ]
      : [
          { id: 'record', label: '学習記録・証明書', icon: 'fact_check' },
          { id: 'profile', label: 'プロフィール設定', icon: 'person' },
          { id: 'restore', label: '記録の復元', icon: 'restore' },
        ];

    return tabs
      .map((tab) => {
        const isActive = state.activeTab === tab.id;
        return `
          <button
            type="button"
            role="tab"
            class="cert-tab-btn${isActive ? ' is-active' : ''}"
            aria-selected="${isActive ? 'true' : 'false'}"
            data-cert-tab="${tab.id}"
          >
            <span class="material-symbols-rounded ms-icon" aria-hidden="true">${tab.icon}</span>
            <span>${escapeHtml(tab.label)}</span>
          </button>
        `;
      })
      .join('');
  }

  function renderFyNoticeHtml() {
    if (!needsFiscalYearUpdate(state.profile)) return '';
    const currentFy = getCurrentFiscalYear();
    return `
      <div class="cert-alert cert-alert-warning" role="alert">
        <span class="material-symbols-rounded ms-icon" aria-hidden="true">warning</span>
        <div>
          <strong>年度が切り替わりました（${currentFy}年度）</strong>
          <p>前年度（${escapeHtml(state.profile.fy)}年度）のプロフィールが残っています。新しい年・組・番号へ更新して保存してください。</p>
        </div>
      </div>
    `;
  }

  function renderStatusBannerHtml() {
    if (!state.statusMessage) return '';
    const iconMap = {
      success: 'check_circle',
      error: 'error',
      warning: 'warning',
      info: 'info',
    };
    const icon = iconMap[state.statusMessage.type] || 'info';
    return `
      <div class="cert-alert cert-alert-${escapeHtml(state.statusMessage.type)}" role="status" aria-live="polite">
        <span class="material-symbols-rounded ms-icon" aria-hidden="true">${icon}</span>
        <div>${escapeHtml(state.statusMessage.text)}</div>
      </div>
    `;
  }

  function renderProfileTabHtml() {
    const currentFy = getCurrentFiscalYear();
    const p = state.profile || createDefaultProfile();
    const pending = state.pendingUserChange;
    const formGrade = pending ? pending.grade : p.grade;
    const formCls = pending ? pending.cls : p.cls;
    const formNum = pending ? pending.num : p.num;
    const formName = pending ? pending.name : p.name;

    const confirmBlock = pending
      ? `
        <div class="cert-confirm-box" role="alert">
          <div class="cert-confirm-title">
            <span class="material-symbols-rounded ms-icon" aria-hidden="true">warning</span>
            <span>年・組・番号を変更しますか？</span>
          </div>
          <p class="cert-confirm-text">
            現在登録されている「${escapeHtml(getUserKey(p))}」から「${escapeHtml(pending.grade)}-${escapeHtml(pending.cls)}-${escapeHtml(pending.num)}」へ変更すると、別の学習者として扱われ、この端末に保存されている学習記録はすべて初期化されます。
          </p>
          <div class="cert-btn-row">
            <button type="button" class="cert-btn cert-btn-danger" data-cert-confirm-user-change>
              <span class="material-symbols-rounded ms-icon" aria-hidden="true">warning</span>
              <span>記録を初期化して変更する</span>
            </button>
            <button type="button" class="cert-btn cert-btn-secondary" data-cert-cancel-user-change>
              キャンセル
            </button>
          </div>
        </div>
      `
      : '';

    const introHint =
      !isProfileComplete(p) && !state.config.isPortal
        ? `
          <div class="cert-alert cert-alert-info">
            <span class="material-symbols-rounded ms-icon" aria-hidden="true">info</span>
            <div>はじめに年・組・番号を登録すると、提出用の学習証明書を発行できます。氏名の入力は任意です。</div>
          </div>
        `
        : '';

    return `
      ${renderFyNoticeHtml()}
      ${renderStatusBannerHtml()}
      ${introHint}
      <form class="cert-form" data-cert-profile-form novalidate>
        <div class="cert-meta-bar">
          <span class="cert-chip">
            <span class="material-symbols-rounded ms-icon" aria-hidden="true">badge</span>
            <span>対象年度：<strong>${currentFy}年度</strong>（自動判定）</span>
          </span>
          <span class="cert-chip">
            <span class="material-symbols-rounded ms-icon" aria-hidden="true">devices</span>
            <span>端末ID：<code>${escapeHtml(p.devId)}</code></span>
          </span>
        </div>

        <div class="cert-field-grid">
          <div class="cert-field">
            <label for="certInputGrade">学年 <span class="cert-req">必須</span></label>
            <select id="certInputGrade" name="grade" class="cert-input" required>
              <option value="">選択</option>
              <option value="1"${formGrade === '1' ? ' selected' : ''}>1年</option>
              <option value="2"${formGrade === '2' ? ' selected' : ''}>2年</option>
              <option value="3"${formGrade === '3' ? ' selected' : ''}>3年</option>
            </select>
          </div>
          <div class="cert-field">
            <label for="certInputCls">組 <span class="cert-req">必須</span></label>
            <input
              id="certInputCls"
              name="cls"
              type="text"
              inputmode="text"
              maxlength="8"
              autocomplete="off"
              class="cert-input"
              placeholder="例：2 または A"
              value="${escapeHtml(formCls)}"
              required
            />
          </div>
          <div class="cert-field">
            <label for="certInputNum">番号 <span class="cert-req">必須</span></label>
            <input
              id="certInputNum"
              name="num"
              type="text"
              inputmode="numeric"
              maxlength="4"
              autocomplete="off"
              class="cert-input"
              placeholder="例：15"
              value="${escapeHtml(formNum)}"
              required
            />
          </div>
        </div>

        <div class="cert-field">
          <label for="certInputName">氏名 <span class="cert-opt">任意・空欄可</span></label>
          <input
            id="certInputName"
            name="name"
            type="text"
            maxlength="30"
            autocomplete="off"
            class="cert-input"
            placeholder="例：技術 太郎（空欄のままでも発行できます）"
            value="${escapeHtml(formName)}"
          />
          <p class="cert-help-text">
            プロフィールと学習記録はこのブラウザ内のみに保存され、外部サーバーへ送信されません。氏名のみの変更では学習記録は保持されます。
          </p>
        </div>

        ${confirmBlock}

        <div class="cert-btn-row">
          <button type="submit" class="common-btn-primary cert-btn-grow">
            <span class="material-symbols-rounded ms-icon" aria-hidden="true">save</span>
            <span>プロフィールを保存</span>
          </button>
        </div>
      </form>
    `;
  }

  function renderRecordTabHtml() {
    const p = state.profile || createDefaultProfile();
    const r = state.record || createDefaultRecord();
    const profileReady = isProfileComplete(p) && !needsFiscalYearUpdate(p);
    const certString = profileReady ? buildCertificate() : '';
    const formConfig = getFormQueryConfig();
    const formUrl = profileReady && formConfig ? buildSubmissionFormUrl(certString) : '';

    const taskIds = getOrderedTaskIds(r.tasks);
    const configuredIds = Object.keys(state.config.taskLabels || {});
    const allViewIds = [];
    configuredIds.forEach((id) => {
      if (!allViewIds.includes(id)) allViewIds.push(id);
    });
    taskIds.forEach((id) => {
      if (!allViewIds.includes(id)) allViewIds.push(id);
    });

    const taskRowsHtml =
      allViewIds.length > 0
        ? allViewIds
            .map((id) => {
              const task = r.tasks[id];
              const label = (state.config.taskLabels && state.config.taskLabels[id]) || id;
              const isDone = Boolean(task);
              const valText = isDone ? formatTaskValueForView(task) : '未実施';
              const triesText = isDone ? `${Math.max(0, Math.floor(Number(task.tries) || 0))}回` : '-';
              return `
                <tr class="${isDone ? 'is-recorded' : 'is-empty'}">
                  <td class="cert-td-task">
                    <span class="cert-task-name">${escapeHtml(label)}</span>
                    <span class="cert-task-id">${escapeHtml(id)}</span>
                  </td>
                  <td class="cert-td-val">
                    <span class="cert-badge ${isDone ? 'cert-badge-done' : 'cert-badge-pending'}">${escapeHtml(valText)}</span>
                  </td>
                  <td class="cert-td-tries">${escapeHtml(triesText)}</td>
                </tr>
              `;
            })
            .join('')
        : `
          <tr>
            <td colspan="3" class="cert-empty-cell">まだ記録された課題はありません。演習や実験に取り組むと自動で記録されます。</td>
          </tr>
        `;

    const profileBlockHtml = profileReady
      ? `
        <div class="cert-profile-summary">
          <div class="cert-profile-summary-main">
            <span class="material-symbols-rounded ms-icon" aria-hidden="true">badge</span>
            <span><strong>${escapeHtml(p.fy)}年度</strong> ／ ${escapeHtml(p.grade)}年 ${escapeHtml(p.cls)}組 ${escapeHtml(p.num)}番${p.name ? `（${escapeHtml(p.name)}）` : ''}</span>
          </div>
          <button type="button" class="cert-link-btn" data-cert-goto-tab="profile">変更</button>
        </div>
      `
      : `
        <div class="cert-alert cert-alert-warning">
          <span class="material-symbols-rounded ms-icon" aria-hidden="true">warning</span>
          <div class="cert-alert-flex">
            <div>証明書を発行するには、先に「プロフィール設定」から今年度の年・組・番号を登録してください。</div>
            <button type="button" class="cert-btn cert-btn-secondary cert-btn-sm" data-cert-goto-tab="profile">プロフィール設定へ</button>
          </div>
        </div>
      `;

    const formButtonHtml = formUrl
      ? `
        <button type="button" class="cert-btn cert-btn-accent" data-cert-open-form data-cert-form-url="${escapeHtml(formUrl)}">
          <span class="material-symbols-rounded ms-icon" aria-hidden="true">open_in_new</span>
          <span>提出用フォームを開く</span>
        </button>
      `
      : '';

    return `
      ${renderFyNoticeHtml()}
      ${renderStatusBannerHtml()}
      ${profileBlockHtml}

      <div class="cert-stats-grid">
        <div class="cert-stat-card">
          <div class="cert-stat-label">
            <span class="material-symbols-rounded ms-icon" aria-hidden="true">schedule</span>
            <span>実活動時間</span>
          </div>
          <div class="cert-stat-value" data-cert-live-time>${escapeHtml(formatDurationJa(r.activeSec))}</div>
        </div>
        <div class="cert-stat-card">
          <div class="cert-stat-label">
            <span class="material-symbols-rounded ms-icon" aria-hidden="true">repeat</span>
            <span>累計試行回数</span>
          </div>
          <div class="cert-stat-value">${Math.max(0, Math.floor(Number(r.totalTries) || 0))}回</div>
        </div>
      </div>

      <div class="cert-section">
        <h3 class="cert-section-title">課題ごとの達成状況</h3>
        <div class="cert-table-wrap">
          <table class="cert-table">
            <thead>
              <tr>
                <th scope="col">課題</th>
                <th scope="col">達成結果</th>
                <th scope="col">回数</th>
              </tr>
            </thead>
            <tbody>
              ${taskRowsHtml}
            </tbody>
          </table>
        </div>
      </div>

      <div class="cert-section">
        <h3 class="cert-section-title">提出用 学習証明書（1行テキスト）</h3>
        <textarea
          class="cert-code-box"
          readonly
          rows="3"
          aria-label="学習証明書テキスト"
          data-cert-output
          placeholder="年・組・番号を登録するとここに証明書が表示されます。"
        >${escapeHtml(certString)}</textarea>

        <div class="cert-btn-row">
          <button
            type="button"
            class="common-btn-primary cert-btn-grow"
            data-cert-copy
            ${profileReady ? '' : 'disabled'}
          >
            <span class="material-symbols-rounded ms-icon" data-cert-copy-icon aria-hidden="true">content_copy</span>
            <span data-cert-copy-label>学習証明書をコピー</span>
          </button>
          ${formButtonHtml}
        </div>
        <p class="cert-help-text">
          コピーした1行テキストをそのまま提出先に貼り付けてください。端末交換時のバックアップ復元コードとしても使えます。
        </p>
      </div>
    `;
  }

  function renderRestoreTabHtml() {
    const currentFy = getCurrentFiscalYear();
    return `
      ${renderFyNoticeHtml()}
      ${renderStatusBannerHtml()}
      <div class="cert-alert cert-alert-info">
        <span class="material-symbols-rounded ms-icon" aria-hidden="true">info</span>
        <div>
          端末の交換・初期化・予備機利用時に、過去に提出・保存した「<strong>${escapeHtml(state.config.appName)}</strong>（${currentFy}年度）」の1行証明書を貼り付けて記録を復元できます。
        </div>
      </div>

      <form class="cert-form" data-cert-restore-form novalidate>
        <div class="cert-field">
          <label for="certRestoreInput">学習証明書テキスト（1行全文）</label>
          <textarea
            id="certRestoreInput"
            name="certText"
            class="cert-input cert-code-input"
            rows="4"
            placeholder="[TECH-CERT] v1 | APP:... | SIG:..."
            required
          ></textarea>
          <p class="cert-help-text">
            署名・対象アプリ・年度が一致した場合のみ復元されます。現在の端末IDは維持され、復元回数（RST）が1加算されます。
          </p>
        </div>

        <div class="cert-btn-row">
          <button type="submit" class="common-btn-primary cert-btn-grow">
            <span class="material-symbols-rounded ms-icon" aria-hidden="true">restore</span>
            <span>この証明書から記録を復元する</span>
          </button>
        </div>
      </form>
    `;
  }

  function renderPortalSummaryTabHtml() {
    const list = listStoredAppRecordsSummary();
    const formConfig = getFormQueryConfig();
    const rowsHtml =
      list.length > 0
        ? list
            .map(
              (item) => `
                <tr>
                  <td class="cert-td-task"><code>${escapeHtml(item.appId)}</code></td>
                  <td class="cert-td-val">${item.taskCount}課題</td>
                  <td class="cert-td-tries">${escapeHtml(formatDurationJa(item.activeSec))} ／ ${item.totalTries}回</td>
                </tr>
              `
            )
            .join('')
        : `
          <tr>
            <td colspan="3" class="cert-empty-cell">今年度の学習記録はまだ保存されていません。各アプリを開いて学習を始めると自動で記録されます。</td>
          </tr>
        `;

    const formNotice = formConfig
      ? `
        <div class="cert-alert cert-alert-success">
          <span class="material-symbols-rounded ms-icon" aria-hidden="true">check_circle</span>
          <div>提出用フォーム連携パラメータが有効です。ポータルから各アプリを開くと自動で引き継がれます。</div>
        </div>
      `
      : '';

    return `
      ${renderFyNoticeHtml()}
      ${renderStatusBannerHtml()}
      ${formNotice}
      <div class="cert-section">
        <h3 class="cert-section-title">このブラウザに保存されている今年度の学習記録</h3>
        <div class="cert-table-wrap">
          <table class="cert-table">
            <thead>
              <tr>
                <th scope="col">アプリID</th>
                <th scope="col">記録課題</th>
                <th scope="col">時間・試行</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml}
            </tbody>
          </table>
        </div>
        <p class="cert-help-text">
          学習証明書の発行・コピーおよびバックアップからの復元は、それぞれの学習アプリ画面の「学習記録」ボタンから行えます。
        </p>
      </div>
    `;
  }

  function renderModalContent() {
    if (!state.modalEl) return;

    const headingEl = state.modalEl.querySelector('[data-cert-modal-heading]');
    const tabsEl = state.modalEl.querySelector('[data-cert-tabs]');
    const bodyEl = state.modalEl.querySelector('[data-cert-body]');
    const footerMetaEl = state.modalEl.querySelector('[data-cert-footer-meta]');

    if (headingEl) {
      headingEl.textContent = state.config.isPortal
        ? '学習記録・プロフィール設定'
        : `学習記録・証明書（${state.config.appName}）`;
    }

    if (tabsEl) {
      tabsEl.innerHTML = renderTabsHtml();
      tabsEl.querySelectorAll('[data-cert-tab]').forEach((tabBtn) => {
        tabBtn.addEventListener('click', () => {
          const nextTab = tabBtn.getAttribute('data-cert-tab');
          if (nextTab && nextTab !== state.activeTab) {
            state.activeTab = nextTab;
            state.pendingUserChange = null;
            state.statusMessage = null;
            renderModalContent();
          }
        });
      });
    }

    if (bodyEl) {
      if (state.activeTab === 'profile') {
        bodyEl.innerHTML = renderProfileTabHtml();
      } else if (state.activeTab === 'restore') {
        bodyEl.innerHTML = renderRestoreTabHtml();
      } else if (state.activeTab === 'summary') {
        bodyEl.innerHTML = renderPortalSummaryTabHtml();
      } else {
        bodyEl.innerHTML = renderRecordTabHtml();
      }
      bindModalBodyEvents(bodyEl);
    }

    if (footerMetaEl) {
      if (!state.config.isPortal && state.record) {
        footerMetaEl.textContent = `記録系統ID: ${state.record.origId} ／ 復元: ${state.record.rstCount}回`;
      } else if (state.profile) {
        footerMetaEl.textContent = `端末ID: ${state.profile.devId}`;
      } else {
        footerMetaEl.textContent = '';
      }
    }
  }

  function bindModalBodyEvents(bodyEl) {
    // タブジャンプボタン
    bodyEl.querySelectorAll('[data-cert-goto-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeTab = btn.getAttribute('data-cert-goto-tab') || 'profile';
        state.statusMessage = null;
        renderModalContent();
      });
    });

    // プロフィール保存フォーム
    const profileForm = bodyEl.querySelector('[data-cert-profile-form]');
    if (profileForm) {
      profileForm.addEventListener('submit', (event) => {
        event.preventDefault();
        const grade = sanitizeUserPart(profileForm.querySelector('[name="grade"]').value);
        const cls = sanitizeUserPart(profileForm.querySelector('[name="cls"]').value);
        const num = sanitizeUserPart(profileForm.querySelector('[name="num"]').value);
        const name = sanitizeField(profileForm.querySelector('[name="name"]').value);

        if (!grade || !cls || !num) {
          setStatusMessage('error', '学年・組・番号はすべて入力してください。');
          renderModalContent();
          return;
        }

        const currentFy = getCurrentFiscalYear();
        const prevUserKey = getUserKey(state.profile);
        const nextUserKey = `${grade}-${cls}-${num}`;
        const isFyRollover = needsFiscalYearUpdate(state.profile);

        // 同一年度内で既登録の年・組・番号から別人へ変更する場合は確認を挟む
        if (prevUserKey && prevUserKey !== nextUserKey && !isFyRollover) {
          state.pendingUserChange = { grade, cls, num, name };
          state.statusMessage = null;
          renderModalContent();
          return;
        }

        // 年度切替時は記録も新年度用にリフレッシュ
        if (isFyRollover) {
          resetAllAppRecordsForNewUser();
        }

        state.profile = {
          fy: currentFy,
          grade,
          cls,
          num,
          name,
          devId: state.profile && state.profile.devId ? state.profile.devId : generateShortId(6),
        };
        saveProfile(state.profile);
        state.pendingUserChange = null;
        updateHeaderCertButtons();

        if (!state.config.isPortal) {
          state.activeTab = 'record';
          setStatusMessage('success', 'プロフィールを保存しました。学習証明書を発行できます。');
        } else {
          setStatusMessage('success', 'プロフィールを保存しました。すべての学習アプリに自動で反映されます。');
        }
        renderModalContent();
      });
    }

    // 年・組・番号変更の確定ボタン
    const confirmUserBtn = bodyEl.querySelector('[data-cert-confirm-user-change]');
    if (confirmUserBtn) {
      confirmUserBtn.addEventListener('click', () => {
        if (!state.pendingUserChange) return;
        const next = state.pendingUserChange;
        const currentFy = getCurrentFiscalYear();

        resetAllAppRecordsForNewUser();

        state.profile = {
          fy: currentFy,
          grade: next.grade,
          cls: next.cls,
          num: next.num,
          name: next.name,
          devId: state.profile && state.profile.devId ? state.profile.devId : generateShortId(6),
        };
        saveProfile(state.profile);
        state.pendingUserChange = null;
        updateHeaderCertButtons();

        if (!state.config.isPortal) {
          state.activeTab = 'record';
        }
        setStatusMessage('success', '年・組・番号を変更し、学習記録を初期化しました。');
        renderModalContent();
      });
    }

    const cancelUserBtn = bodyEl.querySelector('[data-cert-cancel-user-change]');
    if (cancelUserBtn) {
      cancelUserBtn.addEventListener('click', () => {
        state.pendingUserChange = null;
        state.statusMessage = null;
        renderModalContent();
      });
    }

    // 証明書コピーボタン
    const copyBtn = bodyEl.querySelector('[data-cert-copy]');
    if (copyBtn) {
      copyBtn.addEventListener('click', () => {
        const certString = buildCertificate();
        if (!certString) {
          setStatusMessage('warning', '先に年・組・番号を登録してください。');
          renderModalContent();
          return;
        }
        const outEl = bodyEl.querySelector('[data-cert-output]');
        if (outEl) {
          outEl.value = certString;
        }

        copyTextToClipboard(certString)
          .then(() => {
            const token = ++state.copyFeedbackToken;
            const iconEl = copyBtn.querySelector('[data-cert-copy-icon]');
            const labelEl = copyBtn.querySelector('[data-cert-copy-label]');
            copyBtn.classList.add('is-copied');
            if (iconEl) iconEl.textContent = 'check';
            if (labelEl) labelEl.textContent = 'コピーしました';

            window.setTimeout(() => {
              if (state.copyFeedbackToken !== token) return;
              copyBtn.classList.remove('is-copied');
              if (iconEl) iconEl.textContent = 'content_copy';
              if (labelEl) labelEl.textContent = '学習証明書をコピー';
            }, 2500);
          })
          .catch(() => {
            setStatusMessage('warning', '自動コピーが制限されています。上の枠内のテキストを手動で選択してコピーしてください。');
            renderModalContent();
          });
      });
    }

    // 提出用フォームを開くボタン（クエリパラメータ指定時のみ表示）
    const openFormBtn = bodyEl.querySelector('[data-cert-open-form]');
    if (openFormBtn) {
      openFormBtn.addEventListener('click', () => {
        const certString = buildCertificate();
        const url = buildSubmissionFormUrl(certString);
        if (!url) return;
        // フォーム側が自動入力非対応の場合もすぐ貼り付けられるようバックグラウンドでコピー試行
        if (certString) {
          copyTextToClipboard(certString).catch(() => {});
        }
        window.open(url, '_blank', 'noopener,noreferrer');
      });
    }

    // 記録復元フォーム
    const restoreForm = bodyEl.querySelector('[data-cert-restore-form]');
    if (restoreForm) {
      restoreForm.addEventListener('submit', (event) => {
        event.preventDefault();
        const inputEl = restoreForm.querySelector('[name="certText"]');
        const rawText = inputEl ? inputEl.value : '';
        const res = restoreFromCertificate(rawText);
        if (!res.ok) {
          setStatusMessage('error', res.error);
          renderModalContent();
          return;
        }
        state.activeTab = 'record';
        setStatusMessage(
          'success',
          `学習記録を復元しました（${res.data.grade}年${res.data.cls}組${res.data.num}番／復元回数 ${state.record.rstCount}回）。`
        );
        renderModalContent();
      });
    }
  }

  /* ------------------------------------------------------------------------
     13. 初期化および公開API
     ------------------------------------------------------------------------ */
  function init(config) {
    const cfg = config && typeof config === 'object' ? config : {};
    const appId = sanitizeField(cfg.appId || '');
    const appName = sanitizeField(cfg.appName || appId || '学習アプリ');

    if (!appId) {
      console.error('TechCert.init(): appId は必須です。');
      return;
    }

    state.config = {
      appId,
      appName,
      isPortal: Boolean(cfg.isPortal),
      taskLabels: cfg.taskLabels && typeof cfg.taskLabels === 'object' ? Object.assign({}, cfg.taskLabels) : {},
    };

    state.profile = loadProfile();
    state.record = state.config.isPortal ? null : loadRecord(appId);
    state.initialized = true;
    state.lastActivityMs = Date.now();

    const mountHeaderAndLinks = () => {
      ensureHeaderCertButton();
      updateHeaderCertButtons();
      if (window.TechPortalCommon && typeof window.TechPortalCommon.syncAppLinks === 'function') {
        window.TechPortalCommon.syncAppLinks(document);
      }
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', mountHeaderAndLinks);
    } else {
      mountHeaderAndLinks();
    }

    startActivityTracking();
  }

  // 別タブでプロフィールが更新された場合に同期
  window.addEventListener('storage', (event) => {
    if (!state.initialized) return;
    if (event.key === STORAGE_PROFILE_KEY) {
      state.profile = loadProfile();
      updateHeaderCertButtons();
      if (state.modalEl && state.modalEl.classList.contains('is-open')) {
        renderModalContent();
      }
    }
  });

  window.TechCert = {
    init,
    openModal,
    closeModal,
    record: recordTask,
    buildCertificate,
    computeSignature,
    verifyCertificate,
    sanitize: sanitizeField,
    getCurrentFiscalYear,
    getProfile: () => (state.profile ? Object.assign({}, state.profile) : null),
    getRecord: () => (state.record ? JSON.parse(JSON.stringify(state.record)) : null),
    isInitialized: () => state.initialized,
  };
})();
