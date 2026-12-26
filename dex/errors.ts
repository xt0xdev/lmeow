export class DexError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'DexError';
    this.code = code;
  }
}

export function fail(code: string, message: string): never {
  throw new DexError(code, message);
}
