/** Codes stables, traduits par l'interface. */
export class LlmError extends Error {
  /** fatal : inutile de poursuivre la mission avec d'autres appels. */
  constructor(readonly code: 'llm_auth' | 'llm_credit' | 'key_unreadable' | 'llm_unavailable' | 'llm_rejected' | 'llm_invalid_output' | 'quota_exceeded', message: string, readonly fatal: boolean) { super(message); }
}
export class PageError extends Error {
  constructor(readonly code: 'invalid_url' | 'private_address' | 'robots' | 'outside_source' | 'http_error' | 'not_html' | 'not_document' | 'too_large' | 'network' | 'too_many_redirects' | 'empty', message: string = code) { super(message); }
}
export class MissionError extends Error {
  constructor(readonly code: string) { super(code); }
}
