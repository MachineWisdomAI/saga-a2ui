import { describe, expect, it } from 'vitest';
import { MAX_HANDOFF_BEGIN_BYTES } from './bounded-read.js';
import { handoffBeginArgvExceedsFirstEvent } from './bounded-read.js';

// The first event is at most 16 MiB, and each authority reference is at most 500 characters, so
// crossing the limit takes tens of thousands of references. The command must notice that from the
// argument text and stop, instead of parsing and serializing a payload it will refuse.

describe('a begin whose authority references already exceed the first event', () => {
  const reference = 'x'.repeat(500);
  const overCount = Math.floor(MAX_HANDOFF_BEGIN_BYTES / reference.length) + 1;

  function argvOf(
    action: string,
    extra = 0,
  ): {
    readonly argv: readonly string[];
    readonly maxRead: () => number;
  } {
    let maxRead = -1;
    const pairs = overCount + extra;
    const argv = new Proxy([] as string[], {
      get(target, prop, receiver) {
        if (prop === 'length') return 3 + pairs * 2;
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          const index = Number(prop);
          maxRead = Math.max(maxRead, index);
          if (index === 0) return 'publish';
          if (index === 1) return 'handoff';
          if (index === 2) return action;
          const offset = index - 3;
          return offset % 2 === 0 ? '--authority-ref' : reference;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    return { argv, maxRead: () => maxRead };
  }

  it('stops once the references already cannot fit, and does not read the rest', () => {
    const { argv, maxRead } = argvOf('begin', 40);
    expect(handoffBeginArgvExceedsFirstEvent(argv)).toBe(true);
    const exceedingValue = 3 + overCount * 2 - 1;
    expect(maxRead()).toBe(exceedingValue);
  });

  it('does not treat the same references as a begin when the action is not begin', () => {
    const { argv, maxRead } = argvOf('status', 0);
    expect(handoffBeginArgvExceedsFirstEvent(argv)).toBe(false);
    expect(maxRead()).toBeLessThanOrEqual(2);
  });

  it('leaves a begin that still fits to the ordinary parser', () => {
    expect(
      handoffBeginArgvExceedsFirstEvent([
        'publish',
        'handoff',
        'begin',
        '--authority-ref',
        'owner agreement, ticket 12',
      ]),
    ).toBe(false);
  });

  it('counts an equals-form reference and ignores options after --', () => {
    expect(
      handoffBeginArgvExceedsFirstEvent([
        'publish',
        'handoff',
        'begin',
        `--authority-ref=${'y'.repeat(MAX_HANDOFF_BEGIN_BYTES)}`,
      ]),
    ).toBe(true);
    expect(
      handoffBeginArgvExceedsFirstEvent([
        'publish',
        'handoff',
        'begin',
        '--',
        '--authority-ref',
        'y'.repeat(MAX_HANDOFF_BEGIN_BYTES),
      ]),
    ).toBe(false);
  });
});
