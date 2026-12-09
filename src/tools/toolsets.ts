// The tool groups a server can load, and the two ways a list of them arrives: the
// WIRO_TOOLSETS text and the toolsets option. An unknown name is refused in both, never
// skipped: skipping it could load groups the list meant to leave out.

export const TOOLSETS = ['models', 'workflows', 'agents', 'controls'] as const;
export type Toolset = typeof TOOLSETS[number];

const VALID = `Valid tool groups: ${TOOLSETS.join(', ')}.`;

// An error spells out at most this many unknown names, each cut to this many characters,
// so a pasted junk value still gives a short message that arrives whole.
const MAX_NAMES_SHOWN = 10;
const MAX_NAME_LENGTH = 40;

// Characters that print as nothing or as a plain space: zero-width and no-break spaces,
// direction marks, variation selectors. Everything but the ordinary space. The pattern is
// built on first use, never at load: Unicode property classes need ICU, and on a Node built
// without it a literal would stop this module, and the whole package, from loading. There,
// every character outside printable ASCII is spelled out instead.
let invisible: RegExp | undefined;

function invisibleCharacters(): RegExp {
  if (!invisible) {
    try {
      invisible = new RegExp('(?! )[\\p{Default_Ignorable_Code_Point}\\p{C}\\p{Z}]', 'gu');
    } catch {
      invisible = /[^\x20-\x7e]/gu;
    }
  }
  return invisible;
}

function isToolset(name: unknown): name is Toolset {
  return typeof name === 'string' && (TOOLSETS as readonly string[]).includes(name);
}

/**
 * A name as an error shows it: JSON-quoted, cut to MAX_NAME_LENGTH characters, with
 * invisible characters spelled \uXXXX, so "models" followed by a zero-width space does
 * not read as "models". Something that is not text shows its type.
 */
function shown(value: unknown): string {
  if (typeof value !== 'string') return `(${value === null ? 'null' : typeof value})`;
  const characters = Array.from(value);
  const cut = characters.length > MAX_NAME_LENGTH;
  const quoted = JSON.stringify(cut ? characters.slice(0, MAX_NAME_LENGTH).join('') : value)
    .replace(invisibleCharacters(), character => {
      const code = character.codePointAt(0) ?? 0;
      return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, '0')}`;
    });
  return cut ? `${quoted} (first ${MAX_NAME_LENGTH} of ${characters.length} characters)` : quoted;
}

/** The refusal for a list that names groups this package does not have. */
function unknownToolsetsMessage(source: string, unknown: readonly unknown[]): string {
  const names = [...new Set(unknown.map(shown))];
  const what = names.length === 1 ? 'an unknown tool group' : 'unknown tool groups';
  const more = names.length > MAX_NAMES_SHOWN ? ` and ${names.length - MAX_NAMES_SHOWN} more` : '';
  return `${source} has ${what}: ${names.slice(0, MAX_NAMES_SHOWN).join(', ')}${more}. ${VALID}`;
}

/**
 * Parses a comma-separated list such as "models,workflows", ignoring case and the
 * spaces around each name. Unset or blank returns undefined, which loads every group.
 * Any other value must name only known groups: an unknown name, even next to valid
 * ones, or a value that names no group (",") throws, so a typo never loads more
 * tools than the list asked for.
 */
export function parseToolsets(value: string | undefined): Toolset[] | undefined {
  // null counts as unset, as it did before unknown names were refused.
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`WIRO_TOOLSETS must be text, such as "models,workflows"; got ${shown(value)}. ${VALID}`);
  if (!value.trim()) return undefined;
  const requested = value.split(',').map(name => name.trim()).filter(name => name !== '');
  if (requested.length === 0) throw new Error(`WIRO_TOOLSETS names no tool group: ${shown(value)}. ${VALID}`);
  const unknown = requested.filter(name => !isToolset(name.toLowerCase()));
  if (unknown.length > 0) throw new Error(unknownToolsetsMessage('WIRO_TOOLSETS', unknown));
  const names = new Set(requested.map(name => name.toLowerCase()));
  return TOOLSETS.filter(toolset => names.has(toolset));
}

/**
 * The toolsets option, read once and checked. Undefined or null means every group. An
 * array, or any other iterable such as a Set, is copied; the copy is what loads, so the
 * list that was checked is the list that loads. A name that is not exactly one of
 * TOOLSETS, or a value that is not a list, throws.
 */
export function checkToolsetsOption(value: unknown): Toolset[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' || typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== 'function') {
    throw new Error(`options.toolsets must be a list of tool group names, such as ["models", "workflows"]; got ${shown(value)}. ${VALID}`);
  }
  const names: unknown[] = Array.from(value as Iterable<unknown>);
  const unknown = names.filter(name => !isToolset(name));
  if (unknown.length > 0) throw new Error(unknownToolsetsMessage('options.toolsets', unknown));
  return names as Toolset[];
}
