import { BreakerState, StateChangeEvent } from "../types";

/**
 * Structural subset of a nodemailer transporter. Any object with a compatible
 * `sendMail` works (nodemailer's `createTransport(...)` result, a mock, etc.).
 * The transporter is injected so SMTP credentials live in your env / secrets
 * manager, never in this package or its config.
 */
export interface MailTransporter {
  sendMail(message: {
    from?: string;
    to: string | string[];
    subject: string;
    text?: string;
    html?: string;
  }): Promise<unknown>;
}

export interface EmailAlertOptions {
  /** Your nodemailer transporter (or anything matching MailTransporter). */
  transporter: MailTransporter;
  /** From address. Required by most SMTP servers. */
  from?: string;
  /**
   * Which transitions send mail. Default: only OPEN (a breaker tripped).
   */
  when?: BreakerState[];
  /** Recipients used when a rule has no `alertEmails` of its own. */
  to?: string[];
  /** Override the subject line. */
  subject?: (event: StateChangeEvent) => string;
  /** Override the body. Return `text` and/or `html`. */
  body?: (event: StateChangeEvent) => { text?: string; html?: string };
  /** Sink for send failures. Defaults to console.error. */
  log?: (message: string, error: unknown) => void;
}

function defaultSubject(event: StateChangeEvent): string {
  return `[circuit-breaker] ${event.level} "${event.key}" -> ${event.to}`;
}

function defaultText(event: StateChangeEvent): string {
  return [
    `Circuit breaker state change.`,
    `level: ${event.level}`,
    `key:   ${event.key}`,
    `from:  ${event.from}`,
    `to:    ${event.to}`,
    `at:    ${new Date(event.at).toISOString()}`,
  ].join("\n");
}

/**
 * Build an `onStateChange` handler that emails an alert when a breaker
 * transitions into one of `when` (default: OPEN only). Recipients come from the
 * rule's `alertEmails`, falling back to `options.to`. If no recipients resolve,
 * nothing is sent.
 *
 * Sending is non-blocking and never throws into the breaker: a sendMail failure
 * is caught and logged so alerting can never affect guarded traffic.
 *
 * Attach it registry-wide (fires for every rule) or per rule.
 */
export function emailAlerter(
  options: EmailAlertOptions,
): (event: StateChangeEvent) => void {
  const when = options.when ?? [BreakerState.OPEN];
  const log =
    options.log ??
    ((message: string, error: unknown) => console.error(message, error));

  return (event: StateChangeEvent) => {
    if (!when.includes(event.to)) {
      return;
    }
    const recipients =
      event.alertEmails && event.alertEmails.length > 0
        ? event.alertEmails
        : (options.to ?? []);
    if (recipients.length === 0) {
      return;
    }

    const subject = options.subject
      ? options.subject(event)
      : defaultSubject(event);
    const parts = options.body
      ? options.body(event)
      : { text: defaultText(event) };

    // Fire async; swallow + log any failure so the breaker is never affected.
    Promise.resolve()
      .then(() =>
        options.transporter.sendMail({
          from: options.from,
          to: recipients,
          subject,
          ...parts,
        }),
      )
      .catch((error) =>
        log(`circuit-breaker: alert email failed for "${event.key}"`, error),
      );
  };
}
