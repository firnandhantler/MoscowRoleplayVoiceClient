'use strict';

/**
 * HUD поверх Roblox.
 *
 * HUD — отдельное прозрачное окно Electron без рамки и фокуса. Оно
 * позиционируется по прямоугольнику активного окна Roblox и показывается
 * только когда игра в фокусе и игрок находится на сервере ER:LC.
 *
 * Окно не перехватывает мышь и не забирает фокус (`focusable: false`,
 * `setIgnoreMouseEvents`, `showInactive`), поэтому игра продолжает работать
 * так, будто HUD — часть её интерфейса.
 */

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { BrowserWindow, screen } = require('electron');

const { isRobloxWindow } = require('./window-tracker');

const hudEntryPath = path.join(__dirname, '..', 'renderer', 'hud.html');
const hudEntryUrl = pathToFileURL(hudEntryPath).href;

class HudOverlay {
  /**
   * @param {{settings: import('./settings.js').SettingsStore, logger?: {warn: Function, info: Function}}} options
   */
  constructor({ settings, logger = console }) {
    this.settings = settings;
    this.logger = logger;

    /** @type {BrowserWindow|null} */
    this.window = null;
    this.created = false;
    this.loaded = false;
    this.visible = false;
    this.lastPayload = '';
    this.lastBounds = '';
    /** @type {ReturnType<typeof setInterval>|null} */
    this.topmostTimer = null;

    /** @type {object|null} */
    this.content = null;
    /** @type {{name: string, left: number, top: number, right: number, bottom: number}|null} */
    this.tracker = null;
    /**
     * Последний известный прямоугольник окна Roblox.
     *
     * Нужен, когда HUD разрешён поверх любых окон: если игрок переключился
     * в браузер, HUD остаётся на месте игры, а не переезжает за курсором.
     *
     * @type {{name: string, left: number, top: number, right: number, bottom: number}|null}
     */
    this.robloxTracker = null;
  }

  /** Создаёт окно HUD (скрытым). */
  create() {
    if (this.created) {
      return;
    }

    const window = new BrowserWindow({
      width: 640,
      height: 480,
      x: -10_000,
      y: -10_000,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      hasShadow: false,
      acceptFirstMouse: false,
      enableLargerThanScreen: true,
      alwaysOnTop: true,
      webPreferences: {
        preload: path.join(__dirname, 'hud-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        spellcheck: false,
        backgroundThrottling: false,
        devTools: false,
      },
    });

    this.window = window;
    this.created = true;

    window.removeMenu();
    window.setFullScreenable(false);
    window.setAlwaysOnTop(true, 'screen-saver');
    window.setIgnoreMouseEvents(true, { forward: false });

    if (typeof window.setVisibleOnAllWorkspaces === 'function') {
      window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }

    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    window.webContents.on('will-navigate', (event, url) => {
      if (url !== hudEntryUrl) {
        event.preventDefault();
      }
    });

    window.webContents.on('will-attach-webview', (event) => {
      event.preventDefault();
    });

    window.webContents.on('did-finish-load', () => {
      this.loaded = true;
      this.lastPayload = '';
      this.#render();
    });

    window.on('closed', () => {
      this.window = null;
      this.created = false;
      this.loaded = false;
      this.visible = false;
      this.#stopTopmostLoop();
    });

    // Игра может перейти в полноэкранный режим и перестроить z-порядок окон.
    // Периодически подтверждаем верхний уровень, пока HUD видим.
    this.topmostTimer = setInterval(() => {
      if (this.visible) {
        this.#assertTopMost();
      }
    }, 1000);

    void window.loadFile(hudEntryPath);
  }

  /**
   * Возвращает окно HUD на верхний уровень.
   *
   * Roblox работает в безрамочном полноэкранном режиме, поэтому topmost-окно
   * остаётся поверх игры. Повторный вызов нужен, если игра или другая
   * topmost-программа перестроила z-порядок.
   */
  #assertTopMost() {
    if (this.window === null || this.window.isDestroyed()) {
      return;
    }

    try {
      this.window.setAlwaysOnTop(true, 'screen-saver');
      this.window.moveTop();
    } catch {
      // Окно могло закрыться между проверкой и вызовом.
    }
  }

  /**
   * Обновляет содержимое HUD (ники рядом, рации, активная рация).
   *
   * @param {object} content
   */
  setContent(content) {
    if (typeof content !== 'object' || content === null) {
      return;
    }

    this.content = {
      inGame: content.inGame === true,
      // Ограничение защищает главный процесс от случайно огромного списка.
      nearby: Array.isArray(content.nearby) ? content.nearby.slice(0, 64) : [],
      speakers: Array.isArray(content.speakers) ? content.speakers.slice(0, 32) : [],
      pttActive: content.pttActive === true,
      currentRadio: content.currentRadio ?? null,
    };

    this.#render();
  }

  /**
   * Обновляет данные активного окна.
   *
   * @param {object|null} state
   */
  setTracker(state) {
    this.tracker = state;

    if (isRobloxWindow(state)) {
      this.robloxTracker = state;
    }

    this.#render();
  }

  /**
   * Пересчитывает видимость и положение HUD.
   */
  refresh() {
    this.#render();
  }

  /** Скрывает HUD. */
  hide() {
    if (this.window !== null && !this.window.isDestroyed() && this.visible) {
      this.window.hide();
    }

    this.visible = false;
    this.lastPayload = '';
  }

  close() {
    this.#stopTopmostLoop();

    if (this.window !== null && !this.window.isDestroyed()) {
      this.window.destroy();
    }

    this.window = null;
    this.created = false;
    this.visible = false;
  }

  #stopTopmostLoop() {
    if (this.topmostTimer !== null) {
      clearInterval(this.topmostTimer);
      this.topmostTimer = null;
    }
  }

  #shouldShow() {
    const hud = this.settings.get().hud;

    if (hud.enabled !== true || this.content?.inGame !== true) {
      return false;
    }

    if (hud.onlyRoblox !== true) {
      return this.robloxTracker !== null;
    }

    return isRobloxWindow(this.tracker);
  }

  #render() {
    if (this.window === null || this.window.isDestroyed()) {
      return;
    }

    if (!this.#shouldShow()) {
      this.hide();
      return;
    }

    const bounds = this.#windowBounds();

    if (bounds === null) {
      this.hide();
      return;
    }

    const hud = this.settings.get().hud;
    const payload = {
      enabled: hud.enabled,
      showNearby: hud.showNearby,
      showRadio: hud.showRadio,
      showCurrentRadio: hud.showCurrentRadio,
      scale: hud.scale,
      opacity: hud.opacity,
      content: this.content,
    };

    const serialized = JSON.stringify(payload);

    if (this.loaded && serialized !== this.lastPayload) {
      this.lastPayload = serialized;
      this.window.webContents.send('hud:state', payload);
    }

    // setBounds на каждом кадре вызывает лишние перерисовки и может
    // «дрожать» на границе. Обновляем окно только при реальном смещении.
    const serializedBounds = `${bounds.x}:${bounds.y}:${bounds.width}:${bounds.height}`;

    if (serializedBounds !== this.lastBounds) {
      this.window.setBounds(bounds);
      this.lastBounds = serializedBounds;

      // Переход игры в полноэкранный режим меняет размер окна и может
      // перестроить z-порядок — сразу возвращаем HUD наверх.
      if (this.visible) {
        this.#assertTopMost();
      }
    }

    if (!this.visible && this.loaded) {
      this.window.showInactive();
      this.visible = true;
      this.#assertTopMost();
    }
  }

  /**
   * Переводит физические координаты окна в DIP и ограничивает разумными
   * значениями. На Windows координаты Win32 заданы в физических пикселях,
   * а Electron ожидает device-independent pixels.
   *
   * @returns {{x: number, y: number, width: number, height: number}|null}
   */
  #windowBounds() {
    const tracker = this.robloxTracker;

    if (tracker === null) {
      return null;
    }

    const { left, top, right, bottom } = tracker;

    let x = left;
    let y = top;
    let width = right - left;
    let height = bottom - top;

    if (typeof screen.screenToDipPoint === 'function') {
      try {
        const topLeft = screen.screenToDipPoint({ x: left, y: top });
        const bottomRight = screen.screenToDipPoint({ x: right, y: bottom });

        x = topLeft.x;
        y = topLeft.y;
        width = bottomRight.x - topLeft.x;
        height = bottomRight.y - topLeft.y;
      } catch {
        // Некоторые драйверы не поддерживают перевод: используем как есть.
      }
    }

    if (width <= 0 || height <= 0) {
      return null;
    }

    return {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
    };
  }
}

module.exports = { HudOverlay, hudEntryPath, hudEntryUrl };
