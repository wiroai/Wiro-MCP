// Imitates a Node built without ICU for the patterns this package builds at run time: there,
// a regular expression with a Unicode property class such as \p{Z} is a SyntaxError. Regex
// literals are not affected, so this checks only that the package builds its own pattern on
// first use and falls back. Prints the refusal for a name with a non-ASCII and an invisible
// character.
const NativeRegExp = RegExp;
globalThis.RegExp = new Proxy(NativeRegExp, {
  construct(target, args) {
    if (String(args[0]).includes('\\p{')) throw new SyntaxError('Invalid regular expression: property classes need ICU');
    return Reflect.construct(target, args);
  },
});

const { parseToolsets } = await import('../../dist/server.js');
try {
  parseToolsets('mödels​');
} catch (error) {
  process.stdout.write(error.message);
}
