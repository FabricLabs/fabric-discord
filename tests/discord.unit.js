'use strict';

const assert = require('assert');
const Discord = require('../services/discord');

describe('Discord', function () {
  this.timeout(10000);
  describe('@fabric/discord', function () {
    it('should be instantiable', async function () {
      assert.strictEqual(typeof Discord, 'function');
      const discord = new Discord();
      assert.ok(discord instanceof Discord);
      assert.ok(Array.isArray(discord.channels));
      assert.ok(discord.voice && discord.voice.aggregates);
      if (discord.client && typeof discord.client.destroy === 'function') {
        await discord.client.destroy();
      }
    });

    it('replaces caller-supplied intents instead of merging by index', async function () {
      const { GatewayIntentBits } = require('discord.js');
      const discord = new Discord({
        intents: [GatewayIntentBits.Guilds],
        alerts: ['only-this']
      });
      assert.deepStrictEqual(discord.settings.intents, [GatewayIntentBits.Guilds]);
      assert.deepStrictEqual(discord.settings.alerts, ['only-this']);
      if (discord.client && typeof discord.client.destroy === 'function') {
        await discord.client.destroy();
      }
    });

    it('asks for no privileged intent and pings nobody by default', async function () {
      const { GatewayIntentBits } = require('discord.js');
      const discord = new Discord();
      for (const bit of Discord.PRIVILEGED_INTENTS) assert.ok(!discord.settings.intents.includes(bit));
      const client = discord._createClient();
      assert.deepStrictEqual(client.options.allowedMentions, { parse: [], repliedUser: false });
      await client.destroy();
      const named = new Discord({ intents: ['Guilds', 'MessageContent', 'Nope'] })._createClient();
      assert.strictEqual(named.options.intents.has(GatewayIntentBits.MessageContent), true);
      assert.strictEqual(named.options.intents.has(GatewayIntentBits.GuildMembers), false);
      await named.destroy();
    });

    it('passes partials to the discord.js client by name', async function () {
      const { Partials } = require('discord.js');
      assert.deepStrictEqual(Discord.partialsFrom(['Channel', 'Nope', Partials.Message, 'Channel']), [Partials.Channel, Partials.Message]);
      assert.deepStrictEqual(Discord.partialsFrom(undefined), []);
      assert.deepStrictEqual(Discord.partialsFrom(['0', String(Partials.Channel)]), []);
      const discord = new Discord({ partials: ['Channel'] });
      const client = discord._createClient();
      assert.ok(client.options.partials.includes(Partials.Channel));
      await client.destroy();
      const plain = new Discord()._createClient();
      assert.ok(!(plain.options.partials || []).includes(Partials.Channel));
      await plain.destroy();
    });

    it('sends direct messages and passes discord.js refusals through', async function () {
      const discord = new Discord();
      const sent = [];
      let ready = false;
      discord.client = {
        isReady: () => ready,
        users: {
          fetch: async (id) => ({
            send: async (payload) => {
              if (id === 'closed') throw Object.assign(new Error('Cannot send messages to this user'), { code: 50007 });
              sent.push({ id, payload });
              return { id: 'm1' };
            }
          })
        }
      };
      await assert.rejects(discord.sendDirect('u1', 'hi'), /not ready/);
      ready = true;
      await assert.rejects(discord.sendDirect('', 'hi'), /user id required/);
      assert.deepStrictEqual(await discord.sendDirect('u1', 'hi'), { id: 'm1' });
      await discord.sendDirect('u2', { content: 'card', components: [] });
      assert.deepStrictEqual(sent, [
        { id: 'u1', payload: { content: 'hi' } },
        { id: 'u2', payload: { content: 'card', components: [] } }
      ]);
      await assert.rejects(discord.sendDirect('closed', 'hi'), (error) => error.code === 50007);
    });

    it('joins OAuth scopes with spaces', async function () {
      const discord = new Discord({ app: { id: '123' }, authority: 'localhost:3040' });
      const authorize = new URL(discord.generateAuthorizeLink());
      assert.strictEqual(authorize.searchParams.get('scope'), 'identify');
      const application = new URL(discord.generateApplicationLink());
      assert.ok(application.searchParams.get('scope').includes(' '));
      assert.ok(!application.searchParams.get('scope').includes(','));
      if (discord.client && typeof discord.client.destroy === 'function') {
        await discord.client.destroy();
      }
    });

    it('maps discord.js ChannelType numbers to the legacy activity strings', function () {
      const { ChannelType } = require('discord.js');
      const map = Discord.legacyActivityChannelType;
      assert.strictEqual(map(ChannelType.DM), 'dm');
      assert.strictEqual(map(ChannelType.GroupDM), 'dm');
      assert.strictEqual(map(ChannelType.GuildText), 'text');
      assert.strictEqual(map(ChannelType.GuildAnnouncement), 'news');
      assert.strictEqual(map(ChannelType.GuildVoice), 'voice');
      assert.strictEqual(map(ChannelType.GuildCategory), 'category');
      assert.strictEqual(map(ChannelType.GuildForum), 'forum');
      assert.strictEqual(map(99), 99);
    });

    it('commits voice session transitions immediately and defers flag toggles', async function () {
      const discord = new Discord();
      let commits = 0;
      const voices = [];
      discord.commit = async function () { commits += 1; };
      discord.on('voice', (event) => voices.push(event));
      const guild = { id: 'g1', channels: { cache: { get: () => ({ name: 'A' }) } } };
      const none = { id: 'u1', channelId: null, guild };
      const inChannel = {
        id: 'u1',
        channelId: 'c1',
        guild,
        channel: { name: 'A' },
        selfMute: false,
        selfDeaf: false,
        streaming: false,
        selfVideo: false
      };
      await discord._handleVoiceStateUpdate(none, inChannel);
      assert.strictEqual(commits, 1);
      assert.strictEqual(voices[0].kind, 'session');
      assert.strictEqual(voices[0].flags.streaming, false);
      assert.strictEqual(voices[0].flags.selfVideo, false);
      assert.strictEqual(voices[0].flags.selfMute, false);
      await discord._handleVoiceStateUpdate(inChannel, { ...inChannel, selfMute: true, streaming: true, selfVideo: true });
      assert.strictEqual(commits, 1);
      assert.ok(discord._voiceCommitTimer);
      assert.strictEqual(voices[1].kind, 'flags');
      assert.strictEqual(voices[1].flags.streaming, true);
      assert.strictEqual(voices[1].flags.selfVideo, true);
      assert.strictEqual(voices[1].flags.selfMute, true);
      assert.strictEqual(voices[1].oldFlags.streaming, false);
      assert.strictEqual(voices[1].oldFlags.selfMute, false);
      await discord._flushVoiceCommit();
      assert.strictEqual(commits, 2);
      assert.strictEqual(discord._voiceCommitTimer, null);
      if (discord.client && typeof discord.client.destroy === 'function') {
        await discord.client.destroy();
      }
    });

    it('OAuth authorize URL carries CSRF state; callback still does not exchange code', async function () {
      const discord = new Discord({ app: { id: '123' }, authority: 'localhost:3040' });
      const authorize = new URL(discord.generateAuthorizeLink());
      const state = authorize.searchParams.get('state');
      assert.ok(/^[0-9a-f]{64}$/.test(state), '64-hex CSRF state');
      assert.strictEqual(authorize.searchParams.get('response_type'), 'code');
      function mockRes () {
        let status = 200;
        let body = null;
        return {
          status (code) { status = code; return this; },
          json (obj) { body = obj; return this; },
          send (msg) { body = msg; return this; },
          get statusCode () { return status; },
          get body () { return body; }
        };
      }
      const stolen = mockRes();
      await discord._handleOAuthCallback({ query: { code: 'stolen', state: '' } }, stolen);
      assert.strictEqual(stolen.statusCode, 400, 'stolen code without state is rejected');
      const unknown = mockRes();
      await discord._handleOAuthCallback({ query: { code: 'stolen', state: 'ab'.repeat(32) } }, unknown);
      assert.strictEqual(unknown.statusCode, 400, 'unknown state is rejected');
      const okState = mockRes();
      await discord._handleOAuthCallback({ query: { code: 'stolen', state } }, okState);
      assert.strictEqual(okState.statusCode, 501, 'do not exchange codes yet');
      assert.strictEqual(okState.body && okState.body.status, 'error');
      const replay = mockRes();
      await discord._handleOAuthCallback({ query: { code: 'stolen', state } }, replay);
      assert.strictEqual(replay.statusCode, 400, 'state is one-time');
      if (discord.client && typeof discord.client.destroy === 'function') {
        await discord.client.destroy();
      }
    });

    it('this core pin is the Passport v2 release (fabric #193)', function () {
      const Actor = require('@fabric/core/types/actor');
      const Service = require('@fabric/core/types/service');
      const Key = require('@fabric/core/types/key');
      const Identity = require('@fabric/core/types/identity');
      const Delegation = require('@fabric/core/types/delegation');
      const { PASSPORT_VERSION, createChallenge, verifyAssertion } = require('@fabric/core/types/passport');
      const { fabricIdentityIdFromPubkeyHex } = require('@fabric/core/functions/fabricIdentitySchnorr');
      assert.strictEqual(typeof Actor, 'function');
      assert.ok(Discord.prototype instanceof Service);
      assert.strictEqual(PASSPORT_VERSION, 2);
      assert.strictEqual(typeof createChallenge, 'function');
      assert.strictEqual(typeof verifyAssertion, 'function');
      assert.strictEqual(typeof Delegation, 'function');
      const ident = new Identity(new Key());
      assert.match(fabricIdentityIdFromPubkeyHex(ident.pubkey), /^id1/);
      assert.throws(() => fabricIdentityIdFromPubkeyHex('02aa'), /66 hex/i);
    });

    it('emits DiscordMessage activity with legacy target.type strings', async function () {
      const { ChannelType } = require('discord.js');
      const discord = new Discord({ autoCommands: false });
      const seen = [];
      const debugLines = [];
      discord.on('activity', (activity) => seen.push(activity));
      discord.on('debug', (line) => debugLines.push(String(line)));
      await discord._handleClientMessage({
        author: { bot: false, id: 'u1', username: 'pilot' },
        channel: { id: 'c-dm', type: ChannelType.DM, name: undefined },
        id: 'm1',
        content: 'secret-dm-body',
        createdTimestamp: 1
      });
      await discord._handleClientMessage({
        author: { bot: false, id: 'u1', username: 'pilot' },
        channel: { id: 'c-text', type: ChannelType.GuildText, name: 'general' },
        id: 'm2',
        content: 'secret-guild-body',
        createdTimestamp: 2
      });
      assert.strictEqual(seen[0].target.type, 'dm');
      assert.strictEqual(seen[1].target.type, 'text');
      assert.strictEqual(seen[0].object.created, 1);
      assert.strictEqual(seen[1].object.created, 2);
      const joined = debugLines.join('\n');
      assert.ok(!joined.includes('secret-dm-body'));
      assert.ok(!joined.includes('secret-guild-body'));
      assert.ok(!joined.includes('pilot'));
      if (discord.client && typeof discord.client.destroy === 'function') {
        await discord.client.destroy();
      }
    });

    it('never stamps non-positive activity created (Number(null)===0)', async function () {
      const { ChannelType } = require('discord.js');
      const discord = new Discord({ autoCommands: false });
      const seen = [];
      discord.on('activity', (activity) => seen.push(activity));
      const before = Date.now();
      await discord._handleClientMessage({
        author: { bot: false, id: 'u1', username: 'pilot' },
        channel: { id: 'c1', type: ChannelType.GuildText, name: 'general' },
        id: 'm0',
        content: 'hi',
        createdTimestamp: null
      });
      const after = Date.now();
      assert.ok(seen[0].object.created >= before && seen[0].object.created <= after);
      assert.ok(Discord.positiveCreatedMs(0) > 0);
      assert.strictEqual(Discord.positiveCreatedMs(42), 42);
      if (discord.client && typeof discord.client.destroy === 'function') {
        await discord.client.destroy();
      }
    });

    it('trims blank channel / app credentials like tokens', async function () {
      const discord = new Discord({
        channel: '  ',
        app: { id: '  ', secret: '\t' }
      });
      assert.strictEqual(discord.settings.channel, null);
      assert.strictEqual(discord.settings.app.id, null);
      assert.strictEqual(discord.settings.app.secret, null);
      if (discord.client && typeof discord.client.destroy === 'function') {
        await discord.client.destroy();
      }
    });

    it('!sync awaits sync and replies instead of returning a bare Promise', async function () {
      const { ChannelType, GatewayIntentBits } = require('discord.js');
      const discord = new Discord({
        autoCommands: true,
        intents: Discord.DEFAULT_INTENTS.concat([GatewayIntentBits.MessageContent])
      });
      let synced = 0;
      const replies = [];
      discord.sync = async function () { synced += 1; return this; };
      await discord._handleClientMessage({
        author: { bot: false, id: 'u1', username: 'pilot' },
        channel: {
          id: 'c1',
          type: ChannelType.GuildText,
          name: 'general',
          send: async (msg) => { replies.push(msg); return msg; }
        },
        id: 'm-sync',
        content: '!sync',
        createdTimestamp: 99
      });
      assert.strictEqual(synced, 1);
      assert.strictEqual(replies[0], 'Synced.');
      await discord._handleClientMessage({
        author: { bot: false, id: 'u1', username: 'pilot' },
        channel: {
          id: 'c1',
          type: ChannelType.GuildText,
          name: 'general',
          send: async (msg) => { replies.push(msg); return msg; }
        },
        id: 'm-sync-2',
        content: '!sync',
        createdTimestamp: 100
      });
      assert.strictEqual(synced, 1, 'second !sync inside the cooldown is refused');

      const quiet = new Discord({ autoCommands: true });
      let quietSynced = 0;
      const quietReplies = [];
      quiet.sync = async function () { quietSynced += 1; return this; };
      await quiet._handleClientMessage({
        author: { bot: false, id: 'u1', username: 'pilot' },
        channel: {
          id: 'c1',
          type: ChannelType.GuildText,
          name: 'general',
          send: async (msg) => { quietReplies.push(msg); return msg; }
        },
        id: 'm-sync-quiet',
        content: '!sync',
        createdTimestamp: 101
      });
      assert.strictEqual(quietSynced, 0, 'guild text commands wait for the MessageContent intent');
      assert.strictEqual(quietReplies.length, 0);
      quiet._clearCatalogCommitTimer();
      if (quiet.client && typeof quiet.client.destroy === 'function') {
        await quiet.client.destroy();
      }

      discord._clearCatalogCommitTimer();
      if (discord.client && typeof discord.client.destroy === 'function') {
        await discord.client.destroy();
      }
    });

    it('handles guild text commands with a named MessageContent intent', async function () {
      const { ChannelType } = require('discord.js');
      const discord = new Discord({ intents: ['Guilds', 'GuildMessages', 'MessageContent'] });
      const replies = [];
      try {
        await discord._handleClientMessage({
          author: { bot: false, id: 'u1', username: 'pilot' },
          channel: {
            id: 'c1',
            type: ChannelType.GuildText,
            send: async (message) => replies.push(message)
          },
          id: 'm-ping',
          content: '!ping'
        });
        assert.match(replies[0], /^Pong!/);
      } finally {
        discord._clearCatalogCommitTimer();
        await discord.client.destroy();
      }
    });

    it('exposes catalog / voice snapshot APIs for downstream HTTP', async function () {
      const discord = new Discord({
        autoCommands: false,
        app: { id: 'app-9' },
        channel: 'c-selected'
      });
      discord._state.content.guilds.g1 = {
        id: 'g1',
        name: 'G00N',
        icon: null,
        memberCount: 2,
        channels: [],
        members: []
      };
      discord._state.content.users.u1 = {
        id: 'u1',
        username: 'pilot',
        displayName: 'Pilot',
        bot: false
      };
      const guilds = discord.listGuildSummaries();
      assert.strictEqual(guilds[0].id, 'g1');
      const users = discord.listUserSummaries();
      assert.strictEqual(users[0].username, 'pilot');
      const voice = discord.getVoiceSnapshot();
      assert.ok(voice.voice && voice.voice.aggregates);
      assert.ok(Number.isFinite(voice.fetchedAt));
      const stateCatalog = await discord.toCatalog({ live: false });
      assert.strictEqual(stateCatalog.source, 'state');
      assert.strictEqual(stateCatalog.guilds[0].id, 'g1');
      assert.strictEqual(stateCatalog.appId, 'app-9');
      assert.strictEqual(typeof Discord.catalog.buildDiscordGuildCatalog, 'function');
      assert.strictEqual(typeof Discord.stateAccumulate.foldGuild, 'function');
      if (discord.client && typeof discord.client.destroy === 'function') {
        await discord.client.destroy();
      }
    });

    it('folds message authors into content.users without logging bodies', async function () {
      const { ChannelType } = require('discord.js');
      const discord = new Discord({ autoCommands: false });
      await discord._handleClientMessage({
        author: { bot: false, id: 'u77', username: 'pilot' },
        channel: { id: 'c77', type: ChannelType.GuildText, name: 'general' },
        guildId: 'g77',
        guild: { id: 'g77', name: 'Fleet' },
        id: 'm77',
        content: 'secret-body',
        createdTimestamp: 5
      });
      assert.ok(discord.users.some((u) => u.id === 'u77'));
      assert.ok(discord.channels.some((c) => c.id === 'c77'));
      assert.ok(discord.guilds.some((g) => g.id === 'g77'));
      if (discord.client && typeof discord.client.destroy === 'function') {
        await discord.client.destroy();
      }
    });
  });
});
