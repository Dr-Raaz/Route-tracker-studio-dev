import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CHAT_MESSAGE_TONES,
  FRIEND_REQUEST_TONES,
  playNotificationSound,
  resetNotificationAudioForTests,
  unlockNotificationAudio,
  type MinimalAudioContext,
  type MinimalGainNode,
  type MinimalOscillatorNode,
} from './notificationSoundService';

interface RecordedTone {
  type: OscillatorType;
  frequencies: number[];
  startedAt: number[];
  stoppedAt: number[];
}

function createFakeAudioContext(initialState: AudioContextState = 'running') {
  let state: AudioContextState = initialState;
  const tones: RecordedTone[] = [];
  let resumeCalls = 0;

  const ctx: MinimalAudioContext = {
    get state() {
      return state;
    },
    currentTime: 10,
    destination: {},
    async resume() {
      resumeCalls += 1;
      state = 'running';
    },
    createOscillator(): MinimalOscillatorNode {
      const record: RecordedTone = {
        type: 'sine',
        frequencies: [],
        startedAt: [],
        stoppedAt: [],
      };
      tones.push(record);

      return {
        set type(value: OscillatorType) {
          record.type = value;
        },
        get type() {
          return record.type;
        },
        frequency: {
          setValueAtTime(value: number) {
            record.frequencies.push(value);
          },
        },
        connect() {
          // no-op
        },
        start(when = 0) {
          record.startedAt.push(when);
        },
        stop(when = 0) {
          record.stoppedAt.push(when);
        },
      };
    },
    createGain(): MinimalGainNode {
      return {
        gain: {
          setValueAtTime() {
            // no-op
          },
          exponentialRampToValueAtTime() {
            // no-op
          },
        },
        connect() {
          // no-op
        },
      };
    },
  };

  return {
    ctx,
    tones,
    getResumeCalls: () => resumeCalls,
  };
}

test('chat and friend request notification sounds use distinct subtle tone sequences', () => {
  resetNotificationAudioForTests();
  const fake = createFakeAudioContext('running');

  const chatResult = playNotificationSound('chat_message', {
    muted: false,
    createAudioContext: () => fake.ctx,
  });
  assert.equal(chatResult, 'played');
  assert.deepEqual(
    fake.tones.map((t) => t.frequencies[0]),
    CHAT_MESSAGE_TONES.map((step) => step.frequencyHz)
  );

  fake.tones.length = 0;

  const friendResult = playNotificationSound('friend_request', {
    muted: false,
    createAudioContext: () => fake.ctx,
  });
  assert.equal(friendResult, 'played');
  assert.deepEqual(
    fake.tones.map((t) => t.frequencies[0]),
    FRIEND_REQUEST_TONES.map((step) => step.frequencyHz)
  );
  assert.notDeepEqual(
    CHAT_MESSAGE_TONES.map((s) => s.frequencyHz),
    FRIEND_REQUEST_TONES.map((s) => s.frequencyHz)
  );
});

test('muted preference suppresses Web Audio playback completely', () => {
  resetNotificationAudioForTests();
  const fake = createFakeAudioContext('running');

  const result = playNotificationSound('chat_message', {
    muted: true,
    createAudioContext: () => fake.ctx,
  });

  assert.equal(result, 'muted');
  assert.equal(fake.tones.length, 0);
});

test('autoplay-restricted suspended AudioContext fails gracefully until unlocked by user gesture', async () => {
  resetNotificationAudioForTests();
  const fake = createFakeAudioContext('suspended');

  const blocked = playNotificationSound('friend_request', {
    muted: false,
    createAudioContext: () => fake.ctx,
  });
  assert.equal(blocked, 'blocked');
  assert.equal(fake.tones.length, 0);

  const unlocked = await unlockNotificationAudio(() => fake.ctx);
  assert.equal(unlocked, true);
  assert.equal(fake.getResumeCalls(), 1);

  const played = playNotificationSound('friend_request', {
    muted: false,
    createAudioContext: () => fake.ctx,
  });
  assert.equal(played, 'played');
  assert.equal(fake.tones.length, FRIEND_REQUEST_TONES.length);
});

test('unsupported audio environments return unsupported without throwing', () => {
  resetNotificationAudioForTests();

  const result = playNotificationSound('chat_message', {
    muted: false,
    createAudioContext: () => null,
  });

  assert.equal(result, 'unsupported');
});
