/**
 * Пользовательский интерфейс клиента.
 *
 * Модуль отвечает только за отображение состояния и ввод пользователя.
 * Все действия передаются в приложение через колбэки: сам UI ничего не
 * решает про голос, рации и соединение.
 */

import {
  formatAccelerator,
  eventToAccelerator,
  eventMatchesAccelerator,
  codeMatchesAccelerator,
} from '../core/keyboard.js';
import { MAX_COMBINED_SOURCES, MIN_COMBINED_SOURCES } from '../signaling/protocol.js';
import { showToast } from './toasts.js';

const CONNECTION_LABELS = Object.freeze({
  idle: { text: 'Не подключено', tone: 'muted' },
  connecting: { text: 'Подключение…', tone: 'warn' },
  authenticating: { text: 'Проверка сессии…', tone: 'warn' },
  ready: { text: 'На связи', tone: 'ok' },
  reconnecting: { text: 'Переподключение…', tone: 'warn' },
  closed: { text: 'Отключено', tone: 'muted' },
  error: { text: 'Ошибка соединения', tone: 'error' },
  replaced: { text: 'Вход с другого устройства', tone: 'error' },
});

const STATE_LABELS = Object.freeze({
  idle: 'Ожидание',
  connecting: 'Установка соединения',
  authenticating: 'Авторизация',
  ready: 'Работает',
  reconnecting: 'Переподключение',
  closed: 'Отключено',
  error: 'Ошибка',
  replaced: 'Сессия заменена',
});

const KEY_FIELDS = Object.freeze({
  radio: 'radioKey',
  proximity: 'proximityKey',
  switch: 'switchRadioKey',
});

/**
 * @param {HTMLElement|null} element
 * @param {string} selector
 * @returns {HTMLElement}
 */
function requireElement(element, selector) {
  if (!element) {
    throw new Error(`Не найден элемент интерфейса: ${selector}`);
  }

  return element;
}

/**
 * @param {Element|null} target
 * @returns {boolean}
 */
function isEditableTarget(target) {
  if (!(target instanceof HTMLElement)) {
    return false;
  }

  const tag = target.tagName;

  return (
    tag === 'INPUT' ||
    tag === 'SELECT' ||
    tag === 'TEXTAREA' ||
    tag === 'BUTTON' ||
    target.isContentEditable === true
  );
}

/**
 * Убирает служебную обёртку Electron из сообщения об ошибке IPC.
 *
 * @param {unknown} err
 * @param {string} fallback
 * @returns {string}
 */
function cleanIpcError(err, fallback) {
  if (!(err instanceof Error) || typeof err.message !== 'string') {
    return fallback;
  }

  const message = err.message.replace(
    /^Error invoking remote method '[^']+': (?:Error: )?/,
    '',
  );

  return message === '' ? fallback : message;
}

export class AppUi {
  /**
   * @param {{
   *   onLogin: () => void,
   *   onLogout: () => void,
   *   onReconnect: () => void,
   *   onRelink: () => void,
   *   onMuteToggle: () => void,
   *   onSettingsChange: (patch: object) => void,
   *   onResetSettings: () => void,
   *   onUpdateCheck: () => void,
   *   onUpdateDownload: () => void,
   *   onUpdateInstall: () => void,
   *   onUpdateRelease: () => void,
   *   onRadioSelect: (channelId: string) => void,
   *   onRadioNext: () => void,
   *   onRadioListen: (channelId: string, listening: boolean) => void,
   *   onRadioCreateCombined: (sourceIds: string[], name: string) => void,
   *   onRadioDeleteCombined: (channelId: string) => void,
   *   onRadioSetColor: (channelId: string, color: string) => void,
   *   onRadioRefresh: () => void,
   *   onRadioPttStart: () => void,
   *   onRadioPttStop: () => void,
   *   onProximityPttStart: () => void,
   *   onProximityPttStop: () => void,
   *   onBugReportSubmit: (report: {section: string, description: string}) => Promise<void>,
   * }} callbacks
   */
  constructor(callbacks) {
    this.callbacks = callbacks;
    this.settings = null;
    this.capturing = null;
    this.busy = false;
    this.authEnabled = null;
    /** @type {'download'|'install'} */
    this.updateActionMode = 'download';
    /** @type {object|null} */
    this.radioState = null;
    /** @type {Set<string>} */
    this.combinedSelection = new Set();
    /** @type {boolean} */
    this.bugReportsEnabled = false;
    /** @type {boolean} */
    this.bugSubmitting = false;

    this.elements = {
      viewLogin: requireElement(document.getElementById('view-login'), '#view-login'),
      viewApp: requireElement(document.getElementById('view-app'), '#view-app'),
      loginButton: requireElement(document.getElementById('btn-login'), '#btn-login'),
      loginError: requireElement(document.getElementById('login-error'), '#login-error'),
      logoutButton: requireElement(document.getElementById('btn-logout'), '#btn-logout'),
      userChip: requireElement(document.getElementById('user-chip'), '#user-chip'),
      userName: requireElement(document.getElementById('user-name'), '#user-name'),
      userRoblox: requireElement(document.getElementById('user-roblox'), '#user-roblox'),
      connectionPill: requireElement(document.getElementById('connection-pill'), '#connection-pill'),

      settingsButton: requireElement(document.getElementById('btn-settings'), '#btn-settings'),
      settingsOverlay: requireElement(
        document.getElementById('settings-overlay'),
        '#settings-overlay',
      ),
      settingsCloseButton: requireElement(
        document.getElementById('btn-settings-close'),
        '#btn-settings-close',
      ),

      bugButton: requireElement(document.getElementById('btn-bug-report'), '#btn-bug-report'),
      bugOverlay: requireElement(
        document.getElementById('bug-report-overlay'),
        '#bug-report-overlay',
      ),
      bugCloseButton: requireElement(document.getElementById('btn-bug-close'), '#btn-bug-close'),
      bugCancelButton: requireElement(
        document.getElementById('btn-bug-cancel'),
        '#btn-bug-cancel',
      ),
      bugSubmitButton: requireElement(
        document.getElementById('btn-bug-submit'),
        '#btn-bug-submit',
      ),
      bugSection: requireElement(document.getElementById('bug-section'), '#bug-section'),
      bugDescription: requireElement(
        document.getElementById('bug-description'),
        '#bug-description',
      ),
      bugAccount: requireElement(document.getElementById('bug-account'), '#bug-account'),
      bugError: requireElement(document.getElementById('bug-error'), '#bug-error'),
      bugReportHint: requireElement(
        document.getElementById('bug-report-hint'),
        '#bug-report-hint',
      ),

      proximityBadge: requireElement(document.getElementById('proximity-badge'), '#proximity-badge'),
      proximityText: requireElement(document.getElementById('proximity-text'), '#proximity-text'),
      nearbyCount: requireElement(document.getElementById('nearby-count'), '#nearby-count'),
      distanceValue: requireElement(document.getElementById('distance-value'), '#distance-value'),
      playerInfo: requireElement(document.getElementById('player-info'), '#player-info'),

      radioBadge: requireElement(document.getElementById('radio-badge'), '#radio-badge'),
      radioHint: requireElement(document.getElementById('radio-hint'), '#radio-hint'),
      radioSlots: requireElement(document.getElementById('radio-slots'), '#radio-slots'),
      radioRefresh: requireElement(document.getElementById('btn-radio-refresh'), '#btn-radio-refresh'),
      radioDispatcher: requireElement(document.getElementById('radio-dispatcher'), '#radio-dispatcher'),
      listenList: requireElement(document.getElementById('listen-list'), '#listen-list'),
      radioCombined: requireElement(document.getElementById('radio-combined'), '#radio-combined'),
      combinedSources: requireElement(document.getElementById('combined-sources'), '#combined-sources'),
      combinedName: requireElement(document.getElementById('combined-name'), '#combined-name'),
      createCombinedButton: requireElement(
        document.getElementById('btn-create-combined'),
        '#btn-create-combined',
      ),
      combinedOwned: requireElement(document.getElementById('combined-owned'), '#combined-owned'),
      radioTransmission: requireElement(
        document.getElementById('radio-transmission'),
        '#radio-transmission',
      ),
      transmissionText: requireElement(document.getElementById('tx-text'), '#tx-text'),

      micBadge: requireElement(document.getElementById('mic-badge'), '#mic-badge'),
      micMeter: requireElement(document.getElementById('mic-meter'), '#mic-meter'),
      muteButton: requireElement(document.getElementById('btn-mute'), '#btn-mute'),
      transmitButton: requireElement(document.getElementById('btn-transmit'), '#btn-transmit'),
      hintKeyRadio: requireElement(document.getElementById('hint-key-radio'), '#hint-key-radio'),
      hintSwitch: requireElement(document.getElementById('hint-switch'), '#hint-switch'),
      hintKeySwitch: requireElement(
        document.getElementById('hint-key-switch'),
        '#hint-key-switch',
      ),
      hintProximity: requireElement(
        document.getElementById('hint-proximity'),
        '#hint-proximity',
      ),
      hintKeyProximity: requireElement(
        document.getElementById('hint-key-proximity'),
        '#hint-key-proximity',
      ),

      selectInput: requireElement(document.getElementById('select-input'), '#select-input'),
      selectOutput: requireElement(document.getElementById('select-output'), '#select-output'),
      selectMicMode: requireElement(document.getElementById('select-mic-mode'), '#select-mic-mode'),

      rangeVolume: requireElement(document.getElementById('range-volume'), '#range-volume'),
      rangeGain: requireElement(document.getElementById('range-gain'), '#range-gain'),
      rangeEffects: requireElement(document.getElementById('range-effects'), '#range-effects'),
      volumeValue: requireElement(document.getElementById('out-volume-value'), '#out-volume-value'),
      gainValue: requireElement(document.getElementById('out-gain-value'), '#out-gain-value'),
      effectsValue: requireElement(
        document.getElementById('out-effects-value'),
        '#out-effects-value',
      ),
      checkEcho: requireElement(document.getElementById('chk-echo'), '#chk-echo'),
      checkNoise: requireElement(document.getElementById('chk-noise'), '#chk-noise'),
      checkAgc: requireElement(document.getElementById('chk-agc'), '#chk-agc'),
      checkDuck: requireElement(document.getElementById('chk-duck'), '#chk-duck'),
      keyRadio: requireElement(document.getElementById('btn-key-radio'), '#btn-key-radio'),
      keyProximity: requireElement(
        document.getElementById('btn-key-proximity'),
        '#btn-key-proximity',
      ),
      keySwitch: requireElement(document.getElementById('btn-key-switch'), '#btn-key-switch'),
      checkGlobalKeys: requireElement(
        document.getElementById('chk-global-keys'),
        '#chk-global-keys',
      ),
      checkHudEnabled: requireElement(document.getElementById('chk-hud-enabled'), '#chk-hud-enabled'),
      checkHudOnlyRoblox: requireElement(
        document.getElementById('chk-hud-only-roblox'),
        '#chk-hud-only-roblox',
      ),
      checkHudNearby: requireElement(document.getElementById('chk-hud-nearby'), '#chk-hud-nearby'),
      checkHudRadio: requireElement(document.getElementById('chk-hud-radio'), '#chk-hud-radio'),
      checkHudCurrent: requireElement(
        document.getElementById('chk-hud-current'),
        '#chk-hud-current',
      ),
      rangeHudScale: requireElement(document.getElementById('range-hud-scale'), '#range-hud-scale'),
      hudScaleValue: requireElement(document.getElementById('out-hud-scale'), '#out-hud-scale'),
      rangeHudOpacity: requireElement(
        document.getElementById('range-hud-opacity'),
        '#range-hud-opacity',
      ),
      hudOpacityValue: requireElement(document.getElementById('out-hud-opacity'), '#out-hud-opacity'),
      radioColorRow: requireElement(document.getElementById('radio-color-row'), '#radio-color-row'),
      radioColor: requireElement(document.getElementById('radio-color'), '#radio-color'),
      resetButton: requireElement(document.getElementById('btn-reset'), '#btn-reset'),

      reconnectButton: requireElement(document.getElementById('btn-reconnect'), '#btn-reconnect'),
      relinkButton: requireElement(document.getElementById('btn-relink'), '#btn-relink'),
      serverUrl: requireElement(document.getElementById('server-url'), '#server-url'),
      signalState: requireElement(document.getElementById('signal-state'), '#signal-state'),
      appVersion: requireElement(document.getElementById('app-version'), '#app-version'),

      updateBadge: requireElement(document.getElementById('update-badge'), '#update-badge'),
      updateText: requireElement(document.getElementById('update-text'), '#update-text'),
      updateProgress: requireElement(document.getElementById('update-progress'), '#update-progress'),
      updateProgressFill: requireElement(
        document.getElementById('update-progress-fill'),
        '#update-progress-fill',
      ),
      updateCheckButton: requireElement(
        document.getElementById('btn-update-check'),
        '#btn-update-check',
      ),
      updateActionButton: requireElement(
        document.getElementById('btn-update-action'),
        '#btn-update-action',
      ),
      updateReleaseButton: requireElement(
        document.getElementById('btn-update-release'),
        '#btn-update-release',
      ),
    };

    this.#bindEvents();
  }

  /** Показывает экран входа. */
  showLogin() {
    this.elements.viewLogin.classList.remove('hidden');
    this.elements.viewApp.classList.add('hidden');
    this.elements.userChip.classList.add('hidden');
    this.elements.logoutButton.classList.add('hidden');
    this.elements.settingsButton.classList.add('hidden');
    this.elements.bugButton.classList.add('hidden');
    this.#closeSettings();
    this.#closeBugReport();
  }

  /** Показывает основной экран. */
  showApp() {
    this.elements.viewLogin.classList.add('hidden');
    this.elements.viewApp.classList.remove('hidden');
    this.elements.userChip.classList.remove('hidden');
    this.elements.logoutButton.classList.remove('hidden');
    this.elements.settingsButton.classList.remove('hidden');
    this.elements.bugButton.classList.remove('hidden');
  }

  /**
   * @param {string|null} message
   */
  setLoginError(message) {
    if (typeof message === 'string' && message !== '') {
      this.elements.loginError.textContent = message;
      this.elements.loginError.classList.remove('hidden');
    } else {
      this.elements.loginError.textContent = '';
      this.elements.loginError.classList.add('hidden');
    }
  }

  /**
   * @param {boolean} busy
   */
  setBusy(busy) {
    this.busy = busy;
    this.elements.loginButton.disabled = busy || this.authEnabled === false;
    this.elements.loginButton.textContent = busy
      ? 'Ожидание входа в браузере…'
      : 'Войти через Discord';
  }

  /**
   * @param {{authenticated: boolean, user?: object|null, error?: object|null, authEnabled?: boolean|null}} status
   */
  setAuthStatus(status) {
    if (status.authEnabled === true || status.authEnabled === false) {
      this.authEnabled = status.authEnabled;
    }

    if (!status.authenticated) {
      this.elements.userName.textContent = '—';
      this.elements.userRoblox.textContent = 'Roblox не привязан';
      this.elements.bugAccount.textContent =
        'Войдите через Discord, чтобы отправить отчёт.';

      if (status.authEnabled === false) {
        this.setLoginError('На сервере не настроена авторизация через Discord.');
        this.elements.loginButton.disabled = true;
      } else if (!this.busy) {
        this.elements.loginButton.disabled = false;
      }

      return;
    }

    const user = status.user ?? {};

    this.elements.userName.textContent = user.discordGlobalName || user.discordUsername || 'Пользователь';

    if (user.roblox) {
      this.elements.userRoblox.textContent = `Roblox: ${user.roblox.username ?? user.roblox.id}`;
    } else {
      this.elements.userRoblox.textContent = 'Roblox не привязан';
    }

    this.#renderBugAccount(user);
  }

  /**
   * @param {{state: string, error?: object|null}} state
   */
  setConnection(state) {
    const info = CONNECTION_LABELS[state.state] ?? CONNECTION_LABELS.idle;

    this.elements.connectionPill.textContent = info.text;
    this.elements.connectionPill.className = `pill pill--${info.tone}`;
    this.elements.signalState.textContent =
      state.error?.message && (state.state === 'error' || state.state === 'reconnecting')
        ? `${STATE_LABELS[state.state] ?? state.state}: ${state.error.message}`
        : STATE_LABELS[state.state] ?? state.state;
  }

  /**
   * @param {object} state
   */
  setProximity(state) {
    let badgeText = 'Нет данных';
    let badgeTone = 'muted';
    let text = 'Ожидание данных игрового сервера.';

    if (state.linked === false) {
      badgeText = 'Roblox не привязан';
      badgeTone = 'danger';
      text = 'Привяжите Roblox через ER:LC Россия и войдите заново, чтобы включить голос по близости.';
    } else if (state.inGame === false) {
      badgeText = 'Не в игре';
      badgeTone = 'muted';
      text = 'Вы не найдены на игровом сервере. Голос по близости включится после входа в игру.';
    } else if (state.stale === true) {
      badgeText = 'Данные устарели';
      badgeTone = 'warn';
      text = 'Игровой сервер временно не отвечает. Голос по близости приостановлен.';
    } else {
      badgeText = 'В игре';
      badgeTone = 'ok';
      text = 'Голос по близости активен: сервер сам определяет, кто вас слышит.';
    }

    this.elements.proximityBadge.textContent = badgeText;
    this.elements.proximityBadge.className = `badge badge--${badgeTone}`;
    this.elements.proximityText.textContent = text;
    this.elements.nearbyCount.textContent = String(state.nearbyCount ?? 0);
    this.elements.distanceValue.textContent = Number.isFinite(state.maxDistance)
      ? `${state.maxDistance} м`
      : '—';

    this.#renderPlayerInfo(state.player);
  }

  /**
   * @param {object|null} player
   */
  #renderPlayerInfo(player) {
    const container = this.elements.playerInfo;

    container.textContent = '';

    if (!player) {
      return;
    }

    const rows = [
      ['Имя', player.name],
      ['Подразделение', player.team],
      ['Позывной', player.callsign],
      ['Индекс', player.postalCode],
      ['Улица', player.streetName],
    ];

    for (const [label, value] of rows) {
      if (value === null || value === undefined || value === '') {
        continue;
      }

      const term = document.createElement('dt');
      term.textContent = label;

      const description = document.createElement('dd');
      description.textContent = String(value);

      container.append(term, description);
    }
  }

  /**
   * @param {object} state
   */
  setRadio(state) {
    this.radioState = state;

    const radios = Array.isArray(state.radios) ? state.radios : [];
    const active = radios.find((radio) => radio.id === state.activeId) ?? null;

    if (state.enabled !== true) {
      this.elements.radioBadge.textContent = 'Недоступно';
      this.elements.radioBadge.className = 'badge badge--muted';
      this.elements.radioHint.textContent =
        'Радио не настроено на сервере: нужен Discord-бот и файл радиоканалов.';
      this.elements.radioSlots.textContent = '';
      this.elements.radioDispatcher.classList.add('hidden');
      this.elements.radioCombined.classList.add('hidden');
      this.elements.radioTransmission.classList.add('hidden');
      this.elements.radioColorRow.classList.add('hidden');
      this.elements.transmitButton.disabled = true;
      return;
    }

    this.elements.radioBadge.textContent = active ? active.name : 'Нет раций';
    this.elements.radioBadge.className = active ? 'badge badge--ok' : 'badge badge--muted';

    if (state.accessResolved !== true) {
      this.elements.radioHint.textContent = 'Проверяем роли Discord и доступные рации…';
    } else if (state.accessError === true) {
      this.elements.radioHint.textContent =
        'Не удалось получить роли Discord. Открытые рации доступны, закрытые — нет.';
    } else if (active !== null) {
      const sources =
        active.combined && Array.isArray(active.sources) && active.sources.length > 0
          ? ` · ${active.sources.map((source) => source.name).join(' + ')}`
          : '';

      this.elements.radioHint.textContent = active.description
        ? `${active.description}${sources}`
        : `Активная рация${sources}`;
    } else {
      this.elements.radioHint.textContent = 'Доступных раций нет. Обратитесь к руководству подразделения.';
    }

    this.#renderSlots(radios, state);
    this.#renderDispatcher(state, radios);
    this.#renderCombined(state, radios);
    this.#renderTransmission(state, active);
    this.#renderColorRow(state, active);

    this.elements.transmitButton.disabled = active === null;
  }

  /**
   * Показывает выбор цвета активной рации лидерам подразделений.
   *
   * @param {object} state
   * @param {object|null} active
   */
  #renderColorRow(state, active) {
    const canEdit =
      state.canCreateCombined === true &&
      active !== null &&
      (active.combined !== true || active.createdBySelf === true);

    this.elements.radioColorRow.classList.toggle('hidden', !canEdit);

    if (!canEdit) {
      return;
    }

    const color = /^#[0-9A-Fa-f]{6}$/.test(active.color ?? '') ? active.color : '#4C8DFF';

    this.elements.radioColor.value = color.toLowerCase();
  }

  /**
   * @param {object[]} radios
   * @param {object} state
   */
  #renderSlots(radios, state) {
    const container = this.elements.radioSlots;

    container.textContent = '';

    for (const radio of radios) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'slot';
      button.dataset.action = 'select';
      button.dataset.channelId = radio.id;
      button.title = radio.name;

      if (radio.id === state.activeId) {
        button.classList.add('is-active');
      }

      if (radio.listening === true) {
        button.classList.add('is-listening');
      }

      if (radio.combined === true) {
        button.classList.add('is-combined');
      }

      if (radio.speaker) {
        button.classList.add('is-speaking');
      }

      if (/^#[0-9A-Fa-f]{6}$/.test(radio.color ?? '')) {
        button.style.setProperty('--radio-color', radio.color);
      }

      const index = document.createElement('span');
      index.className = 'slot-index';
      index.textContent = radio.slot === null ? '·' : String(radio.slot);

      const label = document.createElement('span');
      label.className = 'slot-label';
      label.textContent = radio.short || radio.name;

      button.append(index, label);
      container.appendChild(button);
    }
  }

  /**
   * @param {object} state
   * @param {object[]} radios
   */
  #renderDispatcher(state, radios) {
    const panel = this.elements.radioDispatcher;

    if (state.dispatcher !== true || radios.length === 0) {
      panel.classList.add('hidden');
      return;
    }

    panel.classList.remove('hidden');

    const container = this.elements.listenList;
    container.textContent = '';

    for (const radio of radios) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'listen-item';
      button.dataset.action = 'listen';
      button.dataset.channelId = radio.id;
      button.dataset.listening = radio.listening === true ? 'true' : 'false';

      if (radio.listening === true) {
        button.classList.add('is-on');
      }

      if (radio.id === state.activeId) {
        button.classList.add('is-active');
        button.disabled = true;
        button.title = 'Активную рацию нельзя отключить от прослушивания';
      }

      const dot = document.createElement('span');
      dot.className = 'listen-dot';

      const name = document.createElement('span');
      name.className = 'listen-name';
      name.textContent = radio.short || radio.name;

      button.append(dot, name);
      container.appendChild(button);
    }
  }

  /**
   * @param {object} state
   * @param {object[]} radios
   */
  #renderCombined(state, radios) {
    const panel = this.elements.radioCombined;

    if (state.canCreateCombined !== true) {
      panel.classList.add('hidden');
      return;
    }

    panel.classList.remove('hidden');

    const sources = radios.filter((radio) => radio.combined !== true);
    const available = new Set(sources.map((radio) => radio.id));

    for (const channelId of [...this.combinedSelection]) {
      if (!available.has(channelId)) {
        this.combinedSelection.delete(channelId);
      }
    }

    const container = this.elements.combinedSources;
    container.textContent = '';

    for (const radio of sources) {
      const label = document.createElement('label');
      label.className = 'check-chip';

      const input = document.createElement('input');
      input.type = 'checkbox';
      input.dataset.sourceId = radio.id;
      input.checked = this.combinedSelection.has(radio.id);

      const text = document.createElement('span');
      text.textContent = radio.short || radio.name;

      label.append(input, text);
      container.appendChild(label);
    }

    this.#updateCombinedButton();

    const owned = radios.filter(
      (radio) => radio.combined === true && radio.createdBySelf === true,
    );

    const ownedContainer = this.elements.combinedOwned;
    ownedContainer.textContent = '';

    if (owned.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'owned-empty muted';
      empty.textContent = 'Своих смежных раций нет.';
      ownedContainer.appendChild(empty);
      return;
    }

    for (const radio of owned) {
      const row = document.createElement('div');
      row.className = 'owned-row';

      const name = document.createElement('span');
      name.className = 'owned-name';
      name.textContent = radio.name;

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn btn--small btn--ghost';
      remove.dataset.action = 'delete-combined';
      remove.dataset.channelId = radio.id;
      remove.textContent = 'Удалить';

      row.append(name, remove);
      ownedContainer.appendChild(row);
    }
  }

  #updateCombinedButton() {
    const count = this.combinedSelection.size;
    this.elements.createCombinedButton.disabled =
      count < MIN_COMBINED_SOURCES || count > MAX_COMBINED_SOURCES;
    this.elements.createCombinedButton.textContent =
      count === 0 ? 'Создать' : `Создать (${count})`;
  }

  /**
   * @param {object} state
   * @param {object|null} active
   */
  #renderTransmission(state, active) {
    const indicator = this.elements.radioTransmission;
    const speaker = state.speaker;

    if (state.transmitting === true && active !== null) {
      indicator.classList.remove('hidden');
      indicator.classList.remove('tx--remote');
      this.elements.transmissionText.textContent = `Передача в «${active.name}»`;
    } else if (speaker) {
      indicator.classList.remove('hidden');
      indicator.classList.add('tx--remote');
      this.elements.transmissionText.textContent = `Говорит ${speaker.name}`;
    } else {
      indicator.classList.add('hidden');
    }
  }

  /**
   * @param {{muted: boolean, level: number}} state
   */
  setMic(state) {
    this.elements.micBadge.textContent = state.muted ? 'Выключен' : 'Активен';
    this.elements.micBadge.className = state.muted ? 'badge badge--danger' : 'badge badge--ok';
    this.elements.muteButton.textContent = state.muted ? 'Включить микрофон' : 'Выключить микрофон';
    this.elements.muteButton.classList.toggle('btn--danger', !state.muted);
    this.elements.muteButton.classList.toggle('btn--primary', state.muted);

    const level = state.muted ? 0 : Math.round((state.level ?? 0) * 100);
    this.elements.micMeter.style.width = `${Math.min(100, level)}%`;
  }

  /**
   * @param {object} settings
   */
  setSettings(settings) {
    this.settings = settings;

    this.elements.selectMicMode.value = settings.microphone.mode;
    this.elements.rangeVolume.value = String(Math.round(settings.audio.outputVolume * 100));
    this.elements.rangeGain.value = String(Math.round(settings.audio.inputGain * 100));
    this.elements.rangeEffects.value = String(Math.round(settings.audio.effectsVolume * 100));
    this.elements.volumeValue.textContent = `${Math.round(settings.audio.outputVolume * 100)}%`;
    this.elements.gainValue.textContent = `${Math.round(settings.audio.inputGain * 100)}%`;
    this.elements.effectsValue.textContent = `${Math.round(settings.audio.effectsVolume * 100)}%`;
    this.elements.checkEcho.checked = settings.audio.echoCancellation;
    this.elements.checkNoise.checked = settings.audio.noiseSuppression;
    this.elements.checkAgc.checked = settings.audio.autoGainControl;
    this.elements.checkDuck.checked = settings.microphone.duckProximityWhileRadio;
    this.elements.keyRadio.textContent = formatAccelerator(settings.ptt.radioKey);
    this.elements.keyProximity.textContent = formatAccelerator(settings.ptt.proximityKey);
    this.elements.keySwitch.textContent = formatAccelerator(settings.ptt.switchRadioKey);
    this.elements.checkGlobalKeys.checked = settings.ptt.globalKeys === true;
    this.elements.checkHudEnabled.checked = settings.hud.enabled === true;
    this.elements.checkHudOnlyRoblox.checked = settings.hud.onlyRoblox === true;
    this.elements.checkHudNearby.checked = settings.hud.showNearby === true;
    this.elements.checkHudRadio.checked = settings.hud.showRadio === true;
    this.elements.checkHudCurrent.checked = settings.hud.showCurrentRadio === true;
    this.elements.rangeHudScale.value = String(Math.round(settings.hud.scale * 100));
    this.elements.hudScaleValue.textContent = `${Math.round(settings.hud.scale * 100)}%`;
    this.elements.rangeHudOpacity.value = String(Math.round(settings.hud.opacity * 100));
    this.elements.hudOpacityValue.textContent = `${Math.round(settings.hud.opacity * 100)}%`;

    this.elements.hintKeyRadio.textContent = formatAccelerator(settings.ptt.radioKey);
    this.elements.hintKeySwitch.textContent = formatAccelerator(settings.ptt.switchRadioKey);
    this.elements.hintSwitch.classList.toggle('hidden', !settings.ptt.switchRadioKey);
    this.elements.hintProximity.classList.toggle(
      'hidden',
      settings.microphone.mode !== 'pushToTalk',
    );
    this.elements.hintKeyProximity.textContent = formatAccelerator(settings.ptt.proximityKey);
  }

  /**
   * @param {{inputs: {deviceId: string, label: string}[], outputs: {deviceId: string, label: string}[]}} devices
   * @param {object} settings
   */
  setDevices(devices, settings) {
    this.#renderDeviceSelect(
      this.elements.selectInput,
      devices.inputs,
      settings.audio.inputDeviceId,
      'Системный микрофон',
    );

    this.#renderDeviceSelect(
      this.elements.selectOutput,
      devices.outputs,
      settings.audio.outputDeviceId,
      'Системное устройство вывода',
    );
  }

  /**
   * @param {HTMLSelectElement} select
   * @param {{deviceId: string, label: string}[]} options
   * @param {string} selected
   * @param {string} defaultLabel
   */
  #renderDeviceSelect(select, options, selected, defaultLabel) {
    select.textContent = '';

    const defaultOption = document.createElement('option');
    defaultOption.value = '';
    defaultOption.textContent = defaultLabel;
    select.appendChild(defaultOption);

    for (const device of options) {
      const option = document.createElement('option');
      option.value = device.deviceId;
      option.textContent = device.label;
      select.appendChild(option);
    }

    const known = options.some((device) => device.deviceId === selected);
    select.value = known ? selected : '';
  }

  /**
   * @param {{serverUrl: string, version: string}} info
   */
  setServerInfo(info) {
    this.elements.serverUrl.textContent = info.serverUrl;
    this.elements.appVersion.textContent = info.version;
  }

  /**
   * Показывает состояние обновления.
   *
   * @param {{
   *   status?: string,
   *   message?: string,
   *   latestVersion?: string|null,
   *   releaseUrl?: string|null,
   *   percent?: number,
   *   canCheck?: boolean,
   *   canDownload?: boolean,
   *   canInstall?: boolean,
   * }} state
   */
  setUpdateState(state) {
    const status = typeof state?.status === 'string' ? state.status : 'idle';
    const percent = Number.isFinite(state?.percent)
      ? Math.min(100, Math.max(0, Math.round(state.percent)))
      : 0;

    const labels = {
      idle: { text: 'Не проверялось', tone: 'muted' },
      checking: { text: 'Проверка…', tone: 'warn' },
      unsupported: { text: 'Недоступно', tone: 'muted' },
      up_to_date: { text: 'Актуально', tone: 'ok' },
      available: { text: 'Есть обновление', tone: 'warn' },
      downloading: { text: `Скачивание ${percent}%`, tone: 'warn' },
      ready: { text: 'Готово к установке', tone: 'ok' },
      installing: { text: 'Установка…', tone: 'warn' },
      error: { text: 'Ошибка', tone: 'danger' },
    };

    const label = labels[status] ?? labels.idle;

    this.elements.updateBadge.textContent = label.text;
    this.elements.updateBadge.className = `badge badge--${label.tone}`;
    this.elements.updateText.textContent =
      typeof state?.message === 'string' && state.message !== ''
        ? state.message
        : 'Проверьте наличие новой версии.';

    const showProgress = status === 'downloading';
    this.elements.updateProgress.classList.toggle('hidden', !showProgress);
    this.elements.updateProgressFill.style.width = `${percent}%`;

    this.elements.updateCheckButton.classList.toggle('hidden', status === 'unsupported');
    this.elements.updateCheckButton.disabled = state?.canCheck === false;

    const canDownload = state?.canDownload === true;
    const canInstall = state?.canInstall === true;

    this.updateActionMode = canInstall ? 'install' : 'download';

    this.elements.updateActionButton.classList.toggle('hidden', !canDownload && !canInstall);
    this.elements.updateActionButton.disabled = !canDownload && !canInstall;
    this.elements.updateActionButton.textContent = canInstall
      ? 'Установить и перезапустить'
      : 'Скачать обновление';

    this.elements.updateReleaseButton.classList.toggle(
      'hidden',
      typeof state?.releaseUrl !== 'string' || state.releaseUrl === '',
    );
  }

  /**
   * @param {string} message
   * @param {'info'|'success'|'error'} type
   */
  toast(message, type = 'info') {
    showToast(message, type);
  }

  /**
   * Включает или выключает отправку баг-репортов.
   *
   * @param {boolean} enabled
   */
  setBugReportEnabled(enabled) {
    this.bugReportsEnabled = enabled === true;
    this.elements.bugReportHint.textContent = this.bugReportsEnabled
      ? ''
      : 'Приём баг-репортов пока не настроен. Сообщите администратору проекта.';
    this.elements.bugReportHint.classList.toggle('hidden', this.bugReportsEnabled);
    this.#updateBugSubmitState();
  }

  /**
   * Показывает, к какому аккаунту будет привязан отчёт.
   *
   * @param {object} user
   */
  #renderBugAccount(user) {
    const name = user.discordGlobalName || user.discordUsername || 'Пользователь Discord';
    const roblox = user.roblox?.username ?? user.roblox?.id;

    this.elements.bugAccount.textContent =
      roblox === null || roblox === undefined
        ? `Отчёт будет привязан к Discord: ${name}`
        : `Отчёт будет привязан к Discord: ${name} · Roblox: ${roblox}`;
  }

  #openBugReport() {
    this.#setBugError(null);
    this.elements.bugOverlay.classList.remove('hidden');
    this.elements.bugDescription.focus();
  }

  #closeBugReport() {
    this.elements.bugOverlay.classList.add('hidden');
    this.#setBugError(null);
  }

  #updateBugSubmitState() {
    this.elements.bugSubmitButton.disabled =
      this.bugSubmitting || this.bugReportsEnabled !== true;
    this.elements.bugSubmitButton.textContent = this.bugSubmitting ? 'Отправка…' : 'Отправить';
  }

  /**
   * @param {string|null} message
   */
  #setBugError(message) {
    if (typeof message === 'string' && message !== '') {
      this.elements.bugError.textContent = message;
      this.elements.bugError.classList.remove('hidden');
      return;
    }

    this.elements.bugError.textContent = '';
    this.elements.bugError.classList.add('hidden');
  }

  async #submitBugReport() {
    if (this.bugSubmitting || this.bugReportsEnabled !== true) {
      return;
    }

    const section = this.elements.bugSection.value;
    const description = this.elements.bugDescription.value.trim();

    if (description === '') {
      this.#setBugError('Опишите, что именно работает неправильно.');
      this.elements.bugDescription.focus();
      return;
    }

    this.bugSubmitting = true;
    this.#setBugError(null);
    this.#updateBugSubmitState();

    try {
      await this.callbacks.onBugReportSubmit({ section, description });

      this.elements.bugDescription.value = '';
      this.#closeBugReport();
      this.toast('Баг-репорт отправлен. Спасибо!', 'success');
    } catch (err) {
      this.#setBugError(cleanIpcError(err, 'Не удалось отправить баг-репорт.'));
    } finally {
      this.bugSubmitting = false;
      this.#updateBugSubmitState();
    }
  }

  #openSettings() {
    this.elements.settingsOverlay.classList.remove('hidden');
  }

  #closeSettings() {
    this.elements.settingsOverlay.classList.add('hidden');
  }

  /** Начинает перехват клавиши. */
  #startKeyCapture(which) {
    if (this.capturing !== null) {
      return;
    }

    const buttons = {
      radio: this.elements.keyRadio,
      proximity: this.elements.keyProximity,
      switch: this.elements.keySwitch,
    };

    const button = buttons[which];

    this.capturing = { which, button, previous: button.textContent };
    button.classList.add('is-capturing');
    button.textContent = 'Нажмите клавишу';
  }

  #stopKeyCapture() {
    if (this.capturing === null) {
      return;
    }

    this.capturing.button.classList.remove('is-capturing');
    this.capturing = null;
  }

  /**
   * @param {string} action
   * @param {string} channelId
   */
  #handleRadioAction(action, channelId) {
    switch (action) {
      case 'select':
        this.callbacks.onRadioSelect(channelId);
        break;
      case 'delete-combined':
        this.callbacks.onRadioDeleteCombined(channelId);
        break;
      default:
        break;
    }
  }

  #bindEvents() {
    this.elements.loginButton.addEventListener('click', () => {
      if (!this.busy) {
        this.callbacks.onLogin();
      }
    });

    this.elements.logoutButton.addEventListener('click', () => {
      this.callbacks.onLogout();
    });

    this.elements.settingsButton.addEventListener('click', () => {
      this.#openSettings();
    });

    this.elements.settingsCloseButton.addEventListener('click', () => {
      this.#closeSettings();
    });

    this.elements.settingsOverlay.addEventListener('click', (event) => {
      if (event.target === this.elements.settingsOverlay) {
        this.#closeSettings();
      }
    });

    this.elements.bugButton.addEventListener('click', () => {
      this.#openBugReport();
    });

    this.elements.bugCloseButton.addEventListener('click', () => {
      this.#closeBugReport();
    });

    this.elements.bugCancelButton.addEventListener('click', () => {
      this.#closeBugReport();
    });

    this.elements.bugOverlay.addEventListener('click', (event) => {
      if (event.target === this.elements.bugOverlay) {
        this.#closeBugReport();
      }
    });

    this.elements.bugSubmitButton.addEventListener('click', () => {
      void this.#submitBugReport();
    });

    this.elements.reconnectButton.addEventListener('click', () => {
      this.callbacks.onReconnect();
    });

    this.elements.relinkButton.addEventListener('click', () => {
      this.callbacks.onRelink();
    });

    this.elements.updateCheckButton.addEventListener('click', () => {
      this.callbacks.onUpdateCheck();
    });

    this.elements.updateActionButton.addEventListener('click', () => {
      if (this.updateActionMode === 'install') {
        this.callbacks.onUpdateInstall();
      } else {
        this.callbacks.onUpdateDownload();
      }
    });

    this.elements.updateReleaseButton.addEventListener('click', () => {
      this.callbacks.onUpdateRelease();
    });

    this.elements.muteButton.addEventListener('click', () => {
      this.callbacks.onMuteToggle();
    });

    this.elements.selectMicMode.addEventListener('change', () => {
      this.callbacks.onSettingsChange({ microphone: { mode: this.elements.selectMicMode.value } });
    });

    this.elements.selectInput.addEventListener('change', () => {
      this.callbacks.onSettingsChange({
        audio: { inputDeviceId: this.elements.selectInput.value },
      });
    });

    this.elements.selectOutput.addEventListener('change', () => {
      this.callbacks.onSettingsChange({
        audio: { outputDeviceId: this.elements.selectOutput.value },
      });
    });

    this.elements.rangeVolume.addEventListener('input', () => {
      const value = Number(this.elements.rangeVolume.value);
      this.elements.volumeValue.textContent = `${value}%`;
    });

    this.elements.rangeVolume.addEventListener('change', () => {
      this.callbacks.onSettingsChange({
        audio: { outputVolume: Number(this.elements.rangeVolume.value) / 100 },
      });
    });

    this.elements.rangeEffects.addEventListener('input', () => {
      const value = Number(this.elements.rangeEffects.value);
      this.elements.effectsValue.textContent = `${value}%`;
    });

    this.elements.rangeEffects.addEventListener('change', () => {
      this.callbacks.onSettingsChange({
        audio: { effectsVolume: Number(this.elements.rangeEffects.value) / 100 },
      });
    });

    this.elements.rangeGain.addEventListener('input', () => {
      const value = Number(this.elements.rangeGain.value);
      this.elements.gainValue.textContent = `${value}%`;
    });

    this.elements.rangeGain.addEventListener('change', () => {
      this.callbacks.onSettingsChange({
        audio: { inputGain: Number(this.elements.rangeGain.value) / 100 },
      });
    });

    for (const [element, key] of [
      [this.elements.checkEcho, 'echoCancellation'],
      [this.elements.checkNoise, 'noiseSuppression'],
      [this.elements.checkAgc, 'autoGainControl'],
    ]) {
      element.addEventListener('change', () => {
        this.callbacks.onSettingsChange({ audio: { [key]: element.checked } });
      });
    }

    this.elements.checkDuck.addEventListener('change', () => {
      this.callbacks.onSettingsChange({
        microphone: { duckProximityWhileRadio: this.elements.checkDuck.checked },
      });
    });

    this.elements.keyRadio.addEventListener('click', () => {
      this.#startKeyCapture('radio');
    });

    this.elements.keyProximity.addEventListener('click', () => {
      this.#startKeyCapture('proximity');
    });

    this.elements.keySwitch.addEventListener('click', () => {
      this.#startKeyCapture('switch');
    });

    this.elements.checkGlobalKeys.addEventListener('change', () => {
      this.callbacks.onSettingsChange({
        ptt: { globalKeys: this.elements.checkGlobalKeys.checked },
      });
    });

    for (const [element, key] of [
      [this.elements.checkHudEnabled, 'enabled'],
      [this.elements.checkHudOnlyRoblox, 'onlyRoblox'],
      [this.elements.checkHudNearby, 'showNearby'],
      [this.elements.checkHudRadio, 'showRadio'],
      [this.elements.checkHudCurrent, 'showCurrentRadio'],
    ]) {
      element.addEventListener('change', () => {
        this.callbacks.onSettingsChange({ hud: { [key]: element.checked } });
      });
    }

    this.elements.rangeHudScale.addEventListener('input', () => {
      const value = Number(this.elements.rangeHudScale.value);
      this.elements.hudScaleValue.textContent = `${value}%`;
    });

    this.elements.rangeHudScale.addEventListener('change', () => {
      this.callbacks.onSettingsChange({
        hud: { scale: Number(this.elements.rangeHudScale.value) / 100 },
      });
    });

    this.elements.rangeHudOpacity.addEventListener('input', () => {
      const value = Number(this.elements.rangeHudOpacity.value);
      this.elements.hudOpacityValue.textContent = `${value}%`;
    });

    this.elements.rangeHudOpacity.addEventListener('change', () => {
      this.callbacks.onSettingsChange({
        hud: { opacity: Number(this.elements.rangeHudOpacity.value) / 100 },
      });
    });

    this.elements.radioColor.addEventListener('change', () => {
      const channelId = this.radioState?.activeId;

      if (typeof channelId === 'string') {
        this.callbacks.onRadioSetColor(channelId, this.elements.radioColor.value);
      }
    });

    this.elements.resetButton.addEventListener('click', () => {
      this.callbacks.onResetSettings();
    });

    this.elements.radioRefresh.addEventListener('click', () => {
      this.callbacks.onRadioRefresh();
    });

    this.elements.radioSlots.addEventListener('click', (event) => {
      const button = event.target instanceof HTMLElement ? event.target.closest('button') : null;

      if (!button || typeof button.dataset.channelId !== 'string') {
        return;
      }

      this.#handleRadioAction(button.dataset.action ?? '', button.dataset.channelId);
    });

    this.elements.listenList.addEventListener('click', (event) => {
      const button = event.target instanceof HTMLElement ? event.target.closest('button') : null;

      if (!button || button.disabled || typeof button.dataset.channelId !== 'string') {
        return;
      }

      if (button.dataset.action === 'listen') {
        this.callbacks.onRadioListen(
          button.dataset.channelId,
          button.dataset.listening !== 'true',
        );
      }
    });

    this.elements.combinedSources.addEventListener('change', (event) => {
      const input = event.target;

      if (!(input instanceof HTMLInputElement) || input.type !== 'checkbox') {
        return;
      }

      const sourceId = input.dataset.sourceId;

      if (typeof sourceId !== 'string') {
        return;
      }

      if (input.checked) {
        if (this.combinedSelection.size >= MAX_COMBINED_SOURCES) {
          input.checked = false;
          this.toast(
            `В смежную рацию можно объединить не более ${MAX_COMBINED_SOURCES} раций.`,
            'error',
          );
          return;
        }

        this.combinedSelection.add(sourceId);
      } else {
        this.combinedSelection.delete(sourceId);
      }

      this.#updateCombinedButton();
    });

    this.elements.createCombinedButton.addEventListener('click', () => {
      const name = this.elements.combinedName.value.trim();

      this.callbacks.onRadioCreateCombined([...this.combinedSelection], name);
      this.combinedSelection.clear();
      this.elements.combinedName.value = '';

      for (const input of this.elements.combinedSources.querySelectorAll('input')) {
        input.checked = false;
      }

      this.#updateCombinedButton();
    });

    this.elements.combinedOwned.addEventListener('click', (event) => {
      const button = event.target instanceof HTMLElement ? event.target.closest('button') : null;

      if (!button || typeof button.dataset.channelId !== 'string') {
        return;
      }

      this.#handleRadioAction(button.dataset.action ?? '', button.dataset.channelId);
    });

    const startTransmit = () => {
      this.callbacks.onRadioPttStart();
    };

    const stopTransmit = () => {
      this.callbacks.onRadioPttStop();
    };

    this.elements.transmitButton.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      this.elements.transmitButton.setPointerCapture?.(event.pointerId);
      startTransmit();
    });

    this.elements.transmitButton.addEventListener('pointerup', stopTransmit);
    this.elements.transmitButton.addEventListener('pointercancel', stopTransmit);
    this.elements.transmitButton.addEventListener('pointerleave', stopTransmit);

    window.addEventListener('keydown', (event) => {
      this.#handleKeyDown(event);
    });

    window.addEventListener('keyup', (event) => {
      this.#handleKeyUp(event);
    });

    window.addEventListener('blur', () => {
      this.callbacks.onRadioPttStop();
      this.callbacks.onProximityPttStop();
    });
  }

  /**
   * @param {KeyboardEvent} event
   */
  #handleKeyDown(event) {
    if (this.capturing !== null) {
      event.preventDefault();
      event.stopPropagation();

      if (event.key === 'Escape') {
        const { previous, button } = this.capturing;
        this.#stopKeyCapture();
        button.textContent = previous;
        return;
      }

      const accelerator = eventToAccelerator(event);

      if (accelerator === null) {
        this.toast('Эта клавиша не поддерживается. Выберите букву, цифру или F1–F24.', 'error');
        return;
      }

      const { which } = this.capturing;
      this.#stopKeyCapture();

      this.callbacks.onSettingsChange({ ptt: { [KEY_FIELDS[which]]: accelerator } });

      return;
    }

    const settingsOpen = !this.elements.settingsOverlay.classList.contains('hidden');
    const bugReportOpen = !this.elements.bugOverlay.classList.contains('hidden');

    if (event.key === 'Escape' && (settingsOpen || bugReportOpen)) {
      if (settingsOpen) {
        this.#closeSettings();
      }

      if (bugReportOpen) {
        this.#closeBugReport();
      }

      return;
    }

    // Пока открыты настройки или форма отчёта, PTT и смена рации
    // не должны срабатывать.
    if (settingsOpen || bugReportOpen) {
      return;
    }

    if (this.settings === null || isEditableTarget(event.target)) {
      return;
    }

    const ptt = this.settings.ptt;

    if (!event.repeat && eventMatchesAccelerator(event, ptt.radioKey)) {
      event.preventDefault();
      this.callbacks.onRadioPttStart();
      return;
    }

    if (!event.repeat && eventMatchesAccelerator(event, ptt.switchRadioKey)) {
      event.preventDefault();
      this.callbacks.onRadioNext();
      return;
    }

    if (
      !event.repeat &&
      this.settings.microphone.mode === 'pushToTalk' &&
      eventMatchesAccelerator(event, ptt.proximityKey)
    ) {
      event.preventDefault();
      this.callbacks.onProximityPttStart();
    }
  }

  /**
   * @param {KeyboardEvent} event
   */
  #handleKeyUp(event) {
    if (this.settings === null) {
      return;
    }

    const ptt = this.settings.ptt;

    // Сравниваем только клавишу: модификатор мог быть нажат или отпущен
    // уже после PTT, и передача не должна «зависнуть».
    if (codeMatchesAccelerator(event.code ?? '', ptt.radioKey)) {
      this.callbacks.onRadioPttStop();
    }

    if (codeMatchesAccelerator(event.code ?? '', ptt.proximityKey)) {
      this.callbacks.onProximityPttStop();
    }
  }

  /**
   * Обрабатывает клавишу из пассивного глобального перехвата.
   *
   * Главный процесс присылает событие, только когда окно клиента неактивно.
   * Клавиша при этом уже дошла до игры, поэтому `preventDefault` не нужен.
   * Настройки и режим микрофона проверяются те же, что и для локальных клавиш.
   *
   * @param {{action: 'down'|'up', code: string, ctrlKey?: boolean, altKey?: boolean, shiftKey?: boolean, metaKey?: boolean}} event
   */
  handleGlobalKey(event) {
    if (typeof event !== 'object' || event === null || this.settings === null) {
      return;
    }

    if (typeof event.code !== 'string' || event.code === '') {
      return;
    }

    // Запись новой клавиши возможна только в активном окне: глобальное
    // событие в этот момент не должно менять настройку.
    if (this.capturing !== null) {
      return;
    }

    if (
      !this.elements.settingsOverlay.classList.contains('hidden') ||
      !this.elements.bugOverlay.classList.contains('hidden')
    ) {
      return;
    }

    const ptt = this.settings.ptt;

    if (event.action === 'down') {
      if (eventMatchesAccelerator(event, ptt.radioKey)) {
        this.callbacks.onRadioPttStart();
        return;
      }

      if (eventMatchesAccelerator(event, ptt.switchRadioKey)) {
        this.callbacks.onRadioNext();
        return;
      }

      if (
        this.settings.microphone.mode === 'pushToTalk' &&
        eventMatchesAccelerator(event, ptt.proximityKey)
      ) {
        this.callbacks.onProximityPttStart();
      }

      return;
    }

    if (event.action === 'up') {
      if (codeMatchesAccelerator(event.code, ptt.radioKey)) {
        this.callbacks.onRadioPttStop();
      }

      if (codeMatchesAccelerator(event.code, ptt.proximityKey)) {
        this.callbacks.onProximityPttStop();
      }
    }
  }
}
