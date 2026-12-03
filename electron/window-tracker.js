'use strict';

/**
 * Отслеживание активного окна Windows.
 *
 * HUD должен появляться поверх Roblox и только тогда, когда игра в фокусе.
 * Electron не сообщает, какое внешнее приложение сейчас активно, поэтому
 * используется один долгоживущий процесс PowerShell с Win32-вызовами
 * `GetForegroundWindow` и `GetWindowRect`.
 *
 * Процесс запускается один раз и раз в 250 мс печатает JSON-строку.
 * Это дешевле, чем запускать PowerShell на каждый опрос.
 *
 * На не-Windows платформах трекер просто не запускается: HUD там не нужен.
 */

const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const readline = require('node:readline');

const POLL_INTERVAL_MS = 250;

const SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class MrvWindowTracker {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
# Без этого GetWindowRect возвращает координаты, уже умноженные на масштаб
# Windows, и HUD смещается при 125–150%. Переводим процесс в per-monitor DPI.
$dpiContext = [IntPtr](-4)
if (-not [MrvWindowTracker]::SetProcessDpiAwarenessContext($dpiContext)) {
  [void][MrvWindowTracker]::SetProcessDPIAware()
}
while ($true) {
  $hwnd = [MrvWindowTracker]::GetForegroundWindow()
  $rect = New-Object MrvWindowTracker+RECT
  if ($hwnd -ne [IntPtr]::Zero -and [MrvWindowTracker]::GetWindowRect($hwnd, [ref]$rect)) {
    $processId = [uint32]0
    [void][MrvWindowTracker]::GetWindowThreadProcessId($hwnd, [ref]$processId)
    $proc = Get-Process -Id $processId -ErrorAction SilentlyContinue
    $name = ''
    if ($proc) { $name = $proc.ProcessName }
    $payload = @{
      name = $name
      left = $rect.Left
      top = $rect.Top
      right = $rect.Right
      bottom = $rect.Bottom
    }
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $payload -Compress))
    [Console]::Out.Flush()
  }
  Start-Sleep -Milliseconds ${POLL_INTERVAL_MS}
}
`;

class WindowTracker extends EventEmitter {
  /**
   * @param {{logger?: {warn: Function}}} [options]
   */
  constructor({ logger = console } = {}) {
    super();
    this.logger = logger;
    this.process = null;
    this.running = false;
    /** @type {{name: string, left: number, top: number, right: number, bottom: number}|null} */
    this.current = null;
  }

  /** Запускает фоновый PowerShell-опрос. */
  start() {
    if (this.running || process.platform !== 'win32') {
      return false;
    }

    try {
      // `-EncodedCommand` надёжнее `-Command -`: PowerShell не разбирает
      // многострочный сценарий построчно из stdin и не теряет here-string.
      const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64');

      this.process = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
      );
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Не удалось запустить отслеживание окна Roblox.',
      );

      return false;
    }

    this.running = true;

    this.process.on('error', (err) => {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Ошибка процесса отслеживания окна.',
      );
      this.#handleExit();
    });

    this.process.on('exit', () => {
      this.#handleExit();
    });

    const lines = readline.createInterface({ input: this.process.stdout });

    lines.on('line', (line) => {
      this.#handleLine(line);
    });

    return true;
  }

  /** Останавливает опрос. */
  stop() {
    this.running = false;

    if (this.process !== null) {
      try {
        this.process.kill();
      } catch {
        // Процесс мог уже завершиться.
      }

      this.process = null;
    }

    this.current = null;
  }

  #handleExit() {
    if (!this.running) {
      return;
    }

    this.running = false;
    this.process = null;
    this.current = null;

    // Без трекера HUD не может позиционироваться: сообщаем об этом наверх.
    this.emit('update', null);
  }

  /**
   * @param {string} line
   */
  #handleLine(line) {
    const trimmed = line.trim();

    if (trimmed === '') {
      return;
    }

    let parsed;

    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !Number.isFinite(parsed.left) ||
      !Number.isFinite(parsed.top) ||
      !Number.isFinite(parsed.right) ||
      !Number.isFinite(parsed.bottom)
    ) {
      return;
    }

    const width = parsed.right - parsed.left;
    const height = parsed.bottom - parsed.top;

    if (width <= 0 || height <= 0) {
      return;
    }

    this.current = {
      name: typeof parsed.name === 'string' ? parsed.name : '',
      left: parsed.left,
      top: parsed.top,
      right: parsed.right,
      bottom: parsed.bottom,
    };

    this.emit('update', this.current);
  }
}

/**
 * Проверяет, принадлежит ли окно Roblox.
 *
 * @param {{name: string}|null} state
 * @returns {boolean}
 */
function isRobloxWindow(state) {
  if (state === null || typeof state.name !== 'string') {
    return false;
  }

  return state.name.toLowerCase().includes('roblox');
}

module.exports = { WindowTracker, isRobloxWindow, POLL_INTERVAL_MS };
