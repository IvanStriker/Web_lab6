# Лабораторная работа №5

Фронтенд системы учёта студентов из ЛР4 (Angular 22) перенесён на метафреймворк **AnalogJS 2**
(Angular + Vite + Nitro). Страницы рендерятся на сервере (SSR) и гидратируются в браузере.
Бэкенд — тот же REST API на Java (Jakarta EE, WildFly, PostgreSQL, JWT), в нём ничего не менялось.
Сервер Analog только рендерит страницы, обслуживает маршрутизацию и middleware и загружает данные из API.
Бизнес-логика, авторизация и работа с БД остались в Java.

## Запуск

Нужен Docker с плагином Compose. Из корня проекта:

```
docker compose up --build
```

- Приложение: http://localhost:8080/ (порт — `APP_PORT` в `.env`)
- Swagger UI: http://localhost:8080/swagger.html
- Администратор: `admin` / пароль из `ADMIN_PASSWORD` в `.env`

Бэкенд стартует 20–40 секунд. До этого страницы открываются, но данные не загружаются: страница
показывает «Сервер недоступен» и отвечает HTTP-статусом 503.

Режим разработки (dev-сервер Vite с SSR и горячей перезагрузкой, сайт на http://localhost/):

```
docker compose -f docker-compose_dev.yml up --build
```

Без Docker (нужен Node.js 22+): `cd frontend/lab5 && npm ci && npm run build`. Собранный сервер
запускается командой `BACKEND_URL=http://localhost:8080 node dist/analog/server/index.mjs`.

## Как устроен запуск

```
браузер ──► nginx (:80, наружу APP_PORT)
              ├─ /api/..., /swagger.html, /openapi ──► backend (WildFly :8080) ──► db (PostgreSQL)
              └─ всё остальное ──► frontend (Node.js, сервер Nitro от AnalogJS :3000)
                                     ├─ middleware: обновление токенов, защита маршрутов
                                     ├─ SSR: Angular рендерит страницу ──► backend (напрямую, BACKEND_URL)
                                     └─ статика /assets/** (заголовки кеширования из routeRules)
```

- `frontend/Dockerfile` собирается в два этапа. На первом `npm ci` и `vite build` дают клиентский бандл,
  SSR-бандл и сервер Nitro. Во второй образ копируется только `dist/analog`, где сервер уже
  содержит свои зависимости. Healthcheck проверяет `GET /ssr/health`.
- nginx (`frontend/nginx/default.conf.template`) — единая точка входа. Страницы и API живут на одном
  origin, поэтому CORS не нужен. Адреса `BACKEND_URL` и `FRONTEND_URL` подставляются из `.env`.
- Во время SSR Node-сервер ходит к бэкенду напрямую по `BACKEND_URL` внутри сети Compose. Браузер
  обращается к тому же API через nginx по относительному пути `/api/...`.

Переменные окружения те же, что в ЛР4, плюс `FRONTEND_URL`. Это адрес Node-сервера для nginx.

## Что сделано по заданию

| Требование | Где в коде |
|---|---|
| SSR | `src/main.server.ts` (`render` из `@analogjs/router/server`), `app.config.server.ts`; гидратация — `provideClientHydration` в `app.config.ts` |
| Файловая маршрутизация, динамические маршруты | `src/app/pages/**/*.page.ts`: `students/[id]/index.page.ts` → `/students/:id`, `users/[username]/...`, catch-all `[...not-found].page.ts` |
| Layouts | `students.page.ts`, `users.page.ts` (общий guard раздела), группа без сегмента URL `(auth).page.ts` → `/login`, `/register` |
| Middleware и защищённые маршруты | `src/server/middleware/auth.ts` — до рендеринга: гость → `/login?returnUrl=...`, USER на страницах администратора → `/students`, вошедший на `/login` → `/profile`; guard'ы в `routeMeta` дублируют проверку при клиентской навигации |
| Loading / Error / 404 и HTTP-статусы | loader и блоки ошибок на страницах, полоса загрузки при навигации (`app.html`); статусы 404/403/502/503 при SSR (`ServerContext.setStatus`), 302 при редиректе guard'а на сервере (`app.config.server.ts`) |
| Кеширование с обновлением после изменений | `core/api-cache.ts` — клиентский кеш GET с TTL, сброс при POST/PUT/PATCH/DELETE, полная очистка при входе и выходе; `HttpTransferCache` передаёт ответы SSR в браузер; HTTP-кеш статики (`routeRules` в `vite.config.ts`); HTML — `private, no-store` |
| Prefetching | `withPreloading(PreloadAllModules)` для чанков страниц; данные студента загружаются в кеш при наведении на ссылку «i» в списке |
| Адаптивность | вёрстка ЛР4 без изменений (на узких экранах навбар из иконок) |
| Docker | `docker-compose.yml`: db, backend, frontend (Node SSR), nginx |

## Авторизация при SSR

В ЛР4 токены лежали в `localStorage`, а его сервер не видит. Теперь они хранятся в cookie
`students_access` и `students_refresh` (`SameSite=Lax`). Браузер сам отправляет их вместе с запросом
страницы, поэтому сервер рендерит её от имени пользователя.

- Код работы с cookie один на всех: `core/session.ts` используется и в Angular, и в middleware.
  `core/token-storage.ts` читает `document.cookie` в браузере и заголовок `Cookie` на сервере, а пишет
  через `document.cookie` или `Set-Cookie`.
- Если access-токен истёк, а refresh-токен ещё жив, middleware сам вызывает `POST /api/auth/refresh`.
  Новые токены он отдаёт браузеру в `Set-Cookie` и подставляет их во входящий запрос, чтобы SSR
  сразу получил данные. Если refresh-токен отозван, cookie очищаются и выполняется переход на вход.
- Middleware декодирует JWT без проверки подписи и использует результат только для навигации.
  Права на данные проверяет бэкенд по заголовку `Authorization: Bearer` в каждом запросе API.
  Сам бэкенд cookie не читает, поэтому CSRF ему не угрожает.
- Сообщения сервера (нет прав, сессия истекла) передаются в браузер одноразовой cookie
  `students_flash` и показываются как уведомления. На сервере уведомления не рисуются, иначе HTML
  не совпал бы с первым рендером в браузере (hydration mismatch).
- Cookie не `HttpOnly`, потому что клиентский код сам подставляет токен в заголовок запроса к API.
  Вариант с `HttpOnly` потребовал бы проксировать весь API через Node-сервер (BFF).

## Структура

```
docker-compose.yml, docker-compose_dev.yml, .env(.example)
nginx/nginx.conf                      nginx для режима разработки
backend/                              Java-бэкенд из ЛР3/ЛР4 (без изменений)
frontend/
  Dockerfile, Dockerfile_dev, nginx/default.conf.template
  lab5/
    index.html, vite.config.ts        шаблон страницы, настройки Analog (SSR, apiPrefix, routeRules)
    src/main.ts, src/main.server.ts   точки входа браузера и сервера
    src/app/app.config(.server).ts    провайдеры: роутер, HttpClient, гидратация / серверные
    src/app/pages/                    страницы (файловая маршрутизация)
    src/app/components/               компоненты (таблица, формы, редакторы студента и пользователя…)
    src/app/core/                     сервисы API, сессия, кеш, guard'ы, RxJS-утилиты
    src/app/styles/                   общие стили страниц
    src/server/middleware/auth.ts     серверный middleware
    src/server/routes/ssr/health.get.ts   GET /ssr/health
```

Свои серверные маршруты Nitro висят под префиксом `/ssr` (`apiPrefix` в `vite.config.ts`), потому что
`/api` уже занят Java-бэкендом. Пререндеринг (SSG) главной отключён: все страницы зависят от
пользователя, поэтому каждая рендерится по запросу.

Ответы на вопросы к защите — в файле `ЗАЩИТА.md`.
