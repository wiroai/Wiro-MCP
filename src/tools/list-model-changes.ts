import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WiroClient } from '../client.js';
import type { ModelChangeModel, ModelPriceChange, ModelPriceChangeRow, ModelRetirement } from '../types.js';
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

function money(value: number | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? `$${formatPrice(value)}` : '?';
}

/** "+20%", "-10%"; "" when the prices were set one by one. */
function percentText(percent: number | null): string {
  if (percent === null || !Number.isFinite(percent) || percent === 0) return '';
  return `${percent > 0 ? '+' : ''}${formatPrice(percent)}%`;
}

/** The lines of one price: its price, and on a price per output megapixel its further and input blocks. */
function priceLines(row: ModelPriceChangeRow): string[] {
  const settings = settingsText(row.inputs);
  const lead = settings ? `${settings}: ` : '';
  const unit = priceUnitWords(row.priceMethod) ?? '';
  const pixel = row.priceMethod === 'per-output-megapixel';
  const fields: Array<[keyof PriceFields, string]> = pixel
    ? [['price', 'for the first block of the output image'], ['priceExtra', 'for each further block of the output image'], ['priceInput', 'per block of each input image']]
    : [['price', unit]];
  const lines: string[] = [];
  for (const [field, words] of fields) {
    const from = row.from?.[field];
    const to = row.to?.[field];
    if (from === undefined && to === undefined) continue;
    if (from !== undefined && to !== undefined && Math.abs(from - to) < 1e-12) continue;
    lines.push(`${lead}${money(from)} → ${money(to)}${words ? ` ${words}` : ''}`);
  }
  return lines;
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
  const percent = percentText(change.percent);
  const head = change.status === 'applied'
    ? `- **${change.title || slugOf(change)}** (\`${slugOf(change)}\`): new prices since ${when}${percent ? ` (${percent})` : ''}`
    : `- **${change.title || slugOf(change)}** (\`${slugOf(change)}\`): new prices from ${when}${percent ? ` (${percent})` : ''}`;
  return [head, ...(change.prices ?? []).flatMap(priceLines).map(line => `  - ${line}`)];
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
