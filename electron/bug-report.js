'use strict';

/**
 * Отправка баг-репортов из главного процесса на сервер MoscowRoleplay Voice.
 *
 * Renderer присылает только раздел и текст. Сервер сам определяет автора по
 * токену проверенной сессии Discord, формирует идентификатор и время отчёта и
 * записывает строку в Google Таблицу. Клиент не содержит ни адреса Apps Script,
 * ни секретов Google: всё это остаётся на сервере.
 *
 * Ожидаемый ответ сервера — JSON `{ "ok": true }` со статусом 200.
 */

const { requestJson, readServerError } = require('./http');

const ENDPOINT_PATH = '/bug-reports';
const MAX_DESCRIPTION_LENGTH = 4_000;
const MIN_DESCRIPTION_LENGTH = 3;
const SUBMIT_COOLDOWN_MS = 15_000;
const REQUEST_TIMEOUT_MS = 15_000;

/** Разделы отчёта. Значения совпадают с вариантами в интерфейсе. */
const SECTIONS = Object.freeze({
  web: 'Веб-интерфейс',
  voice: 'Войс',
  typo: 'Опечатка',
  broken: 'Неработающие функции',
  other: 'Другое',
});

/**
 * Ошибка отправки баг-репорта с машиночитаемым кодом.
 */
class BugReportError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   */
  constructor(message, code) {
    super(message);
    this.name = 'BugReportError';
    this.code = code;
  }
}

/**
 * Проверяет и нормализует пользовательский ввод.
 *
 * @param {unknown} input
 * @returns {{section: string, description: string}}
 */
function validateInput(input) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new BugReportError('Некорректные данные баг-репорта.', 'bug_report_invalid');
  }

  const section = typeof input.section === 'string' ? input.section : '';

  if (!Object.hasOwn(SECTIONS, section)) {
    throw new BugReportError('Выберите раздел баг-репорта.', 'bug_report_invalid_section');
  }

  const description = typeof input.description === 'string' ? input.description.trim() : '';

  if (description.length < MIN_DESCRIPTION_LENGTH) {
    throw new BugReportError(
      'Опишите ошибку хотя бы несколькими словами.',
      'bug_report_empty_description',
    );
  }

  if (description.length > MAX_DESCRIPTION_LENGTH) {
    throw new BugReportError(
      `Описание не должно превышать ${MAX_DESCRIPTION_LENGTH} символов.`,
      'bug_report_description_too_long',
    );
  }

  return { section, description };
}

class BugReportService {
  /**
   * @param {{
   *   serverUrl: string,
   *   getToken: () => string|null,
   *   appVersion: string,
   * }} options
   */
  constructor({ serverUrl, getToken, appVersion }) {
    this.serverUrl = typeof serverUrl === 'string' && serverUrl !== '' ? serverUrl : null;
    this.getToken = getToken;
    this.appVersion = appVersion;
    this.inFlight = false;
    this.lastSubmittedAt = 0;
  }

  /** @returns {boolean} */
  isEnabled() {
    return this.serverUrl !== null;
  }

  /**
   * Проверяет отчёт и отправляет его на сервер.
   *
   * @param {unknown} input
   * @returns {Promise<{ok: true}>}
   */
  async submit(input) {
    if (this.serverUrl === null) {
      throw new BugReportError(
        'Не удалось определить адрес сервера. Проверьте client-config.json.',
        'bug_report_not_configured',
      );
    }

    const token = this.getToken();

    if (typeof token !== 'string' || token === '') {
      throw new BugReportError(
        'Войдите через Discord, чтобы отправить баг-репорт.',
        'not_authenticated',
      );
    }

    const { section, description } = validateInput(input);

    if (this.inFlight) {
      throw new BugReportError(
        'Отчёт уже отправляется. Подождите несколько секунд.',
        'bug_report_busy',
      );
    }

    if (Date.now() - this.lastSubmittedAt < SUBMIT_COOLDOWN_MS) {
      throw new BugReportError(
        'Слишком часто. Подождите несколько секунд перед новым отчётом.',
        'bug_report_rate_limited',
      );
    }

    this.inFlight = true;

    try {
      let response;

      try {
        response = await requestJson(`${this.serverUrl}${ENDPOINT_PATH}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: {
            section,
            description,
            appVersion: this.appVersion,
            platform: process.platform,
            serverUrl: this.serverUrl,
          },
          timeoutMs: REQUEST_TIMEOUT_MS,
        });
      } catch (err) {
        throw new BugReportError(
          err instanceof Error
            ? err.message
            : 'Не удалось отправить отчёт. Проверьте соединение и попробуйте снова.',
          'bug_report_network',
        );
      }

      if (response.status === 200 && response.data?.ok === true) {
        this.lastSubmittedAt = Date.now();
        return { ok: true };
      }

      const error = readServerError(response, 'Сервис отчётов не принял сообщение. Попробуйте позже.');

      if (response.status === 401) {
        throw new BugReportError(
          'Сессия истекла. Войдите через Discord заново.',
          'not_authenticated',
        );
      }

      throw new BugReportError(error.message, error.code);
    } finally {
      this.inFlight = false;
    }
  }
}

module.exports = {
  BugReportError,
  BugReportService,
  MAX_DESCRIPTION_LENGTH,
  SECTIONS,
  validateInput,
};
