/** An error with an HTTP status and a fixed, safe message (the social server answers `{error: {code, message}}`). */
export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
export const bad = (code: string, message: string) => new HttpError(400, code, message);
