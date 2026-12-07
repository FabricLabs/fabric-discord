'use strict';

const assert = require('assert');
const { once } = require('events');
const { PassThrough } = require('stream');
const Discord = require('../services/discord');
const {
  SAMPLE_RATE,
  CHANNELS,
  joinVoiceReceive,
  subscribeVoiceReceive,
  leaveVoiceReceive
} = require('../functions/voiceReceive');

describe('voiceReceive', function () {
  it('exports 48 kHz stereo', function () {
    assert.strictEqual(SAMPLE_RATE, 48000);
    assert.strictEqual(CHANNELS, 2);
    assert.strictEqual(Discord.voiceReceive.joinVoiceReceive, joinVoiceReceive);
  });

  it('joins receive-only (muted, not deaf) and waits until ready', async function () {
    const connection = { id: 'conn' };
    const adapter = () => {};
    const calls = [];
    const voice = {
      VoiceConnectionStatus: { Ready: 'ready' },
      joinVoiceChannel (opts) {
        calls.push(opts);
        return connection;
      },
      async entersState (conn, status, timeout) {
        assert.strictEqual(conn, connection);
        assert.strictEqual(status, 'ready');
        assert.strictEqual(timeout, 20000);
      }
    };
    const out = await joinVoiceReceive({
      channelId: 'c1',
      guildId: 'g1',
      adapterCreator: adapter
    }, { voice });
    assert.strictEqual(out, connection);
    assert.deepStrictEqual(calls[0], {
      channelId: 'c1',
      guildId: 'g1',
      adapterCreator: adapter,
      selfDeaf: false,
      selfMute: true
    });
  });

  it('destroys a connection that never becomes ready, and keeps the original error', async function () {
    const connection = {
      state: { status: 'signalling' },
      destroy () { this.state.status = 'destroyed'; this.gone = true; }
    };
    const voice = {
      VoiceConnectionStatus: { Ready: 'ready', Destroyed: 'destroyed' },
      joinVoiceChannel () { return connection; },
      async entersState () { throw new Error('Ready timed out'); }
    };
    await assert.rejects(
      () => joinVoiceReceive({ channelId: 'c1', guildId: 'g1', adapterCreator: () => {} }, { voice }),
      /Ready timed out/
    );
    assert.strictEqual(connection.gone, true);
  });

  it('refuses a join without a channel or adapter', async function () {
    await assert.rejects(() => joinVoiceReceive({}), /Need a voice channel/);
    await assert.rejects(
      () => joinVoiceReceive({ channelId: 'c1', guildId: 'g1' }),
      /Need a voice adapter/
    );
  });

  it('subscribes a speaker to s16le PCM', function () {
    const opus = new PassThrough();
    class Decoder extends PassThrough {
      constructor (opts) {
        super();
        this.opts = opts;
      }
    }
    const connection = {
      receiver: {
        subscribe (id, opts) {
          this.id = id;
          this.opts = opts;
          return opus;
        }
      }
    };
    const voice = { EndBehaviorType: { AfterSilence: 'silence' } };
    const prism = { opus: { Decoder } };
    const stream = subscribeVoiceReceive(connection, 'u1', { voice, prism });
    assert.ok(stream instanceof Decoder);
    assert.deepStrictEqual(stream.opts, { frameSize: 960, channels: 2, rate: 48000 });
    assert.strictEqual(connection.receiver.id, 'u1');
    assert.deepStrictEqual(connection.receiver.opts, {
      end: { behavior: 'silence', duration: 200 }
    });
  });

  it('releases each decoder listener and keeps a shared opus source until the last decoder closes', async function () {
    const opus = new PassThrough();
    let released = 0;
    const destroy = opus.destroy.bind(opus);
    opus.destroy = (...args) => {
      released += 1;
      return destroy(...args);
    };
    class Decoder extends PassThrough {}
    const connection = {
      receiver: {
        subscribe () { return opus; }
      }
    };
    const voice = { EndBehaviorType: { AfterSilence: 'silence' } };
    const prism = { opus: { Decoder } };
    const sourceBaseline = opus.listenerCount('error');
    const first = subscribeVoiceReceive(connection, 'u1', { voice, prism });
    const sharedBaseline = opus.listenerCount('error');
    for (let i = 0; i < 3; i++) {
      const temporary = subscribeVoiceReceive(connection, 'u1', { voice, prism });
      const closed = once(temporary, 'close');
      temporary.destroy();
      await closed;
      assert.strictEqual(opus.listenerCount('error'), sharedBaseline);
      assert.strictEqual(released, 0);
    }
    const closed = once(first, 'close');
    first.destroy();
    await closed;
    assert.strictEqual(opus.listenerCount('error'), sourceBaseline);
    assert.strictEqual(released, 1);
  });

  it('forwards an opus error to the decoder and releases the source', function (done) {
    const opus = new PassThrough();
    let released = false;
    const destroy = opus.destroy.bind(opus);
    opus.destroy = (...args) => {
      released = true;
      return destroy(...args);
    };
    class Decoder extends PassThrough {
      constructor (opts) {
        super();
        this.opts = opts;
      }
    }
    const connection = {
      receiver: {
        subscribe () { return opus; }
      }
    };
    const voice = { EndBehaviorType: { AfterSilence: 'silence' } };
    const prism = { opus: { Decoder } };
    const stream = subscribeVoiceReceive(connection, 'u1', { voice, prism });
    let forwarded = null;
    stream.on('error', (error) => { forwarded = error; });
    stream.on('close', () => {
      try {
        assert.strictEqual(forwarded && forwarded.message, 'decrypt failed');
        assert.strictEqual(released, true);
        done();
      } catch (assertion) {
        done(assertion);
      }
    });
    opus.emit('error', new Error('decrypt failed'));
  });

  it('leaves by destroying the connection, and is safe when missing', function () {
    const connection = { destroy () { this.gone = true; } };
    leaveVoiceReceive(connection);
    assert.strictEqual(connection.gone, true);
    leaveVoiceReceive(null);
  });

  it('Discord#joinVoiceReceive fills the adapter from the guild cache', async function () {
    const discord = new Discord();
    const adapter = () => {};
    discord.client.guilds.cache.get = (id) => (id === 'g1' ? { voiceAdapterCreator: adapter } : null);
    const orig = Discord.voiceReceive;
    let seen;
    Discord.voiceReceive = {
      joinVoiceReceive: async (input) => {
        seen = input;
        return { ok: true };
      }
    };
    try {
      const out = await discord.joinVoiceReceive({ guildId: 'g1', channelId: 'c1' });
      assert.deepStrictEqual(out, { ok: true });
      assert.strictEqual(seen.adapterCreator, adapter);
      assert.strictEqual(seen.guildId, 'g1');
      assert.strictEqual(seen.channelId, 'c1');
    } finally {
      Discord.voiceReceive = orig;
      await discord.client.destroy();
    }
  });

  it('Discord subscribe and leave delegate to voiceReceive', async function () {
    const discord = new Discord();
    const orig = Discord.voiceReceive;
    const connection = { id: 'conn' };
    Discord.voiceReceive = {
      subscribeVoiceReceive (conn, userId) {
        return { conn, userId };
      },
      leaveVoiceReceive (conn) {
        conn.gone = true;
      }
    };
    try {
      assert.deepStrictEqual(discord.subscribeVoiceReceive(connection, 'u1'), {
        conn: connection,
        userId: 'u1'
      });
      discord.leaveVoiceReceive(connection);
      assert.strictEqual(connection.gone, true);
    } finally {
      Discord.voiceReceive = orig;
      await discord.client.destroy();
    }
  });
});
