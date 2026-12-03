'use strict';

/**
 * Главный процесс MoscowRoleplay Voice.
 *
 * Здесь находятся только инфраструктурные задачи:
 * - окно приложения и его безопасные настройки;
 * - вход через Discord в системном браузере и хранение токена сессии
 *   (renderer токена не получает);
 * - WebSocket-соединение с сервером и автопереподключение;
 * - пользовательские настройки;
 * - глобальный пассивный перехват PTT-клавиш (клавиша при этом доходит
 *   до активного приложения);
 * - HUD поверх Roblox по прямоугольнику активного окна игры;
 * - значок в системном трее Windows: окно можно свернуть в трей, а из меню
 *   значка — открыть его снова или полностью закрыть приложение;
 * - IPC-интерфейс с жёстким whitelist действий.
 *
 * Клиент не блокирует клавиатуру других приложений: uiohook только слушает
 * события, а HUD не забирает фокус и не перехватывает мышь.
 *
 * Голос (mediasoup-client, Web Audio) работает в renderer — там есть WebRTC
 * и доступ к микрофону.
 */

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, ipcMain, session, Tray, Menu, nativeImage } = require('electron');

const { loadClientConfig } = require('./config');
const { AuthManager } = require('./auth');
const { SettingsStore } = require('./settings');
const { SignalingClient, SignalingState } = require('./signaling');
const { UpdateManager } = require('./updater');
const { GlobalKeys } = require('./global-keys');
const { WindowTracker } = require('./window-tracker');
const { HudOverlay } = require('./hud');
const { BugReportService } = require('./bug-report');

app.enableSandbox();
app.setName('MoscowRoleplay Voice');
app.setAppUserModelId('com.moscowroleplay.voice');

// Голосовой чат должен воспроизводиться без дополнительного клика:
// входящие потоки приходят в любой момент, в том числе когда окно свёрнуто.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// Окно клиента почти всегда свёрнуто или перекрыто игрой. Без этих флагов
// Chromium замедляет таймеры и обработку в фоновом renderer'е: голос начинает
// «догонять», а WebSocket-сердцебиение запаздывает.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const isDevelopment = !app.isPackaged;
const rendererEntryPath = path.join(__dirname, '..', 'renderer', 'index.html');
const rendererEntryUrl = pathToFileURL(rendererEntryPath).href;

/** @type {BrowserWindow|null} */
let mainWindow = null;
/** @type {Tray|null} */
let tray = null;
/**
 * Признак того, что приложение завершается по-настоящему.
 *
 * Пока флаг снят, закрытие окна лишь скрывает его в трей: голосовой чат
 * продолжает работать во время игры. Полное завершение выполняется только
 * через меню значка или системный запрос завершения.
 */
let isQuitting = false;
/** @type {AuthManager|null} */
let auth = null;
/** @type {SettingsStore|null} */
let settings = null;
/** @type {SignalingClient|null} */
let signaling = null;
/** @type {UpdateManager|null} */
let updater = null;
/** @type {GlobalKeys|null} */
let globalKeys = null;
/** @type {WindowTracker|null} */
let windowTracker = null;
/** @type {HudOverlay|null} */
let hud = null;
/** @type {BugReportService|null} */
let bugReports = null;
/**
 * Клавиши, нажатие которых уже отправлено в renderer из глобального перехвата.
 *
 * Нужны, чтобы отпускание всегда дошло до renderer, даже если фокус
 * переключился на окно клиента между нажатием и отпусканием: иначе передача
 * могла бы «зависнуть».
 *
 * @type {Set<string>}
 */
const forwardedGlobalKeys = new Set();
/** @type {ReturnType<typeof loadClientConfig>|null} */
let clientConfig = null;

/**
 * Проверяет, что IPC-запрос пришёл из локального renderer-файла приложения.
 *
 * @param {Electron.IpcMainInvokeEvent|Electron.IpcMainEvent} event
 * @returns {boolean}
 */
function isTrustedSender(event) {
  const senderUrl = event.senderFrame?.url ?? '';
  return senderUrl === rendererEntryUrl;
}

/**
 * Проверяет, что webContents принадлежит окну приложения.
 *
 * @param {Electron.WebContents|null} webContents
 * @returns {boolean}
 */
function isTrustedWebContents(webContents) {
  return webContents !== null && webContents !== undefined && webContents.getURL() === rendererEntryUrl;
}

/**
 * Безопасно отправляет событие в renderer.
 *
 * @param {string} channel
 * @param {unknown} payload
 */
function sendToRenderer(channel, payload) {
  if (mainWindow === null || mainWindow.isDestroyed()) {
    return;
  }

  mainWindow.webContents.send(channel, payload);
}

/**
 * Обработчик IPC-вызова: проверяет источник и приводит ошибки к безопасному виду.
 *
 * @param {string} name
 * @param {(event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown} handler
 */
function handleIpc(name, handler) {
  ipcMain.handle(name, async (event, ...args) => {
    if (!isTrustedSender(event)) {
      throw new Error('Недоверенный источник IPC-запроса.');
    }

    try {
      return await handler(event, ...args);
    } catch (err) {
      const error = new Error(err instanceof Error ? err.message : 'Неизвестная ошибка.');
      error.code = typeof err?.code === 'string' ? err.code : 'internal_error';
      throw error;
    }
  });
}

/**
 * Создаёт главное окно.
 */
function createWindow() {
  const window = new BrowserWindow({
    width: 920,
    height: 620,
    minWidth: 760,
    minHeight: 520,
    show: false,
    title: 'MoscowRoleplay Voice',
    backgroundColor: '#0b1118',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
      // Окно часто свёрнуто во время игры. Без этого флага Chromium
      // замедляет таймеры и обработку WebRTC в фоне.
      backgroundThrottling: false,
      devTools: isDevelopment,
    },
  });

  mainWindow = window;

  window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  window.webContents.on('will-navigate', (event, url) => {
    if (url !== rendererEntryUrl) {
      event.preventDefault();
    }
  });

  window.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  // После загрузки интерфейса один раз проверяем обновления. В режиме
  // разработки проверка не выполняется: обновлять нечего.
  window.webContents.once('did-finish-load', () => {
    if (!app.isPackaged || updater === null) {
      return;
    }

    setTimeout(() => {
      void updater.check();
    }, 1_500);
  });

  window.once('ready-to-show', () => {
    window.show();
  });

  // Кнопка закрытия окна сворачивает приложение в трей: голосовой чат должен
  // продолжать работать во время игры. Полный выход выполняется из меню
  // значка трея.
  window.on('close', (event) => {
    if (isQuitting) {
      return;
    }

    event.preventDefault();
    window.hide();
  });

  window.on('closed', () => {
    if (mainWindow === window) {
      mainWindow = null;
    }
  });

  void window.loadFile(rendererEntryPath);
}

/**
 * Возвращает путь к значку трея.
 *
 * В установленном приложении файл лежит рядом с asar в `resources/assets`,
 * в режиме разработки — в папке `app/assets`.
 *
 * @returns {string}
 */
function getTrayIconPath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'assets', 'tray.png');
  }

  return path.join(__dirname, '..', 'assets', 'tray.png');
}

/**
 * Показывает главное окно, при необходимости создавая его заново.
 */
function showMainWindow() {
  if (mainWindow === null || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }

  mainWindow.show();
  mainWindow.focus();
}

/**
 * Полностью завершает приложение.
 *
 * Отдельная функция нужна, чтобы обработчик закрытия окна отличал
 * сворачивание в трей от реального выхода.
 */
function quitApplication() {
  isQuitting = true;
  app.quit();
}

/**
 * Создаёт значок в системном трее Windows.
 *
 * Пользователь может свернуть окно в трей, открыть его снова или закрыть
 * приложение. Windows по умолчанию помещает новый значок в область
 * «Отображать скрытые значки».
 */
function createTray() {
  const iconPath = getTrayIconPath();
  const icon = nativeImage.createFromPath(iconPath);

  if (icon.isEmpty()) {
    console.error('Не удалось загрузить значок трея:', iconPath);
    return;
  }

  tray = new Tray(icon);
  tray.setToolTip('MoscowRoleplay Voice');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Открыть MoscowRoleplay Voice', click: showMainWindow },
      { type: 'separator' },
      { label: 'Закрыть приложение', click: quitApplication },
    ]),
  );

  tray.on('click', showMainWindow);
}

/**
 * Разрешения браузера: только микрофон для собственного renderer-файла.
 */
function configurePermissions() {
  const defaultSession = session.defaultSession;

  defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    if (permission !== 'media' || !isTrustedWebContents(webContents)) {
      callback(false);
      return;
    }

    const mediaTypes = Array.isArray(details?.mediaTypes) ? details.mediaTypes : [];

    // Видео и захват экрана приложению не нужны.
    callback(mediaTypes.length === 0 || (mediaTypes.includes('audio') && !mediaTypes.includes('video')));
  });

  defaultSession.setPermissionCheckHandler((webContents, permission) => {
    return permission === 'media' && isTrustedWebContents(webContents);
  });
}

/**
 * Регистрирует IPC-обработчики.
 */
function registerIpc() {
  handleIpc('app:get-info', () => ({
    name: app.getName(),
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    isPackaged: app.isPackaged,
  }));

  handleIpc('app:get-config', () => ({
    serverUrl: clientConfig.serverUrl,
    wsPath: clientConfig.wsPath,
    // Итоговое состояние приходит с сервером в статусе авторизации:
    // сервер знает, настроена ли запись в Google Таблицу.
    bugReportsEnabled: false,
    source: clientConfig.source,
    warnings: clientConfig.warnings,
  }));

  handleIpc('settings:get', () => settings.get());

  handleIpc('settings:update', (_event, patch) => {
    const updated = settings.update(patch);

    sendToRenderer('settings:changed', updated);
    hud?.refresh();

    return { settings: updated };
  });

  handleIpc('settings:reset', () => {
    const updated = settings.reset();

    sendToRenderer('settings:changed', updated);
    hud?.refresh();

    return { settings: updated };
  });

  handleIpc('auth:status', () => auth.getStatus());

  handleIpc('auth:login', async () => {
    const status = await auth.login(mainWindow);
    return status;
  });

  handleIpc('auth:logout', async () => {
    signaling?.disconnect();
    return auth.logout();
  });

  handleIpc('auth:relink', () => auth.relink());

  handleIpc('signal:status', () => signaling.getStatus());

  handleIpc('signal:connect', () => {
    if (!auth.getStatus().authenticated) {
      throw Object.assign(new Error('Сначала войдите через Discord.'), { code: 'not_authenticated' });
    }

    signaling.connect();

    return signaling.getStatus();
  });

  handleIpc('signal:disconnect', () => {
    signaling.disconnect();
    return signaling.getStatus();
  });

  handleIpc('signal:send', (_event, message) => {
    const result = signaling.send(message);

    if (!result.sent) {
      return { ok: false, reason: result.reason ?? 'not_connected' };
    }

    return { ok: true };
  });

  handleIpc('update:state', () => updater.getState());

  handleIpc('update:check', () => updater.check());

  handleIpc('update:download', () => updater.download());

  handleIpc('update:install', () => updater.install());

  handleIpc('update:open-release', async () => {
    await updater.openReleasePage();
    return { ok: true };
  });

  handleIpc('hud:update', (_event, content) => {
    hud?.setContent(content);
    return { ok: true };
  });

  handleIpc('bug-report:submit', (_event, report) => bugReports.submit(report));
}

/**
 * Создаёт AuthManager и SignalingClient и связывает их с окном.
 */
function createServices() {
  auth = new AuthManager({
    config: clientConfig,
    onChanged: (status) => {
      sendToRenderer('auth:changed', status);

      if (!status.authenticated) {
        signaling?.disconnect();
      }
    },
  });

  bugReports = new BugReportService({
    serverUrl: clientConfig.serverUrl,
    getToken: () => auth.getToken(),
    appVersion: app.getVersion(),
  });

  signaling = new SignalingClient({
    getWsUrl: () => clientConfig.wsUrl,
    getToken: () => auth.getToken(),
    refreshToken: async () => {
      const status = await auth.restore();
      return status.authenticated === true;
    },
    onState: (state) => {
      sendToRenderer('signal:state', state);
    },
    onMessage: (message) => {
      sendToRenderer('signal:message', message);
    },
  });

  updater = new UpdateManager({
    currentVersion: app.getVersion(),
    onState: (state) => {
      sendToRenderer('update:state', state);
    },
  });
}

/**
 * Запускает приложение после готовности Electron.
 */
async function bootstrap() {
  clientConfig = loadClientConfig({
    env: process.env,
    userDataPath: app.getPath('userData'),
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
  });

  settings = new SettingsStore({ userDataPath: app.getPath('userData') });

  createServices();
  configurePermissions();

  hud = new HudOverlay({ settings });
  hud.create();

  windowTracker = new WindowTracker();
  windowTracker.on('update', (state) => {
    hud.setTracker(state);
  });
  windowTracker.start();

  globalKeys = new GlobalKeys();
  globalKeys.start((event) => {
    if (settings.get().ptt.globalKeys !== true) {
      return;
    }

    const focused = mainWindow !== null && !mainWindow.isDestroyed() && mainWindow.isFocused();

    if (event.action === 'up') {
      // Если нажатие пришло из глобального перехвата, отпускание нужно
      // отправить даже при активном окне клиента — иначе PTT не завершится.
      if (forwardedGlobalKeys.delete(event.code)) {
        sendToRenderer('keys:global', event);
        return;
      }

      if (focused) {
        return;
      }

      sendToRenderer('keys:global', event);
      return;
    }

    // Когда окно клиента активно, те же клавиши приходят обычным
    // keydown/keyup. Не обрабатываем их дважды.
    if (focused) {
      return;
    }

    forwardedGlobalKeys.add(event.code);
    sendToRenderer('keys:global', event);
  });

  registerIpc();

  createWindow();
  createTray();

  const status = await auth.restore();

  if (!status.authenticated && status.authEnabled === null) {
    // Сервер недоступен: сообщим об этом после загрузки интерфейса.
    sendToRenderer('auth:changed', status);
  }

  app.on('activate', () => {
    showMainWindow();
  });
}

// Один экземпляр клиента: второй заменил бы первую сессию на сервере.
const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.whenReady().then(bootstrap).catch((err) => {
    // Ошибка запуска не должна оставаться незамеченной.
    console.error('Не удалось запустить клиент:', err instanceof Error ? err.message : err);
    app.quit();
  });
}

app.on('window-all-closed', () => {
  if (process.platform === 'darwin') {
    return;
  }

  // При работающем трее приложение остаётся доступным без окна.
  // Если трей не создался, закрытие последнего окна завершает процесс,
  // чтобы не оставить невидимое приложение.
  if (tray === null || isQuitting) {
    app.quit();
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  forwardedGlobalKeys.clear();
  globalKeys?.stop();
  windowTracker?.stop();
  hud?.close();
  signaling?.dispose();
  tray?.destroy();
  tray = null;
});

process.on('uncaughtException', (err) => {
  console.error('Необработанная ошибка главного процесса:', err instanceof Error ? err.message : err);
});

process.on('unhandledRejection', (reason) => {
  console.error('Необработанный отказ Promise:', reason instanceof Error ? reason.message : reason);
});

module.exports = { SignalingState };
