// systems/autoResponse.js - Contextual, low-frequency auto-response system
const { getSetting, setSetting } = require('../database');
const state = require('../state');
const { pickRandomAutoResponse } = require('../data/autoResponses');

const DAILY_STATE_KEY = 'auto_response_daily_state';
const RECENT_HISTORY_LIMIT = 50;
const USER_TS_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const DEFAULT_MIN_MSGS = 10;
const DEFAULT_DAILY_CAP = 1;
const DEFAULT_GUILD_COOLDOWN_MINS = 180; // 3 hours
const DEFAULT_USER_COOLDOWN_HOURS = 48;  // 2 days
const DEFAULT_GENERAL_CHANCE = 0.20;
const DEFAULT_CONTEXT_CHANCE = 0.30;
const DEFAULT_STREAK_CHANCE = 0.35;

const STREAK_PURE_RE = /^(?:a+p+i+|p+i+(?:\s*k+u+h?)?|a+p+i+k+u+h?|nyalain\s*api|bakar\s*api|setor\s*api|absen\s*api|streak+|🔥+)[!.,\s]*$/iu;
const STREAK_SHORT_RE = /\b(api+|pi\s*kuh|apiku+|streak|nyalain\s*api|absen\s*api|setor\s*api)\b/i;
const STREAK_EXCLUDE_RE = /\b(kompor|kebakaran|lilin|gas|masak|bakar\s*sampah)\b/i;

const KEYWORD_CATEGORIES = [
    { category: 'mabar', re: /\b(mabar|rank(?:ed)?|push|lose\s*streak|winstreak|mvp|afk|gendong|login|lobby|hero|skin|ml|mlbb|ff|pubg|valo|valorant|dota|roblox)\b/i },
    { category: 'makan', re: /\b(makan|laper|lapar|kopi|ngopi|mie|indomie|seblak|jajan|bakso|nasi|sarapan|diet|haus|minum|gorengan|martabak|sate)\b/i },
    { category: 'ekonomi', re: /\b(mancing|ikan|panen|kebun|pet|coin|koin|slot|casino|duit|saldo|bokek|sultan|jackpot|lelang|dungeon|gacha|coinflip|roulette|blackjack)\b/i },
    { category: 'galau', re: /\b(galau|bucin|mantan|doi|jodoh|kangen|sedih|overthinking|patah\s*hati|baper|pacar|ghosting)\b/i },
    { category: 'begadang', re: /\b(tidur|turu|ngantuk|begadang|insomnia|subuh|melek)\b/i },
];

const SAFE_DAY_CATEGORIES = ['nongol', 'nyindir', 'gabut', 'ekonomi', 'hype', 'receh'];

function getWibDateStr(nowMs = Date.now()) {
    try {
        return new Date(nowMs).toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' });
    } catch (_) {
        return new Date(nowMs).toISOString().slice(0, 10);
    }
}

function getWibHour(nowMs = Date.now()) {
    try {
        return Number(new Date(nowMs).toLocaleTimeString('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', hour12: false })) || 0;
    } catch (_) {
        return new Date(nowMs).getUTCHours();
    }
}

function isNightWindow(hourWib) {
    return hourWib >= 23 || hourWib < 5;
}

function shouldIgnoreContent(content) {
    const raw = String(content || '').trim();
    if (!raw || raw.length < 2) return true;
    if (/^[!/?.]/.test(raw)) return true;
    if (/https?:\/\//i.test(raw)) return true;
    if (/^(?:\s*<@!?\d+>\s*)+$/.test(raw)) return true;
    return false;
}

/**
 * Detect the most accurate response category based on message content,
 * streak activation status, and current WIB hour.
 */
function detectAutoResponseCategory(content, options = {}) {
    const raw = String(content || '').trim();
    const { streakActivated = false, hourWib = getWibHour() } = options;

    if (shouldIgnoreContent(raw)) {
        return { category: null, isStreak: false, isKeywordMatch: false };
    }

    const isStreak =
        STREAK_PURE_RE.test(raw) ||
        (raw.length <= 30 && STREAK_SHORT_RE.test(raw) && !STREAK_EXCLUDE_RE.test(raw)) ||
        (streakActivated && raw.length <= 15);

    if (isStreak) {
        return { category: 'streak', isStreak: true, isKeywordMatch: true };
    }

    for (const rule of KEYWORD_CATEGORIES) {
        if (rule.re.test(raw)) {
            return { category: rule.category, isStreak: false, isKeywordMatch: true };
        }
    }

    const poolCategories = isNightWindow(hourWib)
        ? [...SAFE_DAY_CATEGORIES, 'begadang']
        : SAFE_DAY_CATEGORIES;

    return { category: poolCategories, isStreak: false, isKeywordMatch: false };
}

function loadDailyState(guildId, todayStr, nowMs) {
    const fallback = { date: todayStr, count: 0, lastGuildTs: 0, userTs: {} };
    try {
        const raw = getSetting(guildId, DAILY_STATE_KEY, '');
        if (!raw) return fallback;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return fallback;

        const cleanedUserTs = {};
        if (parsed.userTs && typeof parsed.userTs === 'object') {
            for (const [uid, ts] of Object.entries(parsed.userTs)) {
                if (typeof ts === 'number' && (nowMs - ts) < USER_TS_RETENTION_MS) {
                    cleanedUserTs[uid] = ts;
                }
            }
        }

        const isSameDay = parsed.date === todayStr;
        return {
            date: todayStr,
            count: isSameDay ? (Number(parsed.count) || 0) : 0,
            lastGuildTs: Number(parsed.lastGuildTs) || 0,
            userTs: cleanedUserTs,
        };
    } catch (_) {
        return fallback;
    }
}

function saveDailyState(guildId, data) {
    try {
        setSetting(guildId, DAILY_STATE_KEY, JSON.stringify(data));
    } catch (_) {
        // Ignore persistence errors to keep message handler resilient
    }
}

function getGuildMemState(guildId, minMsgs, randomFn) {
    let mem = state.autoResponseState.get(guildId);
    if (!mem) {
        mem = {
            msgCount: 0,
            targetMsgs: minMsgs + Math.floor(randomFn() * 5),
            recent: [],
        };
        state.autoResponseState.set(guildId, mem);
    }
    return mem;
}

function recordRecentTemplate(mem, template) {
    if (!template) return;
    mem.recent.push(template);
    if (mem.recent.length > RECENT_HISTORY_LIMIT) {
        mem.recent.shift();
    }
}

function getNumericSetting(guildId, key, fallback, min = 0) {
    const raw = getSetting(guildId, key, '');
    if (raw === '' || raw === null || raw === undefined) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= min ? n : fallback;
}

/**
 * Evaluate whether an auto-response should fire for a non-spam guild message,
 * and if so, send (or schedule after streak notification) the contextual reply.
 * Returns { sent: boolean, reason: string, text?: string, category?: string }.
 */
async function maybeTriggerAutoResponse(message, options = {}) {
    if (!message || !message.guild || !message.author || message.author.bot || !message.channel) {
        return { sent: false, reason: 'invalid_message' };
    }

    const guildId = message.guild.id;
    const userId = message.author.id;
    const enabled = getSetting(guildId, 'auto_response_enabled', '1');
    if (enabled === '0' || enabled === 'false') {
        return { sent: false, reason: 'disabled' };
    }

    const nowMs = typeof options.nowFn === 'function' ? options.nowFn() : Date.now();
    const randomFn = typeof options.randomFn === 'function' ? options.randomFn : Math.random;
    const streakActivated = Boolean(options.streakActivated);

    const detected = detectAutoResponseCategory(message.content, {
        streakActivated,
        hourWib: getWibHour(nowMs),
    });
    if (!detected.category) {
        return { sent: false, reason: 'ignored_content' };
    }

    const minMsgs = getNumericSetting(guildId, 'auto_response_min_msgs', DEFAULT_MIN_MSGS, 1);
    const dailyCap = getNumericSetting(guildId, 'auto_response_daily_cap', DEFAULT_DAILY_CAP, 0);
    const guildCooldownMs = getNumericSetting(guildId, 'auto_response_cooldown_mins', DEFAULT_GUILD_COOLDOWN_MINS, 0) * 60 * 1000;
    const userCooldownMs = getNumericSetting(guildId, 'auto_response_user_cooldown_hours', DEFAULT_USER_COOLDOWN_HOURS, 0) * 60 * 60 * 1000;

    const mem = getGuildMemState(guildId, minMsgs, randomFn);
    mem.msgCount += 1;

    // Gate 1: Message count threshold (prevents spamming quiet 5-10 chat/day servers)
    if (mem.msgCount < mem.targetMsgs) {
        return { sent: false, reason: 'min_msgs_not_met' };
    }

    // Gate 2: Persistent daily cap + guild & per-user cooldowns
    const todayStr = getWibDateStr(nowMs);
    const daily = loadDailyState(guildId, todayStr, nowMs);

    if (dailyCap <= 0 || daily.count >= dailyCap) {
        return { sent: false, reason: 'daily_cap_reached' };
    }
    if (daily.lastGuildTs > 0 && (nowMs - daily.lastGuildTs) < guildCooldownMs) {
        return { sent: false, reason: 'guild_cooldown' };
    }
    const lastUserTs = daily.userTs[userId] || 0;
    if (lastUserTs > 0 && (nowMs - lastUserTs) < userCooldownMs) {
        return { sent: false, reason: 'user_cooldown' };
    }

    // Gate 3: Probability roll so triggers feel organic rather than mechanical
    const baseChance = detected.isStreak
        ? DEFAULT_STREAK_CHANCE
        : (detected.isKeywordMatch ? DEFAULT_CONTEXT_CHANCE : DEFAULT_GENERAL_CHANCE);
    const configuredChance = getNumericSetting(guildId, 'auto_response_chance', baseChance, 0);
    const chance = Math.min(1, configuredChance);
    if (randomFn() >= chance) {
        return { sent: false, reason: 'chance_missed' };
    }

    // Passed all gates: pick non-repeating contextual response & commit state
    const { text, template } = pickRandomAutoResponse(userId, detected.category, new Set(mem.recent), randomFn);
    if (!text) {
        return { sent: false, reason: 'empty_pool' };
    }

    mem.msgCount = 0;
    mem.targetMsgs = minMsgs + Math.floor(randomFn() * 5);
    recordRecentTemplate(mem, template);

    daily.count += 1;
    daily.lastGuildTs = nowMs;
    daily.userTs[userId] = nowMs;
    saveDailyState(guildId, daily);

    const payload = {
        content: text,
        allowedMentions: { users: [userId] },
    };

    // Delay slightly after streak activation reply (auto-deleted at 5s) so bot doesn't double-ping
    const delayMs = options.delayMs !== undefined
        ? options.delayMs
        : (streakActivated ? 6000 : 0);

    const sendFn = () => message.channel.send(payload).catch(() => {});

    if (delayMs > 0) {
        const timer = setTimeout(sendFn, delayMs);
        if (typeof timer.unref === 'function') timer.unref();
    } else {
        await sendFn();
    }

    return {
        sent: true,
        reason: 'ok',
        text,
        category: Array.isArray(detected.category) ? 'general' : detected.category,
        delayed: delayMs > 0,
    };
}

module.exports = {
    detectAutoResponseCategory,
    maybeTriggerAutoResponse,
    shouldIgnoreContent,
    getWibDateStr,
    getWibHour,
};
