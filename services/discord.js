'use strict';

// Dependencies
const crypto = require('crypto');
const fetch = require('cross-fetch');
const merge = require('lodash.merge');
const qs = require('querystring');
const { Client, Events, GatewayIntentBits, Partials, SlashCommandBuilder, ChannelType } = require('discord.js');

/** @private */
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
/** @private */
const OAUTH_STATE_MAX = 64;
const SYNC_COMMAND_COOLDOWN_MS = 60 * 1000;


// Fabric Types
const Actor = require('@fabric/core/types/actor');
const Service = require('@fabric/core/types/service');

const {
  applyVoiceStateUpdate,
  seedActiveVoiceMember,
  flagsFromVoiceState
} = require('../functions/voiceChannelStats');
const {
  DEFAULT_MEMBER_LIMIT,
  collectionValues,
  serializeChannel,
  serializeMember,
  refreshDiscordCaches,
  buildDiscordGuildCatalog
} = require('../functions/discordCatalog');
const {
  ensureContentMaps,
  foldGuild,
  foldChannel,
  foldUser,
  foldMessageObservation,
  foldCatalog,
  catalogFromContent
} = require('../functions/discordStateAccumulate');
const messageText = require('../functions/messageText');

/**
 * Map discord.js v14 numeric ChannelType values to the legacy string activity
 * contract (`'dm'` / `'text'` / `'news'`). Unknown types pass through.
 * @param {number} channelType
 * @returns {string|number}
 */
function legacyActivityChannelType (channelType) {
  switch (channelType) {
    case ChannelType.DM:
    case ChannelType.GroupDM:
      return 'dm';
    case ChannelType.GuildText:
      return 'text';
    case ChannelType.GuildAnnouncement:
      return 'news';
    case ChannelType.GuildVoice:
      return 'voice';
    case ChannelType.GuildCategory:
      return 'category';
    case ChannelType.GuildForum:
      return 'forum';
    default:
      return channelType;
  }
}

/** Gateway intents used when `settings.intents` is not given; none is privileged. */
const DEFAULT_INTENTS = Object.freeze([
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildMessages,
  GatewayIntentBits.GuildMessageReactions,
  GatewayIntentBits.DirectMessages,
  GatewayIntentBits.DirectMessageReactions,
  GatewayIntentBits.GuildVoiceStates
]);

/** Intents Discord grants only when the bot owner enables them. */
const PRIVILEGED_INTENTS = Object.freeze([
  GatewayIntentBits.GuildMembers,
  GatewayIntentBits.GuildPresences,
  GatewayIntentBits.MessageContent
]);

/**
 * Mentions a send may ping when the payload names none: nobody. User text
 * relayed through the bot can't ping @everyone, a role, or a member unless the
 * caller passes `allowedMentions` on that payload.
 */
const DEFAULT_ALLOWED_MENTIONS = Object.freeze({ parse: [], repliedUser: false });

/**
 * discord.js `GatewayIntentBits` for a settings list of names (`'Guilds'`) or values.
 * Unknown entries are dropped.
 * @param {Array<string|number>} list
 * @returns {number[]}
 */
function intentsFrom (list) {
  if (!Array.isArray(list)) return [];
  const values = list
    .map((entry) => (typeof entry === 'number' ? entry : GatewayIntentBits[entry]))
    .filter((value) => typeof value === 'number' && Object.values(GatewayIntentBits).includes(value));
  return Array.from(new Set(values));
}

/**
 * discord.js `Partials` for a settings list of names (`'Channel'`) or values.
 * Unknown entries are dropped.
 * @param {Array<string|number>} list
 * @returns {number[]}
 */
function partialsFrom (list) {
  if (!Array.isArray(list)) return [];
  const values = list
    .map((entry) => (typeof entry === 'number' ? entry : Partials[entry]))
    // `Partials['0']` is the reverse-mapped name 'User'; only the numeric values are partials.
    .filter((value) => typeof value === 'number' && Object.values(Partials).includes(value));
  return Array.from(new Set(values));
}

/**
 * Positive epoch ms for Activity Stream `object.created`.
 * `Number(null)` / `Number('')` are a finite 0 — same class of bug as Hub/http chat.
 * @param {unknown} value
 * @returns {number}
 */
function positiveCreatedMs (value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : Date.now();
}

/**
 * Discord service for Fabric.
 */
class Discord extends Service {
  constructor (settings = {}) {
    super(settings);

    const defaults = {
      authority: 'localhost:3040',
      token: null,
      channel: null, // default announce / alert channel id
      app: {
        id: null,
        secret: null
      },
      alerts: [],
      scopes: [
        'bot',
        'identify',
        'guilds',
        'guilds.join'
      ],
      // Non-privileged by default. GuildMembers, GuildPresences, and
      // MessageContent must be asked for (and enabled in the Developer Portal).
      intents: DEFAULT_INTENTS.slice(),
      /**
       * When false, skip local !ping/!help/!status/!sync replies so a Fabric
       * consumer can claim DiscordRequest frames without multi-bot collisions.
       */
      autoCommands: true,
      /**
       * Other bots whose messages are emitted as `bot` events: `false` (none),
       * `true` (every bot but this one), or a list of bot user ids. Reading
       * them in servers needs the MessageContent intent.
       */
      bots: false,
      /**
       * When false, people's messages are neither emitted as `activity` nor
       * folded into the catalog (for consumers that only read `bots`).
       */
      messages: true,
      secure: false,
      state: {
        channels: {},
        guilds: {},
        users: {},
        voice: {
          active: {},
          aggregates: {
            channels: {},
            guilds: {}
          }
        }
      }
    };
    this.settings = merge(defaults, settings);
    // lodash.merge arrays by index — caller-supplied lists must replace, not splice.
    if (Array.isArray(settings.intents)) this.settings.intents = settings.intents.slice();
    if (Array.isArray(settings.scopes)) this.settings.scopes = settings.scopes.slice();
    if (Array.isArray(settings.alerts)) this.settings.alerts = settings.alerts.slice();
    if (Array.isArray(settings.partials)) this.settings.partials = settings.partials.slice();
    if (Array.isArray(settings.bots)) this.settings.bots = settings.bots.map(String);
    if (this.settings.token != null) {
      const trimmed = String(this.settings.token).trim();
      this.settings.token = trimmed || null;
    }
    if (this.settings.channel != null) {
      const trimmed = String(this.settings.channel).trim();
      this.settings.channel = trimmed || null;
    }
    if (this.settings.app && typeof this.settings.app === 'object') {
      if (this.settings.app.id != null) {
        const trimmed = String(this.settings.app.id).trim();
        this.settings.app.id = trimmed || null;
      }
      if (this.settings.app.secret != null) {
        const trimmed = String(this.settings.app.secret).trim();
        this.settings.app.secret = trimmed || null;
      }
    }

    this.slashCommands = {
      'activate': {
        data: new SlashCommandBuilder().setName('activate').setDescription('Enables the bot in the current channel.'),
        async execute (interaction) {
          await interaction.reply('Enabling...');
        }
      }
    };

    this._onClientError = (error) => { this.emit('error', error); };
    this._onVoiceStateUpdate = (oldState, newState) => {
      this._handleVoiceStateUpdate(oldState, newState).catch((err) => {
        this.emit('error', err);
      });
    };
    this._onClientMessage = (message) => {
      this._handleClientMessage(message).catch((err) => {
        this.emit('error', err);
      });
    };
    this._lastCommandSyncAt = 0;
    this._onClientReady = this._onClientReady.bind(this);
    this._clientDestroyed = false;
    this._voiceCommitTimer = null;
    this._catalogCommitTimer = null;
    this._oauthStates = new Map();

    // discord.js Client — intents only (token via login()).
    this.client = this._createClient();

    // Fabric State
    this._state = {
      status: 'STOPPED',
      guilds: {},
      content: this.settings.state
    };
    ensureContentMaps(this._state.content);

    return this;
  }

  get channels () {
    ensureContentMaps(this._state.content);
    return Object.values(this._state.content.channels);
  }

  get guilds () {
    ensureContentMaps(this._state.content);
    return Object.values(this._state.content.guilds);
  }

  get users () {
    ensureContentMaps(this._state.content);
    return Object.values(this._state.content.users);
  }

  /** @returns {Object} Live voice occupancy plus per-channel/guild aggregates (joins, leaves, peaks, totalMemberMs). */
  get voice () {
    return this._ensureVoiceState();
  }

  /** @returns {boolean} True when the discord.js Client is logged in and ready. */
  get botReady () {
    return !!(this.client && (typeof this.client.isReady !== 'function' || this.client.isReady()));
  }

  get routes () {
    return [{
      handler: this._handleOAuthCallback.bind(this),
      method: 'GET',
      path: '/services/discord/authorize'
    }];
  }

  async alert (msg) {
    this.emit('debug', 'Alerting Discord…');
    const channelId = String(this.settings.channel || '').trim();
    if (!channelId) {
      this.emit('warning', 'Discord alert skipped: no settings.channel');
      return null;
    }
    try {
      return await this.postToChannel(channelId, msg);
    } catch (exception) {
      this.emit('error', `Discord alert failed: ${exception}`);
      return null;
    }
  }

  /**
   * Post to a guild/DM channel. Accepts a string, or a discord.js message
   * payload (`{ content, embeds, … }`) so consumers can mirror webhook embeds.
   * @param {string} channelID
   * @param {string|object} msg
   * @returns {Promise<object|null>}
   */
  async postToChannel (channelID, msg) {
    const id = String(channelID || '').trim();
    if (!id) throw new Error('Discord channel id required');
    if (!this.client || !this.client.isReady || !this.client.isReady()) {
      throw new Error('Discord client is not ready');
    }
    const channel = await this.client.channels.fetch(id);
    if (!channel || typeof channel.send !== 'function') {
      throw new Error(`Discord channel not sendable: ${id}`);
    }
    const payload = (typeof msg === 'string')
      ? { content: msg }
      : (msg && typeof msg === 'object' ? msg : { content: String(msg) });
    return channel.send(payload);
  }

  /** @deprecated Prefer {@link postToChannel} */
  async _sendToChannel (channelID, msg) {
    return this.postToChannel(channelID, msg);
  }

  /**
   * Post using the configured default channel (`settings.channel`).
   * @param {string|object} msg
   */
  async post (msg) {
    const channelId = String(this.settings.channel || '').trim();
    if (!channelId) throw new Error('Discord settings.channel required for post()');
    return this.postToChannel(channelId, msg);
  }

  /**
   * Direct message one user. Accepts a string or a discord.js message payload.
   * discord.js errors pass through unchanged (code 50007: the user does not
   * accept DMs from this bot), so callers can tell the person.
   * @param {string} userID
   * @param {string|object} msg
   * @returns {Promise<object>} The sent message.
   */
  async sendDirect (userID, msg) {
    const id = String(userID || '').trim();
    if (!id) throw new Error('Discord user id required');
    if (!this.client || !this.client.isReady || !this.client.isReady()) {
      throw new Error('Discord client is not ready');
    }
    const user = await this.client.users.fetch(id);
    const payload = (typeof msg === 'string')
      ? { content: msg }
      : (msg && typeof msg === 'object' ? msg : { content: String(msg) });
    return user.send(payload);
  }

  _createClient () {
    const options = {
      intents: intentsFrom(this.settings.intents),
      allowedMentions: Object.assign({}, DEFAULT_ALLOWED_MENTIONS, { parse: [] })
    };
    const partials = partialsFrom(this.settings.partials);
    if (partials.length) options.partials = partials;
    return new Client(options);
  }

  _attachClientListeners () {
    this.client.on('error', this._onClientError);
    this.client.once(Events.ClientReady, this._onClientReady);
    this.client.on('voiceStateUpdate', this._onVoiceStateUpdate);
    this.client.on('messageCreate', this._onClientMessage);
  }

  _detachClientListeners () {
    if (!this.client) return;
    this.client.removeListener('error', this._onClientError);
    this.client.removeListener(Events.ClientReady, this._onClientReady);
    this.client.removeListener('voiceStateUpdate', this._onVoiceStateUpdate);
    this.client.removeListener('messageCreate', this._onClientMessage);
  }

  async _onClientReady () {
    try {
      await this.sync();
      await this._seedActiveVoiceFromGuilds();
      this._state.status = 'READY';
      this.emit('ready');
    } catch (err) {
      this.emit('error', err);
    }
  }

  async start () {
    // Bot mode: fail closed before wiring the Discord client when no token is configured.
    // Webhook-only consumers should not call start().
    const token = String(this.settings.token || '').trim();
    if (!token) {
      let hint = 'https://discord.com/developers/applications';
      try {
        if (this.settings.app && this.settings.app.id) {
          hint = this.generateApplicationLink();
        }
      } catch (_) {
        // ignore link generation failures; token absence is the security gate
      }
      throw new Error(`Discord token not provided.  Please visit ${hint} to generate a token.`);
    }
    this.settings.token = token;

    if (!this.client || this._clientDestroyed) {
      this.client = this._createClient();
      this._clientDestroyed = false;
    }

    this._detachClientListeners();
    this._attachClientListeners();

    try {
      await this.client.login(token);
    } catch (exception) {
      this.emit('error', `Discord Internal Exception (DIE): ${exception}`);
      throw exception;
    }
    this.emit('log', 'Discord client started.');
    void this.syncGuilds().catch((err) => this.emit('error', err));
    return this;
  }

  async stop () {
    this._state.status = 'STOPPING';
    const pendingVoice = !!this._voiceCommitTimer;
    const pendingCatalog = !!this._catalogCommitTimer;
    this._clearVoiceCommitTimer();
    this._clearCatalogCommitTimer();
    if (pendingVoice || pendingCatalog) {
      try { await this.commit(); } catch (err) { this.emit('error', err); }
    }
    this._detachClientListeners();
    try {
      if (this.client && typeof this.client.destroy === 'function') {
        await this.client.destroy();
      }
    } catch (err) {
      this.emit('error', err);
    }
    this._clientDestroyed = true;
    this._state.status = 'STOPPED';
    this.emit('stopped');
    return this;
  }

  _watchesBot (authorId) {
    const bots = this.settings.bots;
    const self = this.client && this.client.user ? String(this.client.user.id) : null;
    if (!bots || !authorId || authorId === self) return false;
    return bots === true || (Array.isArray(bots) && bots.includes(authorId));
  }

  /**
   * A message from a watched bot (`settings.bots`): emit `bot` with what a
   * reader sees in it. Never folded into the catalog or answered.
   * @param {Object} message discord.js Message
   * @private
   */
  _handleBotMessage (message) {
    const authorId = message.author && message.author.id != null ? String(message.author.id) : null;
    if (!this._watchesBot(authorId)) return;
    const member = message.member;
    this.emit('bot', {
      id: message.id != null ? String(message.id) : null,
      guildId: message.guildId != null ? String(message.guildId) : null,
      channelId: message.channelId != null
        ? String(message.channelId)
        : (message.channel && message.channel.id != null ? String(message.channel.id) : null),
      authorId,
      authorName: (member && (member.nickname || member.displayName)) || message.author.globalName || message.author.username || null,
      created: positiveCreatedMs(message.createdTimestamp),
      lines: messageText(message)
    });
  }

  async _handleClientMessage (message) {
    if (message.author.bot) return this._handleBotMessage(message);
    if (this.settings.messages === false) return;

    const now = (new Date()).toISOString();
    const isDm = message.channel.type === ChannelType.DM;
    // Do not write bodies or usernames at default log verbosity (DMs or guild).
    this.emit('debug', `${now} discord ${isDm ? 'dm' : 'message'} from ${message.author.id} (${String(message.content || '').length} chars)`);

    // Accumulate author / channel / guild ids into durable service state.
    try {
      const guildId = message.guildId != null
        ? String(message.guildId)
        : (message.guild && message.guild.id != null ? String(message.guild.id) : null);
      foldMessageObservation(this._state.content, {
        guildId,
        guildName: message.guild && message.guild.name ? String(message.guild.name) : undefined,
        channelId: message.channel && message.channel.id != null ? String(message.channel.id) : null,
        channelName: message.channel && message.channel.name != null ? String(message.channel.name) : undefined,
        channelType: message.channel && message.channel.type != null ? message.channel.type : undefined,
        authorId: message.author && message.author.id != null ? String(message.author.id) : null,
        authorUsername: message.author && message.author.username != null
          ? String(message.author.username)
          : undefined,
        bot: !!(message.author && message.author.bot),
        observedAt: now
      });
      this._scheduleCatalogCommit();
    } catch (err) {
      this.emit('error', err);
    }

    // ## Fabric API
    // Interact with the Fabric network using a local, message-based API.
    // Activity Stream
    const actor = new Actor({ name: `discord/users/${message.author.id}` });
    const target = new Actor({ name: `discord/channels/${message.channel.id}` });

    // Sensemaker / GoonCitizen expect legacy strings (`'dm'` / `'text'`), not
    // discord.js v14 numeric ChannelType values (DM === 1, GuildText === 0).
    const targetType = legacyActivityChannelType(message.channel.type);

    // Standard Activity Object (emit before local commands so coordinators can claim).
    this.emit('activity', {
      type: 'DiscordMessage',
      actor: {
        id: actor.id,
        username: message.author.username,
        ref: message.author.id // TODO: change name to "upstream ID" (UID)?
      },
      object: {
        id: message.id,
        content: message.content,
        created: positiveCreatedMs(message.createdTimestamp)
      },
      target: {
        id: target.id,
        name: message.channel.name, // is undefined in case of DM
        guildId: message.guildId || null,
        type: targetType,
        ref: message.channel.id // TODO: change name to "upstream ID" (UID)?
      }
    });

    // Standalone Commands — optional; disable when Fabric claim coordination owns replies.
    if (this.settings.autoCommands === false) return;

    // Guild text is empty unless MessageContent is enabled. The default intent
    // list stays non-privileged, so these commands run in DMs and only in
    // guilds when that intent was asked for.
    const intents = intentsFrom(this.settings.intents);
    const channelType = message.channel && message.channel.type;
    const guildMessage = message.guildId != null
      || channelType === ChannelType.GuildText
      || channelType === ChannelType.GuildAnnouncement;
    if (guildMessage && !intents.includes(GatewayIntentBits.MessageContent)) return;

    if (message.content === '!ping') {
      return message.channel.send(`Pong!  Received your ping at ${now}.`);
    }

    if (message.content === '!help') {
      return message.channel.send('I am a bot!  I can help you with things.');
    }

    if (message.content === '!status') {
      return message.channel.send('I am alive and well!');
    }

    if (message.content === '!sync') {
      const at = Date.now();
      if (at - this._lastCommandSyncAt < SYNC_COMMAND_COOLDOWN_MS) {
        return message.channel.send('Synced recently; try again later.');
      }
      this._lastCommandSyncAt = at;
      await this.sync();
      return message.channel.send('Synced.');
    }
  }

  _pruneOAuthStates (now = Date.now()) {
    for (const [token, createdAt] of this._oauthStates) {
      if (now - createdAt > OAUTH_STATE_TTL_MS) this._oauthStates.delete(token);
    }
    while (this._oauthStates.size >= OAUTH_STATE_MAX) {
      const oldest = this._oauthStates.keys().next().value;
      this._oauthStates.delete(oldest);
    }
  }

  _rememberOAuthState (token) {
    this._pruneOAuthStates();
    this._oauthStates.set(token, Date.now());
    return token;
  }

  _consumeOAuthState (token) {
    if (!token || typeof token !== 'string') return false;
    this._pruneOAuthStates();
    const createdAt = this._oauthStates.get(token);
    if (createdAt == null) return false;
    this._oauthStates.delete(token);
    return Date.now() - createdAt <= OAUTH_STATE_TTL_MS;
  }

  async _handleOAuthCallback (req, res) {
    const query = (req && req.query) || {};
    const state = typeof query.state === 'string' ? query.state.trim() : '';
    const validState = this._consumeOAuthState(state);
    // Fail closed: CSRF `state` is required; code exchange is still not implemented.
    const payload = {
      status: 'error',
      message: validState
        ? 'Discord OAuth callback is not implemented'
        : 'Discord OAuth callback rejected (missing or invalid state)'
    };
    const code = validState ? 501 : 400;
    if (res && typeof res.status === 'function') {
      if (typeof res.json === 'function') return res.status(code).json(payload);
      return res.status(code).send(payload.message);
    }
    if (res && typeof res.send === 'function') return res.send(payload.message);
  }

  _ensureVoiceState () {
    const c = this._state.content;
    if (!c.voice) {
      c.voice = {
        active: {},
        aggregates: { channels: {}, guilds: {} }
      };
    }
    if (!c.voice.active) c.voice.active = {};
    if (!c.voice.aggregates) c.voice.aggregates = { channels: {}, guilds: {} };
    if (!c.voice.aggregates.channels) c.voice.aggregates.channels = {};
    if (!c.voice.aggregates.guilds) c.voice.aggregates.guilds = {};
    return c.voice;
  }

  async _seedActiveVoiceFromGuilds () {
    const voice = this._ensureVoiceState();
    const now = Date.now();
    for (const guild of this.client.guilds.cache.values()) {
      for (const vs of guild.voiceStates.cache.values()) {
        if (!vs.channelId) continue;
        const ch = guild.channels.cache.get(vs.channelId);
        const slice = {
          channelId: vs.channelId,
          guildId: guild.id,
          userId: vs.id,
          flags: flagsFromVoiceState(vs)
        };
        seedActiveVoiceMember(voice, slice, now, ch?.name ?? null);
      }
    }
    await this.commit();
    this.emit('log', 'Seeded active voice channels from cache.');
    return this;
  }

  async _handleVoiceStateUpdate (oldState, newState) {
    const voice = this._ensureVoiceState();
    const now = Date.now();
    const userId = newState.id;
    const newChannelId = newState.channelId;
    const channelName = newChannelId
      ? (newState.guild.channels.cache.get(newChannelId)?.name ?? newState.channel?.name ?? null)
      : null;

    const oldSlice = {
      channelId: oldState.channelId,
      guildId: oldState.guild.id,
      userId,
      flags: flagsFromVoiceState(oldState)
    };
    const newSlice = {
      channelId: newState.channelId,
      guildId: newState.guild.id,
      userId,
      flags: flagsFromVoiceState(newState)
    };

    const result = applyVoiceStateUpdate(voice, oldSlice, newSlice, now, channelName);
    if (!result.changed) return;

    this.emit('voice', {
      guildId: newSlice.guildId,
      userId,
      oldChannelId: oldSlice.channelId,
      newChannelId: newSlice.channelId,
      kind: result.kind,
      channelName,
      flags: newSlice.flags,
      oldFlags: oldSlice.flags
    });

    // Session join/leave/move persists immediately. Mute/deafen/stream flags
    // are high-frequency; coalesce those commits so busy guilds do not write
    // full state on every toggle.
    if (result.kind === 'session') {
      await this._flushVoiceCommit();
    } else {
      this._scheduleVoiceCommit();
    }
  }

  _clearVoiceCommitTimer () {
    if (!this._voiceCommitTimer) return;
    clearTimeout(this._voiceCommitTimer);
    this._voiceCommitTimer = null;
  }

  _scheduleVoiceCommit (delay = 5000) {
    if (this._voiceCommitTimer) return;
    this._voiceCommitTimer = setTimeout(() => {
      this._voiceCommitTimer = null;
      Promise.resolve(this.commit()).catch((exception) => {
        this.emit('error', `Discord voice commit failed: ${exception}`);
      });
    }, delay);
    if (typeof this._voiceCommitTimer.unref === 'function') this._voiceCommitTimer.unref();
  }

  async _flushVoiceCommit () {
    this._clearVoiceCommitTimer();
    await this.commit();
  }

  _clearCatalogCommitTimer () {
    if (!this._catalogCommitTimer) return;
    clearTimeout(this._catalogCommitTimer);
    this._catalogCommitTimer = null;
  }

  _scheduleCatalogCommit (delay = 2000) {
    if (this._catalogCommitTimer) return;
    this._catalogCommitTimer = setTimeout(() => {
      this._catalogCommitTimer = null;
      Promise.resolve(this.commit()).catch((exception) => {
        this.emit('error', `Discord catalog commit failed: ${exception}`);
      });
    }, delay);
    if (typeof this._catalogCommitTimer.unref === 'function') this._catalogCommitTimer.unref();
  }

  async _flushCatalogCommit () {
    this._clearCatalogCommitTimer();
    await this.commit();
  }

  /**
   * Runtime identity chips for catalog / HTTP consumers (no secrets).
   * @returns {{ botReady: boolean, botUser: string|null, botUserId: string|null, appId: string|null }}
   */
  runtimeIdentity () {
    const user = this.client && this.client.user ? this.client.user : null;
    const appId = this.settings.app && this.settings.app.id
      ? String(this.settings.app.id)
      : null;
    return {
      botReady: this.botReady,
      botUser: user
        ? String(user.tag || user.username || '')
        : null,
      botUserId: user && user.id != null ? String(user.id) : null,
      appId
    };
  }

  /**
   * Admin / UI voice snapshot (Sensemaker `GET /services/discord/voice` shape).
   * @returns {object}
   */
  getVoiceSnapshot () {
    const id = this.runtimeIdentity();
    return {
      voice: this.voice,
      botTag: id.botUser,
      botId: id.botUserId,
      fetchedAt: Date.now()
    };
  }

  /**
   * Join a voice channel receive-only (muted, not deaf). Fills
   * `adapterCreator` from the guild cache. Apps mix and persist; this
   * package owns the join. Does not capture Go Live / screenshare RTP.
   * @param {Object} input
   * @param {string} input.guildId
   * @param {string} input.channelId
   * @param {Function} [input.adapterCreator]
   * @param {number} [input.timeoutMs]
   * @returns {Promise<Object>}
   */
  async joinVoiceReceive (input = {}) {
    const guildId = String(input.guildId || '');
    const channelId = String(input.channelId || '');
    const cache = this.client && this.client.guilds && this.client.guilds.cache;
    const guild = cache && typeof cache.get === 'function' ? cache.get(guildId) : null;
    const adapterCreator = typeof input.adapterCreator === 'function'
      ? input.adapterCreator
      : (guild && guild.voiceAdapterCreator);
    return this.constructor.voiceReceive.joinVoiceReceive({
      guildId,
      channelId,
      adapterCreator,
      timeoutMs: input.timeoutMs
    });
  }

  /**
   * Subscribe to one speaker as s16le stereo PCM at 48 kHz.
   * @param {Object} connection
   * @param {string} userId
   * @returns {stream.Readable}
   */
  subscribeVoiceReceive (connection, userId) {
    return this.constructor.voiceReceive.subscribeVoiceReceive(connection, userId);
  }

  /**
   * Destroy a receive connection. Safe when `connection` is missing.
   * @param {Object} [connection]
   */
  leaveVoiceReceive (connection) {
    return this.constructor.voiceReceive.leaveVoiceReceive(connection);
  }

  /**
   * Refresh discord.js caches (bounded member list). Does not commit.
   * @param {Object} [opts]
   * @param {number} [opts.memberLimit]
   * @returns {Promise<object>}
   */
  async refreshCaches (opts = {}) {
    return refreshDiscordCaches(this.client, opts);
  }

  /**
   * Build a live catalog from the discord.js Client (GoonCitizen fold shape).
   * @param {Object} [opts]
   * @param {boolean} [opts.refresh]
   * @param {number} [opts.memberLimit]
   * @param {string|null} [opts.selectedChannelId]
   * @param {boolean} [opts.persist] fold into `_state.content` (default true)
   * @returns {Promise<object>}
   */
  async buildCatalog (opts = {}) {
    const identity = this.runtimeIdentity();
    let sync = null;
    if (opts.refresh !== false && this.botReady) {
      try {
        sync = await this.refreshCaches({ memberLimit: opts.memberLimit });
      } catch (e) {
        sync = {
          ok: false,
          error: e && e.message ? e.message : String(e),
          errors: [{ scope: 'refresh', message: e && e.message ? e.message : String(e) }]
        };
      }
    }
    const selectedChannelId = opts.selectedChannelId != null
      ? opts.selectedChannelId
      : this.settings.channel;
    const catalog = buildDiscordGuildCatalog(this.client, {
      botReady: identity.botReady,
      botUser: identity.botUser,
      botUserId: identity.botUserId,
      appId: identity.appId,
      selectedChannelId,
      sync,
      memberLimit: opts.memberLimit != null ? opts.memberLimit : DEFAULT_MEMBER_LIMIT
    });
    if (opts.persist !== false && catalog.guilds && catalog.guilds.length) {
      foldCatalog(this._state.content, catalog);
      await this._flushCatalogCommit();
    }
    return catalog;
  }

  /**
   * Catalog for consumers: live client when ready, else accumulated state.
   * @param {Object} [opts]
   * @param {boolean} [opts.live] force live build (default: when botReady)
   * @param {boolean} [opts.refresh]
   * @param {number} [opts.memberLimit]
   * @param {boolean} [opts.persist]
   * @returns {Promise<object>}
   */
  async toCatalog (opts = {}) {
    const wantLive = opts.live === true || (opts.live !== false && this.botReady);
    if (wantLive) {
      return this.buildCatalog(opts);
    }
    const identity = this.runtimeIdentity();
    return catalogFromContent(this._state.content, {
      botReady: identity.botReady,
      botUser: identity.botUser,
      botUserId: identity.botUserId,
      appId: identity.appId,
      selectedChannelId: opts.selectedChannelId != null
        ? opts.selectedChannelId
        : this.settings.channel,
      error: identity.botReady ? null : 'bot_not_ready'
    });
  }

  /**
   * Plain guild list for HTTP (Sensemaker list_guilds shape).
   * @returns {Array<object>}
   */
  listGuildSummaries () {
    ensureContentMaps(this._state.content);
    const fromState = Object.values(this._state.content.guilds);
    if (fromState.length) {
      return fromState.map((g) => ({
        id: g.id,
        name: g.name,
        icon: g.icon || null,
        memberCount: g.memberCount != null ? g.memberCount : null,
        approximateMemberCount: g.memberCount != null ? g.memberCount : null
      }));
    }
    if (!this.client || !this.client.guilds) return [];
    return collectionValues(this.client.guilds).map((g) => ({
      id: String(g.id),
      name: String(g.name || g.id),
      icon: g.icon != null ? String(g.icon) : null,
      memberCount: Number.isFinite(Number(g.memberCount)) ? Number(g.memberCount) : null,
      approximateMemberCount: g.approximateMemberCount != null
        ? Number(g.approximateMemberCount)
        : null
    }));
  }

  /**
   * Plain user list for HTTP (Sensemaker list_users shape).
   * @returns {Array<object>}
   */
  listUserSummaries () {
    ensureContentMaps(this._state.content);
    const fromState = Object.values(this._state.content.users);
    if (fromState.length) {
      return fromState.map((u) => ({
        id: u.id,
        username: u.username,
        displayName: u.displayName || u.username,
        bot: u.bot === true,
        discriminator: u.discriminator != null ? String(u.discriminator) : undefined,
        tag: u.tag != null ? String(u.tag) : undefined
      }));
    }
    if (!this.client || !this.client.users) return [];
    return collectionValues(this.client.users).map((u) => ({
      id: String(u.id),
      username: String(u.username || u.id),
      discriminator: u.discriminator != null ? String(u.discriminator) : undefined,
      tag: u.tag != null ? String(u.tag) : undefined,
      bot: u.bot === true
    }));
  }

  async exchangeCodeForToken (code) {
    const scheme = this.settings.secure ? 'https' : 'http';
    const params = {
      client_id: this.settings.app.id,
      client_secret: this.settings.app.secret,
      code: code,
      grant_type: 'authorization_code',
      scope: 'identify',
      redirect_uri: `${scheme}://${this.settings.authority}/services/discord/authorize`
    };

    let response;
    try {
      response = await fetch('https://discord.com/api/oauth2/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: qs.encode(params)
      });
    } catch (exception) {
      this.emit('error', `Could not fetch Discord OAuth token: ${exception}`);
      throw exception;
    }
    if (!response || !response.ok) {
      const status = response ? response.status : 'no-response';
      throw new Error(`Discord OAuth token exchange failed (${status})`);
    }
    return response.json();
  }

  async getTokenUser (token) {
    let response;
    try {
      response = await fetch('https://discord.com/api/oauth2/@me', {
        headers: {
          Authorization: `Bearer ${token}`
        }
      });
    } catch (exception) {
      this.emit('error', `Could not fetch Discord OAuth user: ${exception}`);
      throw exception;
    }
    if (!response || !response.ok) {
      const status = response ? response.status : 'no-response';
      throw new Error(`Discord OAuth user lookup failed (${status})`);
    }
    const body = await response.json();
    return body && body.user ? body.user : null;
  }

  async sync () {
    this.emit('log', 'Syncing Discord service...');
    await this.buildCatalog({ refresh: true, persist: true });
    return this;
  }

  async syncAllChannels () {
    ensureContentMaps(this._state.content);
    const channels = await this._listChannels();
    for (let i = 0; i < channels.length; i++) {
      const channel = channels[i];
      const snap = serializeChannel(channel);
      if (!snap) continue;
      let members = [];
      try {
        members = (await this.listChannelMembers(channel.id))
          .map(serializeMember)
          .filter(Boolean);
      } catch (err) {
        this.emit('debug', `Discord channel ${channel.id} member list failed: ${err}`);
      }
      foldChannel(this._state.content, Object.assign({}, snap, { members }));
      for (const m of members) foldUser(this._state.content, m);
      this.emit('debug', `Discord channel ${channel.id} has ${members.length} members.`);
    }
    await this._flushCatalogCommit();
    return this;
  }

  async syncGuilds () {
    ensureContentMaps(this._state.content);
    const guilds = await this._listGuilds();
    for (let i = 0; i < guilds.length; i++) {
      foldGuild(this._state.content, guilds[i], { memberLimit: DEFAULT_MEMBER_LIMIT });
    }
    await this._flushCatalogCommit();
    return this;
  }

  async _listChannels () {
    const channels = [];
    const guilds = await this._listGuilds();
    for (let i = 0; i < guilds.length; i++) {
      const guild = guilds[i];
      const these = guild.channels.cache.map(channel => channel);
      channels.push(...these);
    }
    return channels;
  }

  async _listGuilds () {
    return this.client.guilds.cache.map(guild => guild);
  }

  async _listGuildMembers (guildID) {
    return this.listGuildMembers(guildID);
  }

  async listGuildMembers (guildID) {
    const guild = await this.client.guilds.fetch(guildID);
    // discord.js v14: members is a GuildMemberManager — use .cache
    return Array.from(guild.members.cache.values());
  }

  async listChannelMembers (channelID) {
    let channel;
    try {
      channel = await this.client.channels.fetch(channelID);
    } catch (error) {
      this.emit('error', `Could not fetch Discord channel: ${error}`);
      throw error;
    }
    if (!channel) throw new Error('Channel not found.');
    if (!channel.members || typeof channel.members.values !== 'function') {
      // Text channels may not expose a member collection the same way as voice.
      return [];
    }
    return Array.from(channel.members.values());
  }

  generateApplicationLink () {
    const params = qs.encode({
      client_id: this.settings.app.id,
      permissions: 0,
      scope: this.settings.scopes.join(' ')
    });

    return `https://discord.com/api/oauth2/authorize?${params}`;
  }

  generateAuthorizeLink () {
    const scheme = this.settings.secure ? 'https' : 'http';
    const state = this._rememberOAuthState(crypto.randomBytes(32).toString('hex'));
    const params = qs.encode({
      client_id: this.settings.app.id,
      permissions: 0,
      redirect_uri: `${scheme}://${this.settings.authority}/services/discord/authorize`,
      scope: ['identify'].join(' '),
      response_type: 'code',
      state
    });

    return `https://discord.com/oauth2/authorize?${params}`;
  }
}

Discord.legacyActivityChannelType = legacyActivityChannelType;
Discord.partialsFrom = partialsFrom;
Discord.intentsFrom = intentsFrom;
Discord.DEFAULT_INTENTS = DEFAULT_INTENTS;
Discord.PRIVILEGED_INTENTS = PRIVILEGED_INTENTS;
Discord.DEFAULT_ALLOWED_MENTIONS = DEFAULT_ALLOWED_MENTIONS;
Discord.positiveCreatedMs = positiveCreatedMs;
Discord.catalog = require('../functions/discordCatalog');
Discord.stateAccumulate = require('../functions/discordStateAccumulate');
Discord.voiceReceive = require('../functions/voiceReceive');

module.exports = Discord;
