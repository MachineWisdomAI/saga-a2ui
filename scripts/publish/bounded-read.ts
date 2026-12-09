import fs from 'node:fs';

// Reading a file the release input names (CLI3 #66, CLI4 #67), with the size known before the bytes
// are allocated. A file is opened once, its size is taken from that handle, and a file over its
// limit is refused without being read; reading `fs.readFileSync` and measuring afterwards would have
// allocated whatever the path happens to hold. Every publication reader of an input file goes
// through this function, so a limit has one place to be repaired. SECURITY.md invariant 1.

/** A file the tool will not read because of its size or kind. The text is safe to show. */
export class InputRefused extends Error {}

/** The most one release input, one built view or one record may be, and what the views of one build may add up to. */
export const MAX_RELEASE_INPUT_BYTES = 1024 * 1024;
export const MAX_VIEW_BYTES = 8 * 1024 * 1024;
export const MAX_VIEWS = 200;
export const MAX_VIEW_TOTAL_BYTES = 64 * 1024 * 1024;
export const MAX_RECORD_BYTES = 8 * 1024 * 1024;
export const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
/** The largest single application file: the most any image check accepts. */
export const MAX_APPLICATION_FILE_BYTES = 20 * 1024 * 1024;
/**
 * What one handoff record may hold (CLI5). Every event but the first is a few hundred bytes of
 * short text; the first pins the release evidence, which is derived from a record of at most
 * {@link MAX_RECORD_BYTES}. A record is refused past these before any event is parsed, and
 * `handoff` records no event that would make its own record unreadable.
 */
export const MAX_HANDOFF_EVENTS = 1000;
export const MAX_HANDOFF_BEGIN_BYTES = 16 * 1024 * 1024;
export const MAX_HANDOFF_EVENT_BYTES = 16 * 1024;
export const MAX_HANDOFF_RECORD_BYTES = 24 * 1024 * 1024;
export const MAX_HANDOFF_JSON_DEPTH = 64;
/**
 * What every local file of one publication command may add up to: the release input, the fixture
 * calls, the built views, the application files and trees, and an earlier record and archive. One
 * allowance is made at the command's entry and passed to each reader, so categories that are each
 * within their own limit still cannot add up to more than this. The per-file and per-tree limits
 * stay as the narrower bounds.
 */
export const MAX_PREPARATION_BYTES = 256 * 1024 * 1024;

/** A running allowance for files read in one step; `read` takes from it before it allocates. */
export class FileBudget {
  #remaining: number;
  constructor(total: number) {
    this.#remaining = total;
  }
  get remaining(): number {
    return this.#remaining;
  }
  take(bytes: number): void {
    if (bytes > this.#remaining)
      throw new InputRefused('The files together are too large.');
    this.#remaining -= bytes;
  }
}

/** The allowance for the local files of one publication command. */
export const preparationBudget = (): FileBudget =>
  new FileBudget(MAX_PREPARATION_BYTES);

/**
 * The bytes of a regular file of at most `maxBytes`, or an {@link InputRefused}. Every budget given
 * must hold the file's size, and the size is taken from all of them before the file is allocated.
 * Other errors are the filesystem's own.
 */
export function readBounded(
  file: string,
  maxBytes: number,
  ...budgets: readonly (FileBudget | undefined)[]
): Buffer {
  const handle = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(handle);
    if (!stat.isFile()) throw new InputRefused('It is not a regular file.');
    if (stat.size > maxBytes)
      throw new InputRefused(`It is larger than ${maxBytes} bytes.`);
    const held = budgets.filter(
      (budget): budget is FileBudget => budget !== undefined,
    );
    if (held.some((budget) => stat.size > budget.remaining))
      throw new InputRefused('The files together are too large.');
    for (const budget of held) budget.take(stat.size);
    const data = Buffer.allocUnsafe(stat.size);
    let read = 0;
    while (read < stat.size) {
      const count = fs.readSync(handle, data, read, stat.size - read, read);
      if (count === 0) break;
      read += count;
    }
    return read === stat.size ? data : data.subarray(0, read);
  } finally {
    fs.closeSync(handle);
  }
}

/**
 * Whether JSON text nests objects and arrays deeper than `limit`, found by scanning the bytes
 * (strings and escapes skipped) so the answer comes before `JSON.parse` builds anything. Text that
 * is not valid JSON may be answered either way; the parser refuses it afterwards.
 */
export function exceedsJsonDepth(data: Uint8Array, limit: number): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const byte of data) {
    if (inString) {
      if (escaped) escaped = false;
      else if (byte === 0x5c) escaped = true;
      else if (byte === 0x22) inString = false;
    } else if (byte === 0x22) inString = true;
    else if (byte === 0x7b || byte === 0x5b) {
      depth += 1;
      if (depth > limit) return true;
    } else if (byte === 0x7d || byte === 0x5d) depth -= 1;
  }
  return false;
}

/**
 * Why a handoff event of `content` bytes, the `seq`-th of a record that already holds `recordBytes`,
 * would make its record unreadable, or `undefined` when it would be read back. These are the limits
 * the reader refuses by, applied to what is about to be written so that the command never creates
 * a record it cannot read.
 */
export function handoffEventRefusal(
  seq: number,
  content: Uint8Array,
  recordBytes: number,
): string | undefined {
  const limit = seq === 1 ? MAX_HANDOFF_BEGIN_BYTES : MAX_HANDOFF_EVENT_BYTES;
  if (seq > MAX_HANDOFF_EVENTS)
    return `the record would hold more than ${MAX_HANDOFF_EVENTS} events`;
  if (content.length > limit)
    return `the event would be larger than ${limit} bytes`;
  if (recordBytes + content.length > MAX_HANDOFF_RECORD_BYTES)
    return `the events together would be larger than ${MAX_HANDOFF_RECORD_BYTES} bytes`;
  if (exceedsJsonDepth(content, MAX_HANDOFF_JSON_DEPTH))
    return `the event would be nested deeper than ${MAX_HANDOFF_JSON_DEPTH} levels`;
  return undefined;
}

/**
 * Why a begin cannot be recorded: the authority-reference text alone already meets the first-event
 * limit, and quoting it into the event only adds bytes. Shown as-is; it names no reference.
 */
export function handoffBeginTooLargeMessage(): string {
  return `the event would be larger than ${MAX_HANDOFF_BEGIN_BYTES} bytes, which is more than a record this command can read back.`;
}

/**
 * Whether authority-reference text already meets the first-event limit. Stops at the limit so a
 * longer list is not measured. A reference is counted after trimming, which is the text that would
 * be recorded; JSON encoding cannot make that text shorter.
 */
export function authorityReferencesExceedBeginEvent(
  references: readonly string[],
): boolean {
  let total = 0;
  for (const reference of references) {
    total += reference.trim().length;
    if (total >= MAX_HANDOFF_BEGIN_BYTES) return true;
  }
  return false;
}

const AUTHORITY_REF = '--authority-ref';

/**
 * Whether `publish handoff begin` — options after the action, as the command is written — already
 * carries authority references that {@link authorityReferencesExceedBeginEvent} would refuse.
 * The scan stops at the limit and does not parse the command, so a payload that cannot be recorded
 * is refused before the argument parser, the secret scan or the release assessment materialize it.
 * A different action, a begin whose references still fit, or references after `--` are left to the
 * ordinary parser.
 */
export function handoffBeginArgvExceedsFirstEvent(
  argv: readonly string[],
): boolean {
  if (argv[0] !== 'publish' || argv[1] !== 'handoff' || argv[2] !== 'begin')
    return false;
  let total = 0;
  for (let index = 3; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') return false;
    let value: string | undefined;
    if (arg === AUTHORITY_REF) {
      const next = index + 1;
      if (next >= argv.length) return false;
      value = argv[next];
      if (value === '--') return false;
      index = next;
    } else if (arg.startsWith(`${AUTHORITY_REF}=`)) {
      value = arg.slice(AUTHORITY_REF.length + 1);
    } else {
      continue;
    }
    total += value.trim().length;
    if (total >= MAX_HANDOFF_BEGIN_BYTES) return true;
  }
  return false;
}
