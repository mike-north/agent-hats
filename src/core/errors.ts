/** Thrown for problems a person must fix in the hats repo (bad definitions, missing files). */
export class HatsError extends Error {
  readonly code: string;
  readonly path: string | undefined;
  constructor(code: string, message: string, path?: string) {
    super(message);
    this.name = 'HatsError';
    this.code = code;
    this.path = path;
  }
}
