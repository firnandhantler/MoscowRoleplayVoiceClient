/**
 * HUD поверх Roblox (renderer HUD-окна).
 *
 * Окно не знает о сети и голосе: главный процесс присылает готовые данные —
 * ники рядом, говорящих в рацию и активную рацию. Здесь только отрисовка.
 */

const DEFAULT_COLOR = '#4C8DFF';

const elements = {
  hud: document.getElementById('hud'),
  nearby: document.getElementById('hud-nearby'),
  nearbyList: document.getElementById('nearby-list'),
  radio: document.getElementById('hud-radio'),
  radioList: document.getElementById('radio-list'),
  current: document.getElementById('hud-current'),
  currentName: document.getElementById('current-name'),
  currentShort: document.getElementById('current-short'),
  pttLamp: document.getElementById('ptt-lamp'),
};

/**
 * @param {unknown} value
 * @returns {string}
 */
function safeColor(value) {
  return typeof value === 'string' && /^#[0-9A-Fa-f]{6}$/.test(value) ? value : DEFAULT_COLOR;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function safeText(value, fallback = '') {
  return typeof value === 'string' && value !== '' ? value : fallback;
}

/**
 * @param {number} value
 * @returns {string}
 */
function formatDistance(value) {
  if (!Number.isFinite(value)) {
    return '';
  }

  return `${Math.max(0, Math.round(value))} м`;
}

/**
 * @param {object} payload
 */
function applyAppearance(payload) {
  const scale = Number.isFinite(payload?.scale) ? Math.min(1.8, Math.max(0.7, payload.scale)) : 1;
  const opacity = Number.isFinite(payload?.opacity)
    ? Math.min(1, Math.max(0.3, payload.opacity))
    : 0.92;

  elements.hud.style.setProperty('--hud-scale', String(scale));
  elements.hud.style.setProperty('--hud-opacity', String(opacity));
}

/**
 * Добавляет строку-заглушку, чтобы блок был виден даже без данных.
 *
 * @param {HTMLElement} list
 * @param {string} text
 */
function appendPlaceholder(list, text) {
  const row = document.createElement('li');
  row.className = 'hud-empty';
  row.textContent = text;
  list.appendChild(row);
}

/**
 * @param {object[]} nearby
 */
function renderNearby(nearby) {
  elements.nearbyList.textContent = '';

  if (nearby.length === 0) {
    appendPlaceholder(elements.nearbyList, 'Поблизости никого');
    elements.nearby.classList.remove('hidden');
    return;
  }

  for (const item of nearby.slice(0, 16)) {
    const row = document.createElement('li');

    const dot = document.createElement('span');
    dot.className = 'hud-dot';

    const name = document.createElement('span');
    name.className = 'hud-name';
    name.textContent = safeText(item?.name, 'Без имени');

    const distance = document.createElement('span');
    distance.className = 'hud-distance';
    distance.textContent = formatDistance(item?.distance);

    row.append(dot, name, distance);
    elements.nearbyList.appendChild(row);
  }

  elements.nearby.classList.remove('hidden');
}

/**
 * @param {object[]} speakers
 */
function renderSpeakers(speakers) {
  elements.radioList.textContent = '';

  if (speakers.length === 0) {
    appendPlaceholder(elements.radioList, 'В эфире тихо');
    elements.radio.classList.remove('hidden');
    return;
  }

  for (const speaker of speakers.slice(0, 8)) {
    const color = safeColor(speaker?.color);
    const row = document.createElement('li');
    row.style.setProperty('--channel-color', color);

    const icon = document.createElement('span');
    icon.className = 'hud-radio-icon';
    icon.textContent = 'R';
    icon.title = 'Рация';

    const name = document.createElement('span');
    name.className = 'hud-name';
    name.textContent = safeText(speaker?.name, 'Говорит');

    const channel = document.createElement('span');
    channel.className = 'hud-channel';
    channel.textContent = safeText(speaker?.short, speaker?.channelName ?? '');
    channel.style.setProperty('--channel-color', color);

    row.append(icon, name, channel);
    elements.radioList.appendChild(row);
  }

  elements.radio.classList.remove('hidden');
}

/**
 * @param {object|null} currentRadio
 */
function renderCurrentRadio(currentRadio) {
  if (!currentRadio) {
    // Без активной рации блок всё равно виден и показывает нейтральное
    // состояние: так HUD заметен, пока рации не настроены.
    elements.current.style.setProperty('--channel-color', '#5b6b7f');
    elements.current.classList.add('is-muted');
    elements.currentName.textContent = 'Нет рации';
    elements.currentShort.textContent = '';
    elements.currentShort.style.display = 'none';
    elements.current.classList.remove('hidden');
    return;
  }

  const color = safeColor(currentRadio.color);

  elements.current.classList.remove('is-muted');
  elements.current.style.setProperty('--channel-color', color);
  elements.currentName.textContent = safeText(currentRadio.name, 'Рация');
  elements.currentShort.textContent = safeText(currentRadio.short, '');
  elements.currentShort.style.display = currentRadio.short ? '' : 'none';
  elements.current.classList.remove('hidden');
}

/**
 * @param {object} payload
 */
function render(payload) {
  if (typeof payload !== 'object' || payload === null) {
    return;
  }

  applyAppearance(payload);

  const content = typeof payload.content === 'object' && payload.content !== null
    ? payload.content
    : {};

  if (payload.showNearby === true) {
    renderNearby(Array.isArray(content.nearby) ? content.nearby : []);
  } else {
    elements.nearby.classList.add('hidden');
  }

  if (payload.showRadio === true) {
    renderSpeakers(Array.isArray(content.speakers) ? content.speakers : []);
  } else {
    elements.radio.classList.add('hidden');
  }

  elements.pttLamp.classList.toggle('is-active', content.pttActive === true);

  if (payload.showCurrentRadio === true) {
    renderCurrentRadio(content.currentRadio ?? null);
  } else {
    elements.current.classList.add('hidden');
  }
}

if (window.moscowHud && typeof window.moscowHud.onState === 'function') {
  window.moscowHud.onState(render);
}
