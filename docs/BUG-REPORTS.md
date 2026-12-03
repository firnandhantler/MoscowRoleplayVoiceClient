# Баг-репорты клиента

Документ описывает форму «Сообщить об ошибке» и серверную запись отчётов в
Google Таблицу. Публичный Apps Script не используется: таблица остаётся
закрытой, доступ к ней имеет только аккаунт, выдачивший OAuth2-токен.

## 1. Как это работает

```text
Windows-клиент
  → POST /bug-reports на нашем Node.js-сервере (Bearer-токен сессии)
  → проверка сессии Discord на сервере
  → Google Sheets API (OAuth2 refresh-токен владельца таблицы)
  → строка в Google Таблице
```

Кнопка с жуком находится в верхней панели рядом с настройками и видна только
после входа через Discord. Форма содержит:

- раздел: `Веб-интерфейс`, `Войс`, `Опечатка`, `Неработающие функции`, `Другое`;
- текстовое описание до 4000 символов;
- подпись, к какому Discord-аккаунту будет привязан отчёт.

Renderer передаёт в главный процесс только `section` и `description`. Токен
сессии, Discord- и Roblox-данные главный процесс передаёт на сервер, но
**автора отчёта сервер определяет сам** по токену, поэтому подменить его из
интерфейса нельзя. Секреты Google в клиент не попадают.

Основные файлы клиента:

- `app/renderer/index.html`, `app/renderer/styles.css` — кнопка и форма;
- `app/renderer/src/ui/ui.js` — открытие формы, проверка текста, состояния отправки;
- `app/electron/preload.js` — метод `bugs.submit`;
- `app/electron/main.js` — IPC `bug-report:submit`;
- `app/electron/bug-report.js` — проверка, защита от повторов и HTTP-отправка;
- `app/electron/auth.js` — флаг `bugReportsEnabled` из статуса сервера.

Основные файлы сервера:

- `server/src/bug-reports/routes.js` — маршрут `POST /bug-reports`;
- `server/src/bug-reports/service.js` — проверка отчёта и ограничение частоты;
- `server/src/bug-reports/google-sheets.js` — OAuth2 и Sheets API;
- `server/src/bug-reports/sections.js` — разделы и валидация;
- `server/scripts/google-oauth-setup.js` — однократное получение refresh-токена.

Форма становится активной, когда сервер сообщает `bugReportsEnabled: true`
в ответе `/auth/session`. Если сервер не настроен, форма открывается с
пояснением, что приём отчётов выключен.

## 2. Настройка сервера

Все четыре переменные задаются вместе. Если не задана ни одна, приём отчётов
выключен и сервер продолжает работать.

```dotenv
GOOGLE_OAUTH_CLIENT_ID=
GOOGLE_OAUTH_CLIENT_SECRET=
GOOGLE_OAUTH_REFRESH_TOKEN=
BUG_REPORT_SHEET_ID=
BUG_REPORT_SHEET_NAME=Отчёты
BUG_REPORT_TIMEOUT_MS=8000
BUG_REPORT_RATE_LIMIT_MAX=5
BUG_REPORT_RATE_LIMIT_WINDOW_MS=600000
```

### 2.1. Google Cloud

1. Откройте [Google Cloud Console](https://console.cloud.google.com/) и создайте
   проект или выберите существующий.
2. **APIs & Services → Library → Google Sheets API → Enable**.
3. **APIs & Services → OAuth consent screen**: тип **External**, добавьте себя
   в тестовые пользователи.
4. **APIs & Services → Credentials → Create credentials → OAuth client ID**.
5. Тип приложения — **Desktop app**.
6. Скопируйте **Client ID** и **Client secret**.

> **Срок жизни refresh-токена.** Пока OAuth-приложение находится в статусе
> **Testing**, Google выдаёт refresh-токен только на 7 дней. Для постоянной
> работы нажмите **Publish app** (перевод в Production) или используйте
> сервисный аккаунт. После истечения токена сервер вернёт `google_oauth_failed`,
> и скрипт `google-oauth-setup.js` нужно запустить заново. Для чувствительного
> scope `spreadsheets` Google может запросить верификацию; если она не нужна,
> приложением пользуетесь только вы, но предупреждение «unverified app»
> останется.

### 2.2. Refresh-токен

Из папки `server`:

```powershell
node scripts/google-oauth-setup.js
```

Скрипт поднимает локальный `127.0.0.1`-сервер, открывает браузер, принимает код
возврата и печатает значения для `.env`. Он запрашивает только право
`https://www.googleapis.com/auth/spreadsheets`.

Скрипт не сохраняет секреты на диск. Не публикуйте вывод терминала: refresh-токен
даёт доступ к таблицам от имени аккаунта. При компрометации отзовите доступ в
[настройках аккаунта Google](https://myaccount.google.com/permissions).

### 2.3. Таблица

1. Создайте Google Таблицу. Она может оставаться приватной.
2. Создайте лист `Отчёты` (или задайте другое имя в `BUG_REPORT_SHEET_NAME`).
3. В первой строке укажите заголовки:

```text
receivedAt | reportId | createdAt | section | sectionLabel | description |
userId | discordId | discordUsername | discordGlobalName | robloxId |
robloxUsername | appVersion | platform | serverUrl
```

4. `BUG_REPORT_SHEET_ID` — часть адреса таблицы между `/d/` и `/edit`:

```text
https://docs.google.com/spreadsheets/d/ВОТ_ЭТОТ_ID/edit
```

5. Перезапустите сервер. В логе появится сообщение
   «Приём баг-репортов включён». Если таблица не найдена или токен отозван,
   в логе будет понятная ошибка без секретов.

Запись выполняется с `valueInputOption=RAW`, поэтому текст отчёта не может
превратиться в формулу Google Sheets, даже если начинается с `=`, `+` или `@`.

## 3. Формат запроса и ответа

Клиент отправляет на `POST /bug-reports`:

```json
{
  "section": "voice",
  "description": "Не слышно собеседника в радиоканале.",
  "appVersion": "0.7.0",
  "platform": "win32",
  "serverUrl": "https://voice.example.com"
}
```

Заголовок: `Authorization: Bearer <токен сессии>`.

Сервер сам добавляет `reportId`, `createdAt`, `receivedAt`, `sectionLabel` и
данные аккаунта из сессии. Поля `appVersion`, `platform` и `serverUrl`
необязательные и проверяются по формату.

Успешный ответ:

```json
{ "ok": true }
```

Коды ошибок:

| Код | HTTP | Когда возникает |
|---|---|---|
| `not_authenticated` | 401 | нет или истёк токен сессии |
| `bug_report_not_configured` | 503 | сервер не настроен для записи в таблицу |
| `bug_report_invalid_section` | 400 | неизвестный раздел |
| `bug_report_empty_description` | 400 | текст короче 3 символов |
| `bug_report_description_too_long` | 400 | текст длиннее 4000 символов |
| `bug_report_rate_limited` | 429 | превышен лимит отчётов пользователя |
| `invalid_json` | 400 | тело не JSON или не объект |
| `payload_too_large` | 413 | тело больше 16 КБ |
| `unsupported_media_type` | 415 | нет `Content-Type: application/json` |
| `invalid_origin` | 403 | `Origin` не совпадает с хостом |
| `google_oauth_failed` | 502 | Google не выдал access-токен |
| `google_auth_rejected` | 502 | Google отклонил refresh-токен |
| `google_permission_denied` | 502 | у аккаунта нет доступа к таблице |
| `google_sheet_not_found` | 502 | таблица или лист не найдены |
| `google_sheets_error` | 502 | другая ошибка Sheets API |

Клиент показывает пользователю русское сообщение из ответа и не раскрывает
внутренние детали. Повторная отправка в течение 15 секунд блокируется на
стороне клиента, а сервер дополнительно ограничивает частоту по `userId`.

## 4. Безопасность

- Таблица не публикуется: доступ есть только у аккаунта, выдавшего токен.
- `GOOGLE_OAUTH_CLIENT_SECRET` и `GOOGLE_OAUTH_REFRESH_TOKEN` хранятся только
  в `server/.env`, который не коммитится.
- Клиент не содержит секретов и не обращается к Google напрямую.
- Автор отчёта определяется по серверной сессии, а не по данным из тела запроса.
- Описание ограничено 4000 символами, тело запроса — 16 КБ.
- Запись идёт в режиме `RAW`, что исключает формульные инъекции.
- Ошибки Google логируются только кодом и HTTP-статусом, без токенов.

## 5. Проверка

1. Заполните переменные Google в `server/.env` и перезапустите сервер.
2. Войдите в клиент через Discord.
3. Убедитесь, что кнопка с жуком активна и в форме нет предупреждения о
   ненастроенном приёме.
4. Отправьте тестовый отчёт.
5. Проверьте, что в таблице появилась строка с вашим Discord ID, версией
   клиента и текстом отчёта.
6. Отправьте второй отчёт сразу же: клиент должен попросить подождать.

Если сервер отвечает `bug_report_not_configured`, проверьте, что заданы все
четыре переменные `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`,
`GOOGLE_OAUTH_REFRESH_TOKEN` и `BUG_REPORT_SHEET_ID`, и перезапустите сервер.

## 6. Альтернатива: Apps Script

Ранее планировался прямой вызов Google Apps Script из клиента. Этот вариант
не используется: он требует публичного доступа к веб-приложению. Если он всё же
нужен для другой задачи, веб-приложение должно быть развёрнуто с доступом
**Все** и проверять общий секрет. Для баг-репортов проекта применяется схема с
сервером и OAuth2.
