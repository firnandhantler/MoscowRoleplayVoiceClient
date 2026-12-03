'use strict';

/**
 * Пассивный глобальный перехват клавиш.
 *
 * `uiohook-napi` слушает клавиатуру на уровне системы и не блокирует
 * нажатия: клавиша по-прежнему доходит до активного приложения (Roblox,
 * браузер, чат). Клиент только узнаёт о нажатии и отпускании PTT-клавиш.
 *
 * Коды uiohook не совпадают с `KeyboardEvent.code`, поэтому здесь же
 * выполняется перевод в привычные `KeyR`, `Digit1`, `F5` и т. п.
 * Решение о том, какая настройка соответствует клавише, принимает renderer.
 */

/**
 * @typedef {{action: 'down'|'up', code: string, ctrlKey: boolean, altKey: boolean, shiftKey: boolean, metaKey: boolean}} GlobalKeyEvent
 */

/**
 * Переводит имя клавиши из `UiohookKey` в `KeyboardEvent.code`.
 *
 * Поддерживаются только клавиши, которые допускает формат акселератора
 * в настройках: буквы, цифры и F1–F24. Остальные нажатия не нужны.
 *
 * @param {string} name
 * @returns {string|null}
 */
function nameToCode(name) {
  if (/^[A-Z]$/.test(name)) {
    return `Key${name}`;
  }

  if (/^[0-9]$/.test(name)) {
    return `Digit${name}`;
  }

  if (/^Numpad[0-9]$/.test(name)) {
    return name;
  }

  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(name)) {
    return name;
  }

  return null;
}

class GlobalKeys {
  /**
   * @param {{logger?: {warn: Function, info: Function}}} [options]
   */
  constructor({ logger = console } = {}) {
    this.logger = logger;
    this.started = false;
    this.unavailable = false;
    /** @type {object|null} */
    this.uIOhook = null;
    /** @type {(event: GlobalKeyEvent) => void} */
    this.onKey = () => {};
    /** @type {Set<number>} */
    this.pressed = new Set();
    /** @type {Map<number, string>} */
    this.codes = new Map();
    /** @type {((event: object) => void)|null} */
    this.onKeyDown = null;
    /** @type {((event: object) => void)|null} */
    this.onKeyUp = null;
  }

  /**
   * Загружает нативную библиотеку и переводит коды клавиш.
   *
   * @returns {boolean}
   */
  #load() {
    if (this.uIOhook !== null) {
      return true;
    }

    if (this.unavailable) {
      return false;
    }

    try {
      // eslint-disable-next-line global-require
      const { uIOhook, UiohookKey } = require('uiohook-napi');

      for (const [name, keycode] of Object.entries(UiohookKey)) {
        if (typeof keycode !== 'number') {
          continue;
        }

        const code = nameToCode(name);

        if (code !== null && !this.codes.has(keycode)) {
          this.codes.set(keycode, code);
        }
      }

      this.uIOhook = uIOhook;

      return true;
    } catch (err) {
      this.unavailable = true;
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Глобальный перехват клавиш недоступен: библиотека uiohook-napi не загрузилась.',
      );

      return false;
    }
  }

  /**
   * Запускает прослушивание клавиатуры.
   *
   * @param {(event: GlobalKeyEvent) => void} onKey
   * @returns {boolean}
   */
  start(onKey) {
    if (this.started) {
      this.onKey = onKey;
      return true;
    }

    if (!this.#load()) {
      return false;
    }

    this.onKey = onKey;
    this.onKeyDown = (event) => {
      this.#handle(event, 'down');
    };
    this.onKeyUp = (event) => {
      this.#handle(event, 'up');
    };

    try {
      this.uIOhook.on('keydown', this.onKeyDown);
      this.uIOhook.on('keyup', this.onKeyUp);
      this.uIOhook.start();
      this.started = true;
      this.logger.info('Глобальный перехват клавиш запущен (пассивный режим).');

      return true;
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Не удалось запустить глобальный перехват клавиш.',
      );

      this.#resetListeners();

      return false;
    }
  }

  /** Останавливает прослушивание. */
  stop() {
    if (!this.started) {
      return;
    }

    try {
      this.uIOhook?.stop();
    } catch {
      // Библиотека могла уже остановиться.
    }

    this.#resetListeners();
    this.started = false;
    this.pressed.clear();
  }

  #resetListeners() {
    if (this.uIOhook !== null) {
      try {
        if (this.onKeyDown !== null) {
          this.uIOhook.off('keydown', this.onKeyDown);
        }

        if (this.onKeyUp !== null) {
          this.uIOhook.off('keyup', this.onKeyUp);
        }
      } catch {
        // Слушатели могли быть уже сняты.
      }
    }

    this.onKeyDown = null;
    this.onKeyUp = null;
  }

  /**
   * @param {{keycode: number, ctrlKey?: boolean, altKey?: boolean, shiftKey?: boolean, metaKey?: boolean}} raw
   * @param {'down'|'up'} action
   */
  #handle(raw, action) {
    const keycode = raw?.keycode;

    if (typeof keycode !== 'number') {
      return;
    }

    const code = this.codes.get(keycode);

    if (code === undefined) {
      return;
    }

    // Автоповтор удерживаемой клавиши не должен заново запускать передачу.
    if (action === 'down') {
      if (this.pressed.has(keycode)) {
        return;
      }

      this.pressed.add(keycode);
    } else {
      if (!this.pressed.has(keycode)) {
        return;
      }

      this.pressed.delete(keycode);
    }

    this.onKey({
      action,
      code,
      ctrlKey: raw.ctrlKey === true,
      altKey: raw.altKey === true,
      shiftKey: raw.shiftKey === true,
      metaKey: raw.metaKey === true,
    });
  }
}

module.exports = { GlobalKeys, nameToCode };
