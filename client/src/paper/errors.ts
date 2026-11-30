/** An HTTP-mapped refusal from the paper API (kept in its own module so the social server can map it without loading the paper engine). */
export class PaperError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
