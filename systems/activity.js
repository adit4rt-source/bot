// systems/activity.js — Activity-based XP, Economy, and Streak Progression
const { EmbedBuilder } = require('discord.js');
const { db, getSetting, getOrCreateUser, getUserStat, setUserStat, incrementUserStat } = require('../database');
const { checkAchievements } = require('./achievements');
const { STREAK_TIERS, getStreakTier, getStreakEmoji, getStreakChatBonus, syncMemberStreakRole } = require('./streakTier');

function getConf(guildId, key, def) {
    return getSetting(guildId, key, def);
}

// Per-user mutex to prevent concurrent messages on day rollover from racing
const _streakLocks = new Map();

function getTodayDateStr(timezone) {
    const tz = timezone || 'Asia/Jakarta';
    try {
        return new Date().toLocaleDateString('sv-SE', { timeZone: tz });
    } catch (_) {
        return new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' });
    }
}

function getCurrentHourStr(timezone) {
    const tz = timezone || 'Asia/Jakarta';
    try {
        return new Date().toLocaleTimeString('en-GB', { timeZone: tz, hour: '2-digit', hour12: false });
    } catch (_) {
        return new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', hour12: false });
    }
}

function parseYmdUtc(ymd) {
    if (typeof ymd !== 'string') return null;
    const m = ymd.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return Number.isFinite(t) ? t : null;
}

function escapeRegExp(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatDisplayName(rawName, streakCount = 0, level = 0, options = {}) {
    const minStreak = options.minStreak !== undefined ? options.minStreak : 1;
    const minLevel = options.minLevel !== undefined ? options.minLevel : 1;
    const streakEmoji = options.streakEmoji || '🔥';
    const baseEmojis = ['✨', '🔥', '⚡', '👑', '💠', '💎', '🌌', '❤️', '💖', '💕', '💘', '💓', '💗', '⭐'];
    if (streakEmoji && !baseEmojis.includes(streakEmoji)) baseEmojis.push(streakEmoji);
    const emojiAlt = baseEmojis.map(escapeRegExp).join('|');

    let clean = (rawName || '')
        .replace(/\s*-\s*⭐\s*\d+.*$/i, '')
        .replace(new RegExp(`\\s+(?:${emojiAlt})\\s*\\d+.*$`, 'u'), '')
        .replace(new RegExp(`\\s+(?:${emojiAlt})+$`, 'u'), '')
        .trim();
    if (!clean) clean = (rawName || 'Member').slice(0, 10).trim();

    const parts = [];
    if (streakCount >= minStreak) {
        parts.push(`${streakEmoji}${streakCount}`);
    }
    if (level >= minLevel) {
        parts.push(`⭐${level}`);
    }

    if (!parts.length) return clean.slice(0, 32);

    const suffix = ` ${parts.join(' - ')}`;
    const maxBase = Math.max(1, 32 - suffix.length);
    return `${clean.slice(0, maxBase).trim()}${suffix}`.slice(0, 32);
}

async function syncMemberNickname(member, streakCount = null, level = null) {
    if (!member || !member.manageable) return false;
    const guildId = member.guild.id;

    const autoNick = getSetting(guildId, 'streak_auto_nickname', '1');
    if (autoNick === '0' || autoNick === 'false') return false;

    if (streakCount === null || streakCount === undefined) {
        const streakRow = db.prepare('SELECT count FROM streaks WHERE guildId = ? AND userId = ?').get(guildId, member.id);
        streakCount = streakRow ? Number(streakRow.count) || 0 : 0;
    }
    if (level === null || level === undefined) {
        const user = getOrCreateUser(guildId, member.id);
        level = user ? Number(user.level) || 0 : 0;
    }

    const streakEmoji = getSetting(guildId, 'streak_emoji', '🔥');
    const minStreak = parseInt(getSetting(guildId, 'streak_min_days', '1')) || 1;
    const minLevel = parseInt(getSetting(guildId, 'level_min_nick', '1')) || 1;
    const newNick = formatDisplayName(member.displayName, streakCount, level, { minStreak, minLevel, streakEmoji });

    if (member.displayName !== newNick) {
        await member.setNickname(newNick).catch(() => {});
        return true;
    }
    return false;
}

async function _runCheckAndUpdateStreak(message) {
    let member = message.member;
    if (!member && message.guild && message.author && !message.author.bot) {
        member = await message.guild.members.fetch(message.author.id).catch(() => null);
    }
    if (!member || member.user?.bot) return false;
    const guildId = member.guild.id;

    const streakEnabled = getSetting(guildId, 'streak_enabled', '1');
    if (streakEnabled === '0' || streakEnabled === 'false') return false;

    const streakTimezone = getSetting(guildId, 'streak_timezone', 'Asia/Jakarta');
    const userId = member.id;
    const today = getTodayDateStr(streakTimezone);

    let streakData = db.prepare('SELECT * FROM streaks WHERE guildId = ? AND userId = ?').get(guildId, userId);
    let streakActivatedToday = false;

    if (!streakData) {
        db.prepare('INSERT OR IGNORE INTO streaks (guildId, userId, count, last_date) VALUES (?, ?, 1, ?)').run(guildId, userId, today);
        streakData = db.prepare('SELECT * FROM streaks WHERE guildId = ? AND userId = ?').get(guildId, userId) || { count: 1, last_date: today };
        streakActivatedToday = true;
    } else if ((Number(streakData.count) || 0) < 1) {
        streakData.count = 1;
        db.prepare('UPDATE streaks SET count = 1, last_date = ? WHERE guildId = ? AND userId = ?').run(today, guildId, userId);
        streakData.last_date = today;
        streakActivatedToday = true;
    }

    if (!streakActivatedToday && streakData.last_date !== today) {
        const todayMs = parseYmdUtc(today);
        const lastMs = parseYmdUtc(streakData.last_date);
        const diffDays = (todayMs !== null && lastMs !== null) ? Math.floor((todayMs - lastMs) / 86400000) : 1;

        // If DB last_date is somehow in the future (clock skew), do not overwrite or falsely claim activation
        if (diffDays < 0) {
            return false;
        }

        const streakFreeze = getSetting(guildId, 'streak_freeze', '1');
        const serverFreezeOn = streakFreeze !== '0' && streakFreeze !== 'false';
        const itemFreezeUntil = Number(getUserStat(guildId, userId, 'streak_freeze_until') || 0);
        const isFrozen = serverFreezeOn || Date.now() < itemFreezeUntil;

        if (isFrozen) {
            streakData.count = (Number(streakData.count) || 0) + 1;
        } else {
            if (diffDays >= 1 && diffDays <= 3) {
                streakData.count = (Number(streakData.count) || 0) + 1;
            } else {
                const shieldActive = Number(getUserStat(guildId, userId, 'streak_shield_active') || 0);
                if (shieldActive > 0) {
                    streakData.count = (Number(streakData.count) || 0) + 1;
                    incrementUserStat(guildId, userId, 'streak_shield_active', -1);
                    try {
                        message.author.send(`🛡️ **Streak Shield Aktif!** Streak hari ke-**${streakData.count}** kamu berhasil diselamatkan dari reset!`).catch(() => {});
                    } catch (_) {}
                } else {
                    // Veteran emergency freeze: streak 100+ gets 1 grace, streak 200+ gets 2 grace per month
                    const currentMonth = today.slice(0, 7);
                    const freezeKey = `streak_emergency_freeze_${currentMonth}`;
                    const freezesUsed = getUserStat(guildId, userId, freezeKey) || 0;
                    const maxFreezes = streakData.count >= 200 ? 2 : (streakData.count >= 100 ? 1 : 0);

                    if (maxFreezes > 0 && freezesUsed < maxFreezes) {
                        streakData.count = (Number(streakData.count) || 0) + 1;
                        setUserStat(guildId, userId, freezeKey, freezesUsed + 1);
                        try {
                            message.author.send(`🛡️ **Veteran Emergency Shield Aktif!** Streak hari ke-**${streakData.count}** kamu berhasil diselamatkan dari reset (${freezesUsed + 1}/${maxFreezes} kuota bulan ${currentMonth})!`).catch(() => {});
                        } catch (_) {}
                    } else {
                        if (streakData.count > 1) {
                            db.prepare('INSERT OR REPLACE INTO streak_history (guildId, userId, lost_count) VALUES (?, ?, ?)').run(guildId, userId, streakData.count);
                        }
                        streakData.count = 1;
                    }
                }
            }
        }
        db.prepare('UPDATE streaks SET count = ?, last_date = ? WHERE guildId = ? AND userId = ?').run(streakData.count, today, guildId, userId);
        streakActivatedToday = true;
    }

    // Auto-nickname with streak + level (format: PEKO 🔥226 - ⭐100)
    try {
        const user = getOrCreateUser(guildId, userId);
        await syncMemberNickname(member, streakData.count, user ? user.level : 0);
    } catch (_) {}

    // Auto-sync prestige streak role on ANY message if member is missing their tier role, or on daily activation
    try {
        const highestTier = getStreakTier(streakData.count);
        const tierRoleName = highestTier ? highestTier.name : null;
        const hasTierRole = tierRoleName && member.roles?.cache ? member.roles.cache.some(r => r.name === tierRoleName) : false;
        if (tierRoleName && (!hasTierRole || streakActivatedToday)) {
            await syncMemberStreakRole(member, streakData.count).catch(() => null);
        }
    } catch (_) {}

    if (streakActivatedToday) {
        try {
            await checkAchievements(member.guild, userId, { type: 'streak' });
        } catch (_) {}

        // Milestone announcement & tier rewards
        const tierHit = STREAK_TIERS.find(t => t.days === streakData.count);
        if (tierHit) {
            db.prepare('UPDATE users SET balance = balance + ? WHERE guildId = ? AND userId = ?').run(tierHit.reward, guildId, userId);
            const announceChannelId = getSetting(guildId, 'streak_announce_channel', '') || getSetting(guildId, 'streak_channel', '');
            const streakCh = announceChannelId ? member.guild.channels.cache.get(announceChannelId) : null;
            if (streakCh) {
                const loungeNote = tierHit.lounge ? '\n> 🏛️ **Akses VVIP High-Table Lounge dibuka!** Ketik `/streak lounge`!' : '';
                const embed = new EmbedBuilder()
                    .setColor(tierHit.color)
                    .setTitle('🎉 STREAK PRESTIGE UNLOCKED!')
                    .setDescription(
                        `Luar biasa <@${userId}>! Kamu resmi mencapai rank **${tierHit.emoji} ${tierHit.name}** (${tierHit.days} Hari)!\n\n` +
                        `> 🪙 **Bonus Hadiah:** 🪙 **+${tierHit.reward.toLocaleString('id-ID')} Money**\n` +
                        `> 💬 **Bonus Chat:** +${Math.round(tierHit.chatBonus * 100)}% Money & XP` +
                        loungeNote
                    )
                    .setFooter({ text: '✦ Streak Prestige System • Keep the flame alive' })
                    .setTimestamp();
                streakCh.send({ embeds: [embed] }).catch(() => {});
            }
        } else {
            // Regular streak announcement if channel is configured
            const announceChannelId = getSetting(guildId, 'streak_announce_channel', '') || getSetting(guildId, 'streak_channel', '');
            if (announceChannelId && streakData.count > 1) {
                const streakCh = member.guild.channels.cache.get(announceChannelId);
                if (streakCh) {
                    const streakEmoji = getStreakEmoji(streakData.count);
                    streakCh.send({ embeds: [new EmbedBuilder().setColor('#FF4500').setDescription(`${streakEmoji} <@${userId}> mengaktifkan streak hari ke-**${streakData.count}**!`).setTimestamp()] }).catch(() => {});
                }
            }
        }
    }
    return streakActivatedToday;
}

async function checkAndUpdateStreak(message) {
    const guildId = message?.guild?.id;
    const userId = message?.member?.id || message?.author?.id;
    if (!guildId || !userId || message?.author?.bot) return false;

    const lockKey = `${guildId}_${userId}`;
    const prev = _streakLocks.get(lockKey) || Promise.resolve();
    const next = prev.then(() => _runCheckAndUpdateStreak(message)).catch(() => false);
    _streakLocks.set(lockKey, next);
    try {
        return await next;
    } finally {
        if (_streakLocks.get(lockKey) === next) {
            _streakLocks.delete(lockKey);
        }
    }
}

async function addXpAndMoney(member, type, multiplier = 1, opts = {}) {
    if (!member || !member.guild) return;
    const guildId = member.guild.id;

    const levelingEnabled = getSetting(guildId, 'leveling_enabled', '1');
    if (levelingEnabled === '0') return;

    const sourceKey = type === 'voice' ? 'voice_xp_enabled' : type === 'reaction' ? 'reaction_xp_enabled' : 'msg_xp_enabled';
    const sourceEnabled = getSetting(guildId, sourceKey, '1');
    if (sourceEnabled === '0') return;

    const isChatMsg = type === 'message' || type === 'msg' || type === 'chat';
    if (isChatMsg) {
        const noXpChannels = getSetting(guildId, 'no_xp_channels', '[]');
        try {
            const channels = noXpChannels.startsWith('[') ? JSON.parse(noXpChannels) : noXpChannels.split(',').filter(Boolean);
            const chId = opts.channelId || member.lastMessage?.channelId || '';
            if ((chId && channels.includes(chId)) || (member.voice?.channelId && channels.includes(member.voice.channelId))) return;
        } catch (_) {}
    }

    const noXpRoles = getSetting(guildId, 'no_xp_roles', '[]');
    try {
        const roles = noXpRoles.startsWith('[') ? JSON.parse(noXpRoles) : noXpRoles.split(',').filter(Boolean);
        if (roles.length > 0 && member.roles?.cache?.some(r => roles.includes(r.id))) return;
    } catch (_) {}

    const user = getOrCreateUser(guildId, member.id);

    let xpMin, xpMax;
    if (type === 'voice') {
        xpMin = parseInt(getSetting(guildId, 'voice_xp_min', '')) || parseInt(getConf(guildId, 'voice_min_xp', 3));
        xpMax = parseInt(getSetting(guildId, 'voice_xp_max', '')) || parseInt(getConf(guildId, 'voice_max_xp', 8));
    } else if (type === 'reaction') {
        xpMin = parseInt(getSetting(guildId, 'reaction_xp_min', '')) || parseInt(getConf(guildId, 'reaction_min_xp', 1));
        xpMax = parseInt(getSetting(guildId, 'reaction_xp_max', '')) || parseInt(getConf(guildId, 'reaction_max_xp', 5));
    } else {
        xpMin = parseInt(getSetting(guildId, 'msg_xp_min', '')) || parseInt(getConf(guildId, 'msg_min_xp', 5));
        xpMax = parseInt(getSetting(guildId, 'msg_xp_max', '')) || parseInt(getConf(guildId, 'msg_max_xp', 15));
    }

    const xpMultiplier = parseFloat(getSetting(guildId, 'xp_multiplier', '1')) || 1;
    const maxLevel = parseInt(getSetting(guildId, 'max_level', '200')) || 200;

    // Streak activity bonus (active chatter perk: +10% to +200%)
    const streakRow = db.prepare('SELECT count FROM streaks WHERE guildId = ? AND userId = ?').get(guildId, member.id);
    const streakCount = streakRow ? Number(streakRow.count) || 0 : 0;
    const streakBonus = getStreakChatBonus(streakCount);
    const streakMult = 1 + streakBonus;

    // Anti-Bot Fatigue Chat (Jam 1–2 = 100%, Jam 3–4 = 50%, Jam 5+ = 0%)
    let fatigueMult = 1;
    if (isChatMsg) {
        const streakTimezone = getSetting(guildId, 'streak_timezone', 'Asia/Jakarta');
        const today = getTodayDateStr(streakTimezone);
        const currentHour = getCurrentHourStr(streakTimezone);
        const fatigueKey = `chat_active_hours_${today}`;
        const activeHoursRaw = getUserStat(guildId, member.id, fatigueKey) || '';
        const activeHours = activeHoursRaw ? String(activeHoursRaw).split(',').filter(Boolean) : [];
        if (!activeHours.includes(currentHour)) {
            activeHours.push(currentHour);
            db.prepare('INSERT OR REPLACE INTO user_stats (guildId, userId, stat_key, stat_value) VALUES (?, ?, ?, ?)').run(guildId, member.id, fatigueKey, activeHours.join(','));
        }
        const hourCount = activeHours.length;
        if (hourCount > 4) {
            fatigueMult = 0;
        } else if (hourCount > 2) {
            fatigueMult = 0.5;
        }
    }

    let boosterXpMult = 1;
    if (Date.now() < (getUserStat(guildId, member.id, 'xp_boost_3x_until') || 0)) {
        boosterXpMult = 3;
    } else if (Date.now() < (getUserStat(guildId, member.id, 'xp_boost_2x_until') || 0)) {
        boosterXpMult = 2;
    }

    const baseGainedXp = Math.floor((Math.floor(Math.random() * (xpMax - xpMin + 1)) + xpMin) * multiplier * xpMultiplier * streakMult * fatigueMult);
    const gainedXp = baseGainedXp * boosterXpMult;

    let gainedMoney = 0;
    const moneyEnabled = getSetting(guildId, 'msg_money_enabled', '1');
    if (moneyEnabled !== '0' && type !== 'reaction') {
        const moneyMin = parseInt(getSetting(guildId, 'msg_money_min', '')) || parseInt(getConf(guildId, 'msg_min_money', 1));
        const moneyMax = parseInt(getSetting(guildId, 'msg_money_max', '')) || parseInt(getConf(guildId, 'msg_max_money', 5));
        const baseMoney = Math.floor((Math.floor(Math.random() * (moneyMax - moneyMin + 1)) + moneyMin) * multiplier);

        let moneyBoosterMult = 1;
        if (Date.now() < (getUserStat(guildId, member.id, 'money_boost_until') || 0) || Date.now() < (getUserStat(guildId, member.id, 'money_magnet_until') || 0)) {
            moneyBoosterMult = 1.5;
        }
        gainedMoney = Math.floor(baseMoney * moneyBoosterMult * streakMult * fatigueMult);
    }

    let currentXp = user.xp + gainedXp;
    let currentLevel = user.level;
    let leveledUp = false;

    while (currentLevel < maxLevel) {
        const requiredXp = (currentLevel + 1) * 100;
        if (currentXp >= requiredXp) {
            currentXp -= requiredXp;
            currentLevel++;
            leveledUp = true;
        } else {
            break;
        }
    }

    db.prepare('UPDATE users SET xp = ?, level = ?, balance = balance + ? WHERE guildId = ? AND userId = ?')
        .run(currentXp, currentLevel, gainedMoney, guildId, member.id);

    if (gainedMoney > 0) {
        incrementUserStat(guildId, member.id, 'total_chat_money_earned', gainedMoney);
    }

    if (leveledUp) {
        let rewardMoneyGained = 0;
        let rewardRoleName = null;
        try {
            const rewardRow = db.prepare('SELECT roleId, money FROM rewards WHERE guildId = ? AND level = ?').get(guildId, currentLevel);
            if (rewardRow) {
                if (rewardRow.money > 0) {
                    db.prepare('UPDATE users SET balance = balance + ? WHERE guildId = ? AND userId = ?').run(rewardRow.money, guildId, member.id);
                    rewardMoneyGained = rewardRow.money;
                }
                if (rewardRow.roleId && member.guild.roles?.cache?.has(rewardRow.roleId)) {
                    const rObj = member.guild.roles.cache.get(rewardRow.roleId);
                    rewardRoleName = rObj ? rObj.name : null;
                    await member.roles.add(rewardRow.roleId, `Level ${currentLevel} reward`).catch(() => {});
                }
            }
        } catch (_) {}

        // Auto-update nickname with new level
        try {
            await syncMemberNickname(member, streakCount, currentLevel);
        } catch (_) {}

        await checkAchievements(member.guild, member.id, { type: 'level', level: currentLevel });

        const levelUpChannelId = getSetting(guildId, 'level_channel', '') || getSetting(guildId, 'levelup_channel', '');
        const targetChannel = levelUpChannelId ? member.guild.channels.cache.get(levelUpChannelId) : null;
        if (targetChannel) {
            try {
                const { generateLevelUpCard } = require('./imageRenderer');
                const { AttachmentBuilder } = require('discord.js');
                const avatarURL = member.user?.displayAvatarURL ? member.user.displayAvatarURL({ extension: 'png', size: 256 }) : null;
                const buffer = await generateLevelUpCard({
                    username: member.user?.username || member.displayName || 'Player',
                    avatarURL,
                    level: currentLevel,
                    oldLevel: user.level,
                    streak: streakCount,
                    rewardMoney: rewardMoneyGained,
                    rewardRole: rewardRoleName,
                    accent: '#2ECC71',
                    serverName: member.guild?.name || 'ID COMMUNITY',
                });
                const file = new AttachmentBuilder(buffer, { name: 'levelup.png' });
                targetChannel.send({
                    content: `🎉 Selamat <@${member.id}>! Kamu naik ke **Level ${currentLevel}**! ⭐`,
                    files: [file]
                }).catch(() => {});
            } catch (err) {
                const embed = new EmbedBuilder()
                    .setColor('#2ECC71')
                    .setTitle('🎉 LEVEL UP!')
                    .setDescription(`Selamat <@${member.id}>! Kamu naik ke **Level ${currentLevel}**! ⭐`)
                    .setTimestamp();
                targetChannel.send({ embeds: [embed] }).catch(() => {});
            }
        }
    }
}

module.exports = {
    formatDisplayName,
    syncMemberNickname,
    checkAndUpdateStreak,
    addXpAndMoney,
};
