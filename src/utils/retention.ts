import { isPlainObject, toNumber, unixToIso } from './api.js';
import { utcText } from './controls.js';

// Data Retention on a run. When a Data Retention rule of the workspace covers a run, Wiro deletes what the run was
// given and what it made once its time is up. The run itself stays: its model, time, status and price. These are the
// words for a run that keeps its content only for a while, and for one whose content is gone: without them a finished
// run with nothing in it reads like one that failed, and is run, and paid for, again.

const UNITS = [
  ['year', 31_536_000],
  ['day', 86_400],
  ['hour', 3_600],
  ['minute', 60],
  ['second', 1],
] as const;

/** A time as Wiro says it, in the largest unit that holds it whole: "right away", "5 minutes", "1 day", "90 seconds". */
export function keepWords(seconds: number): string {
  if (seconds <= 0) return 'right away';
  const [unit, size] = UNITS.find(([, unitSeconds]) => seconds % unitSeconds === 0) ?? UNITS[UNITS.length - 1];
  const count = Math.round(seconds / size);
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

const DAY = 86_400;

/** What "right away" comes to: Wiro lets the last steps of a run end first. */
export const RIGHT_AWAY = 'about half a minute';

/** What a run says about its own content, under the workspace's Data Retention rules. */
export interface RunRetention {
  /** How long the content is kept after the run ends, in seconds; 0 is right away. Absent when no rule covers the run. */
  keepSeconds?: number;
  /** When the content was deleted, in Unix seconds. Absent while it is there. */
  deletedAt?: number;
}

/** A run row's keepseconds and erasetime. An older Wiro API sends neither. */
export function runRetention(row: unknown): RunRetention {
  if (!isPlainObject(row)) return {};
  const keepSeconds = toNumber(row.keepseconds);
  const deletedAt = toNumber(row.erasetime);
  return {
    ...(keepSeconds !== null && keepSeconds >= 0 ? { keepSeconds: Math.trunc(keepSeconds) } : {}),
    ...(deletedAt !== null && deletedAt > 0 ? { deletedAt: Math.trunc(deletedAt) } : {}),
  };
}

/** What a run's status words end with once its content is deleted, so that every place that shows a status says it. */
export const CONTENT_DELETED = 'its content was deleted by a Data Retention rule';

/** Why a deleted run is not run again. */
const NO_RERUN = 'Do not run it again unless the user asks: a new run is a new charge.';

/** The same under a list with one or more of them. */
export const NO_RERUN_LISTED = 'What a Data Retention rule deleted cannot be brought back. Run one of those again only '
  + 'when the user asks: a new run is a new charge.';

type RunKind = 'run' | 'workflow run';

/** A run whose content is gone: what that means, and that running it again is not the way to get it back. */
export function deletedRunText(deletedAt: number, what: RunKind = 'run'): string {
  const gone = what === 'run'
    ? 'what it was given (the prompt, the settings and the files), its answer and its output files'
    : 'what its steps were given, their answers and their output files';
  return `The content of this ${what} was deleted on ${utcText(deletedAt)} by a Data Retention rule of this workspace: ${gone}. `
    + `It cannot be brought back. The ${what} itself stays as it ended, with its time, status and price. ${NO_RERUN}`;
}

/** What says that a task is part of more: a workflow run's step, or a run of a comparison made on wiro.ai. */
interface PartOf {
  workflowrunid?: unknown;
  comparisonid?: unknown;
}

/** The end a run's time counts from. The steps of a workflow go together, and so do the runs of a comparison. */
export function runEndText(ended: boolean, task: PartOf = {}): string {
  if (task.workflowrunid) return 'after the whole workflow run ends';
  if (task.comparisonid) return 'after the last run of its comparison ends';
  return ended ? 'after the run ended' : 'after the run ends';
}

/** When a run's content goes, as a phrase: "5 minutes after the run ended", or "right away, about half a minute after ...". */
export function goesText(keepSeconds: number, when: string): string {
  return keepSeconds === 0 ? `right away, ${RIGHT_AWAY} ${when}` : `${keepWords(keepSeconds)} ${when}`;
}

/** The end of a listed run's content, as a phrase: "5 minutes after the run ends". */
export function staysUntilText(keepSeconds: number, task?: PartOf): string {
  return `${keepSeconds === 0 ? RIGHT_AWAY : keepWords(keepSeconds)} ${runEndText(false, task)}`;
}

/** A run whose content is there for a limited time: how long, and to save it before. */
export function keptRunText(keepSeconds: number, ended: boolean, what: RunKind = 'run', task?: PartOf): string {
  const opening = `A Data Retention rule of this workspace covers this ${what}: its ${what === 'run' ? 'answer' : 'outputs'} and its files are deleted `
    + `${goesText(keepSeconds, runEndText(ended, task))}.`;
  if (!ended) return `${opening} Collect the result before that and save its files, since a later read finds nothing in it.`;
  return `${opening} Save what the user needs ${keepSeconds < DAY ? 'now' : 'before that'}: the links stop working then.`;
}

/** A turn that ended with tool calls is kept until the next turn takes their results, at most this long. */
const TOOL_TURN_SECONDS = 3_600;

function endedWithToolCalls(outputs: unknown[]): boolean {
  return outputs.some(output => isPlainObject(output) && isPlainObject(output.content) && output.content.finishreason === 'tool_calls');
}

/** What a result says about its run's content: that it is gone, or how long it stays. */
export interface ResultRetention extends RunRetention {
  note: string;
}

/**
 * What a task's result says about its content. Undefined when no rule covers the run, and for one that ended with
 * nothing in it to save, such as a failed run.
 */
export function resultRetention(
  task: PartOf & { keepseconds?: unknown; erasetime?: unknown; outputs?: unknown[] | null; debugoutput?: string | null },
  ended: boolean,
): ResultRetention | undefined {
  const retention = runRetention(task);
  if (retention.deletedAt !== undefined) return { ...retention, note: deletedRunText(retention.deletedAt) };
  if (retention.keepSeconds === undefined) return undefined;
  if (ended && !task.outputs?.length && !task.debugoutput) return undefined;
  const waits = ended && retention.keepSeconds < TOOL_TURN_SECONDS && endedWithToolCalls(task.outputs ?? []);
  return {
    ...retention,
    note: keptRunText(retention.keepSeconds, ended, 'run', task)
      + (waits ? ' This turn ended with tool calls, so Wiro first waits for the next turn, which takes their results, for an hour at most.' : ''),
  };
}

/**
 * The same for the structured result of run_model, get_task and wait_for_task. It is there only for a run a rule
 * covers: a client keeps the output schema it listed, and one listed before 2.10.0 refuses a key it does not know.
 */
export function retentionView(retention: ResultRetention): Record<string, unknown> {
  const contentDeletedAt = unixToIso(retention.deletedAt);
  return {
    ...(retention.keepSeconds !== undefined ? { keepSeconds: retention.keepSeconds } : {}),
    ...(contentDeletedAt ? { contentDeletedAt } : {}),
    note: retention.note,
  };
}
