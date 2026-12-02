// Engagement features: escalating daily streak, tiered invite rewards, onboarding DM.
'use strict';
const { botRequire, test } = require('../harness');

module.exports = function register() {
  const D = botRequire('database.js');
  const dr = botRequire('systems/dailyReward.js');
  const ir = botRequire('systems/inviteRewards.js');
  const invitePanel = botRequire('systems/invitePanel.js');
  const ob = botRequire('systems/onboarding.js');
  const { mockInteraction } = require('../harness');

  // ============ DAILY: pure streak progression ============
  test('daily streak: first claim starts at 1', () => {
    const r = dr.computeDailyStreak(0, null, '2030-06-01', false);
    if (r.streak !== 1 || !r.reset) throw new Error('expected fresh streak 1');
  });
  test('daily streak: consecutive day increments', () => {
    const r = dr.computeDailyStreak(5, '2030-05-31', '2030-06-01', false);
    if (r.streak !== 6 || r.alreadyClaimed) throw new Error('expected 6, got ' + r.streak);
  });
  test('daily streak: same day = alreadyClaimed', () => {
    const r = dr.computeDailyStreak(5, '2030-06-01', '2030-06-01', false);
    if (!r.alreadyClaimed) throw new Error('should be alreadyClaimed');
  });
  test('daily streak: gap of 2 days resets without shield', () => {
    const r = dr.computeDailyStreak(5, '2030-05-30', '2030-06-01', false);
    if (r.streak !== 1 || !r.reset) throw new Error('should reset to 1');
  });
  test('daily streak: streak_shield forgives a single missed day', () => {
    const r = dr.computeDailyStreak(5, '2030-05-30', '2030-06-01', true);
    if (r.streak !== 6 || !r.shieldUsed) throw new Error('shield should save streak → 6');
  });

  // ============ DAILY: pure reward curve ============
  test('daily reward: day 1 pays the base 3000', () => {
    const r = dr.computeDailyReward(1, {});
    if (r.money !== 3000 || r.baseMoney !== 3000) throw new Error('day1 should be 3000, got ' + r.money);
  });
  test('daily reward: escalates +400/day', () => {
    const r = dr.computeDailyReward(10, {});
    if (r.money !== 6600) throw new Error('day10 base should be 6600, got ' + r.money);
  });
  test('daily reward: weekly bonus on day 7 (money + mystery box)', () => {
    const r = dr.computeDailyReward(7, {});
    if (!r.isWeeklyBonus) throw new Error('day7 should be weekly bonus');
    if (r.money !== 5400 + 5000 + 10000) throw new Error('day7 money wrong: ' + r.money);
    if (!r.items.some(i => i.id === 'mystery_box')) throw new Error('weekly bonus should grant mystery_box');
  });
  test('daily reward: milestone day 30 jackpot + label', () => {
    const r = dr.computeDailyReward(30, {});
    if (!r.milestoneLabel) throw new Error('day30 should have a milestone label');
    if (r.money !== 14600 + 75000) throw new Error('day30 money wrong: ' + r.money);
  });
  test('daily reward: doubler doubles total money', () => {
    const r = dr.computeDailyReward(1, { hasDoubler: true });
    if (r.money !== 6000) throw new Error('doubler day1 should be 6000, got ' + r.money);
  });

  // ============ DAILY: full claim (DB, uses chat streak) ============
  test('daily claim: uses chat streak, sets lastDaily, credits balance', async () => {
    const G = 'engG_daily', U = '910000000000000001';
    D.getOrCreateUser(G, U);
    D.db.prepare('UPDATE users SET lastDaily = ? WHERE userId = ?').run('2030-05-31', U);
    // Seed chat streak in the streaks table (same one used for 🔥 nickname)
    try { D.db.prepare('INSERT OR REPLACE INTO streaks (guildId, userId, count, last_date) VALUES (?, ?, 10, ?)').run(G, U, '2030-06-01'); } catch(_){}
    const before = D.getOrCreateUser(G, U).balance;
    const r = await dr.claimDaily(G, U, { today: '2030-06-01' });
    if (r.alreadyClaimed) throw new Error('should not be alreadyClaimed');
    if (r.streak !== 10) throw new Error('streak should be 10 (from chat streak), got ' + r.streak);
    const after = D.getOrCreateUser(G, U);
    if (after.lastDaily !== '2030-06-01') throw new Error('lastDaily not updated');
    if (after.balance < before + 6600) throw new Error('balance should grow by >= base for streak 10 (6600)');
  });
  test('daily claim: blocks a second claim the same day', async () => {
    const G = 'engG_daily2', U = '910000000000000002';
    D.getOrCreateUser(G, U);
    await dr.claimDaily(G, U, { today: '2030-06-02' });
    const r2 = await dr.claimDaily(G, U, { today: '2030-06-02' });
    if (!r2.alreadyClaimed) throw new Error('second same-day claim should be blocked');
  });

  // ============ INVITE REWARDS ============
  test('invite rewards: granting tier 1 credits money + item, once only', () => {
    const guild = { id: 'engG_inv1', members: { cache: new Map() }, roles: { cache: new Map() } };
    const U = '910000000000000010';
    D.getOrCreateUser(guild.id, U);
    const before = D.getOrCreateUser(guild.id, U).balance;
    const granted = ir.grantTierRewards(guild, U, 1);
    if (granted.length !== 1 || granted[0].invites !== 1) throw new Error('expected exactly tier 1');
    if (D.getOrCreateUser(guild.id, U).balance < before + 1000) throw new Error('tier1 money not credited');
    if (D.getItemCount(guild.id, U, 'mystery_box') < 1) throw new Error('tier1 item not granted');
    // Idempotent: re-running at the same count grants nothing.
    const again = ir.grantTierRewards(guild, U, 1);
    if (again.length !== 0) throw new Error('tiers should not be granted twice');
  });
  test('invite rewards: jumping to 5 grants all unclaimed tiers up to 5', () => {
    const guild = { id: 'engG_inv2', members: { cache: new Map() }, roles: { cache: new Map() } };
    const U = '910000000000000011';
    D.getOrCreateUser(guild.id, U);
    const granted = ir.grantTierRewards(guild, U, 5);
    const reached = granted.map(t => t.invites).sort((a, b) => a - b);
    if (reached.join(',') !== '1,3,5') throw new Error('expected tiers 1,3,5 got ' + reached.join(','));
    if (!ir.getClaimedTiers(guild.id, U).includes(5)) throw new Error('tier 5 not recorded as claimed');
  });
  test('invite rewards: buildRewardEmbed includes the tier label', () => {
    const tier = ir.getTiers()[0];
    const embed = ir.buildRewardEmbed('123', tier, 1);
    if (!embed.data.title || !embed.data.title.includes(tier.label)) throw new Error('reward embed missing label');
  });

  // ============ INVITE PANEL: rewards view ============
  test('invite panel: rewards button renders a tier list', () => {
    const U = '910000000000000020';
    const it = mockInteraction({ userId: U, guildId: 'engG_invp', customId: `invpnl_rewards_${U}` });
    return Promise.resolve(invitePanel.handleInviteButton(it)).then(() => {
      const up = it._cap.update;
      if (!up || !up.embeds || !up.embeds[0]) throw new Error('no embed rendered');
      const desc = up.embeds[0].data.description || '';
      if (!/undangan/i.test(desc)) throw new Error('rewards view missing tier text');
    });
  });

  // ============ ONBOARDING ============
  test('onboarding: embed guides newcomers to /daily and /streak', () => {
    const embed = ob.buildOnboardingEmbed({ user: { username: 'Newbie' }, guild: { name: 'EngageGuild' } }, 'EngageGuild');
    const d = embed.data.description || '';
    if (!d.includes('/daily') || !d.includes('/streak')) throw new Error('onboarding should mention /daily and /streak');
    if (!/Selamat datang/i.test(embed.data.title || '')) throw new Error('missing welcome title');
  });
  test('onboarding: sends a DM when enabled (default)', () => {
    const sent = [];
    const member = { user: { username: 'Newbie', bot: false }, guild: { id: 'engG_ob1', name: 'EngageGuild' }, send: async (p) => { sent.push(p); } };
    return Promise.resolve(ob.handleOnboarding(member)).then((ok) => {
      if (!ok || sent.length !== 1 || !sent[0].embeds) throw new Error('expected one onboarding DM');
    });
  });
  test('onboarding: respects the disabled setting', () => {
    D.setSetting('engG_ob2', 'onboarding_enabled', '0');
    const sent = [];
    const member = { user: { username: 'Newbie', bot: false }, guild: { id: 'engG_ob2', name: 'EngageGuild' }, send: async (p) => { sent.push(p); } };
    return Promise.resolve(ob.handleOnboarding(member)).then((ok) => {
      if (ok || sent.length !== 0) throw new Error('disabled onboarding should not DM');
    });
  });

  // ============ DAILY REMINDER TRIGGER (DISABLED) ============
  test('daily reminder: disabled, no reminder sent on valid message', async () => {
    const G = 'engG_daily_rem', U = '910000000000000009';
    D.getOrCreateUser(G, U);
    D.db.prepare('UPDATE users SET lastDaily = ? WHERE userId = ?').run('2030-05-31', U);

    const handleMessageCreate = botRequire('events/messageCreate.js');

    let sentMessage = null;
    const mockChannel = {
      id: 'chan_daily_rem',
      send: async (payload) => {
        sentMessage = payload;
        return { delete: async () => {} };
      }
    };
    const mockGuild = {
      id: G,
      name: 'EngageGuild',
      channels: { cache: new Map() },
      roles: { cache: new Map() }
    };
    const mockRolesCache = new Map();
    mockRolesCache.map = (fn) => Array.from(mockRolesCache.values()).map(fn);
    const mockMember = {
      guild: mockGuild,
      id: U,
      user: { id: U, username: 'Tester', bot: false },
      roles: { cache: mockRolesCache },
      permissions: { has: () => false }
    };
    const mockMentions = {
      users: { size: 0, filter: () => ({ size: 0 }) },
      roles: { size: 0 }
    };

    // 1. Send a spam message
    const msgSpam = {
      author: { id: U, bot: false },
      guild: mockGuild,
      member: mockMember,
      channel: mockChannel,
      content: 'p',
      mentions: mockMentions,
      reply: async () => ({ delete: async () => {} })
    };

    await handleMessageCreate(msgSpam);
    if (sentMessage !== null) {
      throw new Error('daily reminder should not be sent for spam messages');
    }

    // 2. Send a valid message - should still NOT send reminder (feature disabled)
    const msgValid1 = {
      author: { id: U, bot: false },
      guild: mockGuild,
      member: mockMember,
      channel: mockChannel,
      content: 'halo semuanya apa kabar',
      mentions: mockMentions,
      reply: async () => ({ delete: async () => {} })
    };

    await handleMessageCreate(msgValid1);
    if (sentMessage !== null) {
      throw new Error('daily reminder should be disabled and not sent');
    }
  });

  // ============ CONTEXTUAL AUTO-RESPONSE ============
  test('autoResponse: dataset has 1000 general + 150 streak unique responses with {user}', () => {
    const arData = botRequire('data/autoResponses.js');
    if (arData.AUTO_RESPONSES.length !== 1000) throw new Error('expected 1000 general responses');
    if (arData.STREAK_AUTO_RESPONSES.length !== 150) throw new Error('expected 150 streak responses');
    if (new Set(arData.ALL_AUTO_RESPONSES).size !== 1150) throw new Error('expected 1150 unique responses');
    const missing = arData.ALL_AUTO_RESPONSES.filter(s => !s.includes('{user}'));
    if (missing.length !== 0) throw new Error('all responses must contain {user}');
  });

  test('autoResponse: contextual detection handles streak, keywords, day/night, and ignores commands', () => {
    const ar = botRequire('systems/autoResponse.js');
    for (const msg of ['api', 'pi kuh', 'nyalain api', '🔥', 'streak']) {
      const r = ar.detectAutoResponseCategory(msg, { hourWib: 13 });
      if (r.category !== 'streak' || !r.isStreak) throw new Error(`expected streak for "${msg}", got ${r.category}`);
    }
    const kompor = ar.detectAutoResponseCategory('api kompor rumah mati', { hourWib: 13 });
    if (kompor.category === 'streak') throw new Error('unrelated "api kompor" should not trigger streak pool');

    if (ar.detectAutoResponseCategory('ayo mabar rank ml', { hourWib: 14 }).category !== 'mabar') {
      throw new Error('expected mabar category');
    }
    if (ar.detectAutoResponseCategory('laper banget pengen seblak', { hourWib: 14 }).category !== 'makan') {
      throw new Error('expected makan category');
    }
    const dayCats = ar.detectAutoResponseCategory('halo warga apa kabar hari ini', { hourWib: 14 }).category;
    if (!Array.isArray(dayCats) || dayCats.includes('begadang')) {
      throw new Error('daytime general pool must exclude begadang');
    }
    const nightCats = ar.detectAutoResponseCategory('halo warga apa kabar malam ini', { hourWib: 1 }).category;
    if (!Array.isArray(nightCats) || !nightCats.includes('begadang')) {
      throw new Error('nighttime general pool should include begadang');
    }
    if (ar.detectAutoResponseCategory('/profile', { hourWib: 14 }).category !== null) {
      throw new Error('slash-like commands should be ignored');
    }
  });

  test('autoResponse: enforces quiet-server message gap, daily cap, and 48h user cooldown', async () => {
    const ar = botRequire('systems/autoResponse.js');
    const state = botRequire('state.js');
    const G = 'engG_autoResp', U1 = '920000000000000001', U2 = '920000000000000002';
    state.autoResponseState.delete(G);
    D.setSetting(G, 'auto_response_daily_state', '');
    D.setSetting(G, 'auto_response_min_msgs', '10');
    D.setSetting(G, 'auto_response_daily_cap', '1');

    const sentPayloads = [];
    const mkMsg = (userId, content) => ({
      author: { id: userId, bot: false },
      guild: { id: G },
      channel: { id: 'chan_ar', send: async (p) => { sentPayloads.push(p); } },
      content,
    });

    const day1 = Date.UTC(2026, 11, 2, 7, 0, 0); // 14:00 WIB
    // First 9 messages (with randomFn=0 -> targetMsgs=10) must NOT trigger
    for (let i = 0; i < 9; i++) {
      const res = await ar.maybeTriggerAutoResponse(mkMsg(U1, 'halo semua'), {
        nowFn: () => day1 + i * 3600000,
        randomFn: () => 0,
        delayMs: 0,
      });
      if (res.sent || res.reason !== 'min_msgs_not_met') {
        throw new Error(`msg ${i + 1} should be blocked by min_msgs_not_met, got ${res.reason}`);
      }
    }

    // 10th message is "api" -> triggers streak response mentioning U1
    const hit = await ar.maybeTriggerAutoResponse(mkMsg(U1, 'api'), {
      nowFn: () => day1 + 10 * 60000,
      randomFn: () => 0,
      delayMs: 0,
    });
    if (!hit.sent || hit.category !== 'streak' || !hit.text.includes(`<@${U1}>`)) {
      throw new Error(`expected streak trigger mentioning U1, got ${JSON.stringify(hit)}`);
    }
    if (sentPayloads.length !== 1) throw new Error('expected 1 sent payload');

    // Simulate 10 more messages 5 hours later on the same day -> blocked by daily_cap_reached
    for (let i = 0; i < 10; i++) {
      const res = await ar.maybeTriggerAutoResponse(mkMsg(U2, 'pi kuh'), {
        nowFn: () => day1 + 5 * 3600000 + i * 60000,
        randomFn: () => 0,
        delayMs: 0,
      });
      if (res.sent) throw new Error('must not exceed daily cap of 1 per day');
    }

    // Next day (+24h): U1 still blocked by 48h user cooldown
    const day2 = day1 + 24 * 3600000;
    const blockedUser = await ar.maybeTriggerAutoResponse(mkMsg(U1, 'api'), {
      nowFn: () => day2,
      randomFn: () => 0,
      delayMs: 0,
    });
    if (blockedUser.sent || blockedUser.reason !== 'user_cooldown') {
      throw new Error(`expected user_cooldown for U1 on day2, got ${blockedUser.reason}`);
    }

    // Next day (+24h): U2 is NOT on cooldown and passes
    const okU2 = await ar.maybeTriggerAutoResponse(mkMsg(U2, 'api'), {
      nowFn: () => day2 + 60000,
      randomFn: () => 0,
      delayMs: 0,
    });
    if (!okU2.sent || !okU2.text.includes(`<@${U2}>`)) {
      throw new Error(`expected U2 to trigger on day2, got ${JSON.stringify(okU2)}`);
    }
  });
};

