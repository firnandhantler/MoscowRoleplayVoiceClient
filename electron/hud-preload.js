'use strict';

/**
 * Минимальный мост для окна HUD.
 *
 * HUD не получает Node.js, файловую систему или IPC целиком: только
 * подписку на состояние, которое присылает главный процесс.
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld(
  'moscowHud',
  Object.freeze({
    /**
     * @param {(state: unknown) => void} handler
     * @returns {() => void}
     */
    onState: (handler) => {
      if (typeof handler !== 'function') {
        throw new TypeError('Обработчик состояния HUD должен быть функцией.');
      }

      const listener = (_event, payload) => {
        handler(payload);
      };

      ipcRenderer.on('hud:state', listener);

      return () => {
        ipcRenderer.removeListener('hud:state', listener);
      };
    },
  }),
);
