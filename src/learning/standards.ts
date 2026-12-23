/**
 * What may be stored as a learned standard.
 *
 * A standard is one short, generic, imperative rule about QA or engineering,
 * such as "Run the tests after the last edit." It is never a user's message,
 * never a fragment of one, and never about someone's private life. Learning
 * from prompts distils a rule out of a message or stores nothing.
 */

export const maxStandardChars = 200;

const minStandardChars = 12;
const maxTopicPrefixChars = 40;

const imperativeOpeners = new Set([
  "add", "after", "apply", "ask", "avoid", "base", "before", "check", "commit", "compare", "confirm",
  "distinguish", "do", "don't", "dont", "ensure", "explain", "fix", "flag", "follow", "for", "give",
  "hold", "if", "in", "include", "judge", "keep", "label", "leave", "let", "look", "make", "measure",
  "move", "name", "never", "no", "only", "open", "prefer", "push", "put", "read", "recompute", "record",
  "remove", "render", "report", "require", "respect", "review", "run", "say", "show", "state", "stop",
  "test", "treat", "try", "use", "verify", "watch", "when", "write", "always", "bind", "close", "copy",
  "describe", "document", "expose", "limit", "link", "mark", "match", "pin", "prove", "restart", "roll",
  "set", "share", "sign", "split", "store", "sync", "update", "wait", "trace", "decide", "search", "retry"
]);

const conversationalOpeners =
  /^(?:yeah|yea|yes|yep|ok|okay|alright|allright|right|so|and|but|also|well|hmm+|oh|wow|sigh|lol|idk|nice|great|cool|good|very|thanks|thank|please|plz|pls|just|then|btw|anyway|i|i'm|im|i'd|i'll|u|ur|you|we|we're|maybe|hey|hi|like|tbh|honestly|wait|what|why|how|can|could|would|is|are|does|did|whoa|oops|huh|omg|it|this|that|they|there|these|those|he|she|nor)\b/i;

const declarativeRule = /\b(?:must|must not|should|should not|never|always|is never|are never|belongs? in|stays?)\b/i;

const chatShorthand = /(?:^|[\s(,])(?:dont|doesnt|didnt|cant|wont|isnt|arent|u|ur|plz|pls|lol|idk|tbh|whoa|wanna|gonna|gotta|kinda|yknow|smth|rly|cuz|bc|btw|imo)(?=[\s,.!?;:)]|$)/i;

const personalLifePatterns: RegExp[] = [
  /\b(?:girl ?friend|boy ?friend|my (?:wife|husband|partner|spouse|ex)|fianc[eé]e?|dating|romance|romantic|go(?:ing)? on dates?|take (?:her|him) out|marriage|married|honeymoon|sex(?:ual)?)\b/i,
  /\b(?:my (?:mom|mum|mother|dad|father|parents|son|daughter|kids|children|family|brother|sister|friends?|grand(?:ma|pa|mother|father)))\b/i,
  /\b(?:hours? of sleep|go(?:ing)? to bed|bedtime|insomnia|big meal|meals?|calories|diet(?:ing)?|weight loss|gym|workout|my health|(?:my|see a|visit a|go to the) doctor|therap(?:y|ist)|depress(?:ed|ion)|anxiety|panic attack|mental health|medication|pregnan(?:t|cy)|illness|hospital)\b/i,
  /\b(?:bible|church|mosque|synagogue|pray(?:er|ing)?|faith|god(?!\s+(?:object|class|mode|file))|jesus|allah|religio(?:n|us))\b/i,
  /\b(?:i feel|i'm feeling|im feeling|i'm struggling|im struggling|struggling with life|my life|lonely|crying|heartbroken|sacrific(?:e|ing) too much)\b/i,
  /\b(?:public transport|commut(?:e|ing)|by (?:train|bus|tram)|my (?:salary|rent|debt|mortgage|bank account|savings))\b/i
];

const privateLocatorPatterns: RegExp[] = [
  /(?:^|[\s'"(])(?:\/home\/|\/Users\/|[A-Za-z]:\\Users\\)/,
  /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/,
  /\b(?!127\.0\.0\.1\b|0\.0\.0\.0\b)(?:\d{1,3}\.){3}\d{1,3}\b/
];

const firstPerson = /(?:^|[\s(,])(?:i|me|my|mine|i'm|im|i've|i'd|myself)(?=[\s,.!;:)]|$)/i;

const engineeringTopic =
  /\b(?:qa|test(?:s|ed|ing)?|verif(?:y|ied|ication)|check(?:s|ed)?|build|lint|typecheck|compile|smoke|commit(?:s|ted)?|push(?:ed|es)?|branch|merge|pull request|pr|repo(?:s|sitory|sitories)?|git|gitignore|ci|workflow|deploy(?:s|ed|ment)?|release|publish(?:ed)?|ship|code|script|command|cli|api|config(?:uration)?|secrets?|credentials?|tokens?|keys?|password|private|public|privacy|personal data|leaks?|docs?|documentation|readme|agents\.md|files?|folders?|backups?|ui|ux|frontend|mobile|phone|desktop|layout|screenshots?|pages?|pdfs?|documents?|deliverables?|reports?|numbers?|figures?|charts?|data|sources?|evidence|claims?|product|customers?|audience|users?|copy|links?|buttons?|menus?|scroll(?:ing)?|navigation|viewports?|design|accessib(?:le|ility)|contrast|colou?rs?|fonts?|servers?|services?|proxy|proxies|tunnels?|remote|auth(?:entication|orization)?|dashboards?|gui|transcripts?|sessions?|agents?|memory|standards?|architecture|maintainab(?:le|ility)|dependenc(?:y|ies)|licen[cs]es?|install(?:s|ed)?|updates?|versions?|database|migrations?|logs?|errors?|bugs?|fix(?:es|ed)?|regressions?|edge cases?|render(?:s|ed)?|whitespace|captions?|appendi(?:x|ces)|tables?|images?|lists?|outputs?|inputs?|forms?|browser|site|website|app|tools?|changes?|edits?|diffs?|state|run(?:s)?|exposure|firewall|external|internal|client|recipient|email|message|drafts?|modules?|objects?|classes?|functions?|methods?|abstractions?|interfaces?|types?|packages?|libraries|library|programs?|systems?|facts?|assumptions?|measure(?:d|ments?)?|parts?|layers?|environments?|access|accounts?|profiles?|devices?|requests?|mistakes?|steps?|corrections?)\b/i;

/**
 * Why a text cannot be stored as a standard, or undefined when it can.
 * Used for learned standards, manual additions, and when loading memory.
 */
export function standardProblem(text: string): string | undefined {
  const normalized = normalizeWhitespace(text);
  if (normalized.length < minStandardChars) return "too short to be a rule";
  if (normalized.length > maxStandardChars) {
    return `longer than ${maxStandardChars} characters; write one short rule instead`;
  }
  if (normalized.startsWith("...") || normalized.endsWith("...") || normalized.includes("…")) {
    return "a fragment of a longer message, not a rule";
  }
  if (personalLifePatterns.some((pattern) => pattern.test(normalized))) {
    return "about someone's private life, not about QA or engineering";
  }
  if (privateLocatorPatterns.some((pattern) => pattern.test(normalized))) {
    return "contains a home path, email address or IP address; a standard must be generic";
  }
  if (/\?/.test(normalized)) return "a question, not a rule";
  if (firstPerson.test(normalized)) return "written in the first person; a standard must be generic";
  if (chatShorthand.test(normalized)) return "written as chat (shorthand such as dont, u, idk); write it as a rule";
  if (/^[a-z]/.test(normalized)) return "starts like a chat message; a standard starts with a capital letter";
  if (!isImperativeRule(normalized)) {
    return "not written as a rule; start with an instruction such as Always, Never, Keep or Check";
  }
  if (!engineeringTopic.test(normalized)) return "not about QA or engineering";
  return undefined;
}

export function isStorableStandard(text: string): boolean {
  return standardProblem(text) === undefined;
}

/**
 * Distil rules out of a user's message. Returns at most `max` short
 * imperative standards; returns nothing when the message holds none.
 * The message itself is never returned.
 */
export function distillStandards(message: string, max = 3): string[] {
  const results: string[] = [];
  for (const clause of splitClauses(message)) {
    const rule = clauseToRule(clause);
    if (!rule || results.includes(rule)) continue;
    results.push(rule);
    if (results.length >= max) break;
  }
  return results;
}

function isImperativeRule(text: string): boolean {
  const body = stripTopicPrefix(text);
  const firstWord = body.split(/\s+/)[0]?.toLowerCase().replace(/[^a-z']/g, "") ?? "";
  const leadWord = text.split(/\s+/)[0]?.toLowerCase().replace(/[^a-z']/g, "") ?? "";
  if (imperativeOpeners.has(firstWord) || imperativeOpeners.has(leadWord)) return true;
  if (conversationalOpeners.test(body)) return false;
  return declarativeRule.test(body.slice(0, 120));
}

function stripTopicPrefix(text: string): string {
  const colon = text.indexOf(":");
  if (colon > 0 && colon <= maxTopicPrefixChars && !/\s(?:i|we|you|u)\s/i.test(` ${text.slice(0, colon)} `)) {
    return text.slice(colon + 1).trim();
  }
  return text;
}

function splitClauses(message: string): string[] {
  return normalizeWhitespace(message.replace(/\r?\n+/g, ". "))
    .split(/(?<=[.!?;])\s+|\s+(?:but|so|cuz|because|though)\s+|,\s+(?:and|but|so)\s+/i)
    .map((clause) => clause.trim())
    .filter(Boolean);
}

const fillerPrefix =
  /^(?:yeah|yea|yes|yep|ok|okay|alright|allright|right|so|and|but|also|well|hmm+|oh|nice|great|cool|good|very good|thanks|thank you|please|plz|pls|just|btw|anyway|of course|ofc|i mean|u know|you know|and also|oh and)[,.!:]?\s+/i;

const deferredOrOneOff =
  /\b(?:yet|for now|right now|now|today|tonight|tomorrow|this time|this one|next time|later|here|it all|proceed|go ahead|and then|for me|again|thanks|anything|everything|something|too|just do|do what|worry|bother)\b/i;

// "No" opens a rule ("No CI unless asked") but also an answer ("No, the other one") or a statement ("No key is needed").
const noAnswer = /^no\b[,.!]?\s+(?:the|a|an|we|i|you|u|it|this|that|they|there|not|way|problem|worries|idea|need|thanks|wait|just|but|and|so|ok|okay|actually)\b|^no\b.*\b(?:is|are|was|were|has|have|had|been|needed|exists?)\b/i;

const hedges = /\b(?:idk|maybe|i guess|i think|perhaps|probably|kinda|kind of|sort of|or something|or smth|whatever|you know|u know|yknow|stuff|lol)\b/i;

// A standing rule, not a request for the task at hand: "go push it" or "test the menu" are not learned.
const standingRuleOpener = /^(?:always|never|do not|don't|dont|no|avoid|prefer|from now on|whenever|every time)\b/i;
const strongMakeSure = /^make sure\b.*\b(?:always|never|every|no|nothing|not|none)\b/i;

function clauseToRule(rawClause: string): string | undefined {
  let clause = rawClause.replace(/^[\s"'`([-]+|[\s"'`)\]]+$/g, "");
  for (let index = 0; index < 4 && fillerPrefix.test(clause); index += 1) {
    clause = clause.replace(fillerPrefix, "");
  }
  clause = clause
    .replace(/^(?:you|u|we) (?:should|must|need to|have to) always /i, "always ")
    .replace(/^(?:you|u|we) (?:should|must) never /i, "never ")
    .replace(/^(?:you|u|we) (?:should not|shouldn't|shouldnt|must not) /i, "do not ")
    .replace(/^(?:make sure to|make sure you|remember to|be sure to) (?=always|never|not)/i, "");

  if (!standingRuleOpener.test(clause) && !strongMakeSure.test(clause)) return undefined;
  if (noAnswer.test(clause)) return undefined;
  if (/\?/.test(clause) || hedges.test(clause)) return undefined;
  if (deferredOrOneOff.test(clause)) return undefined;

  const rule = sentenceCase(expandShorthand(clause)).replace(/[.!;:,]*$/, ".");
  const words = rule.split(/\s+/).length;
  if (words < 3 || words > 30) return undefined;
  return standardProblem(rule) ? undefined : rule;
}

function expandShorthand(text: string): string {
  return text
    .replace(/\b(?:don't|dont|do not)\b/gi, "do not")
    .replace(/\b(?:doesn't|doesnt)\b/gi, "does not")
    .replace(/\b(?:isn't|isnt)\b/gi, "is not")
    .replace(/\b(?:can't|cant)\b/gi, "cannot")
    .replace(/\b(?:won't|wont)\b/gi, "will not")
    .replace(/\bu\b/gi, "you")
    .replace(/\bur\b/gi, "your")
    .replace(/\bw\/o\b/gi, "without")
    .replace(/\bw\/\b/gi, "with")
    .replace(/\bwanna\b/gi, "want to")
    .replace(/\bgonna\b/gi, "going to")
    .replace(/\bgotta\b/gi, "have to")
    .replace(/\b(?:plz|pls)\b\s*/gi, "")
    .replace(/\bci\b/g, "CI")
    .replace(/\bqa\b/g, "QA")
    .replace(/\bui\b/g, "UI")
    .replace(/\bux\b/g, "UX")
    .replace(/\s+/g, " ")
    .trim();
}

function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
