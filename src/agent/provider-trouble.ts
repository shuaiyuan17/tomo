/** Trouble on the provider's side or on the way to it: every later call would meet it too. */
const PROVIDER = /rate.?limit|usage limit|you['’]ve hit (?:your )?(?:[\w-]+ ){0,2}limit\b|temporarily limiting requests|overloaded|\b(?:429|529)\b|API Error: 5\d\d\b|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|fetch failed|socket hang up|network|connection (?:error|refused|reset)/i;

/** An SDK error that says Claude is not usable, as opposed to a call that went wrong. */
const UNAVAILABLE = /not logged in|please run \/login|invalid api key|authentication_error|authentication failed|OAuth token has expired|credit balance is too low|spawn \S+ ENOENT|executable not found/i;

/** Which trouble outside one background call its error text names, if any. Error texts only: a model's own words may contain any of these. */
export function providerTrouble(text: string): "unavailable" | "provider" | undefined {
  if (UNAVAILABLE.test(text)) return "unavailable";
  if (PROVIDER.test(text)) return "provider";
  return undefined;
}
