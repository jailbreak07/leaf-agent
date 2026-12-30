/** Stable media validation error identity shared by every Feishu media entry point. */
export class FeishuMediaValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'FeishuMediaValidationError';
    this.code = code;
  }
}
