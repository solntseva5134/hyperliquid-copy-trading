// Only messages explicitly designed for the client may cross the HTTP boundary.
export class ClientError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export function redact(message: string): string {
  return message.replace(/(?:0x)?[0-9a-f]{64,}/gi, "[REDACTED]").slice(0, 1000);
}

export function event(name: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ at: new Date().toISOString(), event: name, ...fields }));
}
