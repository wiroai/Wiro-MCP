import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WiroClient } from '../client.js';
import type { ModelChangeModel, ModelPriceChange, ModelPriceChangeRate, ModelPriceChangeRow, ModelRetirement } from '../types.js';
import { formatPrice, priceUnitWords } from '../utils/format.js';
import { modelChangesOutputSchema, strictInput } from './schemas.js';

// The public list of model changes: the models being retired, with the model to use instead, and the price changes
// that are scheduled or were made in the last 90 days. The same list is on wiro.ai/product/model-changes.

const RECENT_DAYS = 90;

type PriceFields = ModelPriceChangeRow['from'];

/** owner/model, as runs and the other tools name a model. */
function slugOf(model: ModelChangeModel): string {
  return `${model.cleanslugowner || model.slugowner}/${model.cleanslugproject || model.slugproject}`;
}

function sameModel(model: ModelChangeModel, wanted: string): boolean {
  const key = wanted.toLowerCase();
  return slugOf(model).toLowerCase() === key || `${model.slugowner}/${model.slugproject}`.toLowerCase() === key;
}

/** Unix seconds as ISO 8601 in UTC, to the second. */
function isoTime(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');
}

/** Unix seconds as "2026-12-22 15:00 UTC". */
function utcText(seconds: number): string {
  return `${new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** An option's settings in words: "resolution 720p, inputImage 1 or more files"; "" for none. */
function settingsText(inputs: ModelPriceChangeRow['inputs']): string {
  return Object.entries(inputs ?? {}).map(([key, value]) => {
    const match = /^QUANTITY:(\d+)$/.exec(String(value));
    if (!match) return `${key} ${value}`;
    const count = Number(match[1]);
    return count === 0 ? `${key} no file` : `${key} ${count} or more files`;
  }).join(', ');
}

// A price change can be a fraction of a micro-dollar: a price per token is about $0.000001, and Wiro moves a price by
// the percent asked and keeps 5 significant digits of it. So a line's two prices take the decimals that show 5
// significant digits of each, as formatPrice does, and more while the two still read the same, up to 12: priceLines
// counts prices closer than 1e-12 as unchanged.
const MIN_DECIMALS = 6;
const MAX_DECIMALS = 12;

function isPrice(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** The decimals that show a price's first 5 significant digits: 6 from a cent up, more below it. */
function decimalsFor(value: number): number {
  if (value === 0) return MIN_DECIMALS;
  return Math.min(MAX_DECIMALS, Math.max(MIN_DECIMALS, 4 - Math.floor(Math.log10(Math.abs(value)))));
}

/** "$0.36", "$0.0000025": at most `decimals` decimals, no trailing zeros and no exponent; "?" when there is no price. */
function money(value: number | undefined, decimals: number): string {
  return isPrice(value) ? `$${value.toFixed(decimals).replace(/0+$/, '').replace(/\.$/, '')}` : '?';
}

/** "$0.0000025 → $0.000003": a price before and after, with decimals enough that two different prices read apart. */
function moneyChange(from: number | undefined, to: number | undefined): string {
  const prices = [from, to].filter(isPrice);
  let decimals = Math.max(MIN_DECIMALS, ...prices.map(decimalsFor));
  while (prices.length === 2 && decimals < MAX_DECIMALS && prices[0].toFixed(decimals) === prices[1].toFixed(decimals)) {
    decimals += 1;
  }
  return `${money(from, decimals)} → ${money(to, decimals)}`;
}

/**
 * "+20%" or "-10%" when the prices moved by the percent asked for. "up" or "down", with no number, when the percent is
 * null (the prices were set one by one, or some of them moved by more or less than it once rounded) or the prices did
 * not move its way. "" when they moved both ways: each price line says how it moved.
 */
function moveText(change: ModelPriceChange): string {
  const percent = typeof change.percent === 'number' && Number.isFinite(change.percent) && change.percent !== 0 ? change.percent : null;
  if (change.direction === 'increase') return percent !== null && percent > 0 ? `+${formatPrice(percent)}%` : 'up';
  if (change.direction === 'decrease') return percent !== null && percent < 0 ? `${formatPrice(percent)}%` : 'down';
  return '';
}

/**
 * The lines of one price: its price, on a price per output megapixel its further and input blocks, and on a price per
 * output file what each input image adds.
 */
function priceLines(row: ModelPriceChangeRow): string[] {
  const settings = settingsText(row.inputs);
  const lead = settings ? `${settings}: ` : '';
  const unit = priceUnitWords(row.priceMethod) ?? '';
  const pixel = row.priceMethod === 'per-output-megapixel';
  const fields: Array<[keyof PriceFields, string]> = pixel
    ? [['price', 'for the first block of the output image'], ['priceExtra', 'for each further block of the output image'], ['priceInput', 'per block of each input image']]
    : [['price', unit]];
  if (row.priceMethod === 'per-output-file') fields.push(['priceInput', 'for each input image, on every output file']);
  const lines: string[] = [];
  for (const [field, words] of fields) {
    const from = row.from?.[field];
    const to = row.to?.[field];
    if (from === undefined && to === undefined) continue;
    if (from !== undefined && to !== undefined && Math.abs(from - to) < 1e-12) continue;
    lines.push(`${lead}${moneyChange(from, to)}${words ? ` ${words}` : ''}`);
  }
  return lines;
}

/**
 * A price the run works out moves by a percent: "resolution 1080p: the price set when the run ends goes up by 25%", with
 * the option's new rates when the change rewrote them. Such a price has no number before a run, so the line has none.
 */
function rateLine(rate: ModelPriceChangeRate): string | null {
  const percent = Number(rate.percent);
  if (!Number.isFinite(percent) || percent === 0) return null;
  const settings = settingsText(rate.inputs);
  const unit = priceUnitWords(rate.priceMethod) ?? '';
  const note = typeof rate.note === 'string' && rate.note.trim() ? ` (new rates: ${rate.note.trim()})` : '';
  return `${settings ? `${settings}: ` : ''}the price${unit ? ` ${unit}` : ''} goes ${percent > 0 ? 'up' : 'down'} by ${formatPrice(Math.abs(percent))}%${note}`;
}

function ratesOf(change: ModelPriceChange): ModelPriceChangeRate[] {
  return Array.isArray(change.rates) ? change.rates : [];
}

function priceChangeEntry(change: ModelPriceChange) {
  return {
    model: slugOf(change),
    title: change.title || slugOf(change),
    status: change.status,
    effectiveAt: isoTime(Number(change.effectivetime)),
    percent: change.percent === null || change.percent === undefined ? null : Number(change.percent),
    direction: change.direction,
    prices: (change.prices ?? []).map(row => ({
      settings: settingsText(row.inputs),
      unit: priceUnitWords(row.priceMethod) ?? '',
      from: row.from ?? {},
      to: row.to ?? {},
    })),
    rates: ratesOf(change).map(rate => ({
      settings: settingsText(rate.inputs),
      unit: priceUnitWords(rate.priceMethod) ?? '',
      percent: Number(rate.percent),
      ...(typeof rate.note === 'string' && rate.note.trim() ? { note: rate.note.trim() } : {}),
    })),
  };
}

function retirementEntry(model: ModelRetirement) {
  return {
    model: slugOf(model),
    title: model.title || slugOf(model),
    retiresAt: isoTime(Number(model.retiretime)),
    successor: model.successor ? { model: slugOf(model.successor), title: model.successor.title || slugOf(model.successor) } : null,
  };
}

function changeLines(change: ModelPriceChange): string[] {
  const when = utcText(Number(change.effectivetime));
  const move = moveText(change);
  const head = change.status === 'applied'
    ? `- **${change.title || slugOf(change)}** (\`${slugOf(change)}\`): new prices since ${when}${move ? ` (${move})` : ''}`
    : `- **${change.title || slugOf(change)}** (\`${slugOf(change)}\`): new prices from ${when}${move ? ` (${move})` : ''}`;
  const rates = ratesOf(change).map(rateLine).filter((line): line is string => line !== null);
  return [head, ...rates.map(line => `  - ${line}`), ...(change.prices ?? []).flatMap(priceLines).map(line => `  - ${line}`)];
}

function retirementLine(model: ModelRetirement): string {
  const successor = model.successor ? ` Use \`${slugOf(model.successor)}\` (${model.successor.title || slugOf(model.successor)}) instead.` : '';
  return `- **${model.title || slugOf(model)}** (\`${slugOf(model)}\`): retires ${utcText(Number(model.retiretime))}.${successor}`;
}

function formatModelChanges(
  scheduled: ModelPriceChange[],
  applied: ModelPriceChange[],
  retiring: ModelRetirement[],
  model: string | undefined,
): string {
  const lines: string[] = [model ? `## Model Changes: \`${model}\`` : '## Model Changes'];
  if (!scheduled.length && !applied.length && !retiring.length) {
    lines.push('');
    lines.push(model
      ? `No price change or retirement is scheduled for \`${model}\`, and its prices did not change in the last ${RECENT_DAYS} days.`
      : `No price change or retirement is scheduled, and no price changed in the last ${RECENT_DAYS} days.`);
    return lines.join('\n');
  }
  if (scheduled.length) {
    lines.push('', `### Upcoming Price Changes (${scheduled.length})`, '');
    for (const change of scheduled) lines.push(...changeLines(change));
  }
  if (retiring.length) {
    lines.push('', `### Retiring Models (${retiring.length})`, '');
    for (const entry of retiring) lines.push(retirementLine(entry));
  }
  if (applied.length) {
    lines.push('', `### Recent Price Changes, last ${RECENT_DAYS} days (${applied.length})`, '');
    for (const change of applied) lines.push(...changeLines(change));
  }
  lines.push('');
  if (scheduled.length) lines.push('A run that starts before a change\'s time pays the old price; a run that starts from then pays the new one.');
  if (retiring.length) lines.push('From its retirement time a model refuses new runs and leaves the catalog.');
  return lines.join('\n');
}

export function registerListModelChanges(server: McpServer, client: WiroClient): void {
  server.registerTool(
    'list_model_changes',
    {
      title: 'List Wiro model changes',
      description: 'List the price changes scheduled on Wiro models, with each price before and after and the time '
        + 'it takes effect, the price changes of the last 90 days, and the models being retired, with the time new '
        + 'runs stop and the model to use instead. Times are UTC. A run that starts before a change\'s time pays the '
        + 'old price. Give `model` (owner/model) for one model\'s changes. Free; runs nothing.',
      inputSchema: strictInput({
        model: z.string().optional()
          .describe('Only this model\'s changes, as owner/model, such as "google/veo3-1". Leave it out for every model.'),
      }),
      outputSchema: modelChangesOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ model }, extra) => {
      try {
        const wanted = model?.trim() || undefined;
        if (wanted !== undefined && !/^[^/\s]+\/[^/\s]+$/.test(wanted)) {
          return {
            content: [{ type: 'text' as const, text: '## Error\n\n`model` must be owner/model, such as "google/veo3-1".' }],
            isError: true,
          };
        }
        const answer = await client.modelChanges(extra?.signal);
        if (!answer.result) {
          const errors = answer.errors?.map(error => error.message).join(', ') || 'The list of model changes could not be read.';
          return { content: [{ type: 'text' as const, text: `## Error\n\n${errors}` }], isError: true };
        }
        const keep = <T extends ModelChangeModel>(rows: T[] | undefined): T[] =>
          (rows ?? []).filter(row => wanted === undefined || sameModel(row, wanted));
        const changes = keep(answer.pricechanges);
        const scheduled = changes.filter(change => change.status === 'scheduled');
        const applied = changes.filter(change => change.status === 'applied');
        const retiring = keep(answer.retiring);
        return {
          content: [{ type: 'text' as const, text: formatModelChanges(scheduled, applied, retiring, wanted) }],
          structuredContent: {
            priceChanges: [...scheduled, ...applied].map(priceChangeEntry),
            retiring: retiring.map(retirementEntry),
          },
        };
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `## Error\n\n${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    },
  );
}
