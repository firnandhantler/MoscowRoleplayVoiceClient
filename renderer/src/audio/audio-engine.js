/**
 * Аудиодвижок клиента.
 *
 * Физический микрофон захватывается ровно один раз. Дальше Web Audio API
 * разделяет его на два независимых маршрута:
 * - proximity — голос по близости;
 * - radio — передача в радиоканале.
 *
 * Такое разделение позволяет:
 * - приглушать (но не отключать) proximity во время радиопередачи;
 * - держать отдельный PTT для радио;
 * - менять микрофон без пересоздания Producer-ов: треки на выходе
 *   MediaStreamDestination остаются теми же объектами.
 */

/** Во сколько раз приглушается proximity при активном радио. */
const DUCK_LEVEL = 0.35;

/** Плавность изменения усиления, чтобы не было щелчков. */
const GAIN_SMOOTHING_SECONDS = 0.02;

/**
 * Частота среза фильтра, отсекающего инфранизкие шумы микрофона:
 * гул стола, ветер, рокот вентиляции. На разборчивость речи не влияет.
 */
const HIGHPASS_FREQUENCY_HZ = 80;

/**
 * Радиоэффект исходящего радиопотока.
 *
 * Полоса 320–3000 Гц повторяет узкополосный канал рации, подъём на 1800 Гц
 * добавляет разборчивости, а компрессор выравнивает громкость: слушатели
 * получают уже обработанный голос, независимо от их настроек.
 */
const RADIO_HIGHPASS_HZ = 320;
const RADIO_LOWPASS_HZ = 3000;
const RADIO_PRESENCE_HZ = 1800;
const RADIO_PRESENCE_GAIN_DB = 5;
const RADIO_COMPRESSOR_THRESHOLD_DB = -24;
const RADIO_COMPRESSOR_RATIO = 6;
const RADIO_COMPRESSOR_ATTACK_S = 0.003;
const RADIO_COMPRESSOR_RELEASE_S = 0.15;

/** Пути к звукам рации относительно `renderer/index.html`. */
const RADIO_START_TONE_SRC = 'assets/audio/radio_start.mp3';
const RADIO_END_TONE_SOURCES = Object.freeze([
  'assets/audio/radio_end_1.wav',
  'assets/audio/radio_end_2.wav',
]);

/** Громкость звуков рации по умолчанию. */
const DEFAULT_EFFECTS_VOLUME = 0.6;

/**
 * Параметры плавного затухания голоса по расстоянию.
 *
 * Громкость не переключается ступенькой: каждый шаг таймера приближает
 * текущее значение к целевому. 50 мс достаточно для плавности на слух
 * и почти не нагружает основной поток.
 */
const FADE_TICK_MS = 50;
const FADE_APPROACH = 0.25;

/**
 * Громкость голоса по расстоянию: 1 — вплотную, 0 — на границе слышимости.
 *
 * Квадратичная кривая звучит естественнее линейной: рядом голос остаётся
 * громким, а к границе затухает мягко.
 *
 * @param {number} distance Метры.
 * @param {number} maxDistance Метры.
 * @returns {number}
 */
function proximityFade(distance, maxDistance) {
  if (!(maxDistance > 0) || !Number.isFinite(distance)) {
    return 1;
  }

  const ratio = Math.min(1, Math.max(0, distance / maxDistance));

  return 1 - ratio * ratio;
}

/**
 * Значение `contentHint` для микрофонных треков.
 *
 * Подсказывает кодеку, что передаётся речь: Opus и WebRTC выбирают более
 * агрессивное шумоподавление и меньшее буферизование для голоса.
 */
const SPEECH_CONTENT_HINT = 'speech';

/**
 * Переводит ошибку getUserMedia в понятный текст.
 *
 * @param {unknown} err
 * @returns {Error}
 */
function toMicrophoneError(err) {
  const name = err && typeof err === 'object' ? err.name : '';

  const messages = {
    NotAllowedError: 'Доступ к микрофону запрещён. Разрешите его в настройках Windows.',
    PermissionDeniedError: 'Доступ к микрофону запрещён. Разрешите его в настройках Windows.',
    NotFoundError: 'Микрофон не найден. Подключите устройство ввода.',
    DevicesNotFoundError: 'Микрофон не найден. Подключите устройство ввода.',
    NotReadableError: 'Микрофон занят другим приложением или отключён.',
    TrackStartError: 'Микрофон занят другим приложением или отключён.',
    OverconstrainedError: 'Выбранное устройство ввода недоступно. Выберите другое.',
    AbortError: 'Не удалось запустить микрофон. Попробуйте ещё раз.',
  };

  const error = new Error(messages[name] ?? 'Не удалось получить доступ к микрофону.');
  error.code = typeof name === 'string' && name !== '' ? name : 'microphone_error';

  return error;
}

export class AudioEngine {
  constructor() {
    /** @type {AudioContext|null} */
    this.context = null;
    /** @type {MediaStream|null} */
    this.stream = null;
    /** @type {MediaStreamAudioSourceNode|null} */
    this.source = null;
    /** @type {BiquadFilterNode|null} */
    this.highpass = null;
    this.inputGain = null;
    this.proximityGain = null;
    this.radioGain = null;
    /** Узлы радиоэффекта исходящего радиопотока. */
    this.radioHighpass = null;
    this.radioPresence = null;
    this.radioLowpass = null;
    this.radioCompressor = null;
    this.proximityDestination = null;
    this.radioDestination = null;
    this.analyser = null;
    this.analyserBuffer = null;

    /** @type {Set<HTMLAudioElement>} Проигрыватели звуков рации. */
    this.tonePlayers = new Set();
    this.toneIndex = 0;

    /** @type {Map<string, {element: HTMLAudioElement, source: string, robloxId: string|null, distance: number|null, fade: number}>} */
    this.consumers = new Map();

    this.fadeTimer = null;
    this.proximityMaxDistance = 30;
    /**
     * Последняя карта расстояний «Roblox ID → метры».
     *
     * Нужна на случай, когда `server.proximity.state` пришёл раньше, чем
     * `server.voice.consumerCreated`: новый поток сразу получит правильную
     * громкость, а не останется беззвучным до следующего обновления.
     *
     * @type {Map<string, number>}
     */
    this.proximityDistances = new Map();

    this.muted = false;
    this.inputVolume = 1;
    this.outputVolume = 1;
    this.effectsVolume = DEFAULT_EFFECTS_VOLUME;
    this.outputDeviceId = '';
    this.micMode = 'open';
    this.proximityPttActive = true;
    this.radioTransmitting = false;
    this.radioReceiving = false;
    this.duckOutgoing = true;
    this.duckIncoming = true;
    this.started = false;
  }

  /**
   * Запускает захват микрофона и строит граф обработки.
   *
   * @param {{
   *   deviceId?: string,
   *   echoCancellation?: boolean,
   *   noiseSuppression?: boolean,
   *   autoGainControl?: boolean,
   * }} options
   * @returns {Promise<{proximity: MediaStreamTrack, radio: MediaStreamTrack}>}
   */
  async start({
    deviceId = '',
    echoCancellation = true,
    noiseSuppression = true,
    autoGainControl = true,
  } = {}) {
    await this.dispose();

    const constraints = {
      echoCancellation,
      noiseSuppression,
      autoGainControl,
      channelCount: 1,
      ...(deviceId !== '' ? { deviceId: { exact: deviceId } } : {}),
    };

    this.constraints = constraints;

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: constraints, video: false });
    } catch (err) {
      throw toMicrophoneError(err);
    }

    const AudioContextClass = window.AudioContext || window.webkitAudioContext;

    if (typeof AudioContextClass !== 'function') {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
      throw new Error('Web Audio API недоступен в этой сборке клиента.');
    }

    // `latencyHint: 'interactive'` просит браузер минимальный буфер вывода:
    // это главный рычаг задержки на стороне Web Audio. 48 кГц — родная
    // частота Opus, поэтому ресемплинг не добавляет лишней обработки.
    this.context = new AudioContextClass({
      latencyHint: 'interactive',
      sampleRate: 48_000,
    });

    if (this.context.state === 'suspended') {
      try {
        await this.context.resume();
      } catch {
        // Контекст возобновится по первому действию пользователя.
      }
    }

    this.source = this.context.createMediaStreamSource(this.stream);
    this.highpass = this.context.createBiquadFilter();

    this.highpass.type = 'highpass';
    this.highpass.frequency.value = HIGHPASS_FREQUENCY_HZ;
    this.highpass.Q.value = 0.7;

    this.inputGain = this.context.createGain();
    this.proximityGain = this.context.createGain();
    this.radioGain = this.context.createGain();
    this.proximityDestination = this.context.createMediaStreamDestination();
    this.radioDestination = this.context.createMediaStreamDestination();

    this.radioHighpass = this.context.createBiquadFilter();
    this.radioHighpass.type = 'highpass';
    this.radioHighpass.frequency.value = RADIO_HIGHPASS_HZ;
    this.radioHighpass.Q.value = 0.7;

    this.radioPresence = this.context.createBiquadFilter();
    this.radioPresence.type = 'peaking';
    this.radioPresence.frequency.value = RADIO_PRESENCE_HZ;
    this.radioPresence.Q.value = 1;
    this.radioPresence.gain.value = RADIO_PRESENCE_GAIN_DB;

    this.radioLowpass = this.context.createBiquadFilter();
    this.radioLowpass.type = 'lowpass';
    this.radioLowpass.frequency.value = RADIO_LOWPASS_HZ;
    this.radioLowpass.Q.value = 0.7;

    this.radioCompressor = this.context.createDynamicsCompressor();
    this.radioCompressor.threshold.value = RADIO_COMPRESSOR_THRESHOLD_DB;
    this.radioCompressor.knee.value = 18;
    this.radioCompressor.ratio.value = RADIO_COMPRESSOR_RATIO;
    this.radioCompressor.attack.value = RADIO_COMPRESSOR_ATTACK_S;
    this.radioCompressor.release.value = RADIO_COMPRESSOR_RELEASE_S;

    this.analyser = this.context.createAnalyser();
    this.analyser.fftSize = 1024;
    this.analyser.smoothingTimeConstant = 0.4;
    this.analyserBuffer = new Uint8Array(this.analyser.fftSize);

    this.source.connect(this.highpass);
    this.highpass.connect(this.inputGain);
    this.highpass.connect(this.analyser);

    this.inputGain.connect(this.proximityGain);
    this.proximityGain.connect(this.proximityDestination);

    // Радиопоток проходит через полосовой фильтр и компрессор: слушатели
    // слышат «рацию», а не чистый микрофон, независимо от их настроек.
    this.inputGain.connect(this.radioHighpass);
    this.radioHighpass.connect(this.radioPresence);
    this.radioPresence.connect(this.radioLowpass);
    this.radioLowpass.connect(this.radioCompressor);
    this.radioCompressor.connect(this.radioGain);
    this.radioGain.connect(this.radioDestination);

    this.inputGain.gain.value = 1;
    this.proximityGain.gain.value = 0;
    this.radioGain.gain.value = 0;

    this.started = true;
    this.#applyOutgoingGains();

    return this.getTracks();
  }

  /**
   * Переключает микрофон без пересоздания Producer-ов.
   * Возвращает те же выходные треки — они не меняются.
   *
   * @param {string} deviceId
   * @returns {Promise<void>}
   */
  async switchInput(deviceId) {
    if (!this.started || this.context === null) {
      throw new Error('Микрофон ещё не запущен.');
    }

    const audioConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      ...(this.constraints ?? {}),
      channelCount: 1,
    };

    if (deviceId !== '') {
      audioConstraints.deviceId = { exact: deviceId };
    } else {
      delete audioConstraints.deviceId;
    }

    let stream;

    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
    } catch (err) {
      throw toMicrophoneError(err);
    }

    const previousSource = this.source;
    const previousStream = this.stream;

    this.stream = stream;
    this.source = this.context.createMediaStreamSource(stream);
    this.source.connect(this.highpass);

    try {
      previousSource?.disconnect();
    } catch {
      // Узел мог быть уже отключён.
    }

    previousStream?.getTracks().forEach((track) => track.stop());
  }

  /**
   * Возвращает треки для Producer-ов.
   *
   * @returns {{proximity: MediaStreamTrack, radio: MediaStreamTrack}}
   */
  getTracks() {
    if (!this.started || this.proximityDestination === null || this.radioDestination === null) {
      throw new Error('Микрофон не запущен.');
    }

    const proximity = this.proximityDestination.stream.getAudioTracks()[0];
    const radio = this.radioDestination.stream.getAudioTracks()[0];

    for (const track of [proximity, radio]) {
      if (track && 'contentHint' in track) {
        track.contentHint = SPEECH_CONTENT_HINT;
      }
    }

    return { proximity, radio };
  }

  /**
   * @param {boolean} muted
   */
  setMuted(muted) {
    this.muted = muted === true;
    this.#applyOutgoingGains();
  }

  /**
   * @param {'open'|'pushToTalk'} mode
   */
  setMicMode(mode) {
    this.micMode = mode === 'pushToTalk' ? 'pushToTalk' : 'open';
    this.#applyOutgoingGains();
  }

  /**
   * @param {boolean} active
   */
  setProximityPushToTalk(active) {
    this.proximityPttActive = active === true;
    this.#applyOutgoingGains();
  }

  /**
   * @param {boolean} transmitting
   */
  setRadioTransmitting(transmitting) {
    this.radioTransmitting = transmitting === true;
    this.#applyOutgoingGains();
    this.#applyIncomingVolumes();
  }

  /**
   * @param {number} volume 0..2
   */
  setInputVolume(volume) {
    this.inputVolume = Number.isFinite(volume) ? Math.min(2, Math.max(0, volume)) : 1;
    this.#applyOutgoingGains();
  }

  /**
   * @param {number} volume 0..1
   */
  setOutputVolume(volume) {
    this.outputVolume = Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1;
    this.#applyIncomingVolumes();
  }

  /**
   * Громкость звуков рации (щелчки начала и конца передачи).
   *
   * @param {number} volume 0..1
   */
  setEffectsVolume(volume) {
    this.effectsVolume = Number.isFinite(volume)
      ? Math.min(1, Math.max(0, volume))
      : DEFAULT_EFFECTS_VOLUME;

    for (const element of this.tonePlayers) {
      element.volume = this.effectsVolume;
    }
  }

  /**
   * Проигрывает звук начала или конца радиопередачи.
   *
   * Звук не входит в голосовой поток: сервер присылает событие, а клиент
   * проигрывает его локально с громкостью эффектов и на выбранном устройстве.
   *
   * @param {'start'|'end'} kind
   */
  playRadioTone(kind) {
    if (this.effectsVolume <= 0) {
      return;
    }

    const source =
      kind === 'start'
        ? RADIO_START_TONE_SRC
        : RADIO_END_TONE_SOURCES[this.toneIndex++ % RADIO_END_TONE_SOURCES.length];

    const element = document.createElement('audio');

    element.src = source;
    element.preload = 'auto';
    element.volume = this.effectsVolume;
    element.dataset.radioTone = kind === 'start' ? 'start' : 'end';

    if (this.outputDeviceId !== '' && typeof element.setSinkId === 'function') {
      element.setSinkId(this.outputDeviceId).catch(() => {});
    }

    const cleanup = () => {
      if (!this.tonePlayers.delete(element)) {
        return;
      }

      element.pause();
      element.removeAttribute('src');
      element.remove();
    };

    element.addEventListener('ended', cleanup, { once: true });
    element.addEventListener('error', cleanup, { once: true });

    this.tonePlayers.add(element);
    document.body.appendChild(element);

    const playResult = element.play();

    if (playResult && typeof playResult.catch === 'function') {
      playResult.catch(() => {
        cleanup();
      });
    }
  }

  /**
   * @param {boolean} enabled Приглушать входящий proximity при радио.
   */
  setIncomingDucking(enabled) {
    this.duckIncoming = enabled === true;
    this.#applyIncomingVolumes();
  }

  /**
   * @param {boolean} enabled Приглушать исходящий proximity при радиопередаче.
   */
  setOutgoingDucking(enabled) {
    this.duckOutgoing = enabled === true;
    this.#applyOutgoingGains();
  }

  /**
   * Выбирает устройство вывода для всех входящих голосовых потоков.
   *
   * @param {string} deviceId
   * @returns {Promise<void>}
   */
  async setOutputDevice(deviceId) {
    this.outputDeviceId = typeof deviceId === 'string' ? deviceId : '';

    const targets = [
      ...[...this.consumers.values()].map(({ element }) => element),
      ...this.tonePlayers,
    ];

    await Promise.all(
      targets.map(async (element) => {
        if (typeof element.setSinkId !== 'function') {
          return;
        }

        try {
          await element.setSinkId(this.outputDeviceId);
        } catch {
          // Устройство могло исчезнуть: остаётся системный вывод по умолчанию.
        }
      }),
    );
  }

  /**
   * Подключает входящий голосовой поток к выводу.
   *
   * @param {{consumerId: string, track: MediaStreamTrack, source: string, robloxId?: string|null}} options
   */
  attachConsumer({ consumerId, track, source, robloxId = null }) {
    this.detachConsumer(consumerId);

    const element = document.createElement('audio');
    const playerId = typeof robloxId === 'string' ? robloxId : null;
    const knownDistance =
      source === 'proximity' && playerId !== null
        ? this.proximityDistances.get(playerId)
        : undefined;

    const entry = {
      element,
      source,
      robloxId: playerId,
      distance: Number.isFinite(knownDistance) ? knownDistance : null,
      // Proximity начинается с нуля и плавно набирает громкость, чтобы
      // появление нового игрока не давало щелчка. Радио всегда слышно сразу.
      fade: source === 'proximity' ? 0 : 1,
    };

    element.autoplay = true;
    element.dataset.consumerId = consumerId;
    element.srcObject = new MediaStream([track]);
    element.volume = this.#elementVolume(entry);

    if (this.outputDeviceId !== '' && typeof element.setSinkId === 'function') {
      element.setSinkId(this.outputDeviceId).catch(() => {});
    }

    document.body.appendChild(element);

    const playResult = element.play();

    if (playResult && typeof playResult.catch === 'function') {
      playResult.catch(() => {
        // Автовоспроизведение может требовать действия пользователя.
      });
    }

    this.consumers.set(consumerId, entry);

    if (source === 'radio') {
      this.radioReceiving = true;
      this.#applyIncomingVolumes();
    } else {
      this.#startFadeLoop();
    }
  }

  /**
   * Обновляет расстояние до соседей для плавного затухания proximity-голоса.
   *
   * @param {Map<string, number>} distances Roblox ID → метры.
   * @param {number|null} maxDistance Дистанция слышимости с сервера.
   */
  setProximityDistances(distances, maxDistance = null) {
    if (Number.isFinite(maxDistance) && maxDistance > 0) {
      this.proximityMaxDistance = maxDistance;
    }

    this.proximityDistances = new Map();

    if (distances instanceof Map) {
      for (const [robloxId, value] of distances) {
        if (typeof robloxId === 'string' && Number.isFinite(value)) {
          this.proximityDistances.set(robloxId, value);
        }
      }
    }

    for (const entry of this.consumers.values()) {
      if (entry.source !== 'proximity') {
        continue;
      }

      const distance =
        entry.robloxId === null ? undefined : this.proximityDistances.get(entry.robloxId);

      entry.distance = Number.isFinite(distance) ? distance : null;
    }

    this.#startFadeLoop();
  }

  /**
   * @param {string} consumerId
   */
  detachConsumer(consumerId) {
    const entry = this.consumers.get(consumerId);

    if (!entry) {
      return;
    }

    entry.element.pause();
    entry.element.srcObject = null;
    entry.element.remove();
    this.consumers.delete(consumerId);

    if (entry.source === 'radio') {
      const stillReceiving = [...this.consumers.values()].some((item) => item.source === 'radio');

      if (!stillReceiving) {
        this.radioReceiving = false;
        this.#applyIncomingVolumes();
      }
    } else {
      const stillProximity = [...this.consumers.values()].some(
        (item) => item.source === 'proximity',
      );

      if (!stillProximity) {
        this.#stopFadeLoop();
      }
    }
  }

  /** Отключает все входящие потоки. */
  detachAllConsumers() {
    for (const consumerId of [...this.consumers.keys()]) {
      this.detachConsumer(consumerId);
    }
  }

  /**
   * Текущий уровень микрофона (0..1) для индикатора.
   *
   * @returns {number}
   */
  getLevel() {
    if (!this.analyser || !this.analyserBuffer) {
      return 0;
    }

    this.analyser.getByteTimeDomainData(this.analyserBuffer);

    let sum = 0;

    for (let index = 0; index < this.analyserBuffer.length; index += 1) {
      const value = (this.analyserBuffer[index] - 128) / 128;
      sum += value * value;
    }

    const rms = Math.sqrt(sum / this.analyserBuffer.length);

    return Math.min(1, rms * 5);
  }

  /** Освобождает микрофон, аудиоконтекст и элементы вывода. */
  async dispose() {
    this.#stopFadeLoop();
    this.detachAllConsumers();

    for (const element of [...this.tonePlayers]) {
      element.pause();
      element.removeAttribute('src');
      element.remove();
    }

    this.tonePlayers.clear();

    this.source?.disconnect();
    this.highpass?.disconnect();
    this.inputGain?.disconnect();
    this.proximityGain?.disconnect();
    this.radioGain?.disconnect();
    this.radioHighpass?.disconnect();
    this.radioPresence?.disconnect();
    this.radioLowpass?.disconnect();
    this.radioCompressor?.disconnect();
    this.analyser?.disconnect();

    for (const node of [this.proximityDestination, this.radioDestination]) {
      node?.stream.getTracks().forEach((track) => track.stop());
    }

    this.stream?.getTracks().forEach((track) => track.stop());

    if (this.context !== null) {
      try {
        await this.context.close();
      } catch {
        // Контекст мог быть уже закрыт.
      }
    }

    this.context = null;
    this.stream = null;
    this.source = null;
    this.highpass = null;
    this.inputGain = null;
    this.proximityGain = null;
    this.radioGain = null;
    this.radioHighpass = null;
    this.radioPresence = null;
    this.radioLowpass = null;
    this.radioCompressor = null;
    this.proximityDestination = null;
    this.radioDestination = null;
    this.analyser = null;
    this.analyserBuffer = null;
    this.started = false;
    this.radioReceiving = false;
    // После освобождения микрофона передача невозможна: следующая сессия
    // начнётся с закрытых шлюзов и применит актуальные настройки заново.
    this.radioTransmitting = false;
    this.proximityPttActive = false;
  }

  #applyOutgoingGains() {
    if (this.context === null || this.proximityGain === null || this.radioGain === null) {
      return;
    }

    const base = this.muted ? 0 : this.inputVolume;
    const proximityGate =
      this.micMode === 'pushToTalk' ? (this.proximityPttActive ? 1 : 0) : 1;
    const duck = this.duckOutgoing && this.radioTransmitting ? DUCK_LEVEL : 1;

    this.#setGain(this.proximityGain, base * proximityGate * duck);
    this.#setGain(this.radioGain, this.muted ? 0 : this.radioTransmitting ? base : 0);
  }

  /**
   * @param {GainNode} node
   * @param {number} value
   */
  #setGain(node, value) {
    const now = this.context.currentTime;

    node.gain.cancelScheduledValues(now);
    node.gain.setTargetAtTime(Math.max(0, value), now, GAIN_SMOOTHING_SECONDS);
  }

  /**
   * @param {{source: string, fade: number}} entry
   * @returns {number}
   */
  #elementVolume(entry) {
    const duck =
      entry.source === 'proximity' &&
      this.duckIncoming &&
      (this.radioTransmitting || this.radioReceiving)
        ? DUCK_LEVEL
        : 1;

    const fade = entry.source === 'proximity' ? entry.fade : 1;

    return Math.min(1, Math.max(0, this.outputVolume * duck * fade));
  }

  #applyIncomingVolumes() {
    for (const entry of this.consumers.values()) {
      entry.element.volume = this.#elementVolume(entry);
    }
  }

  /** Запускает таймер плавного изменения громкости proximity-потоков. */
  #startFadeLoop() {
    if (this.fadeTimer !== null) {
      return;
    }

    this.fadeTimer = setInterval(() => {
      this.#tickFade();
    }, FADE_TICK_MS);
  }

  #stopFadeLoop() {
    if (this.fadeTimer !== null) {
      clearInterval(this.fadeTimer);
      this.fadeTimer = null;
    }
  }

  /** Один шаг приближения текущей громкости к целевой. */
  #tickFade() {
    let active = false;

    for (const entry of this.consumers.values()) {
      if (entry.source !== 'proximity') {
        continue;
      }

      const target =
        entry.distance === null
          ? 0
          : proximityFade(entry.distance, this.proximityMaxDistance);

      if (Math.abs(target - entry.fade) > 0.002) {
        entry.fade += (target - entry.fade) * FADE_APPROACH;
        active = true;
      } else {
        entry.fade = target;
      }

      const volume = this.#elementVolume(entry);

      if (entry.element.volume !== volume) {
        entry.element.volume = volume;
      }
    }

    if (!active) {
      this.#stopFadeLoop();
    }
  }
}
