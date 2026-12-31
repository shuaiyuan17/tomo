import type { gfm } from "micromark-extension-gfm";
import { labelEnd } from "micromark-core-commonmark";
import { factoryTitle } from "micromark-factory-title";

/**
 * Micromark syntax for a link to a file on the Shelf or in a project's folder whose path is written as the file is named
 * (`[Plan](shelf://My plan (1).pdf)`, `[Plan](project://My plan (1).pdf)`): CommonMark ends a link's address at a space, and the whole
 * link then shows as words. For the page's parser and the server's alike, so both read the same
 * link. Only `](shelf://` and `](project://` are read here, up to the `)` that closes the link: parentheses in the path
 * pair up, a `"title"` may follow. Everything else, code included, is the parser's own. Which files
 * a path may name is not decided here (openShelfFile, shelfLinkTargets).
 */

type Extension = ReturnType<typeof gfm>;
type Tokenize = typeof labelEnd.tokenize;
type State = ReturnType<Tokenize>;
type Code = Parameters<State>[0];

const SCHEMES = ["shelf://", "project://"];
const SPACE = 32, QUOTE = 34, APOSTROPHE = 39, OPEN = 40, CLOSE = 41, LABEL_CLOSE = 93, BACKSLASH = 92;

/** The end of the file, a line's end, a tab or a control character: in no such name. */
const endsPath = (code: Code) => code === null || code < SPACE || code === 127;

/** After the path: spaces, a title, the closing parenthesis. */
const tokenizeTail: Tokenize = (effects, ok, nok) => {
  const spaces = (then: State): State => function before(code) {
    if (code !== SPACE) return then(code);
    effects.enter("whitespace");
    const more: State = (next) => {
      if (next === SPACE) { effects.consume(next); return more; }
      effects.exit("whitespace");
      return then(next);
    };
    return more(code);
  };
  const close: State = (code) => {
    if (code !== CLOSE) return nok(code);
    effects.enter("resourceMarker");
    effects.consume(code);
    effects.exit("resourceMarker");
    return ok;
  };
  return spaces((code) => code === QUOTE || code === APOSTROPHE
    ? factoryTitle(effects, spaces(close), nok, "resourceTitle", "resourceTitleMarker", "resourceTitleString")(code)
    : close(code));
};
const tail = { tokenize: tokenizeTail, partial: true };

const tokenize: Tokenize = function (effects, ok, nok) {
  const starts = this._labelStarts ?? [];
  // Closed ones off the end, as the parser's own link end drops them: never a scan of all that are open.
  while (starts.at(-1)?._balanced) starts.pop();
  const label = starts.at(-1);
  let scheme = "";
  let matched = 0;
  let depth = 0;
  let previous: Code = null;

  const start: State = (code) => {
    // An image is no file link: left to the parser, it stays as written.
    if (!label || label._inactive || label.type !== "labelLink") return nok(code);
    effects.enter("labelEnd");
    effects.enter("labelMarker");
    effects.consume(code);
    effects.exit("labelMarker");
    effects.exit("labelEnd");
    return open;
  };
  const open: State = (code) => {
    if (code !== OPEN) return nok(code);
    effects.enter("resource");
    effects.enter("resourceMarker");
    effects.consume(code);
    effects.exit("resourceMarker");
    return destination;
  };
  const destination: State = (code) => {
    effects.enter("resourceDestination");
    effects.enter("resourceDestinationRaw");
    effects.enter("resourceDestinationString");
    effects.enter("chunkString", { contentType: "string" });
    scheme = SCHEMES.find((s) => s.charCodeAt(0) === code) ?? "";
    return scheme ? inScheme(code) : nok(code);
  };
  const inScheme: State = (code) => {
    if (code !== scheme.charCodeAt(matched)) return nok(code);
    effects.consume(code);
    return ++matched < scheme.length ? inScheme : path;
  };
  const path: State = (code) => {
    if (endsPath(code)) return nok(code);
    if (depth === 0 && (code === CLOSE || (code === SPACE && previous !== SPACE))) return effects.check(tail, end, within)(code);
    return within(code);
  };
  const within: State = (code) => {
    // `](` starts another link's address: this one was never closed.
    if (code === OPEN && previous === LABEL_CLOSE) return nok(code);
    if (code === OPEN) depth++;
    if (code === CLOSE) depth--;
    effects.consume(code);
    previous = code;
    return code === BACKSLASH ? escaped : path;
  };
  const escaped: State = (code) => {
    if (code !== OPEN && code !== CLOSE && code !== BACKSLASH) return path(code);
    effects.consume(code);
    previous = code;
    return path;
  };
  const end: State = (code) => {
    effects.exit("chunkString");
    effects.exit("resourceDestinationString");
    effects.exit("resourceDestinationRaw");
    effects.exit("resourceDestination");
    return effects.attempt(tail, done, nok)(code);
  };
  const done: State = (code) => {
    effects.exit("resource");
    // Used up, as the parser's own link end does it: no later `]` closes this label again.
    starts.splice(starts.lastIndexOf(label!), 1);
    return ok(code);
  };
  return start;
};

/** Goes after the other extensions: the last one is tried first. */
export const shelfLinkSyntax = (): Extension => ({ text: { [LABEL_CLOSE]: { ...labelEnd, name: "shelfLinkEnd", tokenize } } });
