/**
 * Every failure a user can see goes through here.
 *
 * The repository rule is that an error says what went wrong AND how to fix it
 * (CLAUDE.md §6, "Errors"). A CLI is where that matters most: there is no
 * support article next to the message, no tooltip, and nobody to ask. So a
 * `ZinnectorError` carries three things — what happened, why, and the next
 * command to type — and the renderer refuses to print one without a remedy.
 */
export class ZinnectorError extends Error {
  /** Short, lower-case, no trailing full stop: "site not found". */
  override readonly message: string;
  /** One or two sentences of context. Optional. */
  readonly detail: string | undefined;
  /** The literal next thing to type or open. Required — see the class note. */
  readonly remedy: string;
  /** Process exit code. 1 unless a caller has a reason. */
  readonly exitCode: number;

  constructor(opts: {
    message: string;
    detail?: string | undefined;
    remedy: string;
    exitCode?: number;
  }) {
    super(opts.message);
    this.name = "ZinnectorError";
    this.message = opts.message;
    this.detail = opts.detail;
    this.remedy = opts.remedy;
    this.exitCode = opts.exitCode ?? 1;
  }
}

/** A vendor/engine HTTP failure, kept distinct so `--json` can report status. */
export class ApiError extends ZinnectorError {
  readonly status: number;
  readonly code: string | undefined;
  readonly requestId: string | undefined;

  constructor(opts: {
    status: number;
    code?: string | undefined;
    requestId?: string | undefined;
    message: string;
    detail?: string | undefined;
    remedy: string;
  }) {
    super({
      message: opts.message,
      detail: opts.detail,
      remedy: opts.remedy,
      exitCode: opts.status === 401 || opts.status === 403 ? 77 : 1,
    });
    this.name = "ApiError";
    this.status = opts.status;
    this.code = opts.code;
    this.requestId = opts.requestId;
  }
}
