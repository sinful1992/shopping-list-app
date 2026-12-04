export type ErrorCode =
  | 'not_signed_in'
  | 'not_a_member'
  | 'not_found'
  | 'invalid_input'
  | 'not_created_by_bot'
  | 'firebase_error';

export class ToolError extends Error {
  constructor(public readonly code: ErrorCode, message: string, public readonly details?: unknown) {
    super(message);
    this.name = 'ToolError';
  }
}
