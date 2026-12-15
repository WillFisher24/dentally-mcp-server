// Errors the client throws. Each carries a `userMessage` written for the
// model (and, through it, a practice owner): plain words, no token, no
// response body, no stack. Tools turn these into an isError tool result.

export abstract class DentallyMcpError extends Error {
  abstract readonly code: string;
  constructor(public readonly userMessage: string) {
    super(userMessage);
    this.name = new.target.name;
  }
}

/** This server's own budget (or the shared floor) would be exceeded. No request was sent. */
export class BudgetRefused extends DentallyMcpError {
  readonly code = "budget_refused";
}

/** Dentally said the practice's hourly allowance is used up (429, or 403 "Rate limit exceeded"). */
export class RateLimited extends DentallyMcpError {
  readonly code = "rate_limited";
}

/** 403 that is not a rate limit: this token's scopes do not cover the endpoint. */
export class NotAvailable extends DentallyMcpError {
  readonly code = "not_available";
  constructor(public readonly endpoint: string) {
    super(`/${endpoint} is not available on this token (Dentally answered 403). The token's permissions do not include it.`);
  }
}

/** 401: the token was rejected outright (expired, revoked or mistyped). */
export class TokenRejected extends DentallyMcpError {
  readonly code = "token_rejected";
  constructor() {
    super(
      "Dentally rejected the API token (401). Personal tokens expire 90 days after creation, or after 2 weeks unused: create a new one in Dentally and update DENTALLY_TOKEN.",
    );
  }
}

/** A walk would need more pages than this server allows in one tool call. */
export class TooLarge extends DentallyMcpError {
  readonly code = "too_large";
}

/** Any other non-2xx answer, or a network failure. Never retried. */
export class UpstreamError extends DentallyMcpError {
  readonly code = "upstream_error";
}

/** 404 on a by-id read. */
export class NotFound extends DentallyMcpError {
  readonly code = "not_found";
}

/** The tool's own inputs were invalid (bad date, range too long). */
export class BadInput extends DentallyMcpError {
  readonly code = "bad_input";
}
