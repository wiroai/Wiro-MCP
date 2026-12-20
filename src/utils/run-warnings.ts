// What a run changed or left out in its inputs so the model could read them, such as a picture larger than the
// model reads, read at a smaller size. Wiro gives these lines beside an LLM run's answer, in a raw output's
// `content.warnings`, each starting with "Warning: ", and only when something was changed. They are never part of
// the answer: a result shows them in their own place, and a client that reads the answer reads none of them.

import { isPlainObject } from './api.js';
import { oneLine, quotedBlock, quotedSubItem, RUN_WARNINGS_LABEL } from './quoted-text.js';

/** The warnings of one raw output's content, as Wiro wrote them; an empty or non-text entry is left out. */
export function contentWarnings(content: unknown): string[] {
  if (!isPlainObject(content) || !Array.isArray(content.warnings)) return [];
  return content.warnings.filter((warning): warning is string => typeof warning === 'string' && warning.trim() !== '');
}

/** The warnings of a task's raw outputs, in their order. */
export function outputWarnings(outputs: unknown): string[] {
  if (!Array.isArray(outputs)) return [];
  return outputs.flatMap(output => (
    isPlainObject(output) && output.contenttype === 'raw' ? contentWarnings(output.content) : []
  ));
}

/** The warnings under their label, one line each, in a fence no line can close. */
export function warningsBlock(warnings: string[]): string[] {
  return quotedBlock(RUN_WARNINGS_LABEL, warnings.map(oneLine).join('\n'));
}

/** The same block as a sub-item of a list. */
export function warningsSubItem(warnings: string[]): string[] {
  return quotedSubItem(RUN_WARNINGS_LABEL, warnings);
}
