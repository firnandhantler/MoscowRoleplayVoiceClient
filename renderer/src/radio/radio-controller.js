/**
 * Радиосвязь на клиенте.
 *
 * Режим both-dual: proximity и радио работают одновременно. Пользователь не
 * «входит» в рацию: сервер после авторизации сам выдаёт доступные рации и
 * назначает первую активной. Клиент лишь просит переключить рацию, изменить
 * прослушивание или создать смежную рацию — все права проверяет сервер.
 */

import {
  ClientMessageType,
  MAX_COMBINED_SOURCES,
  MIN_COMBINED_SOURCES,
  ServerMessageType,
} from '../signaling/protocol.js';

export class RadioController {
  /**
   * @param {{
   *   signaling: import('../signaling/channel.js').SignalingChannel,
   *   audio: import('../audio/audio-engine.js').AudioEngine,
   *   onUpdate: (state: object) => void,
   *   onError?: ((error: {code: string, message: string}) => void)|null,
   * }} options
   */
  constructor({ signaling, audio, onUpdate, onError = null }) {
    this.signaling = signaling;
    this.audio = audio;
    this.onUpdate = onUpdate;
    this.onError = onError;

    this.enabled = false;
    this.accessResolved = false;
    this.accessError = false;
    this.dispatcher = false;
    this.canCreateCombined = false;
    this.maxSlots = 9;
    this.radios = [];
    this.activeId = null;
    this.listening = [];
    this.transmitting = false;
    this.speaker = null;
    this.selfUserId = null;
    this.pending = false;
  }

  /**
   * Запоминает идентификатор текущего пользователя, чтобы не показывать
   * его самого как «говорящего».
   *
   * @param {string|null} userId
   */
  setSelfUserId(userId) {
    this.selfUserId = typeof userId === 'string' ? userId : null;
  }

  /** @returns {object|null} */
  get activeRadio() {
    return this.radios.find((radio) => radio.id === this.activeId) ?? null;
  }

  /**
   * Применяет состояние, полученное от сервера.
   *
   * @param {object} state
   */
  setState(state) {
    if (typeof state !== 'object' || state === null) {
      return;
    }

    const nextActiveId = typeof state.activeId === 'string' ? state.activeId : null;

    // Сервер — источник истины: если активная рация сменилась (например,
    // закончился доступ или удалена смежная рация), передача прекращается.
    if (this.transmitting && nextActiveId !== this.activeId) {
      this.stopLocalTransmission();
    }

    this.enabled = state.enabled === true;
    this.accessResolved = state.accessResolved === true;
    this.accessError = state.accessError === true;
    this.dispatcher = state.dispatcher === true;
    this.canCreateCombined = state.canCreateCombined === true;
    this.maxSlots = Number.isSafeInteger(state.maxSlots) ? state.maxSlots : 9;
    this.radios = Array.isArray(state.radios) ? state.radios : [];
    this.activeId = nextActiveId;
    this.listening = Array.isArray(state.listening)
      ? state.listening.filter((channelId) => typeof channelId === 'string')
      : [];

    // Говорящий мог закончить передачу, пока шло обновление состояния.
    if (this.speaker !== null) {
      const radio = this.radios.find((entry) => entry.id === this.speaker.channelId);
      const stillSpeaking =
        radio?.speaker && radio.speaker.userId === this.speaker.userId;

      if (!stillSpeaking) {
        this.speaker = null;
      }
    }

    if (this.speaker === null) {
      const radio = this.radios.find(
        (entry) => entry.speaker && entry.listening === true,
      );

      if (radio) {
        this.speaker = {
          channelId: radio.id,
          userId: radio.speaker.userId,
          name: radio.speaker.name,
        };
      }
    }

    this.#emit();
  }

  /**
   * Обрабатывает событие начала/завершения передачи в рации.
   *
   * @param {{channelId: string, speakerUserId: string, speakerName: string, active: boolean}} event
   */
  setTransmission(event) {
    if (typeof event !== 'object' || event === null) {
      return;
    }

    if (event.active === true && event.speakerUserId !== this.selfUserId) {
      this.speaker = {
        channelId: event.channelId,
        userId: event.speakerUserId,
        name: event.speakerName,
      };
    } else if (
      event.active !== true &&
      this.speaker !== null &&
      this.speaker.channelId === event.channelId
    ) {
      this.speaker = null;
    }

    this.#emit();
  }

  /**
   * Переключает активную рацию.
   *
   * @param {string} channelId
   * @returns {Promise<void>}
   */
  async select(channelId) {
    if (typeof channelId !== 'string' || channelId === this.activeId) {
      return;
    }

    await this.#radioRequest(ClientMessageType.RADIO_SELECT, { channelId });
  }

  /**
   * Переключает рацию на следующую по порядку слотов.
   *
   * @returns {Promise<void>}
   */
  async selectNext() {
    const slotRadios = this.radios.filter((radio) => radio.slot !== null);

    if (slotRadios.length < 2) {
      return;
    }

    const index = slotRadios.findIndex((radio) => radio.id === this.activeId);
    const next = slotRadios[(index + 1) % slotRadios.length];

    if (next && next.id !== this.activeId) {
      await this.select(next.id);
    }
  }

  /**
   * Включает или выключает прослушивание рации (режим диспетчера).
   *
   * @param {string} channelId
   * @param {boolean} listening
   * @returns {Promise<void>}
   */
  async setListening(channelId, listening) {
    await this.#radioRequest(ClientMessageType.RADIO_LISTEN, {
      channelId,
      listening: listening === true,
    });
  }

  /**
   * Создаёт смежную рацию из доступных каналов.
   *
   * @param {string[]} sourceIds
   * @param {string|null} name
   * @param {string|null} color Цвет HUD в формате `#RRGGBB`.
   * @returns {Promise<void>}
   */
  async createCombined(sourceIds, name = null, color = null) {
    const unique = [
      ...new Set(Array.isArray(sourceIds) ? sourceIds.filter((id) => typeof id === 'string') : []),
    ];

    if (unique.length < MIN_COMBINED_SOURCES || unique.length > MAX_COMBINED_SOURCES) {
      this.onError?.({
        code: 'radio_combined_sources',
        message: `Выберите от ${MIN_COMBINED_SOURCES} до ${MAX_COMBINED_SOURCES} раций.`,
      });
      return;
    }

    const data = { sourceIds: unique };

    if (typeof name === 'string' && name.trim() !== '') {
      data.name = name.trim();
    }

    if (typeof color === 'string' && /^#[0-9A-Fa-f]{6}$/.test(color)) {
      data.color = color.toUpperCase();
    }

    await this.#radioRequest(ClientMessageType.RADIO_CREATE_COMBINED, data);
  }

  /**
   * Меняет цвет рации в HUD (доступно лидерам подразделений).
   *
   * @param {string} channelId
   * @param {string} color
   * @returns {Promise<void>}
   */
  async setColor(channelId, color) {
    if (typeof channelId !== 'string' || !/^#[0-9A-Fa-f]{6}$/.test(color ?? '')) {
      return;
    }

    await this.#radioRequest(ClientMessageType.RADIO_SET_COLOR, {
      channelId,
      color: color.toUpperCase(),
    });
  }

  /**
   * Удаляет свою смежную рацию.
   *
   * @param {string} channelId
   * @returns {Promise<void>}
   */
  async deleteCombined(channelId) {
    await this.#radioRequest(ClientMessageType.RADIO_DELETE_COMBINED, { channelId });
  }

  /**
   * Пересчитывает доступ к рациям по ролям Discord.
   *
   * @returns {Promise<void>}
   */
  async refresh() {
    await this.#radioRequest(ClientMessageType.RADIO_REFRESH, {});
  }

  /**
   * Начинает радиопередачу в активной рации.
   *
   * @returns {Promise<void>}
   */
  async startTransmission() {
    if (this.transmitting || this.activeId === null) {
      return;
    }

    const channelId = this.activeId;

    this.transmitting = true;
    this.audio.setRadioTransmitting(true);
    this.#emit();

    try {
      await this.signaling.request(
        ClientMessageType.RADIO_START_TRANSMISSION,
        { channelId },
        [ServerMessageType.RADIO_STATE],
      );
    } catch (err) {
      this.stopLocalTransmission();
      this.onError?.({
        code: err?.code ?? 'radio_failed',
        message: err instanceof Error ? err.message : 'Не удалось начать радиопередачу.',
      });
    }
  }

  /**
   * Завершает радиопередачу.
   *
   * @returns {Promise<void>}
   */
  async stopTransmission() {
    if (!this.transmitting) {
      return;
    }

    const channelId = this.activeId;

    this.stopLocalTransmission();

    if (channelId === null) {
      return;
    }

    try {
      await this.signaling.request(
        ClientMessageType.RADIO_STOP_TRANSMISSION,
        { channelId },
        [ServerMessageType.RADIO_STATE],
      );
    } catch {
      // Сервер завершит передачу по тайм-ауту или при отключении.
    }
  }

  /** Переключает передачу (для клавиши и кнопки). */
  async toggleTransmission() {
    if (this.transmitting) {
      await this.stopTransmission();
    } else {
      await this.startTransmission();
    }
  }

  /** Локально сбрасывает передачу без обращения к серверу. */
  stopLocalTransmission() {
    if (!this.transmitting) {
      return;
    }

    this.transmitting = false;
    this.audio.setRadioTransmitting(false);
    this.#emit();
  }

  /** Полный сброс при потере соединения. */
  reset() {
    this.stopLocalTransmission();
    this.enabled = false;
    this.accessResolved = false;
    this.accessError = false;
    this.dispatcher = false;
    this.canCreateCombined = false;
    this.maxSlots = 9;
    this.radios = [];
    this.activeId = null;
    this.listening = [];
    this.speaker = null;
    this.pending = false;
    this.#emit();
  }

  /**
   * Отправляет радиозапрос и применяет присланное состояние.
   *
   * @param {string} type
   * @param {object} data
   * @returns {Promise<void>}
   */
  async #radioRequest(type, data) {
    if (this.pending) {
      return;
    }

    this.pending = true;

    try {
      const state = await this.signaling.request(type, data, [
        ServerMessageType.RADIO_STATE,
      ]);

      this.setState(state);
    } catch (err) {
      this.onError?.({
        code: err?.code ?? 'radio_failed',
        message: err instanceof Error ? err.message : 'Не удалось выполнить действие с рацией.',
      });
    } finally {
      this.pending = false;
    }
  }

  #emit() {
    this.onUpdate({
      enabled: this.enabled,
      accessResolved: this.accessResolved,
      accessError: this.accessError,
      dispatcher: this.dispatcher,
      canCreateCombined: this.canCreateCombined,
      maxSlots: this.maxSlots,
      radios: this.radios,
      activeId: this.activeId,
      listening: this.listening,
      transmitting: this.transmitting,
      speaker: this.speaker,
    });
  }
}
