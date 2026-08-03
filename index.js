// SillyPhone — расширение-мессенджер для SillyTavern. Кнопка на "волшебной палочке"
// открывает окно телефона: список контактов (имена персонажей ролевого чата, в том
// числе NPC без карточки) и переписку с каждым — модель отвечает от лица контакта,
// опираясь на историю ролевого чата и лорбуки, и сама решает, на сколько сообщений
// разбить ответ (1-10 пузырьков за один запрос).

import { extension_settings, getContext, renderExtensionTemplateAsync } from "../../../extensions.js";
import { saveSettingsDebounced, extension_prompt_types, extension_prompt_roles } from "../../../../script.js";

// Папку могут установить под любым именем (например, по имени репозитория при
// установке по GitHub-ссылке), поэтому вычисляем путь динамически.
const currentFolderPath = import.meta.url.substring(0, import.meta.url.lastIndexOf("/"));
const extensionTemplatePath = currentFolderPath.split("/scripts/extensions/")[1];
const extensionName = currentFolderPath.substring(currentFolderPath.lastIndexOf("/") + 1);

const defaultSettings = {
    includeContext: true,
    contextMessages: 15,
    includeLorebook: true,
    worldInfoBudget: 2000,
    maxTokens: 600,
    phoneHistoryLimit: 20,
    // Отдельный API специально для генерации в телефоне — необязательный. Пустой
    // customApiEndpoint означает "использовать активное подключение SillyTavern"
    // (поведение по умолчанию, как раньше). Хранится в обычных настройках
    // расширения — см. пояснение про безопасность в README и в settings.html.
    useCustomApi: false,
    customApiEndpoint: "",
    customApiModel: "",
    customApiKey: "",
    // Потолок паузы между пузырьками при показе ответа. Ответ модели к этому
    // моменту уже получен целиком, так что это чистая косметика — 0 отключает
    // задержку совсем и все пузырьки появляются сразу.
    bubbleDelay: 350,
    // Шанс (в процентах), что после очередного ответа в основном ролевом чате
    // кто-то сам напишет в телефон. 0 полностью выключает фичу.
    incomingChance: 15,
};

const MAX_BUBBLES = 10;
const LONG_LINE_SPLIT_THRESHOLD = 400;
const LONG_LINE_CHUNK_TARGET = 220;

// Страховка от зависшего эндпоинта: без неё поле ввода осталось бы
// заблокированным навсегда, а отменить запрос было бы нечем.
const CUSTOM_API_TIMEOUT_MS = 180000;

// Скан лорбука — самая дорогая часть подготовки запроса. Счётчик токенов
// повторяет ту же сборку промпта ещё раз, поэтому для НЕГО (и только для него)
// разрешаем переиспользовать недавний результат скана.
const WORLD_INFO_CACHE_TTL_MS = 30000;

// Авто-сообщения: сколько сообщений ролевки показывать модели, когда она решает,
// кто и что напишет. Намеренно меньше, чем для обычной переписки — это
// дополнительный запрос поверх каждого удачного броска кубика, и платить за него
// полным контекстом было бы дорого.
const AUTO_MESSAGE_CONTEXT_MESSAGES = 5;

// Сколько висит пуш-уведомление о новом входящем.
const PUSH_NOTIFICATION_MS = 3000;

// При загрузке чата SillyTavern отрисовывает уже существующие сообщения, и
// событие "пришёл ответ персонажа" может прилететь пачкой. Столько миллисекунд
// после смены чата игнорируем такие события, иначе открытие любого чата
// оборачивалось бы шквалом авто-сообщений.
const CHAT_LOAD_SUPPRESS_MS = 1500;

// Ключ и глубина инъекции переписки в промпт основного ролевого чата — тот же
// механизм (setExtensionPrompt), что использует sillynotes для своих записей.
const EXTENSION_PROMPT_KEY = "sillyphone_context";
const EXTENSION_PROMPT_DEPTH = 4;

let currentView = "home"; // "home" | "chat"
let activeContactId = null;
const inFlightContacts = new Set(); // id контактов, для которых сейчас идёт генерация ответа

// Состояние авто-сообщений (только в памяти — восстанавливать его между сессиями
// не нужно и не нужно захламлять им настройки).
let autoMessageInFlight = false;
let lastHandledMessageIndex = null; // чтобы свайп/перегенерация не бросали кубик заново
let suppressAutoMessagesUntil = 0; // см. CHAT_LOAD_SUPPRESS_MS

// Где показать черту "Новые сообщения" — { contactId, messageId }. Живёт только в
// памяти: черта должна пропадать при закрытии чата и после ответа, а не
// переживать перезагрузку страницы.
let newMessagesAnchor = null;

// ---------------------------------------------------------------------------
// Настройки и хранилище (данные телефона лежат внутри extension_settings,
// изолированные по ключу текущего ролевого чата — так у каждого чата свой
// телефон без обращения к отдельному API chat_metadata).
// ---------------------------------------------------------------------------

function ensureSettings() {
    extension_settings[extensionName] = extension_settings[extensionName] || {};
    const settings = extension_settings[extensionName];

    if (settings.includeContext === undefined) settings.includeContext = defaultSettings.includeContext;
    if (settings.contextMessages === undefined) settings.contextMessages = defaultSettings.contextMessages;
    if (settings.includeLorebook === undefined) settings.includeLorebook = defaultSettings.includeLorebook;
    if (settings.worldInfoBudget === undefined) settings.worldInfoBudget = defaultSettings.worldInfoBudget;
    if (settings.maxTokens === undefined) settings.maxTokens = defaultSettings.maxTokens;
    if (settings.phoneHistoryLimit === undefined) settings.phoneHistoryLimit = defaultSettings.phoneHistoryLimit;
    if (settings.useCustomApi === undefined) settings.useCustomApi = defaultSettings.useCustomApi;
    if (settings.customApiEndpoint === undefined) settings.customApiEndpoint = defaultSettings.customApiEndpoint;
    if (settings.customApiModel === undefined) settings.customApiModel = defaultSettings.customApiModel;
    if (settings.customApiKey === undefined) settings.customApiKey = defaultSettings.customApiKey;
    if (settings.bubbleDelay === undefined) settings.bubbleDelay = defaultSettings.bubbleDelay;
    if (settings.incomingChance === undefined) settings.incomingChance = defaultSettings.incomingChance;
    if (!settings.chats || typeof settings.chats !== "object") settings.chats = {};

    return settings;
}

function getChatKey() {
    const context = getContext();
    return String(context.groupId || context.chatId || "no-chat");
}

function getChatBucket(key) {
    const settings = ensureSettings();
    let bucket = settings.chats[key];

    if (!bucket) {
        bucket = { contacts: [], messages: {} };
        settings.chats[key] = bucket;
    }
    if (!Array.isArray(bucket.contacts)) bucket.contacts = [];
    if (!bucket.messages || typeof bucket.messages !== "object") bucket.messages = {};

    return bucket;
}

function getContacts() {
    return getChatBucket(getChatKey()).contacts;
}

function getContactById(id) {
    return getContacts().find((c) => c.id === id) || null;
}

function getMessages(contactId) {
    const bucket = getChatBucket(getChatKey());
    if (!Array.isArray(bucket.messages[contactId])) bucket.messages[contactId] = [];
    return bucket.messages[contactId];
}

function getLastMessage(contactId) {
    const messages = getMessages(contactId);
    return messages.length ? messages[messages.length - 1] : null;
}

function generateId() {
    return `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function addContact(name) {
    const trimmed = name.trim();
    if (!trimmed) return null;

    const contacts = getContacts();
    const existing = contacts.find((c) => c.name.toLowerCase() === trimmed.toLowerCase());
    if (existing) return existing;

    const contact = {
        id: generateId(),
        name: trimmed,
        color: colorForName(trimmed),
        createdAt: Date.now(),
        includeInRoleplay: false,
        unreadCount: 0,
    };
    contacts.push(contact);
    saveSettingsDebounced();
    return contact;
}

// Ищет уже существующий контакт по имени по тем же правилам, что и карточки
// персонажей (точное совпадение → вхождение подстроки → транслитерация), чтобы
// модель, назвав "Кару" чуть иначе, не плодила дубли контактов.
function findContactByName(name) {
    const variants = nameVariants(name).filter(Boolean);
    if (variants.length === 0) return null;

    const contacts = getContacts();

    for (const variant of variants) {
        const match = contacts.find((c) => normalizeName(c.name) === variant);
        if (match) return match;
    }

    for (const variant of variants) {
        const match = contacts.find((c) => {
            const n = normalizeName(c.name);
            return n && (n.includes(variant) || variant.includes(n));
        });
        if (match) return match;
    }

    return null;
}

function getUnreadCount(contact) {
    return Number.isFinite(contact?.unreadCount) ? contact.unreadCount : 0;
}

function getTotalUnread() {
    return getContacts().reduce((sum, c) => sum + getUnreadCount(c), 0);
}

function markContactRead(contactId) {
    const contact = getContactById(contactId);
    if (!contact || getUnreadCount(contact) === 0) return;
    contact.unreadCount = 0;
    saveSettingsDebounced();
}

function setContactIncludeInRoleplay(contactId, included) {
    const contact = getContactById(contactId);
    if (!contact) return;
    contact.includeInRoleplay = included;
    saveSettingsDebounced();
    syncExtensionPrompt();
}

// Удаление контакта должно вычищать ВСЁ, что от него оставалось: сообщения,
// кэш скана лорбука, непрочитанное, черту "новые сообщения", висящие пуши и
// служебные пометки. Иначе удалённый чат продолжал бы влиять на телефон и на
// промпт основного чата.
function removeContact(contactId) {
    const bucket = getChatBucket(getChatKey());
    bucket.contacts = bucket.contacts.filter((c) => c.id !== contactId);
    delete bucket.messages[contactId];

    worldInfoCacheByContact.delete(contactId);
    inFlightContacts.delete(contactId);
    pendingBadgeRefreshes.delete(contactId);
    if (newMessagesAnchor?.contactId === contactId) newMessagesAnchor = null;
    $(`.sp-push[data-contact-id="${contactId}"]`).remove();

    if (activeContactId === contactId) {
        activeContactId = null;
        currentView = "home";
    }

    saveSettingsDebounced();
    // Снимает вклад этой переписки из промпта основного чата (или убирает
    // инъекцию целиком, если отмеченных контактов больше не осталось).
    syncExtensionPrompt();
    refreshWandUnreadIndicator();
}

function addMessage(contactId, sender, text) {
    const messages = getMessages(contactId);
    const message = { id: generateId(), sender, text, timestamp: Date.now() };
    messages.push(message);
    saveSettingsDebounced();
    return message;
}

function clearContactMessages(contactId) {
    const bucket = getChatBucket(getChatKey());
    bucket.messages[contactId] = [];

    worldInfoCacheByContact.delete(contactId);
    if (newMessagesAnchor?.contactId === contactId) newMessagesAnchor = null;

    const contact = getContactById(contactId);
    if (contact) contact.unreadCount = 0;

    saveSettingsDebounced();
    syncExtensionPrompt();
    refreshWandUnreadIndicator();
}

// Подмешивает переписку контактов, отмеченных "учитывать в ролевом чате", в промпт
// основного чата — тем же способом, что использует Author's Note/сторонние
// расширения (setExtensionPrompt). Если ни один контакт не отмечен (или у отмеченных
// пока нет сообщений) — снимает инъекцию.
//
// В основной чат уходит ТОЛЬКО сам текст сообщений: никаких пояснений, заголовков
// и инструкций от расширения. Единственное, что остаётся кроме текста, — имя
// автора перед каждой репликой, без него набор строк невозможно прочитать.
function syncExtensionPrompt() {
    const context = getContext();
    if (typeof context.setExtensionPrompt !== "function") return;

    const settings = ensureSettings();
    const userName = context.name1 || "Пользователь";
    const included = getContacts().filter((c) => c.includeInRoleplay);

    const blocks = included
        .map((contact) => {
            const messages = getMessages(contact.id).slice(-settings.phoneHistoryLimit);
            if (messages.length === 0) return null;
            return messages.map((m) => `${m.sender === "user" ? userName : contact.name}: ${m.text}`).join("\n");
        })
        .filter(Boolean);

    if (blocks.length === 0) {
        context.setExtensionPrompt(EXTENSION_PROMPT_KEY, "", extension_prompt_types.NONE, EXTENSION_PROMPT_DEPTH);
        return;
    }

    context.setExtensionPrompt(
        EXTENSION_PROMPT_KEY,
        blocks.join("\n\n"),
        extension_prompt_types.IN_PROMPT,
        EXTENSION_PROMPT_DEPTH,
        false,
        extension_prompt_roles.SYSTEM,
    );
}

// ---------------------------------------------------------------------------
// Определение личности контакта: ищем карточку персонажа среди участников
// текущего чата/группы, затем среди всех импортированных персонажей. Если
// карточки нет — это NPC без карточки, модель ведёт его по контексту чата и лорбуку.
// ---------------------------------------------------------------------------

function normalizeName(s) {
    return (s || "").trim().toLowerCase();
}

// Практическая таблица транслитерации кириллицы в латиницу — не точная научная
// схема, а достаточная, чтобы "Кара"/"Kara" или лорбук на английском для
// кириллического имени контакта совпадали при сравнении строк.
const CYRILLIC_TO_LATIN = {
    а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i",
    й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t",
    у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "shch", ъ: "", ы: "y",
    ь: "", э: "e", ю: "yu", я: "ya",
};

function transliterateToLatin(text) {
    return Array.from(String(text || "").toLowerCase())
        .map((ch) => (ch in CYRILLIC_TO_LATIN ? CYRILLIC_TO_LATIN[ch] : ch))
        .join("");
}

function getKnownCharacters() {
    const context = getContext();
    const allCharacters = Array.isArray(context.characters) ? context.characters : [];

    if (context.groupId && Array.isArray(context.groups)) {
        const group = context.groups.find((g) => g.id === context.groupId);
        if (group && Array.isArray(group.members)) {
            const members = group.members.map((avatar) => allCharacters.find((c) => c.avatar === avatar)).filter(Boolean);
            if (members.length) return members;
        }
    }

    const idx = Number(context.characterId);
    if (Number.isInteger(idx) && allCharacters[idx]) return [allCharacters[idx]];

    return [];
}

// Расстояние Левенштейна — минимальное число правок (вставка/удаление/замена
// символа), чтобы превратить одну строку в другую.
function levenshteinDistance(a, b) {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;

    let previousRow = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
        const currentRow = [i];
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            currentRow[j] = Math.min(currentRow[j - 1] + 1, previousRow[j] + 1, previousRow[j - 1] + cost);
        }
        previousRow = currentRow;
    }
    return previousRow[b.length];
}

// Сравниваем не только исходное написание имени, но и его транслитерацию —
// так кириллическое имя контакта находит латинскую карточку и наоборот, если
// сама карточка тоже написана транслитом (обратное направление — латиница в
// кириллицу — не делаем: оно намного более неоднозначно и даёт больше ложных
// срабатываний, чем пользы).
function nameVariants(name) {
    const base = normalizeName(name);
    const translit = transliterateToLatin(base);
    return base && translit !== base ? [base, translit] : [base];
}

function findCharacterMatch(name, list) {
    const variants = nameVariants(name).filter(Boolean);
    if (variants.length === 0 || !Array.isArray(list) || list.length === 0) return null;

    for (const variant of variants) {
        const match = list.find((c) => normalizeName(c?.name) === variant);
        if (match) return match;
    }

    for (const variant of variants) {
        const match = list.find((c) => {
            const n = normalizeName(c?.name);
            return n && (n.includes(variant) || variant.includes(n));
        });
        if (match) return match;
    }

    // Последний шанс: опечатки/варианты написания одного и того же имени
    // (например "Рейес" вместо "Рэйес" из карточки/лорбука) — берём ближайшего по
    // расстоянию Левенштейна персонажа из уже узкого списка (текущий чат/группа),
    // но только если он действительно близок, а не просто случайно похож.
    let bestMatch = null;
    let bestDistance = Infinity;
    for (const c of list) {
        const n = normalizeName(c?.name);
        if (!n) continue;
        for (const variant of variants) {
            const distance = levenshteinDistance(variant, n);
            const threshold = Math.max(1, Math.floor(Math.max(variant.length, n.length) * 0.34));
            if (distance <= threshold && distance < bestDistance) {
                bestDistance = distance;
                bestMatch = c;
            }
        }
    }
    return bestMatch;
}

// Специально НЕ ищем по всей библиотеке персонажей пользователя (context.characters
// целиком), только среди персонажей текущего чата/группы — иначе NPC в одном чате
// мог бы случайно получить карточку одноимённого, но никак не связанного персонажа
// из совершенно другой, чужой истории.
function resolveCharacterCard(name) {
    return findCharacterMatch(name, getKnownCharacters());
}

// Карточки бывают в разных форматах (плоские поля / вложенные в data для v2) —
// проверяем оба варианта.
function cardField(card, field) {
    return card?.[field] || card?.data?.[field] || "";
}

// ---------------------------------------------------------------------------
// Построение контекста для генерации: история ролевого чата, лорбук, и
// история переписки с этим же контактом в телефоне (для связности диалога).
// ---------------------------------------------------------------------------

function buildRoleplayContextSnippet() {
    const settings = ensureSettings();
    if (!settings.includeContext) return "";

    const context = getContext();
    const chat = Array.isArray(context.chat) ? context.chat : [];
    const recent = chat
        .slice(-settings.contextMessages)
        .map((m) => `${m.name}: ${m.mes}`)
        .join("\n");

    return recent ? `История основного ролевого чата (кто есть кто и что происходит по сюжету):\n${recent}\n\n` : "";
}

// Последний результат скана лорбука по контакту — только для счётчика токенов
// (allowCached), см. WORLD_INFO_CACHE_TTL_MS. Сама генерация ответа кэш никогда
// не использует: там всегда нужен свежий скан под конкретный текст сообщения.
const worldInfoCacheByContact = new Map();

// generateRaw() не подмешивает лорбук сам — сканируем на ключевые слова вручную
// через штатный метод SillyTavern. isDryRun=true, чтобы не тратить одноразовые
// срабатывания записей лорбука. cacheKey нужен только там, где разрешено
// переиспользование (allowCached), см. WORLD_INFO_CACHE_TTL_MS.
async function scanWorldInfo(scanChat, { allowCached = false, cacheKey = null } = {}) {
    const settings = ensureSettings();
    if (!settings.includeLorebook) return "";

    const context = getContext();
    if (typeof context.getWorldInfoPrompt !== "function") return "";

    if (allowCached && cacheKey) {
        const cached = worldInfoCacheByContact.get(cacheKey);
        if (cached && Date.now() - cached.timestamp < WORLD_INFO_CACHE_TTL_MS) return cached.snippet;
    }

    try {
        // Второй параметр — это бюджет токенов, который система лорбука пытается
        // заполнить записями. Если передать полный context.maxContext (весь размер
        // контекста подключённой модели — у современных моделей это десятки/сотни
        // тысяч токенов), лорбук решает, что может занять чуть ли не всё это место,
        // и раздувает промпт на порядки сильнее, чем нужно для короткого SMS-ответа.
        // Ограничиваем бюджет явно настраиваемым потолком.
        const budget = Number.isFinite(context.maxContext) ? Math.min(context.maxContext, settings.worldInfoBudget) : settings.worldInfoBudget;
        const result = await context.getWorldInfoPrompt(scanChat, budget, true);
        const worldInfoText = result?.worldInfoString?.trim();
        const snippet = worldInfoText ? `Мировая информация (лорбук), которая может быть уместна:\n${worldInfoText}\n\n` : "";

        if (cacheKey) worldInfoCacheByContact.set(cacheKey, { snippet, timestamp: Date.now() });
        return snippet;
    } catch (error) {
        console.error("[SillyPhone] world info lookup failed", error);
        return "";
    }
}

async function buildWorldInfoSnippet(contact, userText, { allowCached = false } = {}) {
    const settings = ensureSettings();
    const context = getContext();
    const roleplayChat = (Array.isArray(context.chat) ? context.chat : []).slice(-settings.contextMessages);

    // Лорбук триггерится по ключевым словам в переданном тексте — а сама
    // переписка в телефоне (имя контакта, SMS-сообщения) в основной ролевой
    // чат никогда не попадает. Без этого NPC, которого обсуждали только по
    // телефону (как "Рейес" не в основном чате, а только в SMS), никогда не
    // активирует свою запись в лорбуке, сколько бы мы ни улучшали сравнение
    // строк самого имени контакта. Добавляем синтетическую "реплику" с именем
    // контакта (и его транслитерацией — вдруг лорбук написан на другом языке),
    // последними сообщениями переписки и новым текстом, чтобы у лорбука было
    // с чем сравнивать ключевые слова.
    const phoneMessages = getMessages(contact.id)
        .slice(-settings.phoneHistoryLimit)
        .map((m) => m.text);
    const phoneScanText = [contact.name, transliterateToLatin(contact.name), ...phoneMessages, userText]
        .filter(Boolean)
        .join("\n");
    const scanChat = phoneScanText
        ? [...roleplayChat, { name: contact.name, is_user: false, mes: phoneScanText }]
        : roleplayChat;

    return scanWorldInfo(scanChat, { allowCached, cacheKey: contact.id });
}

function buildPhoneHistorySnippet(contact) {
    const settings = ensureSettings();
    const messages = getMessages(contact.id).slice(-settings.phoneHistoryLimit);
    if (messages.length === 0) return "";

    const context = getContext();
    const userName = context.name1 || "Пользователь";
    const lines = messages.map((m) => `${m.sender === "user" ? userName : contact.name}: ${m.text}`);

    return `Предыдущая переписка в мессенджере с ${contact.name} (для связности диалога):\n${lines.join("\n")}\n\n`;
}

// ---------------------------------------------------------------------------
// Генерация ответа.
// ---------------------------------------------------------------------------

function buildSystemPrompt(contact, card) {
    const context = getContext();
    const userName = context.name1 || "Пользователь";
    const lines = [];

    lines.push(
        `Ты играешь роль персонажа по имени "${contact.name}" в переписке через мессенджер на телефоне с пользователем по имени "${userName}", в рамках их совместной текстовой ролевой игры.`,
    );

    if (card) {
        const description = cardField(card, "description");
        const personality = cardField(card, "personality");
        const scenario = cardField(card, "scenario");
        const mesExample = cardField(card, "mes_example");

        lines.push(`Вот описание персонажа "${contact.name}" — строго придерживайся его характера и манеры речи:`);
        if (description) lines.push(`Описание: ${description}`);
        if (personality) lines.push(`Черты характера: ${personality}`);
        if (scenario) lines.push(`Сценарий/контекст: ${scenario}`);
        if (mesExample) lines.push(`Примеры реплик персонажа (только для стиля речи, не копируй дословно): ${mesExample}`);
    } else {
        lines.push(
            "У этого персонажа нет отдельной карточки. Определи его характер, манеру речи и роль исключительно по истории ролевого чата и мировой информации ниже — оставайся последовательным с тем, что о нём уже известно по сюжету.",
        );
    }

    lines.push(
        `Учитывай, где персонаж физически находится по последним событиям ролевой игры и что вокруг него происходит. Если он сейчас рядом с ${userName} или занят чем-то, это влияет на то, как и что он пишет. Реагируй на такую ситуацию так, как отреагировал бы именно этот персонаж со своим характером, а не нейтрально-шаблонно.`,
    );

    lines.push("Формат ответа — ОЧЕНЬ ВАЖНО:");
    lines.push("- Отвечай только текстом сообщений от лица персонажа, как будто пишешь в мессенджере (SMS/чат).");
    lines.push("- Раздели ответ на отдельные сообщения-пузырьки — каждое сообщение с новой строки.");
    lines.push(
        `- Сам реши, сколько нужно пузырьков (от 1 до ${MAX_BUBBLES}), исходя из того, как реальный человек печатал бы это в переписке — не дроби на пузыри каждое предложение и не пиши всё одним гигантским сообщением без необходимости.`,
    );
    lines.push("- Не добавляй имя персонажа или иные подписи в начале строк, не используй markdown-разметку (никаких **, #, [] и т.п.), не нумеруй сообщения.");
    lines.push(
        "- Можно использовать эмодзи, разговорные сокращения, многоточия — как в живой переписке. Изредка можно описать короткое действие в звёздочках (*смеётся*), но это переписка, а не литературное повествование, так что основным должен быть именно текст сообщений.",
    );
    lines.push("- Пиши на русском языке, если по сюжету персонаж не должен использовать другой язык.");

    return lines.join("\n");
}

async function buildUserPrompt(contact, userText, options) {
    const context = getContext();
    const userName = context.name1 || "Пользователь";

    const roleplaySnippet = buildRoleplayContextSnippet();
    const worldInfoSnippet = await buildWorldInfoSnippet(contact, userText, options);
    const historySnippet = buildPhoneHistorySnippet(contact);

    return `${roleplaySnippet}${worldInfoSnippet}${historySnippet}Новое сообщение от ${userName} в переписке: ${userText}\n\nОтветь как ${contact.name}, следуя формату из системного промпта.`;
}

// Прямой запрос на пользовательский эндпоинт в OpenAI-совместимом формате
// (/v1/chat/completions) — используется вместо активного подключения таверны,
// если в настройках включён и заполнен отдельный API для телефона. Ключ и
// эндпоинт берутся из settings (обычные настройки расширения, хранятся только
// в файле настроек SillyTavern пользователя) и уходят единственным fetch()
// напрямую на указанный адрес — никуда больше.
async function callCustomApi(systemPrompt, prompt, maxTokens, settings) {
    const endpoint = String(settings.customApiEndpoint || "").trim();
    const model = String(settings.customApiModel || "").trim();
    const key = String(settings.customApiKey || "").trim();

    // Таймаут снимается только в самом конце (в finally), чтобы он покрывал и
    // чтение тела ответа: fetch резолвится уже на заголовках, и без этого
    // «отвечающий, но не досылающий тело» сервер всё равно повесил бы UI.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CUSTOM_API_TIMEOUT_MS);

    try {
        let response;
        try {
            response = await fetch(endpoint, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    ...(key ? { Authorization: `Bearer ${key}` } : {}),
                },
                body: JSON.stringify({
                    model: model || undefined,
                    messages: [
                        { role: "system", content: systemPrompt },
                        { role: "user", content: prompt },
                    ],
                    max_tokens: Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : undefined,
                }),
                signal: controller.signal,
            });
        } catch (error) {
            if (error?.name === "AbortError") {
                throw new Error(`Отдельный API телефона не ответил за ${Math.round(CUSTOM_API_TIMEOUT_MS / 1000)} с — запрос отменён.`);
            }
            throw new Error(`Не удалось обратиться к отдельному API телефона (${endpoint}): ${error?.message || String(error)}`);
        }

        if (!response.ok) {
            const errorText = (await response.text().catch(() => "")).slice(0, 300);
            throw new Error(`Отдельный API телефона вернул ошибку ${response.status}: ${errorText || response.statusText}`);
        }

        const data = await response.json();
        const text = data?.choices?.[0]?.message?.content;
        if (typeof text !== "string") {
            throw new Error("Отдельный API телефона вернул неожиданный формат ответа (ожидался OpenAI-совместимый /v1/chat/completions).");
        }
        return text;
    } finally {
        clearTimeout(timeoutId);
    }
}

async function callLLM(systemPrompt, prompt, maxTokens) {
    const settings = ensureSettings();
    if (settings.useCustomApi && String(settings.customApiEndpoint || "").trim()) {
        return await callCustomApi(systemPrompt, prompt, maxTokens, settings);
    }

    const context = getContext();
    const responseLength = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : undefined;

    if (typeof context.generateRaw === "function") {
        return await context.generateRaw({ systemPrompt, prompt, responseLength });
    }
    // Фолбэк для старых версий клиента, где generateRaw ещё не было.
    return await context.generateQuietPrompt({ quietPrompt: `${systemPrompt}\n\n${prompt}`, responseLength });
}

// Точный подсчёт токенов зависит от токенизатора конкретного бэкенда, который не
// всегда доступен из контекста расширения — при отсутствии штатного метода считаем
// грубую оценку по длине текста и явно помечаем её как приблизительную в UI.
async function estimateTokenCount(text) {
    if (!text) return 0;

    try {
        const context = getContext();
        if (typeof context.getTokenCountAsync === "function") {
            const count = await context.getTokenCountAsync(text);
            if (Number.isFinite(count)) return count;
        }
        if (typeof context.getTokenCount === "function") {
            const count = context.getTokenCount(text);
            if (Number.isFinite(count)) return count;
        }
    } catch (error) {
        console.error("[SillyPhone] token count failed, falling back to estimate", error);
    }

    // Грубая оценка, когда штатный токенизатор недоступен. Считать по общей
    // формуле «символов / 4» нельзя: она выведена для английского, а кириллица
    // у большинства токенизаторов режется примерно вдвое мельче (~2 символа на
    // токен), и для русской переписки такая оценка занижала бы результат почти
    // в два раза.
    const cyrillicChars = (text.match(/[Ѐ-ӿ]/g) || []).length;
    const otherChars = text.length - cyrillicChars;
    return Math.ceil(cyrillicChars / 2 + otherChars / 4);
}

function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripLinePrefix(line, contactName) {
    const pattern = new RegExp(`^${escapeRegExp(contactName)}\\s*[:\\-—]\\s*`, "i");
    return line.replace(pattern, "");
}

function stripBullet(line) {
    return line.replace(/^[-*•]\s+/, "");
}

// Фолбэк на случай, если модель проигнорировала построчный формат и вернула
// один сплошной абзац — режем по границам предложений, чтобы не показывать
// одну гигантскую "простыню" вместо переписки.
function splitLongLine(line) {
    if (line.length <= LONG_LINE_SPLIT_THRESHOLD) return [line];

    const sentences = line.split(/(?<=[.!?…])\s+/).filter(Boolean);
    if (sentences.length <= 1) return [line];

    const chunks = [];
    let buffer = "";
    for (const sentence of sentences) {
        if (buffer && (buffer + " " + sentence).trim().length > LONG_LINE_CHUNK_TARGET) {
            chunks.push(buffer.trim());
            buffer = sentence;
        } else {
            buffer = buffer ? `${buffer} ${sentence}` : sentence;
        }
    }
    if (buffer.trim()) chunks.push(buffer.trim());

    return chunks;
}

function parseBubbles(raw, contactName) {
    if (!raw) return [];

    let lines = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => stripBullet(stripLinePrefix(l, contactName)).trim())
        .filter(Boolean);

    if (lines.length === 0) return [];
    if (lines.length === 1) lines = splitLongLine(lines[0]);

    return lines.slice(0, MAX_BUBBLES);
}

async function generateReply(contactId, userText) {
    const contact = getContactById(contactId);
    if (!contact) return [];

    const settings = ensureSettings();
    const card = resolveCharacterCard(contact.name);
    const systemPrompt = buildSystemPrompt(contact, card);
    const prompt = await buildUserPrompt(contact, userText);

    const raw = ((await callLLM(systemPrompt, prompt, settings.maxTokens)) || "").trim();
    return parseBubbles(raw, contact.name);
}

// ---------------------------------------------------------------------------
// Входящие сообщения по шансу: после ответа в основном ролевом чате кто-то из
// мира может написать сам, без инициативы пользователя.
// ---------------------------------------------------------------------------

const AUTO_MESSAGE_NO_ONE = "НЕТ";
const AUTO_MESSAGE_CONTACT_MARKER = "КОНТАКТ:";

function buildAutoMessageSystemPrompt() {
    const context = getContext();
    const userName = context.name1 || "Пользователь";

    return [
        `Ты — ведущий текстовой ролевой игры. Твоя задача: решить, напишет ли кто-нибудь из мира этой истории пользователю по имени "${userName}" в мессенджер на телефоне прямо сейчас, и если да — написать это сообщение от его лица.`,
        "",
        "Кто может написать:",
        "- любой персонаж или NPC из этой истории, у которого есть повод связаться именно сейчас;",
        `- в первую очередь тот, с кем это логично по последним событиям (например, если ${userName} только что взял у кого-то номер телефона, обменялся контактами, договорился о чём-то, поссорился, кого-то ждут или о ком-то беспокоятся);`,
        "- если в списке контактов ниже уже есть подходящий человек — пиши ИМЕННО от его лица и указывай его имя ровно так, как оно записано в списке.",
        "",
        `Учитывай, где этот персонаж физически находится по последним событиям и что вокруг него происходит. Если он сейчас рядом с ${userName} или занят чем-то, это влияет на то, стал бы он вообще писать и как именно. Пиши так, как это сделал бы именно он со своим характером, а не нейтрально-шаблонно.`,
        "",
        "Формат ответа — ОЧЕНЬ ВАЖНО:",
        `- Если сейчас никто по сюжету логично не написал бы — ответь одним словом: ${AUTO_MESSAGE_NO_ONE}. Это нормальный и частый ответ, не выдумывай повод на пустом месте.`,
        `- Если кто-то пишет — первой строкой укажи "${AUTO_MESSAGE_CONTACT_MARKER} <имя персонажа>", а дальше с новой строки сами сообщения.`,
        `- Каждое сообщение-пузырёк с новой строки, от 1 до ${MAX_BUBBLES} штук, как в живой переписке.`,
        "- Не добавляй имя персонажа в начале строк сообщений, не используй markdown-разметку, не нумеруй сообщения и ничего не поясняй от себя.",
        "- Это человек пишет первым, по своей инициативе — сообщение должно быть уместным поводом, а не ответом на несуществующую реплику.",
        "- Пиши на русском языке, если по сюжету персонаж не должен использовать другой язык.",
    ].join("\n");
}

async function buildAutoMessagePrompt() {
    const context = getContext();
    const chat = Array.isArray(context.chat) ? context.chat : [];

    // Контекст намеренно урезан по сравнению с обычной перепиской: это
    // дополнительный запрос поверх каждого удачного броска кубика.
    const recentChat = chat.slice(-AUTO_MESSAGE_CONTEXT_MESSAGES);
    const recentText = recentChat.map((m) => `${m.name}: ${m.mes}`).join("\n");

    const parts = [];
    if (recentText) parts.push(`Последние события в ролевой игре:\n${recentText}\n`);

    const card = getKnownCharacters()[0];
    if (card) {
        const description = cardField(card, "description");
        const personality = cardField(card, "personality");
        if (description) parts.push(`Главный персонаж этой истории — ${card.name}. Описание: ${description}\n`);
        if (personality) parts.push(`Черты характера ${card.name}: ${personality}\n`);
    }

    const worldInfoSnippet = await scanWorldInfo(recentChat);
    if (worldInfoSnippet) parts.push(worldInfoSnippet);

    const contacts = getContacts();
    parts.push(
        contacts.length
            ? `Контакты, которые уже есть в телефоне (если пишет кто-то из них — указывай имя ровно так):\n${contacts.map((c) => `— ${c.name}`).join("\n")}\n`
            : "В телефоне пока нет ни одного контакта.\n",
    );

    parts.push(`Решай: напишет ли кто-нибудь сейчас? Если нет — ответь ${AUTO_MESSAGE_NO_ONE}.`);

    return parts.join("\n");
}

// Разбирает ответ модели в { name, bubbles }. Возвращает null, если писать никто
// не должен — это штатный исход, а не ошибка.
function parseAutoMessageResponse(raw) {
    const text = (raw || "").trim();
    if (!text) return null;

    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) return null;

    // Явный отказ. Проверяем по первой значимой строке, а не по всему тексту —
    // модель иногда добавляет короткое пояснение следом.
    if (new RegExp(`^${AUTO_MESSAGE_NO_ONE}\\b`, "i").test(lines[0])) return null;

    const markerIndex = lines.findIndex((l) => l.toUpperCase().startsWith(AUTO_MESSAGE_CONTACT_MARKER));
    if (markerIndex === -1) return null;

    const name = lines[markerIndex].slice(AUTO_MESSAGE_CONTACT_MARKER.length).trim();
    if (!name) return null;

    const bubbles = parseBubbles(lines.slice(markerIndex + 1).join("\n"), name);
    if (bubbles.length === 0) return null;

    return { name, bubbles };
}

async function generateAutoMessage() {
    const settings = ensureSettings();
    const systemPrompt = buildAutoMessageSystemPrompt();
    const prompt = await buildAutoMessagePrompt();

    const raw = ((await callLLM(systemPrompt, prompt, settings.maxTokens)) || "").trim();
    return parseAutoMessageResponse(raw);
}

// Оценка размера СЛЕДУЮЩЕГО запроса для этого контакта — не сумма прошлых трат,
// а то, сколько токенов реально уйдёт в ИИ прямо сейчас (system+user промпт с тем
// же содержимым, что соберёт generateReply, но с пустым текстом сообщения как
// плейсхолдером — пока пользователь ещё не отправил следующее).
// allowCached: бейдж — это справочное приблизительное число (и помечено как ≈),
// ради него не стоит гонять полный скан лорбука второй раз подряд сразу после
// генерации, которая только что отсканировала почти тот же текст.
async function estimateContactPromptTokens(contact) {
    const card = resolveCharacterCard(contact.name);
    const systemPrompt = buildSystemPrompt(contact, card);
    const prompt = await buildUserPrompt(contact, "", { allowCached: true });
    return estimateTokenCount(`${systemPrompt}\n\n${prompt}`);
}

// ---------------------------------------------------------------------------
// Рендер.
// ---------------------------------------------------------------------------

function escapeHtml(text) {
    return $("<div>").text(text ?? "").html();
}

function colorForName(name) {
    let hash = 0;
    const s = String(name || "");
    for (let i = 0; i < s.length; i++) {
        hash = (hash * 31 + s.charCodeAt(i)) | 0;
    }
    const hue = Math.abs(hash) % 360;
    return `hsl(${hue}, 55%, 42%)`;
}

function avatarInitial(name) {
    const trimmed = (name || "").trim();
    if (!trimmed) return "?";
    return Array.from(trimmed)[0].toLocaleUpperCase();
}

function formatClockTime(timestamp) {
    return new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatPreviewTime(timestamp) {
    const d = new Date(timestamp);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    return sameDay ? formatClockTime(timestamp) : d.toLocaleDateString([], { day: "2-digit", month: "2-digit" });
}

function formatTokenCount(count) {
    return Math.round(count).toLocaleString("ru-RU");
}

// Плейсхолдер сразу при отрисовке экрана переписки — реальное число досчитывается
// асинхронно (см. refreshChatTokenBadge) и не должно блокировать рендер.
function renderTokenBadge() {
    return '<span class="sp-token-badge" title="Оценка размера следующего запроса в ИИ для этой переписки (system+user промпт: история чата, лорбук, переписка) — приблизительно">≈ … ток.</span>';
}

// Пересчёты, которые уже идут — чтобы не запускать вторую дорогую оценку для
// того же контакта поверх незавершённой (например, при быстрой отправке
// сообщений подряд).
const pendingBadgeRefreshes = new Set();

function isViewingContact(contactId) {
    return activeContactId === contactId && currentView === "chat" && $("#sp_overlay").length > 0;
}

// Пересчитывает оценку токенов СЛЕДУЮЩЕГО запроса для конкретного контакта и
// подставляет в уже отрисованный бейдж. Видимость проверяется ДО пересчёта —
// сама оценка стоит дорого (сборка промпта + токенизация), и делать её ради
// экрана, на который пользователь уже не смотрит, бессмысленно.
async function refreshChatTokenBadge(contactId) {
    if (!isViewingContact(contactId) || pendingBadgeRefreshes.has(contactId)) return;

    const contact = getContactById(contactId);
    if (!contact) return;

    pendingBadgeRefreshes.add(contactId);
    try {
        const tokens = await estimateContactPromptTokens(contact);
        if (isViewingContact(contactId)) {
            $(".sp-token-badge").text(`≈ ${formatTokenCount(tokens)} ток.`);
        }
    } catch (error) {
        // Бейдж — справочная информация, его поломка не должна всплывать
        // необработанным промисом и мешать переписке.
        console.error("[SillyPhone] token badge estimate failed", error);
    } finally {
        pendingBadgeRefreshes.delete(contactId);
    }
}

function renderAvatar(contact) {
    return `<div class="sp-avatar" style="background:${contact.color || colorForName(contact.name)}">${escapeHtml(avatarInitial(contact.name))}</div>`;
}

function renderContactRow(contact) {
    const last = getLastMessage(contact.id);
    const preview = last
        ? escapeHtml(last.text.length > 40 ? `${last.text.slice(0, 40)}…` : last.text)
        : '<span class="sp-contact-preview-empty">Нет сообщений</span>';
    const time = last ? formatPreviewTime(last.timestamp) : "";
    const includedBadge = contact.includeInRoleplay
        ? '<i class="fa-solid fa-eye sp-contact-included-badge" title="Учитывается в основном ролевом чате"></i>'
        : "";

    const unread = getUnreadCount(contact);
    const unreadBadge = unread > 0 ? `<span class="sp-unread-badge" title="Непрочитанные сообщения">${unread > 99 ? "99+" : unread}</span>` : "";

    return `
        <div class="sp-contact-row${unread > 0 ? " sp-contact-row-unread" : ""}" data-contact-id="${contact.id}">
            ${renderAvatar(contact)}
            <div class="sp-contact-info">
                <div class="sp-contact-name">${escapeHtml(contact.name)}${includedBadge}</div>
                <div class="sp-contact-preview">${preview}</div>
            </div>
            <div class="sp-contact-meta">
                <span class="sp-contact-time">${escapeHtml(time)}</span>
                ${unreadBadge}
                <button type="button" class="sp-contact-delete" title="Удалить контакт" data-contact-id="${contact.id}"><i class="fa-solid fa-trash"></i></button>
            </div>
        </div>
    `;
}

function renderContactSuggestions() {
    const known = getKnownCharacters();
    const existingNames = new Set(getContacts().map((c) => c.name.toLowerCase()));

    const options = known
        .map((c) => c?.name)
        .filter(Boolean)
        .filter((name, idx, arr) => arr.indexOf(name) === idx)
        .filter((name) => !existingNames.has(name.toLowerCase()))
        .map((name) => `<option value="${escapeHtml(name)}"></option>`)
        .join("");

    return options;
}

function renderHome() {
    const contacts = getContacts();
    const listHtml = contacts.length
        ? contacts
              .slice()
              .sort((a, b) => (getLastMessage(b.id)?.timestamp || b.createdAt) - (getLastMessage(a.id)?.timestamp || a.createdAt))
              .map(renderContactRow)
              .join("")
        : '<div class="sp-empty">Пока нет контактов — добавьте первый кнопкой выше.</div>';

    return `
        <div id="sp_modal_header" class="sp-header">
            <span class="sp-header-title"><i class="fa-solid fa-comment-sms"></i> Сообщения</span>
            <i class="fa-solid fa-xmark sp_close" title="Закрыть"></i>
        </div>
        <div class="sp-body">
            <button type="button" id="sp_open_add_contact" class="menu_button sp-add-contact-btn"><i class="fa-solid fa-plus"></i> Добавить контакт</button>
            <div class="sp-contact-list">${listHtml}</div>
        </div>
    `;
}

function renderAddContactDialogHtml() {
    return `
        <div id="sp_add_dialog_overlay" class="sp-dialog-overlay">
            <div class="sp-dialog">
                <div class="sp-dialog-title">Новый контакт</div>
                <input id="sp_dialog_contact_name" class="text_pole" type="text" list="sp_contact_suggestions" placeholder="Имя персонажа" />
                <datalist id="sp_contact_suggestions">${renderContactSuggestions()}</datalist>
                <div class="sp-dialog-actions">
                    <button type="button" id="sp_dialog_cancel" class="menu_button">Отмена</button>
                    <button type="button" id="sp_dialog_add" class="menu_button"><i class="fa-solid fa-plus"></i> Добавить</button>
                </div>
            </div>
        </div>
    `;
}

function openAddContactDialog() {
    $("#sp_add_dialog_overlay").remove();
    $("#sp_modal").append(renderAddContactDialogHtml());
    $("#sp_dialog_contact_name").trigger("focus");
}

function closeAddContactDialog() {
    $("#sp_add_dialog_overlay").remove();
}

function renderMessageBubble(message, animate) {
    const isUser = message.sender === "user";
    const cls = `sp-bubble ${isUser ? "sp-bubble-user" : "sp-bubble-contact"}${animate ? " sp-bubble-appear" : ""}`;

    return `
        <div class="${cls}" data-message-id="${message.id}">
            <div class="sp-bubble-text">${escapeHtml(message.text)}</div>
            <div class="sp-bubble-time">${escapeHtml(formatClockTime(message.timestamp))}</div>
        </div>
    `;
}

function renderTypingIndicator() {
    return `
        <div id="sp_typing_indicator" class="sp-bubble sp-bubble-contact sp-typing" style="display:none;">
            <div class="sp-typing-dots"><span></span><span></span><span></span></div>
        </div>
    `;
}

function renderNewMessagesDivider() {
    return '<div class="sp-new-divider"><span>Новые сообщения</span></div>';
}

function renderChatMessagesHtml(contact) {
    const messages = getMessages(contact.id);
    if (messages.length === 0) {
        return '<div class="sp-empty">Начните переписку — напишите первое сообщение.</div>' + renderTypingIndicator();
    }

    const dividerBeforeId = newMessagesAnchor?.contactId === contact.id ? newMessagesAnchor.messageId : null;
    const body = messages
        .map((m) => (m.id === dividerBeforeId ? renderNewMessagesDivider() : "") + renderMessageBubble(m, false))
        .join("");

    return body + renderTypingIndicator();
}

function renderChatScreen(contact) {
    return `
        <div id="sp_modal_header" class="sp-header">
            <i class="fa-solid fa-arrow-left sp_back" title="Назад"></i>
            ${renderAvatar(contact)}
            <span class="sp-header-title sp-header-contact-name">${escapeHtml(contact.name)}</span>
            <i class="fa-solid fa-trash-can sp_clear_thread" title="Очистить переписку"></i>
            <i class="fa-solid fa-xmark sp_close" title="Закрыть"></i>
        </div>
        <div class="sp-chat-subheader">
            <label class="sp-context-toggle" title="Если включено, эта переписка попадает в промпт основного ролевого чата — модель будет знать о ней при генерации ответа там">
                <input type="checkbox" id="sp_include_in_roleplay" ${contact.includeInRoleplay ? "checked" : ""} />
                <span>Учитывать в ролевом чате</span>
            </label>
            ${renderTokenBadge()}
        </div>
        <div class="sp-body sp-chat-body">
            <div id="sp_chat_messages" class="sp-chat-messages">${renderChatMessagesHtml(contact)}</div>
            <div class="sp-chat-input-row">
                <textarea id="sp_chat_input" class="text_pole" rows="1" placeholder="Сообщение…"></textarea>
                <button type="button" id="sp_chat_send" class="menu_button" title="Отправить"><i class="fa-solid fa-paper-plane"></i></button>
            </div>
        </div>
    `;
}

function renderView() {
    const $content = $("#sp_modal_content");
    if (!$content.length) return;

    if (currentView === "chat" && activeContactId && !getContactById(activeContactId)) {
        currentView = "home";
        activeContactId = null;
    }

    if (currentView === "chat" && activeContactId) {
        $content.html(renderChatScreen(getContactById(activeContactId)));
        scrollChatToBottom(false);
    } else {
        currentView = "home";
        $content.html(renderHome());
    }
}

function goHome() {
    currentView = "home";
    activeContactId = null;
    newMessagesAnchor = null; // чат закрыт — черта "Новые сообщения" своё отслужила
    renderView();
}

function openContact(contactId) {
    const contact = getContactById(contactId);
    if (!contact) return;

    currentView = "chat";
    activeContactId = contactId;

    // Черту "Новые сообщения" ставим ПЕРЕД сбросом счётчика: она отмечает, где
    // начинается то, что пришло, пока чат был закрыт.
    const unread = getUnreadCount(contact);
    const messages = getMessages(contactId);
    const firstUnread = unread > 0 ? messages[Math.max(0, messages.length - unread)] : null;
    newMessagesAnchor = firstUnread ? { contactId, messageId: firstUnread.id } : null;

    markContactRead(contactId);
    refreshWandUnreadIndicator();
    renderView();
    $("#sp_chat_input").trigger("focus");
    refreshChatTokenBadge(contactId);
}

function scrollChatToBottom(smooth) {
    const el = document.getElementById("sp_chat_messages");
    if (!el) return;
    if (smooth) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    else el.scrollTop = el.scrollHeight;
}

function refreshHomeIfVisible() {
    if (currentView === "home" && $("#sp_overlay").length) renderView();
}

function showTypingIndicator() {
    const $el = $("#sp_typing_indicator");
    if ($el.length) {
        $el.show();
        scrollChatToBottom(true);
    }
}

function hideTypingIndicator() {
    $("#sp_typing_indicator").hide();
}

// ---------------------------------------------------------------------------
// Пуш-уведомления и индикатор непрочитанного.
// ---------------------------------------------------------------------------

// Точка на пункте "Телефон" в меню волшебной палочки: пуш висит всего несколько
// секунд, и без постоянного индикатора входящее сообщение легко пропустить,
// когда телефон закрыт. Считается по текущему ролевому чату — у каждого чата
// свой телефон.
function refreshWandUnreadIndicator() {
    const $button = $("#sillyphone_wand_button");
    if (!$button.length) return;

    const total = getTotalUnread();
    $button.find(".sp-wand-unread").remove();
    if (total > 0) {
        $button.append(`<span class="sp-wand-unread" title="Непрочитанных сообщений: ${total}"></span>`);
    }
}

// Уведомление живёт в body, а не внутри оверлея телефона: оно обязано появляться
// именно тогда, когда телефон закрыт.
function ensurePushContainer() {
    let $container = $("#sp_push_container");
    if (!$container.length) {
        $("body").append('<div id="sp_push_container"></div>');
        $container = $("#sp_push_container");
    }
    return $container;
}

function dismissPush($push) {
    $push.addClass("sp-push-leaving");
    // Даём доиграть анимации ухода, прежде чем убрать элемент из DOM.
    setTimeout(() => $push.remove(), 300);
}

function showPushNotification(contact, previewText) {
    const $container = ensurePushContainer();
    const id = `sp_push_${generateId()}`;

    $container.append(`
        <div class="sp-push" id="${id}" data-contact-id="${contact.id}" title="Открыть переписку">
            ${renderAvatar(contact)}
            <div class="sp-push-body">
                <div class="sp-push-title">Новое сообщение!</div>
                <div class="sp-push-name">${escapeHtml(contact.name)}</div>
                <div class="sp-push-text">${escapeHtml(previewText)}</div>
            </div>
        </div>
    `);

    setTimeout(() => dismissPush($(`#${id}`)), PUSH_NOTIFICATION_MS);
}

// Пуш "кто-то печатает" показывается сразу при удачном броске кубика и висит,
// пока идёт генерация: имя специально не раскрываем — интрига до самого
// сообщения. В отличие от обычного пуша он не кликабелен (открывать ещё нечего)
// и не гасится по таймеру, его снимает hidePendingPush().
function showPendingPush() {
    ensurePushContainer().append(`
        <div class="sp-push sp-push-pending" id="sp_push_pending">
            <div class="sp-push-pending-dots"><span></span><span></span><span></span></div>
            <div class="sp-push-body">
                <div class="sp-push-name">Вам кто-то пишет…</div>
            </div>
        </div>
    `);
}

function hidePendingPush() {
    const $pending = $("#sp_push_pending");
    if ($pending.length) dismissPush($pending);
}

function appendMessageDom(message) {
    const $messages = $("#sp_chat_messages");
    if (!$messages.length) return;
    $(".sp-empty", $messages).remove();
    $("#sp_typing_indicator").before(renderMessageBubble(message, true));
    scrollChatToBottom(true);
}

// ---------------------------------------------------------------------------
// Отправка сообщения и имитация "печатает…" с постепенным появлением пузырьков.
// ---------------------------------------------------------------------------

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// К моменту показа пузырьков ответ модели уже получен ЦЕЛИКОМ — всё, что мы
// здесь ждём, это чистая косметика поверх готового текста. Поэтому пауза жёстко
// ограничена настройкой bubbleDelay (потолок на пузырёк, по умолчанию 350 мс):
// длина сообщения влияет на неё лишь в пределах этого потолка. Раньше потолка
// фактически не было (до 2050 мс на пузырёк), и ответ из 10 пузырьков заставлял
// ждать больше 20 секунд уже после того, как модель всё сгенерировала.
function computeTypingDelay(text) {
    const max = Math.max(0, ensureSettings().bubbleDelay);
    if (max === 0) return 0;

    const lengthFactor = Math.min(1, (text?.length || 0) / 120);
    return Math.round(max * (0.45 + 0.55 * lengthFactor));
}

async function revealBubbles(contactId, bubbles) {
    for (const bubbleText of bubbles) {
        const isActive = () => activeContactId === contactId && currentView === "chat";
        const delay = computeTypingDelay(bubbleText);

        if (delay > 0) {
            if (isActive()) showTypingIndicator();
            await sleep(delay);
        }

        const message = addMessage(contactId, "contact", bubbleText);
        if (isActive()) {
            hideTypingIndicator();
            appendMessageDom(message);
        }
    }
    hideTypingIndicator();
    refreshHomeIfVisible();
    syncExtensionPrompt();
}

// ---------------------------------------------------------------------------
// Входящие «по своей инициативе»: бросок кубика после ответа в ролевом чате.
// ---------------------------------------------------------------------------

// Кладёт пришедшие сами сообщения в переписку. Если пользователь прямо сейчас
// смотрит на этот чат — показываем их вживую и не помечаем непрочитанными,
// иначе копим счётчик и пингуем пушем.
function deliverAutoMessage(contact, bubbles) {
    const viewing = isViewingContact(contact.id);

    bubbles.forEach((text) => {
        const message = addMessage(contact.id, "contact", text);
        if (viewing) appendMessageDom(message);
    });

    if (!viewing) {
        contact.unreadCount = getUnreadCount(contact) + bubbles.length;
        saveSettingsDebounced();
        showPushNotification(contact, bubbles[0]);
    }

    refreshWandUnreadIndicator();
    refreshHomeIfVisible();
    syncExtensionPrompt();
}

async function runAutoMessage() {
    autoMessageInFlight = true;
    showPendingPush();

    // Пока идёт генерация, пользователь может переключить ролевой чат — тогда
    // getChatKey() уже укажет на другой телефон, и сообщение уехало бы не в тот
    // чат. Запоминаем, для какого чата всё затевалось.
    const chatKeyAtStart = getChatKey();

    try {
        const result = await generateAutoMessage();

        if (getChatKey() !== chatKeyAtStart) return;
        // null — штатный исход: модель решила, что писать сейчас некому.
        if (!result) return;

        const contact = findContactByName(result.name) || addContact(result.name);
        if (!contact) return;

        deliverAutoMessage(contact, result.bubbles);
    } catch (error) {
        // Входящие — фоновая необязательная механика: ошибка не должна лезть
        // пользователю тостом посреди ролевой игры.
        console.error("[SillyPhone] auto message failed", error);
    } finally {
        hidePendingPush();
        autoMessageInFlight = false;
    }
}

// Вызывается, когда в основном ролевом чате отрисован ответ персонажа.
// Каждый гвард здесь закрывает конкретный сценарий ложного срабатывания —
// см. комментарии.
function onRoleplayMessageRendered(messageId) {
    const settings = ensureSettings();
    if (!settings.incomingChance) return;

    // Чат только что загрузился и отрисовывает свою историю — иначе открытие
    // любого чата давало бы шквал «входящих» по старым сообщениям.
    if (Date.now() < suppressAutoMessagesUntil) return;

    // Одновременно идёт другая генерация — не устраиваем гонку запросов.
    if (autoMessageInFlight || inFlightContacts.size > 0) return;

    const index = Number(messageId);
    const context = getContext();
    const chat = Array.isArray(context.chat) ? context.chat : [];
    const message = Number.isInteger(index) ? chat[index] : chat[chat.length - 1];

    // Своё же сообщение пользователя и системные — не повод.
    if (!message || message.is_user || message.is_system) return;

    // Свайп/перегенерация того же ответа не должны бросать кубик заново.
    if (lastHandledMessageIndex === index) return;
    lastHandledMessageIndex = index;

    if (Math.random() * 100 >= settings.incomingChance) return;

    runAutoMessage();
}

async function onSendClick() {
    const contactId = activeContactId;
    const contact = getContactById(contactId);
    if (!contact) return;
    if (inFlightContacts.has(contactId)) return;

    const $input = $("#sp_chat_input");
    const text = ($input.val() || "").trim();
    if (!text) return;

    inFlightContacts.add(contactId);
    $input.val("").prop("disabled", true).css("height", "");
    $("#sp_chat_send").prop("disabled", true);

    const userMessage = addMessage(contactId, "user", text);
    if (activeContactId === contactId) appendMessageDom(userMessage);
    refreshHomeIfVisible();
    syncExtensionPrompt();

    if (activeContactId === contactId) showTypingIndicator();

    try {
        const bubbles = await generateReply(contactId, text);
        if (bubbles.length === 0) {
            if (activeContactId === contactId) hideTypingIndicator();
            toastr.warning("Модель не вернула ответ. Попробуйте ещё раз.");
        } else {
            await revealBubbles(contactId, bubbles);
        }
    } catch (error) {
        console.error("[SillyPhone] generation failed", error);
        if (activeContactId === contactId) hideTypingIndicator();
        toastr.error(`Не удалось получить ответ: ${error?.message || String(error)}`);
    } finally {
        inFlightContacts.delete(contactId);
        if (activeContactId === contactId) {
            $input.prop("disabled", false);
            $("#sp_chat_send").prop("disabled", false);
            $input.trigger("focus");
        }
        // Пользователь написал и получил ответ — прежние сообщения больше не
        // "новые", черта уходит.
        if (newMessagesAnchor?.contactId === contactId) {
            newMessagesAnchor = null;
            $(".sp-new-divider").remove();
        }
        // Переписка выросла (новое сообщение пользователя, возможно и ответ) —
        // размер следующего запроса изменился, пересчитываем оценку.
        refreshChatTokenBadge(contactId);
    }
}

// ---------------------------------------------------------------------------
// Обработчики контактов.
// ---------------------------------------------------------------------------

function onDialogAddContactClick() {
    const $input = $("#sp_dialog_contact_name");
    const name = ($input.val() || "").trim();
    if (!name) {
        toastr.warning("Введите имя персонажа.");
        return;
    }
    addContact(name);
    closeAddContactDialog();
    renderView();
}

function onDeleteContactClick(id) {
    const contact = getContactById(id);
    if (!contact) return;
    if (!confirm(`Удалить контакт "${contact.name}" и всю переписку с ним? Действие необратимо.`)) return;
    removeContact(id);
    renderView();
}

function onClearThreadClick() {
    if (!activeContactId) return;
    const contact = getContactById(activeContactId);
    if (!contact) return;
    if (!confirm(`Очистить всю переписку с "${contact.name}"? Действие необратимо.`)) return;
    clearContactMessages(activeContactId);
    renderView();
}

// ---------------------------------------------------------------------------
// Оверлей: позиционирование под мобильный visualViewport (адресная строка и
// экранная клавиатура могут сдвигать "видимую" область относительно того, что
// браузер считает layout viewport при position:fixed;inset:0) + открытие/закрытие.
// ---------------------------------------------------------------------------

function positionOverlayToVisualViewport() {
    const vv = window.visualViewport;
    const $overlay = $("#sp_overlay");
    if (!vv || !$overlay.length) return;

    $overlay.css({
        top: `${vv.offsetTop}px`,
        left: `${vv.offsetLeft}px`,
        width: `${vv.width}px`,
        height: `${vv.height}px`,
    });
}

function bindViewportTracking() {
    if (!window.visualViewport) return;
    window.visualViewport.addEventListener("resize", positionOverlayToVisualViewport);
    window.visualViewport.addEventListener("scroll", positionOverlayToVisualViewport);
}

function unbindViewportTracking() {
    if (!window.visualViewport) return;
    window.visualViewport.removeEventListener("resize", positionOverlayToVisualViewport);
    window.visualViewport.removeEventListener("scroll", positionOverlayToVisualViewport);
}

function closePopup() {
    $("#sp_overlay").remove();
    $(document).off("keydown.sp");
    unbindViewportTracking();
    newMessagesAnchor = null; // телефон закрыт — черта "Новые сообщения" своё отслужила
}

function openPopup() {
    $("#sp_overlay").remove();
    currentView = "home";
    activeContactId = null;

    const html = `
        <div id="sp_overlay">
            <div id="sp_modal">
                <div id="sp_modal_content"></div>
            </div>
        </div>
    `;

    $("body").append(html);
    renderView();
    positionOverlayToVisualViewport();
    bindViewportTracking();

    $("#sp_overlay").on("click", (event) => {
        if (event.target.id === "sp_overlay") closePopup();
    });
    $(document)
        .off("keydown.sp")
        .on("keydown.sp", (event) => {
            if (event.key === "Escape") closePopup();
        });
}

function onChatChanged() {
    if ($("#sp_overlay").length) closePopup();
    // id контактов уникальны в пределах чата, но лорбук и история — уже другие,
    // поэтому кэш скана от прошлого чата больше не релевантен.
    worldInfoCacheByContact.clear();

    // Новый чат сейчас отрисует свою историю сообщений — на это время глушим
    // авто-сообщения, иначе каждое открытие чата давало бы пачку "входящих".
    suppressAutoMessagesUntil = Date.now() + CHAT_LOAD_SUPPRESS_MS;
    lastHandledMessageIndex = null;

    // getChatKey() теперь укажет на новый чат — пересинхронизируем инъекцию под его
    // собственные отмеченные контакты (или снимаем её, если в новом чате таких нет).
    syncExtensionPrompt();
    refreshWandUnreadIndicator();
}

// ---------------------------------------------------------------------------
// Панель настроек.
// ---------------------------------------------------------------------------

function loadSettingsUi() {
    const settings = ensureSettings();
    $("#sp_include_context").prop("checked", settings.includeContext);
    $("#sp_context_messages").val(settings.contextMessages);
    $("#sp_include_lorebook").prop("checked", settings.includeLorebook);
    $("#sp_world_info_budget").val(settings.worldInfoBudget);
    $("#sp_max_tokens").val(settings.maxTokens);
    $("#sp_phone_history_limit").val(settings.phoneHistoryLimit);
    $("#sp_bubble_delay").val(settings.bubbleDelay);
    $("#sp_incoming_chance").val(settings.incomingChance);
    $("#sp_incoming_chance_value").text(`${settings.incomingChance}%`);
    $("#sp_use_custom_api").prop("checked", settings.useCustomApi);
    $("#sp_custom_api_endpoint").val(settings.customApiEndpoint);
    $("#sp_custom_api_model").val(settings.customApiModel);
    $("#sp_custom_api_key").val(settings.customApiKey);
}

function onIncludeContextInput(event) {
    ensureSettings().includeContext = Boolean($(event.target).prop("checked"));
    saveSettingsDebounced();
}

function onContextMessagesInput(event) {
    let value = parseInt($(event.target).val(), 10);
    if (Number.isNaN(value)) value = defaultSettings.contextMessages;
    value = Math.min(100, Math.max(1, value));
    $(event.target).val(value);
    ensureSettings().contextMessages = value;
    saveSettingsDebounced();
}

function onIncludeLorebookInput(event) {
    ensureSettings().includeLorebook = Boolean($(event.target).prop("checked"));
    saveSettingsDebounced();
}

function onWorldInfoBudgetInput(event) {
    let value = parseInt($(event.target).val(), 10);
    if (Number.isNaN(value)) value = defaultSettings.worldInfoBudget;
    value = Math.min(8000, Math.max(200, value));
    $(event.target).val(value);
    ensureSettings().worldInfoBudget = value;
    saveSettingsDebounced();
}

function onMaxTokensInput(event) {
    let value = parseInt($(event.target).val(), 10);
    if (Number.isNaN(value)) value = defaultSettings.maxTokens;
    value = Math.min(32000, Math.max(50, value));
    $(event.target).val(value);
    ensureSettings().maxTokens = value;
    saveSettingsDebounced();
}

function onPhoneHistoryLimitInput(event) {
    let value = parseInt($(event.target).val(), 10);
    if (Number.isNaN(value)) value = defaultSettings.phoneHistoryLimit;
    value = Math.min(200, Math.max(2, value));
    $(event.target).val(value);
    ensureSettings().phoneHistoryLimit = value;
    saveSettingsDebounced();
}

function onBubbleDelayInput(event) {
    let value = parseInt($(event.target).val(), 10);
    if (Number.isNaN(value)) value = defaultSettings.bubbleDelay;
    value = Math.min(2000, Math.max(0, value));
    $(event.target).val(value);
    ensureSettings().bubbleDelay = value;
    saveSettingsDebounced();
}

function onIncomingChanceInput(event) {
    let value = parseInt($(event.target).val(), 10);
    if (Number.isNaN(value)) value = defaultSettings.incomingChance;
    value = Math.min(100, Math.max(0, value));
    ensureSettings().incomingChance = value;
    $("#sp_incoming_chance_value").text(`${value}%`);
    saveSettingsDebounced();
}

function onUseCustomApiInput(event) {
    ensureSettings().useCustomApi = Boolean($(event.target).prop("checked"));
    saveSettingsDebounced();
}

function onCustomApiEndpointInput(event) {
    ensureSettings().customApiEndpoint = $(event.target).val() || "";
    saveSettingsDebounced();
}

function onCustomApiModelInput(event) {
    ensureSettings().customApiModel = $(event.target).val() || "";
    saveSettingsDebounced();
}

function onCustomApiKeyInput(event) {
    ensureSettings().customApiKey = $(event.target).val() || "";
    saveSettingsDebounced();
}

// ---------------------------------------------------------------------------
// Инициализация.
// ---------------------------------------------------------------------------

jQuery(async () => {
    ensureSettings();

    try {
        const settingsHtml = await renderExtensionTemplateAsync(extensionTemplatePath, "settings");
        $("#extensions_settings2").append(settingsHtml);
        loadSettingsUi();
    } catch (error) {
        // Панель настроек — не критична для основной функции (кнопка на палочке),
        // поэтому ошибку тут не даём остановить остальную инициализацию.
        console.error("[SillyPhone] failed to load settings panel", error);
    }

    $("#sp_include_context").on("input", onIncludeContextInput);
    $("#sp_context_messages").on("input", onContextMessagesInput);
    $("#sp_include_lorebook").on("input", onIncludeLorebookInput);
    $("#sp_world_info_budget").on("input", onWorldInfoBudgetInput);
    $("#sp_max_tokens").on("input", onMaxTokensInput);
    $("#sp_phone_history_limit").on("input", onPhoneHistoryLimitInput);
    $("#sp_bubble_delay").on("input", onBubbleDelayInput);
    $("#sp_incoming_chance").on("input", onIncomingChanceInput);
    $("#sp_use_custom_api").on("input", onUseCustomApiInput);
    $("#sp_custom_api_endpoint").on("input", onCustomApiEndpointInput);
    $("#sp_custom_api_model").on("input", onCustomApiModelInput);
    $("#sp_custom_api_key").on("input", onCustomApiKeyInput);

    // Делегированные обработчики — вешаем один раз на document, попап можно
    // открывать/закрывать сколько угодно раз без повторного связывания.
    $(document).on("click", ".sp_close", closePopup);
    $(document).on("click", ".sp_back", goHome);
    $(document).on("click", "#sp_open_add_contact", openAddContactDialog);
    $(document).on("click", "#sp_dialog_cancel", closeAddContactDialog);
    $(document).on("click", "#sp_dialog_add", onDialogAddContactClick);
    $(document).on("click", "#sp_add_dialog_overlay", (event) => {
        if (event.target.id === "sp_add_dialog_overlay") closeAddContactDialog();
    });
    $(document).on("keydown", "#sp_dialog_contact_name", (event) => {
        if (event.key === "Enter") {
            event.preventDefault();
            onDialogAddContactClick();
        } else if (event.key === "Escape") {
            event.preventDefault();
            closeAddContactDialog();
        }
    });
    $(document).on("click", ".sp-contact-row", function (event) {
        if ($(event.target).closest(".sp-contact-delete").length) return;
        openContact($(this).data("contactId"));
    });
    $(document).on("click", ".sp-contact-delete", function (event) {
        event.stopPropagation();
        onDeleteContactClick($(this).data("contactId"));
    });
    $(document).on("click", ".sp_clear_thread", onClearThreadClick);
    $(document).on("input", "#sp_include_in_roleplay", function () {
        setContactIncludeInRoleplay(activeContactId, this.checked);
    });
    $(document).on("click", "#sp_chat_send", onSendClick);
    $(document).on("keydown", "#sp_chat_input", (event) => {
        if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            onSendClick();
        }
    });
    $(document).on("input", "#sp_chat_input", function () {
        this.style.height = "auto";
        this.style.height = `${Math.min(120, this.scrollHeight)}px`;
    });
    $(document).on("click", ".sp-push", function () {
        const contactId = $(this).data("contactId");
        $(this).remove();
        if (!$("#sp_overlay").length) openPopup();
        openContact(contactId);
    });

    const context = getContext();
    if (context.eventSource && context.event_types?.CHAT_CHANGED) {
        context.eventSource.on(context.event_types.CHAT_CHANGED, onChatChanged);
    }

    // Событие "ответ персонажа готов и показан" — точка, где бросается кубик на
    // входящее сообщение. Точный набор событий отличается между версиями
    // SillyTavern, поэтому берём первое доступное: CHARACTER_MESSAGE_RENDERED
    // (ответ уже отрисован) либо MESSAGE_RECEIVED. Если нет ни одного — фича
    // просто не включается, всё остальное расширение работает как раньше.
    if (context.eventSource && context.event_types) {
        const incomingEvent = context.event_types.CHARACTER_MESSAGE_RENDERED || context.event_types.MESSAGE_RECEIVED;
        if (incomingEvent) {
            context.eventSource.on(incomingEvent, onRoleplayMessageRendered);
        } else {
            console.warn("[SillyPhone] нет подходящего события чата — входящие сообщения по шансу отключены");
        }
    }

    const wandButtonHtml = `
        <div id="sillyphone_wand_button" class="list-group-item flex-container flexGap5" title="SillyPhone">
            <i class="fa-solid fa-mobile-screen-button extensionsMenuExtensionButton"></i>
            <span>Телефон</span>
        </div>
    `;
    $("#extensionsMenu").append(wandButtonHtml);
    $(document).on("click", "#sillyphone_wand_button", openPopup);

    // На случай, если для этого чата уже были отмеченные контакты и непрочитанные
    // сообщения с прошлой сессии.
    syncExtensionPrompt();
    refreshWandUnreadIndicator();
});
