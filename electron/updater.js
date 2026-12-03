'use strict';

/**
 * Обновление Windows-клиента через GitHub Releases.
 *
 * Схема:
 * 1. Главный процесс запрашивает последний релиз публичного репозитория клиента.
 * 2. Версия релиза сравнивается с версией установленного приложения.
 * 3. Установщик скачивается по HTTPS во временную папку, проверяются размер
 *    и SHA-256 (digest из GitHub API).
 * 4. Установщик запускается в тихом режиме с флагом `--updated`, приложение
 *    закрывается. NSIS обновляет файлы на месте, сохраняя `%APPDATA%`.
 *
 * Renderer не получает путь к установщику и не может запустить произвольный
 * файл: IPC-обработчики работают только с состоянием этого модуля.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const https = require('node:https');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { app, shell } = require('electron');

const { requestJson } = require('./http');

/** Публичный репозиторий с установщиками. */
const REPOSITORY = 'firnandhantler/MoscowRoleplayVoiceClient';
const RELEASES_PAGE = `https://github.com/${REPOSITORY}/releases`;
const LATEST_RELEASE_URL = `https://api.github.com/repos/${REPOSITORY}/releases/latest`;
const USER_AGENT = 'MoscowRoleplayVoice-Client';

const RELEASE_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 5;
/** Ограничение защищает от подмены установщика гигантским файлом. */
const MAX_INSTALLER_BYTES = 300 * 1024 * 1024;
/** Как часто отправлять прогресс скачивания в renderer. */
const PROGRESS_STEP_PERCENT = 2;

/**
 * Допустимые узлы для скачивания установщика. GitHub отдаёт файлы с
 * github.com и перенаправляет на *.githubusercontent.com.
 *
 * @param {string} hostname
 * @returns {boolean}
 */
function isAllowedDownloadHost(hostname) {
  const host = hostname.toLowerCase();
  return host === 'github.com' || host.endsWith('.github.com') || host.endsWith('.githubusercontent.com');
}

/**
 * Приводит версию к виду `1.2.3`, отбрасывая префикс `v` и суффикс prerelease.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
function normalizeVersion(value) {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(trimmed);

  return match === null ? null : `${match[1]}.${match[2]}.${match[3]}`;
}

/**
 * Сравнивает версии по числовым частям.
 *
 * @param {string} left
 * @param {string} right
 * @returns {number} 1, если left новее; -1, если старее; 0 при равенстве.
 */
function compareVersions(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);

  for (let index = 0; index < 3; index += 1) {
    if (a[index] > b[index]) {
      return 1;
    }

    if (a[index] < b[index]) {
      return -1;
    }
  }

  return 0;
}

/**
 * Ищет установщик в списке файлов релиза.
 *
 * @param {unknown} assets
 * @param {string} version
 * @returns {{name: string, size: number|null, digest: string|null, url: string}|null}
 */
function findInstallerAsset(assets, version) {
  if (!Array.isArray(assets)) {
    return null;
  }

  const executables = assets.filter(
    (asset) =>
      asset !== null &&
      typeof asset === 'object' &&
      typeof asset.name === 'string' &&
      asset.name.toLowerCase().endsWith('.exe') &&
      typeof asset.browser_download_url === 'string',
  );

  const expectedName = `MoscowRoleplay-Voice-Setup-${version}.exe`;
  const selected =
    executables.find((asset) => asset.name === expectedName) ??
    executables.find((asset) => asset.name.includes(version)) ??
    null;

  if (selected === null) {
    return null;
  }

  return {
    name: selected.name,
    size: Number.isFinite(selected.size) && selected.size > 0 ? selected.size : null,
    digest: typeof selected.digest === 'string' ? selected.digest : null,
    url: selected.browser_download_url,
  };
}

/**
 * Проверяет digest из GitHub API формата `sha256:<hex>`.
 *
 * @param {string|null} digest
 * @returns {string|null} Ожидаемый hex-хеш или null.
 */
function parseDigest(digest) {
  if (typeof digest !== 'string') {
    return null;
  }

  const match = /^sha256:([a-f0-9]{64})$/i.exec(digest.trim());
  return match === null ? null : match[1].toLowerCase();
}

/**
 * Приводит размер к строке на русском языке.
 *
 * @param {number} bytes
 * @returns {string}
 */
function formatMegabytes(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} МБ`;
}

/**
 * Загружает файл по HTTPS с поддержкой перенаправлений.
 *
 * @param {string} urlString
 * @param {string} destination
 * @param {{
 *   expectedSize: number|null,
 *   expectedHash: string|null,
 *   onProgress: ((received: number, total: number) => void)|null,
 * }} options
 * @param {number} redirects
 * @returns {Promise<void>}
 */
function downloadFile(urlString, destination, options, redirects = 0) {
  return new Promise((resolve, reject) => {
    let url;

    try {
      url = new URL(urlString);
    } catch {
      reject(new Error('GitHub передал некорректный адрес установщика.'));
      return;
    }

    if (url.protocol !== 'https:') {
      reject(new Error('Установщик должен скачиваться только по HTTPS.'));
      return;
    }

    if (!isAllowedDownloadHost(url.hostname)) {
      reject(new Error('GitHub передал недопустимый адрес установщика.'));
      return;
    }

    const request = https.get(
      url,
      {
        headers: { Accept: 'application/octet-stream', 'User-Agent': USER_AGENT },
        timeout: DOWNLOAD_TIMEOUT_MS,
      },
      (response) => {
        const status = response.statusCode ?? 0;

        if (status >= 300 && status < 400 && typeof response.headers.location === 'string') {
          response.resume();

          if (redirects >= MAX_REDIRECTS) {
            reject(new Error('Слишком много перенаправлений при скачивании обновления.'));
            return;
          }

          const nextUrl = new URL(response.headers.location, url).toString();

          downloadFile(nextUrl, destination, options, redirects + 1).then(resolve, reject);
          return;
        }

        if (status !== 200) {
          response.resume();
          reject(new Error(`GitHub вернул код ${status} при скачивании обновления.`));
          return;
        }

        const contentLength = Number(response.headers['content-length']);
        const total = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : null;

        if (total !== null && total > MAX_INSTALLER_BYTES) {
          response.resume();
          reject(new Error('Установщик обновления слишком большой.'));
          return;
        }

        if (total !== null && options.expectedSize !== null && total !== options.expectedSize) {
          response.resume();
          reject(new Error('Размер установщика не совпадает с данными GitHub.'));
          return;
        }

        const hash = crypto.createHash('sha256');
        const file = fs.createWriteStream(destination, { flags: 'w' });
        let received = 0;
        let settled = false;

        const fail = (err) => {
          if (settled) {
            return;
          }

          settled = true;
          file.destroy();
          request.destroy();
          reject(err);
        };

        response.on('data', (chunk) => {
          received += chunk.length;

          if (received > MAX_INSTALLER_BYTES) {
            fail(new Error('Установщик обновления слишком большой.'));
            return;
          }

          hash.update(chunk);
          options.onProgress?.(received, total);
        });

        response.on('error', fail);
        file.on('error', fail);
        file.on('finish', () => {
          if (settled) {
            return;
          }

          settled = true;

          if (options.expectedSize !== null && received !== options.expectedSize) {
            reject(new Error('Размер скачанного установщика не совпадает с данными GitHub.'));
            return;
          }

          const actualHash = hash.digest('hex');

          if (options.expectedHash !== null && actualHash !== options.expectedHash) {
            reject(new Error('Контрольная сумма установщика не совпала. Скачивание отменено.'));
            return;
          }

          resolve();
        });

        response.pipe(file);
      },
    );

    request.on('timeout', () => {
      request.destroy(new Error('Превышено время ожидания скачивания обновления.'));
    });

    request.on('error', (err) => {
      reject(err instanceof Error ? err : new Error('Не удалось скачать обновление.'));
    });
  });
}

/**
 * Управляет проверкой, скачиванием и установкой обновлений.
 */
class UpdateManager {
  /**
   * @param {{
   *   currentVersion: string,
   *   onState?: ((state: object) => void)|null,
   * }} options
   */
  constructor({ currentVersion, onState = null }) {
    this.currentVersion = normalizeVersion(currentVersion) ?? currentVersion;
    this.onState = onState;
    /** @type {object|null} */
    this.release = null;
    /** @type {string|null} */
    this.installerPath = null;
    /** @type {Promise<object>|null} */
    this.downloadPromise = null;
    this.installing = false;
    this.state = {
      status: 'idle',
      currentVersion: this.currentVersion,
      latestVersion: null,
      message: 'Проверьте наличие новой версии.',
      releaseUrl: null,
      assetSize: null,
      percent: 0,
      canCheck: true,
      canDownload: false,
      canInstall: false,
    };
  }

  /** @returns {object} */
  getState() {
    return { ...this.state };
  }

  /** @returns {string|null} */
  getReleaseUrl() {
    return this.state.releaseUrl;
  }

  /**
   * Обновляет состояние и сообщает о нём renderer'у.
   *
   * @param {object} patch
   */
  #setState(patch) {
    this.state = { ...this.state, ...patch };
    this.onState?.(this.getState());
  }

  /**
   * Проверяет последний релиз на GitHub.
   *
   * @returns {Promise<object>}
   */
  async check() {
    if (this.installing) {
      return this.getState();
    }

    if (!app.isPackaged) {
      this.#setState({
        status: 'unsupported',
        message: 'Обновления доступны только в установленной версии приложения.',
        latestVersion: null,
        releaseUrl: null,
        percent: 0,
        canCheck: false,
        canDownload: false,
        canInstall: false,
      });

      return this.getState();
    }

    // Уже скачанный установщик не нужно проверять и скачивать заново.
    if (this.state.status === 'ready' && this.installerPath !== null) {
      return this.getState();
    }

    this.#setState({
      status: 'checking',
      message: 'Проверка обновлений на GitHub…',
      latestVersion: null,
      releaseUrl: null,
      assetSize: null,
      percent: 0,
      canCheck: false,
      canDownload: false,
      canInstall: false,
    });

    try {
      const response = await requestJson(LATEST_RELEASE_URL, {
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        timeoutMs: RELEASE_TIMEOUT_MS,
      });

      if (response.status === 404) {
        throw new Error('Опубликованных релизов пока нет.');
      }

      if (response.status === 403 || response.status === 429) {
        throw new Error('GitHub временно ограничил проверку обновлений. Повторите позже.');
      }

      if (response.status !== 200 || typeof response.data !== 'object' || response.data === null) {
        throw new Error(`GitHub вернул код ${response.status} при проверке обновлений.`);
      }

      const release = response.data;
      const latestVersion = normalizeVersion(release.tag_name);

      if (latestVersion === null) {
        throw new Error('Не удалось определить версию последнего релиза.');
      }

      const releaseUrl =
        typeof release.html_url === 'string' &&
        release.html_url.startsWith(`https://github.com/${REPOSITORY}/releases/`)
          ? release.html_url
          : RELEASES_PAGE;

      if (compareVersions(latestVersion, this.currentVersion) <= 0) {
        await this.#discardInstaller();
        this.release = null;
        this.#setState({
          status: 'up_to_date',
          latestVersion,
          releaseUrl,
          message: `Установлена последняя версия ${this.currentVersion}.`,
          percent: 0,
          canCheck: true,
          canDownload: false,
          canInstall: false,
        });

        return this.getState();
      }

      const asset = findInstallerAsset(release.assets, latestVersion);

      if (asset === null) {
        this.release = null;
        throw new Error(
          `В релизе ${latestVersion} нет установщика MoscowRoleplay Voice. Скачайте его со страницы релиза.`,
        );
      }

      this.release = {
        version: latestVersion,
        releaseUrl,
        assetName: asset.name,
        assetSize: asset.size,
        assetUrl: asset.url,
        expectedHash: parseDigest(asset.digest),
      };

      this.#setState({
        status: 'available',
        latestVersion,
        releaseUrl,
        assetSize: asset.size,
        message: `Доступна версия ${latestVersion}.${
          asset.size === null ? '' : ` Размер установщика: ${formatMegabytes(asset.size)}.`
        }`,
        percent: 0,
        canCheck: true,
        canDownload: true,
        canInstall: false,
      });
    } catch (err) {
      this.release = null;
      this.#setState({
        status: 'error',
        latestVersion: null,
        percent: 0,
        message: err instanceof Error ? err.message : 'Не удалось проверить обновления.',
        canCheck: true,
        canDownload: false,
        canInstall: false,
      });
    }

    return this.getState();
  }

  /**
   * Скачивает установщик доступного обновления и проверяет его.
   *
   * @returns {Promise<object>}
   */
  async download() {
    if (this.downloadPromise !== null) {
      return this.downloadPromise;
    }

    this.downloadPromise = this.#downloadInternal();

    try {
      return await this.downloadPromise;
    } finally {
      this.downloadPromise = null;
    }
  }

  /**
   * @returns {Promise<object>}
   */
  async #downloadInternal() {
    if (this.release === null) {
      throw Object.assign(new Error('Сначала проверьте наличие обновления.'), {
        code: 'update_not_available',
      });
    }

    if (this.installing) {
      throw Object.assign(new Error('Установка уже запущена.'), { code: 'update_installing' });
    }

    const release = this.release;
    const updateDirectory = path.join(app.getPath('temp'), 'mrv-updates');
    const destination = path.join(
      updateDirectory,
      `MoscowRoleplay-Voice-Setup-${release.version}.exe`,
    );
    const partialPath = `${destination}.part`;
    let lastPercent = -PROGRESS_STEP_PERCENT;

    this.#setState({
      status: 'downloading',
      message: 'Скачивание обновления…',
      percent: 0,
      canCheck: false,
      canDownload: false,
      canInstall: false,
    });

    try {
      if (release.assetSize === null) {
        throw new Error(
          'GitHub не сообщил размер установщика. Скачайте обновление вручную со страницы релиза.',
        );
      }

      await fsp.mkdir(updateDirectory, { recursive: true });
      await fsp.rm(partialPath, { force: true });

      await downloadFile(release.assetUrl, partialPath, {
        expectedSize: release.assetSize,
        expectedHash: release.expectedHash,
        onProgress: (received, total) => {
          if (!Number.isFinite(total) || total <= 0) {
            return;
          }

          const percent = Math.min(100, Math.floor((received / total) * 100));

          if (percent - lastPercent < PROGRESS_STEP_PERCENT && percent < 100) {
            return;
          }

          lastPercent = percent;
          this.#setState({
            status: 'downloading',
            message: `Скачивание обновления: ${percent}%.`,
            percent,
          });
        },
      });

      await fsp.rm(destination, { force: true });
      await fsp.rename(partialPath, destination);

      this.installerPath = destination;
      this.#setState({
        status: 'ready',
        message: `Версия ${release.version} скачана и проверена. Можно установить.`,
        percent: 100,
        canCheck: true,
        canDownload: false,
        canInstall: true,
      });
    } catch (err) {
      await fsp.rm(partialPath, { force: true }).catch(() => {});

      this.installerPath = null;
      this.#setState({
        status: 'error',
        message: err instanceof Error ? err.message : 'Не удалось скачать обновление.',
        percent: 0,
        canCheck: true,
        canDownload: true,
        canInstall: false,
      });
    }

    return this.getState();
  }

  /**
   * Запускает скачанный установщик и закрывает приложение.
   *
   * Флаги совпадают с поведением electron-updater: `--updated` сообщает NSIS,
   * что это обновление, `/S` включает тихий режим.
   *
   * @returns {Promise<object>}
   */
  async install() {
    if (this.installing) {
      return this.getState();
    }

    const installerPath = this.installerPath;

    if (installerPath === null) {
      throw Object.assign(new Error('Установщик ещё не скачан.'), { code: 'update_not_ready' });
    }

    let stats;

    try {
      stats = await fsp.stat(installerPath);
    } catch {
      this.installerPath = null;
      throw Object.assign(new Error('Скачанный установщик не найден. Скачайте обновление снова.'), {
        code: 'update_file_missing',
      });
    }

    if (!stats.isFile() || stats.size === 0) {
      throw Object.assign(new Error('Файл установщика повреждён. Скачайте обновление снова.'), {
        code: 'update_file_invalid',
      });
    }

    this.installing = true;
    this.#setState({
      status: 'installing',
      message: 'Запуск установщика. Приложение закроется и обновится.',
      canCheck: false,
      canDownload: false,
      canInstall: false,
    });

    try {
      await new Promise((resolve, reject) => {
        const child = spawn(installerPath, ['--updated', '/S'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });

        child.once('spawn', () => {
          child.unref();
          resolve();
        });

        child.once('error', (err) => {
          reject(err);
        });
      });
    } catch (err) {
      this.installing = false;
      this.#setState({
        status: 'error',
        message: 'Не удалось запустить установщик. Скачайте обновление вручную со страницы релиза.',
        canCheck: true,
        canDownload: false,
        canInstall: true,
      });

      throw err;
    }

    // Даём IPC-ответу дойти до renderer'а, затем закрываем приложение,
    // чтобы установщик мог заменить файлы.
    setTimeout(() => {
      app.quit();
    }, 600);

    return this.getState();
  }

  /**
   * Открывает страницу последнего релиза в системном браузере.
   *
   * @returns {Promise<void>}
   */
  async openReleasePage() {
    const url = this.state.releaseUrl;

    if (typeof url !== 'string' || !url.startsWith(`https://github.com/${REPOSITORY}/releases/`)) {
      await shell.openExternal(RELEASES_PAGE);
      return;
    }

    await shell.openExternal(url);
  }

  /**
   * Удаляет скачанный установщик, если обновление больше не актуально.
   *
   * @returns {Promise<void>}
   */
  async #discardInstaller() {
    if (this.installerPath === null) {
      return;
    }

    const installerPath = this.installerPath;
    this.installerPath = null;

    try {
      await fsp.rm(installerPath, { force: true });
    } catch {
      // Временный файл мог быть уже удалён.
    }
  }
}

module.exports = {
  UpdateManager,
  compareVersions,
  normalizeVersion,
  findInstallerAsset,
  parseDigest,
  REPOSITORY,
};
