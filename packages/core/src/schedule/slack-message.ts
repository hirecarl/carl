const entities = new Map([
  ["&amp;", "&"],
  ["&lt;", "<"],
  ["&gt;", ">"],
]);

export function decodeSlackMessage(text: string) {
  return text.replace(/&(?:amp|lt|gt);/g, (entity) => entities.get(entity) ?? entity);
}

/** A letter or digit. Scripts without spaces between words don't count, so they never block a match. */
const word = "(?![\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Thai}])[\\p{L}\\p{M}\\p{N}]";
const startsWithWord = new RegExp(`^${word}`, "u");
const endsWithWord = new RegExp(`${word}$`, "u");

/**
 * Finds a keyword as a whole word or phrase, ignoring case. An underscore blocks a match inside
 * `deploy_failed` but not around `_failed_`, which is how Slack sends italics.
 */
export function matchesSlackKeyword(text: string, keyword: string) {
  const normalize = (value: string) => value.replace(/\s+/gu, " ");
  const phrase = normalize(keyword);
  const literal = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const before = startsWithWord.test(phrase) ? `(?<!${word}_?)` : "";
  const after = endsWithWord.test(phrase) ? `(?!_?${word})` : "";
  return new RegExp(before + literal + after, "iu").test(normalize(text));
}
