# webrtc-softphone

Софтфон в браузере для Asterisk и других АТС с SIP поверх WebSocket: движок без фреймворка поверх
[JsSIP](https://jssip.net/), симулятор для разработки без АТС, необязательный док на Vue 3 и проверенный рецепт
настройки Asterisk.

**[Демо](https://itikhomi.github.io/webrtc-softphone/)** (симулятор, без АТС) · [English](README.md) · [Рецепт Asterisk](docs/asterisk.md) · [Разбор проблем](docs/troubleshooting.md)

![Док во время эхо-теста на симуляторе: удержание, без звука, перевод, устройства, громкость и качество связи](docs/images/demo.png)

## Зачем

JsSIP — надёжный и живой SIP-стек, но низкоуровневый: каждый проект пишет вокруг него одну и ту же обёртку, а самое
сложное лежит вообще не в SIP, а в браузере и сети. Этот пакет — такая обёртка:

- **Без бана fail2ban**: регистрация, отклонённая с 401/403/407, не повторяется — ни сама, ни кнопкой, ни после
  перезагрузки страницы.
- **Диагностика самоподписанного сертификата WSS**: «WebSocket ни разу не соединился» превращается в плашку с шагами
  и ссылкой на страницу АТС, где сертификат принимается.
- **Local Network Access в Chrome 147+**: распознаёт запрещённое разрешение «Локальная сеть».
- **Причины отказа микрофона**: нет доступа, нет устройства, устройство занято; отключённая посреди смены гарнитура
  заменяется устройством по умолчанию, а не ломает каждый звонок.
- **Одна вкладка владеет телефоном** (Web Locks + BroadcastChannel), «перенести сюда» между вкладками.
- **Громкость собеседника до 200% и чувствительность микрофона** через WebAudio, меняются посреди звонка, с ограничителем.
- **Смена микрофона и динамика посреди звонка** (replaceTrack, setSinkId).
- **Качество связи** из getStats — кодек, потери, джиттер, уровни, путь ICE — без номеров и IP-адресов.
- **Слепой и консультативный перевод**, удержание, отключение микрофона, DTMF (RFC 2833 или SIP INFO).
- **Свои SIP-заголовки** в обе стороны: из диалплана (ключ звонка для CRM) и к АТС.
- **Движок-симулятор**: тот же интерфейс и те же события без АТС — позвонить себе, выбрать исход, эхо-тест,
  имитация сбоев. Для демо, работы над интерфейсом и тестов.
- **Интерфейс не зависит от SIP-библиотеки**: интерфейс приложения не трогает JsSIP, замена библиотеки — замена одного
  файла.
- Сообщения на английском и русском, другие языки — своим каталогом.

## Пакеты

| Пакет | Что внутри |
|---|---|
| [`webrtc-softphone`](packages/core) | Движок: `createPhone()`, движки JsSIP и симулятора, звук, блокировка вкладки, настройки, очередь событий. Без фреймворка. Зависимость — `jssip@3.13.9` (версия зафиксирована). |
| [`webrtc-softphone-vue`](packages/vue) | Необязательные компоненты Vue 3: `SoftphoneDock`, `SimulatorPanel`, `useSoftphone()`. |
| [`demo`](demo) | Приложение на Vite: симулятор и форма подключения к своей АТС. |

```sh
npm install webrtc-softphone          # движок
npm install webrtc-softphone-vue      # необязательный док на Vue 3 (нужен vue 3.4+)
```

## Быстрый старт

```sh
git clone https://github.com/itikhomi/webrtc-softphone.git
cd webrtc-softphone
npm install
npm run dev            # демо на http://localhost:5173 — симулятор, АТС не нужна
npm test               # юнит-тесты
```

В демо: включите софтфон в доке (справа внизу), нажмите **Позвонить мне** и ответьте (или Alt+A); наберите `*43` —
эхо-тест с вашим микрофоном; блок **Имитировать сбой** показывает плашки ошибок.

### Без фреймворка

```js
import { createPhone } from 'webrtc-softphone'

const phone = createPhone({
  // Объект или функция, которая его вернёт (например, запрос к вашему серверу при включении)
  config: async () => ({
    mode: 'sip',                                  // или 'sim' — симулятор
    wsUri: 'wss://pbx.example.com:8089/ws',
    sipUri: 'sip:1001@pbx.example.com',
    authUser: '1001',
    password: await getSipPassword(),
    iceServers: [],                               // в LAN STUN не нужен
    incomingHeaders: ['X-Call-Key'],              // попадут в call.headers
  }),
  locale: 'ru',
})

phone.subscribe((state) => {
  callButton.disabled = !state.canDial
  render(state)
})
phone.on('incoming', (call) => showCallerCard(call.peer, call.headers['X-Call-Key']))

onButton.onclick = () => phone.register()         // по клику: разрешение микрофона, одна вкладка, REGISTER
callButton.onclick = () =>
  phone.call('+15550100', { headers: { 'X-Correlation-Id': 'C-42' }, data: { correlationId: 42 } })
```

### Vue 3

```vue
<script setup>
import { createPhone } from 'webrtc-softphone'
import { SoftphoneDock } from 'webrtc-softphone-vue'
import 'webrtc-softphone-vue/style.css'

const phone = createPhone({ config: loadConfig, locale: 'ru' })
</script>

<template>
  <RouterView />
  <!-- вне router-view: переходы не должны пересоздавать док (звонок живёт в странице) -->
  <SoftphoneDock :phone="phone" />
</template>
```

## API

Полное описание опций, конфигурации, методов, состояния и событий — в [README.md](README.md#api) (на английском).
Коротко:

- `register()` / `unregister()` — включить (по клику) и выключить;
- `call(номер, { headers, data })`, `answer()`, `hangup()`, `hold()`, `unhold()`, `mute()`, `unmute()`, `sendDtmf(тон)`;
- `blindTransfer(внутренний)`, `attendedTransfer(внутренний)` → `completeTransfer()` / `cancelTransfer()`;
- `setInputDevice(id)`, `setOutputDevice(id)`, `setLevels({ speaker, mic })`, `getStats()`, `checkMicrophone()`;
- `getState()`, `subscribe(fn)`, `on(событие, fn)`; события `incoming`, `answered`, `ended`, `failed`, `status`, `change`;
- `simulator` в режиме `sim`: `ring()`, `hangup()`, `configure()`, `fail()`, `recover()`.

Ошибки команд — `PhoneError` с машинным `code` и локализованным `message`.

## Asterisk

Коротко (подробности и причины — в [docs/asterisk.md](docs/asterisk.md), на английском):

- WSS на встроенном HTTP-сервере (`http.conf`, порт 8089, `/ws`) с сертификатом, которому браузеры **доверяют**.
- PJSIP-эндпоинт на каждого пользователя: `webrtc=yes`, `dtls_auto_generate_cert=yes`, `allow=ulaw,alaw`,
  `dtmf_mode=rfc4733`, `rtp_timeout=30`; AOR `max_contacts=1`, `remove_existing=yes`; свой контекст диалплана.
- Заголовки к браузеру — в pre-dial обработчике: `Dial(PJSIP/1001,30,b(predial^s^1))` и
  `Set(PJSIP_HEADER(add,X-Call-Key)=…)`.
- fail2ban по журналу безопасности: софтфон не повторяет регистрацию с неверным паролем.

Проверенная конфигурация и Dockerfile — в [`e2e/asterisk`](e2e/asterisk).

## Разбор проблем

| Признак | Что делать |
|---|---|
| Не подключается к АТС, плашка со ссылкой | Браузер не принял сертификат WSS: откройте ссылку и примите его; для работы — доверенный сертификат. |
| «Браузер запретил доступ к локальной сети» | Chrome/Edge 147+: разрешение «Локальная сеть» для сайта или политика `LocalNetworkAccessAllowedForUrls`. |
| Нет доступа к микрофону / не найден / занят | Разрешение сайта; страница только по https или localhost; закрыть программу, которая заняла микрофон. |
| «АТС не приняла пароль» | Софтфон сам не повторяет (fail2ban). Исправьте пароль, выключите и включите софтфон. |
| «Софтфон в другой вкладке» | Закройте другую вкладку или нажмите «Перенести сюда». |
| Регистрация есть, входящие не приходят, контакт Unreachable | JsSIP отбрасывает запросы, где хост в `From` — не имя хоста (например, ID контейнера Docker). Задайте `from_domain` на эндпоинте. |

Полная таблица — [docs/troubleshooting.md](docs/troubleshooting.md).

## Тесты

```sh
npm test                 # юнит-тесты (vitest)
npm run lint
npx playwright install chromium
npm run e2e              # демо на симуляторе в настоящем браузере

# С настоящим Asterisk 22 в Docker (первая сборка из исходников ~10 мин)
docker compose -f e2e/asterisk/docker-compose.yml up -d --build --wait
E2E_ASTERISK=1 npm run e2e
```

## Браузеры

Разрабатывается и проверяется в браузерах на Chromium (Chrome, Edge). Firefox и Safari пока не проверялись.

## Безопасность

SIP-пароль WebRTC-эндпоинта неизбежно оказывается в браузере. Нужны отдельный эндпоинт на человека, сильные
уникальные пароли, ограниченный контекст диалплана, ACL и fail2ban. Подробнее — [SECURITY.md](SECURITY.md).

## Лицензия

[0BSD](LICENSE) — использование, копирование, изменение и распространение для любых целей без условий.
У JsSIP и его зависимостей — MIT.
