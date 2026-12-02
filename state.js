const { Collection } = require('discord.js');
const fishCooldowns = new Map();
const chatCooldowns = new Set();
const reactionCooldowns = new Set();
const voiceSessions = new Map();
const activeCoinflips = new Set();
const slashCooldowns = new Collection();
const activeMiniEvents = new Map();
const guildMessageCounters = new Map();
const activeFishEvents = new Map();
const guildFishEventCounters = new Map();
const activeBossParties = new Map();
// Short-lived selections between a select-menu pick and the follow-up modal.
// Keyed by `${guildId}_${userId}`.
const pendingMarketSell = new Map(); // => { itemType, itemId, itemName }
const pendingTradeGive = new Map();  // => { type, id, display }
// Anti-spam: last chat message per user => `${guildId}_${userId}` => { content, ts }
const lastChatMessages = new Map();
// Pending auction sell selection between the select-menu pick and the modal.
const pendingAuctionSell = new Map(); // `${guildId}_${userId}` => { type, id }
// Daily reminder tracking: tracks users who have received a daily reminder today.
// Keyed by `${userId}_${today}`.
const dailyRemindedUsers = new Set();
// Auto-response state per guild (counters, cooldown timestamps, recent history).
const autoResponseState = new Map();

module.exports = { fishCooldowns, chatCooldowns, reactionCooldowns, voiceSessions, activeCoinflips, slashCooldowns, activeMiniEvents, guildMessageCounters, activeFishEvents, guildFishEventCounters, activeBossParties, pendingMarketSell, pendingTradeGive, lastChatMessages, pendingAuctionSell, dailyRemindedUsers, autoResponseState };

