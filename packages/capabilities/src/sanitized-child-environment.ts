/**
 * Environment passed to read-only diagnostics and scheduler commands.
 *
 * Desktop processes commonly carry credentials for unrelated providers in
 * their parent environment. Native diagnostics must retain session handles
 * such as DISPLAY/DBUS/PipeWire, but should never copy credential-looking
 * variables into a child process unless a caller explicitly injects a value
 * for that command (the current diagnostics callers do not).
 */
/**
 * Whether an environment variable name looks like a credential.
 *
 * Shared by every place that builds a child environment, so the two filters cannot drift: a shape
 * one strips is stripped by the other. Delimiters are required on both sides, which keeps
 * `TOKENIZER_PATH`, `SECRETARY_MODE` and `ACCESS_KEYBOARD_LAYOUT` out of it.
 */
export function isCredentialEnvironmentKey(key: string): boolean {
  return /(?:^|[_-])(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|private[_-]?key|token|password|secret)(?:$|[_-])|^pgpassword$/iu.test(key);
}

export function sanitizedChildEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(base).filter(([key]) => !isCredentialEnvironmentKey(key) && key.toUpperCase() !== 'TRACEPARENT'));
}
