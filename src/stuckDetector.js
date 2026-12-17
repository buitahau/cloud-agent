// src/stuckDetector.js
// Pure: decide whether a finished claude run needs a human ("attention"). First match wins.
// There is no AskUserQuestion rule: headless claude has no such tool
// (docs/architecture/claude-cli-contract.md, item 7).

import { clipBytes } from './lib/clip.js';

const MARKER = 'NEEDS_INPUT:';
const OPTIONS = 'OPTIONS:';
const TAIL_BYTES = 2048;
const MAX_QUESTION_BYTES = 2048;
const MAX_OPTION_CHARS = 100;
const MAX_OPTIONS = 6;

/** @typedef {{ reason: 'asked'|'max_turns'|'timeout'|'failed', question: string|null, options: string[] }} Attention */

const clipChars = (text, max) => Array.from(text).slice(0, max).join('');

/**
 * Last `NEEDS_INPUT: <q>` line that reaches into the last TAIL_BYTES of the text, plus the `OPTIONS:` line right
 * after it. A marker line that ends before that window is ignored (quoted or mentioned mid-text).
 */
function findMarker(result) {
  if (typeof result !== 'string') return null;
  const lines = result.trimEnd().split('\n').map((l) => l.trimEnd());
  let bytesAfter = 0;
  for (let i = lines.length - 1; i >= 0 && bytesAfter < TAIL_BYTES; i--) {
    const question = lines[i].startsWith(MARKER) ? lines[i].slice(MARKER.length).trim() : '';
    if (question) {
      const next = lines[i + 1] ?? '';
      const options = next.startsWith(OPTIONS)
        ? next.slice(OPTIONS.length).split('|').map((o) => o.trim()).filter(Boolean)
        : [];
      return { question, options };
    }
    bytesAfter += Buffer.byteLength(lines[i]) + 1;
  }
  return null;
}

const attention = (reason, question = null, options = []) => ({
  reason,
  question: question === null ? null : clipBytes(question, MAX_QUESTION_BYTES),
  options: options.slice(0, MAX_OPTIONS).map((o) => clipChars(o, MAX_OPTION_CHARS)),
});

/**
 * @param {Object} run
 * @param {'succeeded'|'failed'|'timeout'|'interrupted'} run.outcome
 * @param {string|null} run.result
 * @param {import('./jobStore.js').ClaudeMeta|null} run.meta   what claude reported; null if it never started
 * @param {object[]} [run.events]   unused (see the header note)
 * @returns {Attention|null}
 */
export function detectAttention({ outcome, result, meta }) {
  if (outcome === 'interrupted') return null; // stopped on purpose (task 017): the message that follows is the next step, no input request
  const marker = findMarker(result);
  if (marker) return attention('asked', marker.question, marker.options);
  if (meta?.subtype === 'error_max_turns') return attention('max_turns');
  if (outcome === 'timeout') return attention('timeout');
  if (outcome === 'failed' && meta?.session_id) return attention('failed');
  return null;
}
